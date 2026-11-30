import { createHash } from "node:crypto";
import { z } from "zod";
import { cents, decimalIdentity } from "../accounting/money";
import { daysApart, pacificToday, validDate } from "../accounting/dates";
import type {
  Account,
  Coverage,
  FinancialEvent,
  Source,
} from "../accounting/types";
import { eventId } from "../accounting/types";
import type { BalanceSnapshot, AccountBalance } from "../accounting/balances";
import type { HistoricalValue } from "../accounting/history";
import { reclassify } from "../data/repository";
import {
  normalizeBank,
  normalizeInvestment,
} from "../providers/plaid/normalize";

const role = z.enum(["checking", "brokerage"]);
type Role = z.infer<typeof role>;
const day = z.string().refine(validDate);
const instant = z
  .string()
  .refine((value) => Number.isFinite(Date.parse(value)));
const decimal = z.string().regex(/^-?\d+(\.\d+)?$/);
const units = z.object({ quantity: decimal, currency: z.string() });
const dated = z.object({ date: day });
const safetyLimit = 25000;
const record = z.discriminatedUnion("kind", [
  dated.extend({
    kind: z.literal("checking_transaction"),
    account: z.literal("checking"),
    status: z.enum(["posted", "pending", "removed"]),
    amount: decimal.nullable(),
    currency: z.string().nullable(),
    description: z.string().nullable(),
    category: z.string().nullable(),
    pendingReference: z.string().nullable(),
  }),
  dated.extend({
    kind: z.literal("brokerage_transaction"),
    account: z.literal("brokerage"),
    status: z.enum(["observed", "missing-from-window"]),
    amount: decimal.nullable(),
    currency: z.string().nullable(),
    description: z.string().nullable(),
    activity: z.string().nullable(),
    subtype: z.string().nullable(),
    quantity: decimal.nullable(),
    providerReportedUnitPrice: decimal.nullable(),
    direction: z.enum(["in", "out"]).nullable(),
    security: z.object({
      security_id: z.string().nullable().optional(),
      ticker_symbol: z.string().nullable().optional(),
      type: z.string().nullable().optional(),
    }),
  }),
  dated.extend({
    kind: z.literal("ledger_transaction"),
    description: z.string().nullable(),
    payee: z.string().nullable(),
    sourceUnitPrice: units.nullable(),
    counterpartKinds: z.array(z.string()),
    postings: z
      .array(z.object({ account: role, units: units.nullable() }))
      .min(1),
  }),
  dated.extend({ kind: z.literal("statement_control"), account: role }),
  dated.extend({
    kind: z.literal("balance"),
    account: role,
    observedAt: instant,
    institutionAsOf: z.string().nullable(),
    current: decimal.nullable(),
    currency: z.string().nullable(),
    marginLoan: decimal.nullable(),
    borrowingIncludedInCurrent: z.boolean().nullable(),
  }),
]);
const feed = z.object({
  lastSuccessAt: instant.nullable(),
  lastAttemptAt: instant.nullable().optional(),
  error: z.string().nullable().optional(),
  completeThrough: day.nullable(),
});
const exportSchema = z.object({
  schemaVersion: z.literal(1),
  coverage: z.object({
    checking: feed,
    brokerage: z.object({
      activity: feed.extend({
        queriedWindow: z.object({ start_date: day, end_date: day }).optional(),
      }),
      valuation: feed,
    }),
  }),
  records: z.record(z.string(), record),
});
type ExportRecord = z.infer<typeof record>;
type Anchor = {
  signature: string;
  kind: FinancialEvent["kind"];
  status: FinancialEvent["status"];
  date: string;
  amountCents: number | null;
  category: string;
  reason: string;
  valuation?: FinancialEvent["valuation"];
  transferGroup?: string;
};
export type PtaSeed = {
  accounts: Account[];
  history: HistoricalValue[];
  balances: BalanceSnapshot[];
  coverage: Coverage[];
  sources?: Source[];
  events?: FinancialEvent[];
  anchors?: RecordMap<Anchor>;
};
type RecordMap<T> = { [key: string]: T };
export type Row = {
  section: string;
  key: string;
  value: string;
  digest: string;
};
const digest = (input: string): string =>
  createHash("sha256").update(input).digest("hex");

