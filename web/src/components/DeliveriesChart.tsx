import { useState } from 'react';
import type { Stats } from '../api/types';
import { count, formatClock } from '../format';
import { Button, tableClass, tdClass, thClass } from './ui';

type Minute = Stats['per_minute'][number];

/**
 * Finished delivery attempts per minute, last 60 minutes: one stacked column per minute, succeeded
 * at the baseline and failed on top. Plain SVG (no chart library). Colours: blue vs red, validated
 * for colour-blind separation (green vs red failed for deuteranopia). A legend with totals, a hover /
 * keyboard tooltip and a table view carry the values, so colour is never the only channel.
 */

const W = 720;
const H = 220;
const M = { top: 12, right: 8, bottom: 24, left: 36 };
const PLOT_W = W - M.left - M.right;
const PLOT_H = H - M.top - M.bottom;
const GAP = 2; // surface gap between adjacent columns and between stacked segments
const MAX_BAR = 24;

/** A clean axis maximum and ~4 ticks (1, 2, 5 x 10^k steps). */
function niceTicks(max: number): number[] {
  if (max <= 0) return [0, 1, 2, 3, 4];
  const rough = max / 4;
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].map((f) => f * magnitude).find((s) => s >= rough) ?? rough;
  const ticks: number[] = [];
  for (let v = 0; v <= max + step * 0.0001; v += step) ticks.push(v);
  if ((ticks.at(-1) ?? 0) < max) ticks.push((ticks.at(-1) ?? 0) + step);
  return ticks;
}

/** A rectangle with 4px rounded top corners and a square bottom (the data end is the top). */
function topRounded(x: number, y: number, w: number, h: number): string {
  const r = Math.min(4, w / 2, h);
  return `M${x},${y + h} V${y + r} Q${x},${y} ${x + r},${y} H${x + w - r} Q${x + w},${y} ${x + w},${y + r} V${y + h} Z`;
}

