import { pacificToday, type Period } from "./dates";
import { sumCents } from "./money";
import type { Account, Coverage, FinancialEvent } from "./types";
import { hasEstimatedBalance, type HistoricalValue } from "./history";
import { accountValueChange } from "./value-change";

// Balance observations are independent of receipt valuations and financial events.
export type AccountBalance = {
  accountId: string;
  currentCents: number | null;
  marginLoanCents: number | null;
  currency: string | null;
  institutionUpdatedAt: string | null;
  // Institution history may supply an already-net account value without a loan breakdown.
  netValueCents?: number | null;
};
export type BalanceSnapshot = {
  capturedAt: string;
  provider: string;
  accounts: AccountBalance[];
  asOfDate?: string;
  historyMethods?: HistoricalValue["method"][];
  // Legacy evidence stays in stored observations; it never overrides balances.
  borrowingConfirmation?: {
    accountId: string;
    confirmedAt: string;
    actor: string;
    amountCents: 0;
  };
};
export type BalanceHealth = {
  lastAttempt: string | null;
  lastSuccess: string | null;
  error: string | null;
};
export const emptyBalanceHealth = (): BalanceHealth => ({
  lastAttempt: null,
  lastSuccess: null,
  error: null,
});
export type BalancePoint = BalanceSnapshot & {
  date: string;
  assetsCents: number | null;
  marginLoanCents: number | null;
  netWorthCents: number | null;
};

export function balancePoint(
  snapshot: BalanceSnapshot,
  accounts: Account[],
): BalancePoint {
  const checking = accounts.find((a) => a.role === "joint_checking");
  const brokerage = accounts.find((a) => a.role === "joint_brokerage");
  const balances = accounts.map((a) =>
    snapshot.accounts.find((b) => b.accountId === a.id),
  );
  const complete =
    accounts.length === 2 &&
    checking &&
    brokerage &&
    snapshot.accounts.length === 2 &&
    balances.every((b) => b?.currency === "USD" && b.currentCents !== null);
  const assetsCents = complete
    ? sumCents(balances.map((b) => b!.currentCents!))
    : null;
  const marginLoanCents =
    snapshot.accounts.find((b) => b.accountId === brokerage?.id)
      ?.marginLoanCents ?? null;
  return {
    ...snapshot,
    date: snapshot.asOfDate ?? pacificToday(new Date(snapshot.capturedAt)),
    assetsCents,
    marginLoanCents,
    netWorthCents:
      accounts.length === 2 &&
      checking &&
      brokerage &&
      snapshot.accounts.length === 2 &&
      balances.every(
        (b) =>
          b?.currency === "USD" &&
          b.netValueCents !== undefined &&
          b.netValueCents !== null,
      )
        ? sumCents(balances.map((b) => b!.netValueCents!))
        : assetsCents !== null && marginLoanCents !== null
          ? sumCents([assetsCents, -marginLoanCents])
          : null,
  };
}