function sourceKey(source: Source) {
  if (source.kind === "bank") return ["cash", source.amountCents].join(":");
  const quantity = source.quantity
    ? decimalIdentity(source.quantity.replace(/^-/, ""))
    : "0";
  if (
    source.ticker &&
    quantity &&
    quantity !== "0" &&
    source.securityType !== "cash"
  )
    return ["shares", source.ticker.toUpperCase(), quantity].join(":");
  return ["cash", source.cashAmountCents].join(":");
}

function signature(source: Source) {
  return [
    source.date,
    sourceKey(source),
    source.kind === "investment" ? source.unitPrice : "",
  ].join("|");
}

function groupBy<T>(rows: T[], key: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    const group = groups.get(id);
    if (group) group.push(row);
    else groups.set(id, [row]);
  }
  return groups;
}

function buildAnchors(sources: Source[], seed: PtaSeed): RecordMap<Anchor> {
  const oldEvents = new Map(seed.events?.map((entry) => [entry.id, entry]));
  const old = (seed.sources ?? []).filter(
    (entry) => !entry.removed && oldEvents.has(eventId(entry)),
  );
  const key = (source: Source) =>
    [source.accountId, sourceKey(source)].join(":");
  const right = groupBy(old, key),
    left = groupBy(sources, key);
  const anchors: RecordMap<Anchor> = {};
  const used = new Set<string>();
  const add = (next: Source, previous: Source) => {
    const old = oldEvents.get(eventId(previous))!;
    if (
      old.valuation &&
      next.kind === "investment" &&
      next.unitPrice &&
      decimalIdentity(next.unitPrice) !== decimalIdentity(old.valuation.close)
    )
      return;
    anchors[eventId(next)] = {
      signature: signature(next),
      kind: old.kind,
      status: old.status,
      date: old.date,
      amountCents: old.amountCents,
      category: old.category,
      reason: old.reason,
      ...(old.valuation ? { valuation: old.valuation } : {}),
      ...(old.transferGroup
        ? { transferGroup: digest(old.transferGroup) }
        : {}),
    };
    used.add(eventId(previous));
  };
  for (const [group, candidates] of left) {
    const existing = right.get(group) ?? [];
    const byDay = groupBy(existing, (entry) => entry.date);
    for (const [date, rows] of groupBy(candidates, (entry) => entry.date)) {
      const matches = byDay.get(date) ?? [];
      const equivalent =
        new Set(
          matches.map((entry) => {
            const event = oldEvents.get(eventId(entry))!;
            return [event.kind, event.status, event.amountCents].join(":");
          }),
        ).size <= 1;
      if (matches.length === rows.length && equivalent)
        rows.forEach((row, index) => add(row, matches[index]));
    }
    const remaining = candidates.filter((entry) => !anchors[eventId(entry)]);
    const available = existing.filter((entry) => !used.has(eventId(entry)));
    const comparable =
      remaining.length === available.length &&
      remaining.length > 1 &&
      !available.some((entry) => oldEvents.get(eventId(entry))?.valuation) &&
      new Set(
        available.map((entry) => {
          const event = oldEvents.get(eventId(entry))!;
          return [
            event.kind,
            event.status,
            event.amountCents,
            event.category,
          ].join(":");
        }),
      ).size === 1;
    if (comparable) {
      const byDate = (a: Source, b: Source) =>
        a.date.localeCompare(b.date) || a.id.localeCompare(b.id);
      remaining.sort(byDate);
      available.sort(byDate);
      if (
        remaining.every(
          (entry, index) => daysApart(entry.date, available[index].date) <= 3,
        )
      ) {
        remaining.forEach((entry, index) => add(entry, available[index]));
        continue;
      }
    }
    for (const entry of remaining) {
      const matches = available.filter(
        (candidate) => daysApart(entry.date, candidate.date) <= 3,
      );
      if (
        matches.length === 1 &&
        remaining.filter(
          (candidate) => daysApart(candidate.date, matches[0].date) <= 3,
        ).length === 1
      )
        add(entry, matches[0]);
    }
  }
  return anchors;
}

