import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/api/app";
import {
  balanceReport,
  emptyBalanceHealth,
  type BalanceSnapshot,
} from "../src/accounting/balances";
import type { HistoricalValue } from "../src/accounting/history";
import { replayCheckingHistory } from "../src/pta/checking-history";
import { projectPta, type PtaSeed } from "../src/pta/project";
import { runSync } from "../src/worker";
import type { Dashboard, Detail } from "../src/ui/api";
import { sqliteD1 } from "./sqlite-d1";

const when = "2026-11-29T20:00:00Z";
const date = "2026-11-29";
const recent = { lastSuccessAt: when, completeThrough: null };
const snapshot = {
  schemaVersion: 1,
  coverage: {
    checking: recent,
    brokerage: { activity: recent, valuation: recent },
  },
  records: {
    ["checking:" + "a".repeat(64)]: {
      kind: "checking_transaction",
      account: "checking",
      status: "posted",
      amount: "15.50",
      currency: "USD",
      description: "Card payment",
      date,
      category: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT",
      pendingReference: null,
    },
    ["ledger:" + "b".repeat(64)]: {
      kind: "ledger_transaction",
      date,
      description: "Card payment",
      payee: null,
      sourceUnitPrice: null,
      counterpartKinds: ["Liabilities"],
      postings: [
        { account: "checking", units: { quantity: "-15.50", currency: "USD" } },
      ],
    },
    "balance:checking:2026-11-29": {
      kind: "balance",
      account: "checking",
      date,
      observedAt: when,
      institutionAsOf: null,
      current: "500.00",
      currency: "USD",
      marginLoan: null,
      borrowingIncludedInCurrent: null,
    },
    "balance:brokerage:2026-11-29": {
      kind: "balance",
      account: "brokerage",
      date,
      observedAt: when,
      institutionAsOf: null,
      current: "250.00",
      currency: "USD",
      marginLoan: "5.00",
      borrowingIncludedInCurrent: null,
    },
  },
};
const seed: PtaSeed = {
  accounts: [
    { id: "checking", role: "joint_checking", label: "Checking", mask: "0001" },
    {
      id: "brokerage",
      role: "joint_brokerage",
      label: "Brokerage",
      mask: "0002",
    },
  ],
  balances: [],
  coverage: [],
  history: [],
};
const ASSETS = {
  fetch: async () => new Response("illustrative"),
} as unknown as Fetcher;

