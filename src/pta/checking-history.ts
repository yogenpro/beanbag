import { daysApart } from "../accounting/dates";
import { sumCents } from "../accounting/money";

type CashDay = { date: string; cents: number };

// A reported balance can be collected mid-day. Require both ends to reconcile
// before using the provider's posting dates to fill intervening days.
export function replayCheckingHistory(
  anchors: CashDay[],
  posted: { date: string; outflowCents: number | null }[],
): CashDay[] {
  const changes = new Map<string, number | null>();
  let firstPostingDate: string | undefined;
  for (const { date, outflowCents } of posted) {
    if (firstPostingDate === undefined || date < firstPostingDate)
      firstPostingDate = date;
    const previous = changes.get(date);
    changes.set(
      date,
      previous === null || outflowCents === null
        ? null
        : sumCents([previous ?? 0, -outflowCents]),
    );
  }
  const ordered = anchors.sort((a, b) => a.date.localeCompare(b.date));
  const filled: CashDay[] = [];
  for (let i = 1; i < ordered.length; i++) {
    const start = ordered[i - 1],
      end = ordered[i];
    const gap = daysApart(start.date, end.date);
    if (
      !firstPostingDate ||
      start.date < firstPostingDate ||
      gap < 2 ||
      gap > 31
    )
      continue;
    const daily: CashDay[] = [];
    let cash = start.cents;
    let complete = true;
    for (let offset = 1; offset <= gap; offset++) {
      const date = new Date(Date.parse(start.date) + offset * 86_400_000)
        .toISOString()
        .slice(0, 10);
      const change = changes.get(date);
      if (change === null) {
        complete = false;
        break;
      }
      cash = sumCents([cash, change ?? 0]);
      if (date !== end.date) daily.push({ date, cents: cash });
    }
    if (complete && cash === end.cents) filled.push(...daily);
  }
  return filled;
}