export function DeliveriesChart({ data }: { data: Minute[] }) {
  const [active, setActive] = useState<number | null>(null);
  const [showTable, setShowTable] = useState(false);

  const ticks = niceTicks(Math.max(0, ...data.map((m) => m.succeeded + m.failed)));
  const yMax = ticks.at(-1) ?? 1;
  const y = (v: number) => M.top + PLOT_H - (v / yMax) * PLOT_H;
  const band = PLOT_W / Math.max(1, data.length);
  const barW = Math.min(MAX_BAR, band - GAP);
  const totals = data.reduce(
    (t, m) => ({ succeeded: t.succeeded + m.succeeded, failed: t.failed + m.failed }),
    { succeeded: 0, failed: 0 },
  );
  const labelEvery = 15;
  const hovered = active === null ? null : data[active];

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <ul className="flex gap-4 text-xs text-slate-600" aria-label="Legend">
          <li className="flex items-center gap-1.5">
            <span className="inline-block size-2.5 rounded-sm bg-[var(--chart-succeeded)]" />
            Succeeded{' '}
            <span className="font-semibold text-slate-900">{count(totals.succeeded)}</span>
          </li>
          <li className="flex items-center gap-1.5">
            <span className="inline-block size-2.5 rounded-sm bg-[var(--chart-failed)]" />
            Failed <span className="font-semibold text-slate-900">{count(totals.failed)}</span>
          </li>
        </ul>
        <Button variant="ghost" onClick={() => setShowTable((v) => !v)}>
          {showTable ? 'Show chart' : 'Show table'}
        </Button>
      </div>

      {showTable ? (
        <MinuteTable data={data} />
      ) : (
        <div className="relative">
          <svg
            viewBox={`0 0 ${W} ${H}`}
            className="h-auto w-full outline-none focus-visible:ring-2 focus-visible:ring-slate-300"
            role="img"
            aria-label={`Delivery attempts per minute, last ${data.length} minutes: ${totals.succeeded} succeeded, ${totals.failed} failed. Use the arrow keys for each minute, or Show table.`}
            tabIndex={0}
            onFocus={() => setActive(data.length - 1)}
            onBlur={() => setActive(null)}
            onPointerLeave={() => setActive(null)}
            onKeyDown={(e) => {
              if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
              e.preventDefault();
              const step = e.key === 'ArrowLeft' ? -1 : 1;
              setActive((i) =>
                Math.min(data.length - 1, Math.max(0, (i ?? data.length - 1) + step)),
              );
            }}
          >
            {ticks.map((t) => (
              <g key={t}>
                <line
                  x1={M.left}
                  x2={W - M.right}
                  y1={y(t)}
                  y2={y(t)}
                  stroke={t === 0 ? 'var(--chart-axis)' : 'var(--chart-grid)'}
                  strokeWidth={1}
                />
                <text
                  x={M.left - 6}
                  y={y(t)}
                  textAnchor="end"
                  dominantBaseline="middle"
                  className="fill-slate-500 text-[10px] tabular-nums"
                >
                  {count(t)}
                </text>
              </g>
            ))}

            {data.map((m, i) => {
              const x = M.left + i * band + (band - barW) / 2;
              const okTop = y(m.succeeded);
              const okH = y(0) - okTop;
              const failTop = y(m.succeeded + m.failed);
              // The failed segment sits on top of the succeeded one, separated by the surface gap.
              const failH = Math.max(0, okTop - failTop - (m.succeeded > 0 ? GAP : 0));
              return (
                <g key={m.minute}>
                  {active === i && (
                    <rect
                      x={M.left + i * band}
                      y={M.top}
                      width={band}
                      height={PLOT_H}
                      fill="#f1f5f9"
                    />
                  )}
                  {m.succeeded > 0 && (
                    <path
                      d={
                        m.failed > 0
                          ? `M${x},${okTop}h${barW}v${okH}h${-barW}Z`
                          : topRounded(x, okTop, barW, okH)
                      }
                      fill="var(--chart-succeeded)"
                    />
                  )}
                  {m.failed > 0 && failH > 0 && (
                    <path d={topRounded(x, failTop, barW, failH)} fill="var(--chart-failed)" />
                  )}
                  {i % labelEvery === 0 || i === data.length - 1 ? (
                    <text
                      x={M.left + i * band + band / 2}
                      y={H - 6}
                      textAnchor={i === data.length - 1 ? 'end' : 'middle'}
                      className="fill-slate-500 text-[10px] tabular-nums"
                    >
                      {i === data.length - 1 ? 'now' : formatClock(m.minute)}
                    </text>
                  ) : null}
                  {/* The hit target is the whole column band, bigger than the painted bar. */}
                  <rect
                    x={M.left + i * band}
                    y={M.top}
                    width={band}
                    height={PLOT_H}
                    fill="transparent"
                    onPointerEnter={() => setActive(i)}
                  />
                </g>
              );
            })}
            {totals.succeeded + totals.failed === 0 && (
              <text
                x={M.left + PLOT_W / 2}
                y={M.top + PLOT_H / 2}
                textAnchor="middle"
                className="fill-slate-400 text-xs"
              >
                No delivery attempts in the last hour
              </text>
            )}
          </svg>

          {hovered && active !== null && (
            <div
              role="tooltip"
              className="pointer-events-none absolute top-2 z-10 -translate-x-1/2 rounded-md border border-slate-200 bg-white px-3 py-2 text-xs shadow-md"
              style={{
                left: `${(Math.min(Math.max(M.left + active * band + band / 2, 80), W - 80) / W) * 100}%`,
              }}
            >
              <p className="mb-1 text-slate-500">{formatClock(hovered.minute)}</p>
              <TooltipRow
                color="var(--chart-succeeded)"
                value={hovered.succeeded}
                label="succeeded"
              />
              <TooltipRow color="var(--chart-failed)" value={hovered.failed} label="failed" />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function TooltipRow({ color, value, label }: { color: string; value: number; label: string }) {
  return (
    <p className="flex items-center gap-2">
      <span className="inline-block h-0.5 w-3" style={{ background: color }} />
      <span className="font-semibold text-slate-900 tabular-nums">{count(value)}</span>
      <span className="text-slate-500">{label}</span>
    </p>
  );
}

function MinuteTable({ data }: { data: Minute[] }) {
  const rows = data.filter((m) => m.succeeded + m.failed > 0);
  if (rows.length === 0)
    return <p className="py-6 text-center text-sm text-slate-500">No attempts.</p>;
  return (
    <table className={tableClass}>
      <thead>
        <tr>
          <th className={thClass}>Minute</th>
          <th className={`${thClass} text-right`}>Succeeded</th>
          <th className={`${thClass} text-right`}>Failed</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((m) => (
          <tr key={m.minute}>
            <td className={tdClass}>{formatClock(m.minute)}</td>
            <td className={`${tdClass} text-right tabular-nums`}>{m.succeeded}</td>
            <td className={`${tdClass} text-right tabular-nums`}>{m.failed}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
