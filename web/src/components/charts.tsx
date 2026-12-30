/**
 * The charts of the at-scale pages, as plain SVG: cores in use over a day,
 * stacked by user, with the tasks waiting; a job's finished tasks per
 * interval; and a machine's cores or memory over time. Each shows the values
 * under the pointer in a line above it, except the small plots of many
 * machines side by side.
 */
import { useState, type ReactNode } from "react";
import { clock, cores, count, duration } from "../format.ts";
import { TONE_COLOR } from "../theme.ts";

const W = 760;
const LEFT = 44;
const RIGHT = 44;

/** Readable round steps for an axis that reaches `max`. */
function niceMax(max: number): number {
  if (max <= 0) return 1;
  const power = 10 ** Math.floor(Math.log10(max));
  for (const step of [1, 2, 2.5, 5, 10]) if (step * power >= max) return step * power;
  return 10 * power;
}

const short = (n: number) => (n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : count(n));

/** Reads out the point under the pointer; `null` when the pointer is elsewhere. */
function Readout({ children }: { children: ReactNode }) {
  return <div className="sub" style={{ minHeight: 19, margin: "0 0 4px" }} aria-live="polite">{children}</div>;
}

export interface Series {
  key: string;
  label: string;
  color: string;
  values: number[];
}

/** The runs of samples without a gap: a gap is more than two intervals between samples. */
function runsOf(times: number[], sampleMs: number): number[][] {
  const runs: number[][] = [];
  times.forEach((t, i) => {
    if (i === 0 || t - times[i - 1]! > 2 * sampleMs) runs.push([]);
    runs.at(-1)!.push(i);
  });
  return runs;
}

/** Where the two plots of a `UseChart` lie, in pixels from its top, and how far above each its name begins. */
const USE = { top: 20, bottom: 180 };
const WAITING = { top: 216, bottom: 268 };
const NAME = 20;

/**
 * Two plots, one above the other on one time axis: the cores in use, as areas
 * stacked from the bottom, one per series; and the tasks waiting. Samples sit
 * at their time within the window from `from` to `to`; where none were taken
 * (the head was down), both are left empty. A legend names the series.
 */
