import type {
  Account,
  Coverage,
  FinancialEvent,
  Source,
} from "../accounting/types";
import {
  emptyBalanceHealth,
  type BalanceHealth,
  type BalanceSnapshot,
} from "../accounting/balances";
import type { HistoricalValue } from "../accounting/history";

type Saved = { section: string; value_json: string };
export class PtaLedger {
  constructor(private readonly db: D1Database) {}

  async reportData() {
    // Read publication metadata and its rows together while an import may commit.
    const { results } = await this.db
      .prepare(
        `SELECT section,value_json FROM pta_projection
       WHERE section IN ('account','event','coverage','balance','balance_health','history')
       UNION ALL SELECT 'publication',json_quote(published_at) FROM pta_publication WHERE id=1`,
      )
      .all<Saved>();
    const grouped = new Map<string, unknown[]>();
    for (const row of results) {
      const found = grouped.get(row.section) ?? [];
      found.push(JSON.parse(row.value_json));
      grouped.set(row.section, found);
    }
    const read = <T>(section: string) => (grouped.get(section) ?? []) as T[];
    return {
      accounts: read<Account>("account"),
      events: read<FinancialEvent>("event"),
      coverage: read<Coverage>("coverage"),
      snapshots: read<BalanceSnapshot>("balance"),
      balanceHealth:
        read<BalanceHealth>("balance_health")[0] ?? emptyBalanceHealth(),
      historical: read<HistoricalValue>("history"),
      publishedAt: read<string>("publication")[0] || null,
    };
  }

  async record(id: string) {
    const { results } = await this.db
      .prepare(
        "SELECT section,value_json FROM pta_projection WHERE section IN ('source','event') AND key=?",
      )
      .bind(id)
      .all<Saved>();
    const source = results.find((row) => row.section === "source");
    if (!source) return null;
    const event = results.find((row) => row.section === "event");
    return {
      source: JSON.parse(source.value_json) as Source,
      event: event
        ? (JSON.parse(event.value_json) as FinancialEvent)
        : undefined,
      history: [],
    };
  }
}