const bankCategories = [
  "TRANSFER_IN",
  "TRANSFER_OUT",
  "LOAN_PAYMENTS",
  "INCOME",
  "BANK_FEES",
  "ENTERTAINMENT",
  "FOOD_AND_DRINK",
  "GENERAL_MERCHANDISE",
  "HOME_IMPROVEMENT",
  "MEDICAL",
  "PERSONAL_CARE",
  "GENERAL_SERVICES",
  "GOVERNMENT_AND_NON_PROFIT",
  "TRANSPORTATION",
  "TRAVEL",
  "RENT_AND_UTILITIES",
];

async function providerSource(
  id: string,
  entry: Extract<
    ExportRecord,
    { kind: "checking_transaction" | "brokerage_transaction" }
  >,
  account: Account,
): Promise<Source> {
  if (entry.kind === "checking_transaction") {
    const primary = bankCategories.find(
      (category) =>
        entry.category === category ||
        entry.category?.startsWith(category + "_"),
    );
    const { record } = await normalizeBank({
      transaction_id: id,
      account_id: account.id,
      date: entry.date,
      name: entry.description ?? "Checking transaction",
      iso_currency_code: entry.amount === null ? null : entry.currency,
      amount: entry.amount ?? "0",
      pending: entry.status === "pending",
      pending_transaction_id: entry.pendingReference,
      personal_finance_category: { primary, detailed: entry.category },
    });
    return { ...record, removed: entry.status === "removed" };
  }
  const { record } = await normalizeInvestment(
    {
      investment_transaction_id: id,
      account_id: account.id,
      date: entry.date,
      name: entry.description ?? "Investment activity",
      iso_currency_code: entry.amount === null ? null : entry.currency,
      amount: entry.amount ?? "0",
      quantity: entry.quantity,
      price: entry.providerReportedUnitPrice,
      type: entry.activity ?? "unknown",
      subtype: entry.subtype,
      security_id: entry.security.security_id,
    },
    [entry.security],
  );
  return {
    ...record,
    direction: entry.direction ?? "unknown",
    removed: entry.status === "missing-from-window",
  };
}

function ledgerSources(
  id: string,
  entry: Extract<ExportRecord, { kind: "ledger_transaction" }>,
  accounts: Record<Role, Account>,
  starts: Partial<Record<Role, string>>,
): Source[] {
  const description =
    entry.description || entry.payee || "Historical ledger posting";
  const base = {
    id,
    date: entry.date,
    description,
    currency: "USD",
    revision: digest(JSON.stringify(entry)),
  };
  const out: Source[] = [];
  for (const role of ["checking", "brokerage"] as const) {
    if (starts[role] && entry.date >= starts[role]!) continue;
    const postings = entry.postings
      .filter((post) => post.account === role && post.units)
      .map((post) => post.units!);
    if (!postings.length) continue;
    const cash = postings
      .filter((post) => post.currency === "USD")
      .reduce((total, post) => total + cents(post.quantity), 0);
    const common = {
      ...base,
      id: id + ":" + role,
      accountId: accounts[role].id,
    };
    if (role === "checking") {
      out.push({
        ...common,
        kind: "bank",
        amountCents: cash,
        pending: false,
        currency: postings.every((post) => post.currency === "USD")
          ? "USD"
          : "UNKNOWN",
      });
      continue;
    }
    const securities = postings.filter((post) => post.currency !== "USD");
    const security = securities.length === 1 ? securities[0] : undefined;
    const transfer =
      /transfer|journal|withdraw|deposit|moneylink|overdraft/i.test(
        description,
      );
    out.push({
      ...common,
      kind: "investment",
      activity: transfer
        ? "transfer"
        : cash !== 0 &&
            securities.length > 0 &&
            entry.postings.every((posting) => posting.account === role) &&
            entry.counterpartKinds.every((kind) => kind === "Expenses")
          ? cash < 0
            ? "buy"
            : "sell"
          : "statement",
      cashAmountCents: cash,
      direction: "unknown",
      origin: "unknown",
      ...(security
        ? {
            ticker: security.currency,
            securityId: security.currency,
            quantity: security.quantity,
          }
        : {}),
      ...(entry.sourceUnitPrice?.currency === "USD"
        ? { unitPrice: entry.sourceUnitPrice.quantity }
        : {}),
    });
  }
  return out;
}