describe("PTA-backed reports", () => {
  it("counts a posted card payment once and withholds unverified net worth", async () => {
    const { db, sqlite } = sqliteD1();
    sqlite.exec(
      readFileSync(
        new URL("../migrations/0005_pta_projection.sql", import.meta.url),
        "utf8",
      ),
    );
    const app = createApp({
      authenticate: async () => ({
        id: "viewer",
        email: "viewer@example.test",
        admin: false,
      }),
    });
    const env = { ASSETS, DB: db, BEANBAG_DATA_SOURCE: "pta" as const };
    expect(
      (await app.request("https://example.test/api/report", {}, env)).status,
    ).toBe(503);
    const rows = await projectPta(snapshot, seed, when);
    const insert = sqlite.prepare(
      "INSERT INTO pta_projection VALUES (?,?,?,?)",
    );
    for (const row of rows)
      insert.run(row.section, row.key, row.value, row.digest);
    sqlite
      .prepare(
        "UPDATE pta_publication SET revision=?, published_at=? WHERE id=1",
      )
      .run("synthetic", when);
    const response = await app.request(
      "https://example.test/api/report?start=2026-11-28&end=2026-11-29",
      {},
      env,
    );
    expect(response.status).toBe(200);
    const view = (await response.json()) as Dashboard;
    expect(view.dataSource).toBe("pta");
    expect(view.totals.cashSpending).toBe(1550);
    expect(view.records).toHaveLength(1);
    expect(view.balances.latest?.netWorthCents).toBeNull();
    const detail = await app.request(
      "https://example.test/api/events/" + view.records[0].id,
      {},
      env,
    );
    expect(detail.status).toBe(200);
    expect(((await detail.json()) as Detail).event.category).toBe(
      "Credit-card payments",
    );
    const webhook = await app.request(
      "https://example.test/webhooks/plaid",
      { method: "POST" },
      env,
    );
    expect(webhook.status).toBe(410);
  });

  it("replays posted checking cash and pairs it with independently valued brokerage history", async () => {
    const opening = "2026-11-25";
    const closed = "2026-11-26";
    const traded = "2026-11-27";
    const cashOnly = "2026-11-28";
    const observation = snapshot.records["balance:checking:2026-11-29"];
    const posted = snapshot.records["checking:" + "a".repeat(64)];
    const brokerage = snapshot.records["balance:brokerage:2026-11-29"];
    const input = {
      ...snapshot,
      coverage: {
        ...snapshot.coverage,
        checking: { ...recent, providerStatus: "HISTORICAL_UPDATE_COMPLETE" },
      },
      records: {
        ...snapshot.records,
        [`balance:checking:${opening}`]: {
          ...observation,
          date: opening,
          current: "530.50",
        },
        [`balance:brokerage:${closed}`]: {
          ...brokerage,
          date: closed,
          current: "248.00",
          marginLoan: "0",
        },
        [`balance:brokerage:${traded}`]: {
          ...brokerage,
          date: traded,
          current: "260.00",
          marginLoan: "0",
        },
        ["checking:" + "c".repeat(64)]: { ...posted, date: opening },
        ["checking:" + "d".repeat(64)]: {
          ...posted,
          date: traded,
          amount: "15.00",
        },
        ["checking:" + "e".repeat(64)]: {
          ...posted,
          date: closed,
          status: "pending",
        },
        ["checking:" + "f".repeat(64)]: {
          ...posted,
          date: cashOnly,
          status: "removed",
        },
      },
    };
    const archived: BalanceSnapshot = {
      provider: "Archived observation",
      capturedAt: "2026-11-27T14:00:00Z",
      asOfDate: traded,
      accounts: [
        {
          accountId: "checking",
          currentCents: 53050,
          currency: "USD",
          institutionUpdatedAt: null,
          marginLoanCents: 0,
        },
        {
          accountId: "brokerage",
          currentCents: 26000,
          currency: "USD",
          institutionUpdatedAt: null,
          marginLoanCents: 0,
        },
      ],
    };
    const report = async (
      records = input.records,
      previous = { ...seed, balances: [archived] },
    ) => {
      const rows = await projectPta({ ...input, records }, previous, when);
      const read = <T>(section: string): T[] =>
        rows
          .filter((row) => row.section === section)
          .map((row) => JSON.parse(row.value));
      const historical = read<HistoricalValue>("history");
      return {
        historical,
        points: balanceReport(
          read<BalanceSnapshot>("balance"),
          seed.accounts,
          emptyBalanceHealth(),
          { start: opening, end: date },
          new Date(when),
          historical,
        ).history,
      };
    };
    const { historical, points } = await report();
    expect(points.map((p) => [p.date, p.netWorthCents])).toEqual([
      [opening, null],
      [closed, 77850],
      [traded, 77550],
      [cashOnly, null],
      [date, null],
    ]);
    expect(points[1].historyMethods).toEqual([
      "cash_replay",
      "pta_observation",
    ]);
    expect(points[2].historyMethods).toEqual(["cash_replay"]);
    expect(points[1].accounts[0].currentCents).toBe(
      points[0].accounts[0].currentCents,
    );
    expect(points[3].accounts[0].currentCents).toBe(
      points[2].accounts[0].currentCents,
    );
    const corrected = await report(
      {
        ...input.records,
        "balance:checking:2026-11-29": { ...observation, current: "499.99" },
      },
      { ...seed, history: historical },
    );
    expect(
      corrected.historical.some((row) => row.method === "cash_replay"),
    ).toBe(false);
  });

  it("bridges an intraday checking anchor on a posting day without bridging unexplained mismatches", () => {
    const anchors = [
      { date: "2026-10-01", cents: 10000 },
      // Intraday capture before a later same-day posting settled.
      { date: "2026-10-02", cents: 12000 },
      { date: "2026-10-04", cents: 12100 },
    ];
    const posted = [
      { date: "2026-10-01", outflowCents: 0 },
      { date: "2026-10-02", outflowCents: -2500 },
      { date: "2026-10-03", outflowCents: 400 },
    ];
    expect(replayCheckingHistory(anchors, posted)).toEqual([
      { date: "2026-10-02", cents: 12500 },
      { date: "2026-10-03", cents: 12100 },
    ]);
    // A disagreeing anchor on a day with no posted activity must not be bridged.
    expect(
      replayCheckingHistory(
        [
          { date: "2026-10-01", cents: 10000 },
          { date: "2026-10-02", cents: 9999 },
          { date: "2026-10-04", cents: 9600 },
        ],
        [
          { date: "2026-10-01", outflowCents: 0 },
          { date: "2026-10-03", outflowCents: 400 },
        ],
      ),
    ).toEqual([]);
  });

  it("retires the Plaid scheduled path before touching the legacy database", async () => {
    const DB = {
      prepare: () => {
        throw new Error("legacy database accessed");
      },
    } as unknown as D1Database;
    await expect(
      runSync(
        {
          ASSETS,
          DB,
          BEANBAG_DATA_SOURCE: "pta",
          TOKEN_ENCRYPTION_KEY: "synthetic",
        },
        true,
      ),
    ).resolves.toBeUndefined();
  });
});
