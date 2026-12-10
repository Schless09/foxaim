import { MIN_SAMPLE, PLAY_LABEL, type Insights, type PlayStat } from "@/lib/intel/insights";

const pct = (n: number, d: number) => `${Math.round((100 * n) / Math.max(1, d))}%`;

/** Reply rates per play, overall and per segment: what the AI learns from. */
export function PlayResults({ insights: i }: { insights: Insights }) {
  const rows: PlayStat[] = [...i.overall, ...i.bySegment];
  return (
    <div className="rounded-xl border bg-card">
      <div className="border-b px-4 py-2.5 text-sm">
        <span className="font-medium">What&apos;s working</span>
        <span className="ml-2 text-xs text-muted-foreground">
          Last 180 days · replies within 30 days of the send · RecruiterBrain sees these when it picks a play
        </span>
      </div>
      {rows.length === 0 ? (
        <p className="px-4 py-3 text-xs text-muted-foreground">
          {i.totalSent === 0 ? "No AI plays sent yet." : `${i.totalSent} sent so far. Results show once a play has ${MIN_SAMPLE} or more sends.`}
        </p>
      ) : (
        <table className="w-full text-xs">
          <thead className="text-muted-foreground">
            <tr className="border-b">
              <th className="px-4 py-1.5 text-left font-normal">Play</th>
              <th className="px-2 py-1.5 text-left font-normal">People</th>
              <th className="px-2 py-1.5 text-right font-normal">Sent</th>
              <th className="px-2 py-1.5 text-right font-normal">Replied</th>
              <th className="px-4 py-1.5 text-right font-normal">Positive</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={`${s.play}|${s.group}`} className="border-b last:border-0">
                <td className="px-4 py-1.5 font-medium">{PLAY_LABEL[s.play]}</td>
                <td className="px-2 py-1.5">{s.group === "everyone" ? "Everyone" : s.group}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{s.sent}</td>
                <td className="px-2 py-1.5 text-right tabular-nums">{pct(s.replied, s.sent)}</td>
                <td className="px-4 py-1.5 text-right tabular-nums">{pct(s.positive, s.sent)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