export function UseChart({ times, series, waiting, capacity, empty, from, to, sampleMs }: {
  times: number[];
  series: Series[];
  waiting: number[];
  /** The top of the upper plot at least: the cluster's cores. */
  capacity: number;
  empty: string;
  /** The window shown; `to` is now. */
  from: number;
  to: number;
  /** How often samples are taken. */
  sampleMs: number;
}) {
  // The time of the sample under the pointer: its place in the list changes as old samples leave the window.
  const [hoverAt, setHoverAt] = useState<number | null>(null);
  const n = times.length;
  if (n < 2) return <p className="sub">{empty}</p>;
  const totals = times.map((_, i) => series.reduce((sum, s) => sum + (s.values[i] ?? 0), 0));
  const top = niceMax(Math.max(capacity, ...totals));
  const waitingTop = niceMax(Math.max(...waiting, 1));
  const x = (t: number) => ((Math.min(Math.max(t, from), to) - from) / (to - from)) * 1000;
  const y = (v: number) => USE.bottom - (v / top) * (USE.bottom - USE.top);
  const yWaiting = (v: number) => WAITING.bottom - (v / waitingTop) * (WAITING.bottom - WAITING.top);
  const runs = runsOf(times, sampleMs);
  /** A line through these heights, and an area between two such lines: one of each per run of samples. */
  const lineOf = (run: number[], height: (i: number) => number) => run.map((i, k) => `${k ? "L" : "M"}${x(times[i]!).toFixed(1)},${height(i).toFixed(1)}`).join("");
  const areaOf = (upper: (i: number) => number, lower: (i: number) => number) =>
    runs.map((run) => `${lineOf(run, upper)}${lineOf([...run].reverse(), lower).replace("M", "L")}Z`).join("");

  let base = new Array<number>(n).fill(0);
  const areas = series.map((s) => {
    const lower = base;
    const upper = base.map((b, i) => b + (s.values[i] ?? 0));
    base = upper;
    return <path key={s.key} d={areaOf((i) => y(upper[i]!), (i) => y(lower[i]!))} fill={s.color} />;
  });

  // The pointer reads the sample nearest in time, if one is near.
  const onPointer = (e: React.PointerEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const t = from + ((e.clientX - box.left) / box.width) * (to - from);
    let nearest = 0;
    times.forEach((ti, i) => Math.abs(ti - t) < Math.abs(times[nearest]! - t) && (nearest = i));
    setHoverAt(Math.abs(times[nearest]! - t) <= sampleMs ? times[nearest]! : null);
  };
  const hover = hoverAt === null ? -1 : times.indexOf(hoverAt); // -1 also when that sample is gone
  // Always with its time: even the latest sample is minutes old, and use may have moved since.
  const read = hover >= 0 ? hover : n - 1;

  const amounts = [
    ...[0, 0.5, 1].map((f) => ({ at: y(f * top), text: short(f * top) })),
    ...[0, 1].map((f) => ({ at: yWaiting(f * waitingTop), text: short(f * waitingTop) })),
  ];
  return (
    <div>
      <Readout>
        At {clock(times[read]!)}: {cores(totals[read]!)} cores in use, {count(waiting[read]!)} tasks waiting
      </Readout>
      <div className="keys" style={{ margin: "0 0 12px" }} role="group" aria-label="Users in the chart">
        {series.map((s) => <span key={s.key}><i className="swatch" style={{ background: s.color }} />{s.label}</span>)}
      </div>
      <div className="use-chart">
        <svg viewBox={`0 0 1000 ${WAITING.bottom}`} height={WAITING.bottom} preserveAspectRatio="none" role="img" aria-label="Cores in use by user, and tasks waiting, over time" onPointerDown={onPointer} onPointerMove={onPointer} onPointerLeave={() => setHoverAt(null)}>
          {amounts.map(({ at }) => <line key={at} className="grid" x1={0} x2={1000} y1={at} y2={at} vectorEffect="non-scaling-stroke" />)}
          {areas}
          <path d={areaOf((i) => yWaiting(waiting[i]!), () => WAITING.bottom)} fill={TONE_COLOR.neutral} />
          {/* A line on top, so that none waiting looks different from no samples. */}
          <path data-testid="waiting" d={runs.map((run) => lineOf(run, (i) => yWaiting(waiting[i]!))).join("")} fill="none" stroke="var(--s-text)" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
          {hover >= 0 && <line data-testid="pointer" x1={x(times[hover]!)} x2={x(times[hover]!)} y1={USE.top} y2={WAITING.bottom} stroke="var(--s-text)" strokeWidth={1} vectorEffect="non-scaling-stroke" />}
        </svg>
        <span className="name" style={{ top: USE.top - NAME }}>Cores in use, by user</span>
        <span className="name" style={{ top: WAITING.top - NAME }}>Tasks waiting</span>
        <div aria-hidden>
          {amounts.map(({ at, text }) => <span key={at} className="amount" style={{ top: at }}>{text}</span>)}
          {[1, 0.75, 0.5, 0.25, 0].map((f) => (
            <span key={f} className={f % 0.5 ? "between" : undefined} style={{ top: WAITING.bottom + 8, left: `${(1 - f) * 100}%`, transform: `translateX(${f === 1 ? 0 : f === 0 ? -100 : -50}%)` }}>
              {f ? `${duration((to - from) * f)} ago` : "now"}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

/** A value, and the time it stands for. */
export interface Step {
  from: number;
  to: number;
  value: number;
}

/**
 * Samples as runs of steps. A sample's value stands for the time since the
 * sample before it, so the latest one reaches the right end of a chart; the
 * first of a run stands for one interval between samples. A run ends where a
 * value is missing or no samples were taken.
 */
export function stepsOf(times: number[], values: (number | null)[], sampleMs: number): Step[][] {
  const runs: Step[][] = [];
  for (const run of runsOf(times, sampleMs)) {
    let steps: Step[] = [];
    run.forEach((i, k) => {
      const value = values[i] ?? null;
      if (value === null) {
        steps = [];
        return;
      }
      if (steps.length === 0) runs.push(steps);
      steps.push({ from: k ? times[run[k - 1]!]! : times[i]! - sampleMs, to: times[i]!, value });
    });
  }
  return runs;
}

/** What a machine has of one thing, cores or memory, and its use over time. */
export interface CapacityData {
  times: number[];
  /** What slaim scheduled, and what the machine measured, at each time; null: nothing known. */
  scheduled: (number | null)[];
  measured: (number | null)[];
  /** The full height. */
  total: number;
  /** The window shown; `to` is now. */
  from: number;
  to: number;
  /** How often samples are taken. */
  sampleMs: number;
}

/** The colors of the two marks below: the same as of a machine's bars. */
const SCHEDULED = TONE_COLOR.active;
const MEASURED = TONE_COLOR.neutral;

/**
 * Cores or memory over time as a share of what the machine has: measured as
 * an area, scheduled as a line over it. What is above the total is cut off.
 * As wide as its place; without text, so that it can be stretched.
 */
export function CapacityPlot({ times, scheduled, measured, total, from, to, sampleMs, height, label, children, ...svg }: CapacityData & {
  height: number;
  /** For screen readers; without one the plot is hidden from them. */
  label?: string;
  /** Marks under the data, in the same coordinates: 0 to 1000 across, pixels down. */
  children?: ReactNode;
} & Pick<React.SVGProps<SVGSVGElement>, "onPointerDown" | "onPointerMove" | "onPointerLeave">) {
  const x = (t: number) => Math.round(((Math.min(Math.max(t, from), to) - from) / (to - from)) * 10_000) / 10;
  // The line keeps its width at the top and at the bottom.
  const y = (v: number) => Math.round((height - 1 - Math.min(v / total, 1) * (height - 2)) * 10) / 10;
  const top = (run: Step[]) => run.map((s, k) => `${k ? "V" : `M${x(s.from)},`}${y(s.value)}H${x(s.to)}`).join("");
  const runs = (values: (number | null)[]) => (total > 0 ? stepsOf(times, values, sampleMs).map((run) => run.filter((s) => s.to > from)).filter((run) => run.length) : []);
  return (
    <svg className="plot" viewBox={`0 0 1000 ${height}`} preserveAspectRatio="none" height={height} {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })} {...svg}>
      {children}
      <path data-mark="measured" d={runs(measured).map((run) => `${top(run)}V${height}H${x(run[0]!.from)}Z`).join("")} fill={MEASURED} />
      <path data-mark="scheduled" d={runs(scheduled).map(top).join("")} fill="none" stroke={SCHEDULED} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

/** What the two marks of a capacity plot are. */
export const CapacityKey = ({ line = "scheduled", area = "measured" }: { line?: string; area?: string }) => (
  <>
    <span><i className="swatch line" style={{ background: SCHEDULED }} />{line}</span>
    <span><i className="swatch" style={{ background: MEASURED }} />{area}</span>
  </>
);

/** A capacity plot with its axes, and the values at the pointer, or the latest, in a line above it. */
export function CapacityChart({ label, format, read, ...data }: CapacityData & {
  label: string;
  /** Writes an amount on the axis. */
  format: (n: number) => string;
  /** Writes what was scheduled and measured at one time. */
  read: (scheduled: number | null, measured: number | null) => string;
}) {
  const { times, scheduled, measured, total, from, to, sampleMs } = data;
  // The time of the sample under the pointer, as in UseChart.
  const [hoverAt, setHoverAt] = useState<number | null>(null);
  const H = 120;
  const onPointer = (e: React.PointerEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const t = from + ((e.clientX - box.left) / box.width) * (to - from);
    const step = stepsOf(times, times, sampleMs).flat().find((s) => t > s.from && t <= s.to);
    setHoverAt(step ? step.value : null);
  };
  const hover = hoverAt === null ? -1 : times.indexOf(hoverAt);
  const i = hover >= 0 ? hover : times.length - 1;
  const at = ((times[i]! - from) / (to - from)) * 1000;
  return (
    <div>
      <Readout>At {clock(times[i]!)}: {read(scheduled[i] ?? null, measured[i] ?? null)}</Readout>
      <div className="capacity-chart">
        <div aria-hidden>{[total, total / 2, 0].map((v) => <span key={v}>{format(v)}</span>)}</div>
        <CapacityPlot {...data} height={H} label={label} onPointerDown={onPointer} onPointerMove={onPointer} onPointerLeave={() => setHoverAt(null)}>
          <line className="grid" x1={0} x2={1000} y1={H / 2} y2={H / 2} vectorEffect="non-scaling-stroke" />
          {hover >= 0 && <line x1={at} x2={at} y1={0} y2={H} stroke="var(--s-text)" strokeWidth={1} vectorEffect="non-scaling-stroke" />}
        </CapacityPlot>
        <div aria-hidden>{[1, 0.5, 0].map((f) => <span key={f}>{f ? `${duration((to - from) * f)} ago` : "now"}</span>)}</div>
      </div>
    </div>
  );
}

/** Bars per interval, succeeded at the bottom and failed on top. */
export function FinishedBars({ buckets, bucketMs }: { buckets: { at: number; succeeded: number; failed: number }[]; bucketMs: number }) {
  const [hoverAt, setHoverAt] = useState<number | null>(null);
  const H = 120;
  const n = buckets.length;
  if (n === 0) return <p className="sub">Nothing has finished yet.</p>;
  const top = niceMax(Math.max(...buckets.map((b) => b.succeeded + b.failed), 1));
  const step = (W - LEFT - RIGHT) / n;
  const y = (v: number) => (v / top) * H;
  const minutes = Math.round(bucketMs / 60_000);
  const shown = buckets.find((b) => b.at === hoverAt); // none when that interval has left the window

  return (
    <div>
      <Readout>
        {shown
          ? `${clock(shown.at)}–${clock(shown.at + bucketMs)}: ${count(shown.succeeded)} succeeded, ${count(shown.failed)} failed`
          : `Hover for the counts of a ${minutes}-minute interval.`}
      </Readout>
      <svg className="chart" viewBox={`0 0 ${W} ${H + 26}`} width="100%" role="img" aria-label={`Tasks finished per ${minutes} minutes`} onPointerLeave={() => setHoverAt(null)}>
        <line className="grid" x1={LEFT} x2={W - RIGHT} y1={H} y2={H} />
        <line className="grid" x1={LEFT} x2={W - RIGHT} y1={0} y2={0} />
        <text x={0} y={10}>{short(top)}</text>
        <text x={0} y={H}>0</text>
        {buckets.map((b, i) => {
          const bx = LEFT + i * step;
          const w = Math.max(step - (step > 4 ? 1.5 : 0.5), 0.5);
          return (
            <g key={b.at} onPointerEnter={() => setHoverAt(b.at)}>
              <rect x={bx} y={0} width={step} height={H} fill="transparent" />
              <rect x={bx} y={H - y(b.succeeded)} width={w} height={y(b.succeeded)} fill="var(--s-ok)" opacity={!shown || shown === b ? 1 : 0.55} />
              <rect x={bx} y={H - y(b.succeeded) - y(b.failed)} width={w} height={y(b.failed)} fill="var(--s-fail)" opacity={!shown || shown === b ? 1 : 0.55} />
            </g>
          );
        })}
        <text x={LEFT} y={H + 18}>{duration(buckets[n - 1]!.at + bucketMs - buckets[0]!.at)} ago</text>
        <text x={W - RIGHT} y={H + 18} textAnchor="end">now</text>
      </svg>
    </div>
  );
}