export function balanceReport(
  snapshots: BalanceSnapshot[],
  accounts: Account[],
  health: BalanceHealth,
  period: Period,
  now = new Date(),
  historical: HistoricalValue[] = [],
  flows?: { events: FinancialEvent[]; coverage: Coverage[] },
) {
  // A changed account selection must never splice two different boundaries together.
  const ids = accounts
    .map((a) => a.id)
    .sort()
    .join("\n");
  const points = snapshots
    .filter(
      (s) =>
        s.accounts
          .map((a) => a.accountId)
          .sort()
          .join("\n") === ids,
    )
    .sort((a, b) => a.capturedAt.localeCompare(b.capturedAt))
    .map((s) => balancePoint(s, accounts));
  const daily = new Map<string, BalancePoint>();
  const imports = new Map<string, Map<string, HistoricalValue>>();
  const priority = {
    institution_export: 5,
    pta_observation: 4,
    plaid_assets: 3,
    reconstructed: 2,
    cash_replay: 1,
  };
  for (const value of historical.filter((v) =>
    accounts.some((a) => a.id === v.accountId),
  )) {
    const day = imports.get(value.date) ?? new Map<string, HistoricalValue>();
    const previous = day.get(value.accountId);
    if (
      !previous ||
      priority[value.method] > priority[previous.method] ||
      (previous.method === value.method &&
        value.calculatedAt > previous.calculatedAt)
    )
      day.set(value.accountId, value);
    imports.set(value.date, day);
  }
  const importedPoints: BalancePoint[] = [];
  for (const [date, values] of imports) {
    if (accounts.length !== 2) continue;
    const rows = accounts.flatMap((a) => values.get(a.id) ?? []);
    if (
      rows.length !== 2 &&
      !rows.some(
        (row) =>
          row.method === "cash_replay" || row.method === "pta_observation",
      )
    )
      continue;
    const point = balancePoint(
      {
        capturedAt: rows
          .map((v) => v.calculatedAt)
          .sort()
          .at(-1)!,
        asOfDate: date,
        provider: [...new Set(rows.map((v) => v.source))].join(" + "),
        historyMethods: [...new Set(rows.map((v) => v.method))],
        accounts: rows.map((v) => ({
          accountId: v.accountId,
          currentCents: v.assetsCents,
          marginLoanCents: v.borrowingCents,
          netValueCents: v.netValueCents,
          currency: "USD",
          institutionUpdatedAt: null,
        })),
      },
      accounts,
    );
    importedPoints.push(point);
  }
  const combined = [...importedPoints, ...points].sort(
    (a, b) =>
      a.date.localeCompare(b.date) || a.capturedAt.localeCompare(b.capturedAt),
  );
  for (const point of combined) {
    const previous = daily.get(point.date);
    if (previous && point.accounts.length < previous.accounts.length) continue;
    if (
      previous &&
      hasEstimatedBalance(point.historyMethods) &&
      !hasEstimatedBalance(previous.historyMethods) &&
      previous.netWorthCents !== null
    )
      continue;
    if (
      previous &&
      previous.netWorthCents !== null &&
      point.netWorthCents === null &&
      hasEstimatedBalance(previous.historyMethods)
    )
      continue;
    daily.set(point.date, point);
  }
  const allDays = [...daily.values()].sort((a, b) =>
    a.date.localeCompare(b.date),
  );
  const latest =
    allDays
      .filter((point) => point.accounts.length === accounts.length)
      .at(-1) ??
    allDays.at(-1) ??
    null;
  const checking = accounts.find((a) => a.role === "joint_checking");
  const dailyCloses = allDays.map((point) => {
    const cash = checking && imports.get(point.date)?.get(checking.id);
    // Archived snapshots retain their original observation. The historical chart
    // uses a reconciled closing cash value when that observation was intraday.
    if (cash?.method !== "cash_replay" || point.historyMethods) return point;
    return balancePoint(
      {
        ...point,
        asOfDate: point.date,
        historyMethods: [cash.method],
        provider: [point.provider, cash.source].join(" + "),
        accounts: point.accounts.map((a) =>
          a.accountId === cash.accountId
            ? {
                ...a,
                currentCents: cash.assetsCents,
                netValueCents: cash.netValueCents,
              }
            : a,
        ),
      },
      accounts,
    );
  });
  return {
    latest,
    history: dailyCloses.filter(
      (p) => p.date >= period.start && p.date <= period.end,
    ),
    change: flows
      ? accountValueChange(
          dailyCloses,
          flows.events,
          accounts,
          flows.coverage,
          period,
        )
      : null,
    health,
    stale:
      !!latest &&
      (now.getTime() - Date.parse(latest.capturedAt) > 36 * 60 * 60_000 ||
        (!!latest.asOfDate &&
          Date.parse(pacificToday(now)) - Date.parse(latest.asOfDate) >
            2 * 86400000) ||
        latest.accounts.some(
          (a) =>
            a.institutionUpdatedAt &&
            now.getTime() - Date.parse(a.institutionUpdatedAt) >
              36 * 60 * 60_000,
        )),
  };
}
export type BalanceReport = ReturnType<typeof balanceReport>;