export async function projectPta(
  input: unknown,
  seed: PtaSeed,
  publishedAt: string,
): Promise<Row[]> {
  const { records, coverage } = exportSchema.parse(input);
  const entries = Object.entries(records);
  if (entries.length > safetyLimit || !Number.isFinite(Date.parse(publishedAt)))
    throw new Error("Invalid PTA publication");
  const checking = seed.accounts.find((a) => a.role === "joint_checking");
  const brokerage = seed.accounts.find((a) => a.role === "joint_brokerage");
  if (!checking || !brokerage || seed.accounts.length !== 2)
    throw new Error("Expected exactly two PTA accounts");
  const accounts = { checking, brokerage };
  const provider = entries.flatMap(([id, row]) =>
    row.kind === "checking_transaction" || row.kind === "brokerage_transaction"
      ? [{ id, row }]
      : [],
  );
  const starts: Partial<Record<Role, string>> = {};
  for (const { row } of provider) {
    if (!starts[row.account] || row.date < starts[row.account]!)
      starts[row.account] = row.date;
  }
  const queried = coverage.brokerage.activity.queriedWindow;
  if (queried && (!starts.brokerage || queried.start_date < starts.brokerage))
    starts.brokerage = queried.start_date;
  for (const id of Object.keys(records))
    if (
      !/^[a-z_]+:[a-f0-9]{64}$|^balance:(checking|brokerage):\d{4}-\d{2}-\d{2}$/.test(
        id,
      )
    )
      throw new Error("Invalid PTA record ID");
  const sources = await Promise.all(
    provider.map(({ id, row }) =>
      providerSource(id, row, accounts[row.account]),
    ),
  );
  for (const [id, row] of entries)
    if (row.kind === "ledger_transaction")
      sources.push(...ledgerSources(id, row, accounts, starts));
  const anchors = seed.anchors ?? buildAnchors(sources, seed);
  const stable = new Map<string, Anchor>();
  for (const source of sources) {
    const anchor = anchors[eventId(source)];
    if (
      anchor &&
      anchor.signature === signature(source) &&
      !source.removed &&
      !(source.kind === "bank" && source.pending)
    ) {
      stable.set(eventId(source), anchor);
      source.date = anchor.date;
      if (anchor.kind === "internal_transfer") {
        source.counterpartAccountId =
          source.accountId === checking.id ? brokerage.id : checking.id;
        source.transferReference = anchor.transferGroup;
      }
    }
  }
  const events = reclassify(sources, seed.accounts, [], {});
  for (const event of events) {
    const a = stable.get(event.id);
    if (a)
      Object.assign(
        event,
        a.kind === "internal_transfer"
          ? {
              kind: a.kind,
              status: a.status,
              amountCents: a.amountCents,
              category: a.category,
              reason: a.reason,
              transferGroup: a.transferGroup,
            }
          : {
              kind: a.kind,
              status: a.status,
              amountCents: a.amountCents,
              category: a.category,
              reason: a.reason,
              ...(a.valuation ? { valuation: a.valuation } : {}),
            },
      );
  }
  const balances = new Map<
    string,
    { capturedAt: string; accounts: AccountBalance[] }
  >();
  for (const [, row] of entries) {
    if (row.kind !== "balance") continue;
    const currentCents = row.current !== null ? cents(row.current) : null;
    const margin = row.marginLoan !== null ? cents(row.marginLoan) : null;
    if (margin !== null && margin < 0) throw new Error("Invalid PTA borrowing");
    const bucket = balances.get(row.date) ?? {
      capturedAt: row.observedAt,
      accounts: [],
    };
    bucket.capturedAt = [bucket.capturedAt, row.observedAt].sort().at(-1)!;
    bucket.accounts.push({
      accountId: accounts[row.account].id,
      currentCents,
      currency: row.currency,
      institutionUpdatedAt: row.institutionAsOf,
      marginLoanCents:
        row.account === "checking"
          ? 0
          : row.borrowingIncludedInCurrent === false || margin === 0
            ? margin
            : null,
      ...(row.borrowingIncludedInCurrent
        ? { netValueCents: currentCents }
        : {}),
    });
    balances.set(row.date, bucket);
  }
  const snapshots: BalanceSnapshot[] = [...seed.balances];
  for (const [asOfDate, value] of balances) {
    if (new Set(value.accounts.map((a) => a.accountId)).size !== 2) continue;
    const alreadyNet = value.accounts.some(
      (a) => a.netValueCents !== undefined,
    );
    if (alreadyNet) {
      const checking = value.accounts.find(
        (a) => a.accountId === accounts.checking.id,
      )!;
      checking.netValueCents = checking.currentCents;
    }
    snapshots.push({ ...value, asOfDate, provider: "PTA nightly export" });
  }
  const rows: Row[] = [];
  function add(section: string, key: string, input: unknown) {
    const value = JSON.stringify(input);
    rows.push({ section, key, value, digest: digest(value) });
  }
  seed.accounts.forEach((account) => add("account", account.role, account));
  seed.history.forEach((item) =>
    add("history", [item.accountId, item.date, item.method].join(":"), item),
  );
  snapshots.forEach((item) => add("balance", item.capturedAt, item));
  sources.forEach((item) => add("source", eventId(item), item));
  events.forEach((item) => add("event", item.id, item));
  add("evidence", "anchors", anchors);
  const health = coverage.brokerage.valuation;
  add("balance_health", "current", {
    lastAttempt: health.lastAttemptAt ?? health.lastSuccessAt,
    lastSuccess:
      snapshots.filter((item) => item.provider === "PTA nightly export").at(-1)
        ?.capturedAt ?? null,
    error: health.error ?? null,
  });
  for (const product of ["checking", "investments"] as const) {
    const previous = seed.coverage.find((row) => row.product === product);
    const r =
      product === "checking" ? coverage.checking : coverage.brokerage.activity;
    const dates = events
      .filter(
        (event) =>
          event.accountId ===
            accounts[product === "checking" ? "checking" : "brokerage"].id &&
          (event.status === "confirmed" || event.status === "needs_review"),
      )
      .map((event) => event.date)
      .sort();
    const start = previous?.history?.start ?? dates[0] ?? null;
    const end =
      product === "investments"
        ? queried?.end_date
        : r.lastSuccessAt && pacificToday(new Date(r.lastSuccessAt));
    const item: Coverage = {
      product,
      lastSuccess: r.lastSuccessAt,
      lastAttempt: r.lastAttemptAt ?? r.lastSuccessAt,
      mostRecentDate: dates.at(-1) ?? null,
      startDate: start,
      completeThrough: r.completeThrough,
      error: r.error ?? null,
      limitation:
        "PTA nightly export. The loaded window does not establish complete transaction history.",
      ...(start && end && start <= end
        ? { history: { start, end, source: "PTA", retrievedAt: publishedAt } }
        : {}),
    };
    add("coverage", product, item);
  }
  return rows;
}
