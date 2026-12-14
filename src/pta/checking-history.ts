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
  const ordered = [...anchors].sort((a, b) => a.date.localeCompare(b.date));
  const filled: CashDay[] = [];
  for (let i = 0; i < ordered.length - 1; ) {
    const start = ordered[i];
    if (!firstPostingDate || start.date < firstPostingDate) {
      i++;
      continue;
    }
    let matchedEnd = -1;
    let matchedDaily: CashDay[] = [];
    for (let j = i + 1; j < ordered.length; j++) {
      const end = ordered[j];
      const gap = daysApart(start.date, end.date);
      if (gap > 31) break;
      if (gap < 1) continue;
      // Only bridge past a disagreeing intermediate anchor if that day had
      // posted activity, which can explain an intraday balance capture.
      if (j > i + 1 && !changes.has(ordered[j - 1].date)) break;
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
      if (complete && cash === end.cents) {
        matchedEnd = j;
        matchedDaily = daily;
        break;
      }
    }
    if (matchedEnd !== -1) {
      if (daysApart(start.date, ordered[matchedEnd].date) >= 2)
        filled.push(...matchedDaily);
      i = matchedEnd;
    } else {
      i++;
    }
  }
  return filled;
}
