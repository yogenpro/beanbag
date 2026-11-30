import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/api/app";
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
