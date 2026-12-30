import { fireEvent, render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import { Providers } from "../Providers.tsx";
import { clock } from "../format.ts";
import { renderApp } from "../test/render.tsx";
import { CapacityPlot, FinishedBars, stepsOf, UseChart } from "./charts.tsx";

const MIN = 60_000;

/** The points of a path, each as [x, y], and how many times it starts anew. */
const drawn = (path: Element) => {
  const d = path.getAttribute("d")!;
  return { points: [...d.matchAll(/[ML]([\d.]+),([\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])] as const), runs: d.match(/M/g)?.length ?? 0 };
};

test("cores and waiting tasks have a plot each on one time axis, and a gap stays empty in both", () => {
  const to = Date.UTC(2026, 11, 17, 12);
  const from = to - 24 * 60 * MIN;
  // Two runs: the first 10 minutes of the day, and 5 minutes ending two hours ago.
  const times = [from, from + 5 * MIN, from + 10 * MIN, to - 125 * MIN, to - 120 * MIN];
  const { container } = renderApp(
    <UseChart times={times} series={[{ key: "a", label: "a", color: "red", values: [1, 2, 3, 4, 5] }, { key: "b", label: "b", color: "blue", values: [0, 0, 0, 5, 5] }]} waiting={[0, 0, 0, 70, 100]}
      capacity={10} empty="none" from={from} to={to} sampleMs={5 * MIN} />,
  );
  expect(screen.getByText("Cores in use, by user")).toBeTruthy();
  expect(screen.getByText("Tasks waiting")).toBeTruthy();
  const [waiting, first, second] = [screen.getByTestId("waiting"), container.querySelector("path[fill=red]")!, container.querySelector("path[fill=blue]")!].map(drawn);
  for (const { runs } of [waiting!, first!, second!]) expect(runs).toBe(2); // the gap is not drawn over
  // 1000 wide for 24 hours, in both.
  const xs = [0, (1000 * 5) / 1440, (1000 * 10) / 1440, (1000 * (1440 - 125)) / 1440, (1000 * 22) / 24];
  waiting!.points.forEach(([x], i) => expect(x).toBeCloseTo(xs[i]!, 0));
  expect(first!.points.slice(0, 3).map(([x]) => x)).toEqual(waiting!.points.slice(0, 3).map(([x]) => x));
  // Each has its own scale from 0: all cores are the top of one plot, the most that waited the top of the other, below it.
  expect(second!.points.at(-3)).toEqual([916.7, 20]);
  expect(waiting!.points.at(-1)).toEqual([916.7, 216]);
  expect(waiting!.points[0]).toEqual([0, 268]); // none waits: a line along the bottom
  expect(screen.getByText(`At ${clock(to - 120 * MIN)}: 10 cores in use, 100 tasks waiting`)).toBeTruthy();
});

test("the readout stays with the sample under the pointer as the window moves, and returns to the latest when it is gone", () => {
  const t0 = Date.UTC(2026, 11, 17, 12);
  const chart = (times: number[], values: number[]) => (
    <Providers env="test">
      <UseChart times={times} series={[{ key: "a", label: "a", color: "red", values }]} waiting={values.map((v) => 10 * v)}
        capacity={10} empty="none" from={times[0]!} to={times.at(-1)!} sampleMs={5 * MIN} />
    </Providers>
  );
  const at = (i: number) => t0 + i * 5 * MIN;
  const view = render(chart([at(0), at(1), at(2)], [1, 2, 3]));
  const svg = screen.getByRole("img");
  svg.getBoundingClientRect = () => ({ left: 0, width: 760 }) as DOMRect;
  fireEvent.pointerMove(svg, { clientX: 390 }); // about the middle: the second sample
  const readout = `At ${clock(at(1))}: 2 cores in use, 20 tasks waiting`;
  expect(screen.getByText(readout)).toBeTruthy();
  const pointer = screen.getByTestId("pointer"); // one line through both plots
  expect(["x1", "x2", "y1", "y2"].map((name) => pointer.getAttribute(name))).toEqual(["500", "500", "20", "268"]);
  view.rerender(chart([at(1), at(2), at(3)], [2, 3, 4]));
  expect(screen.getByText(readout)).toBeTruthy();
  view.rerender(chart([at(2), at(3)], [3, 4]));
  expect(screen.getByText(`At ${clock(at(3))}: 4 cores in use, 40 tasks waiting`)).toBeTruthy();
  expect(screen.queryByTestId("pointer")).toBeNull();
});

test("the bars' readout stays with its interval, and goes when the interval has left the window", () => {
  const bucket = (i: number) => ({ at: i * 10 * MIN, succeeded: i, failed: 0 });
  const chart = (from: number) => <Providers env="test"><FinishedBars buckets={[bucket(from), bucket(from + 1)]} bucketMs={10 * MIN} /></Providers>;
  const view = render(chart(1));
  fireEvent.pointerEnter(screen.getByRole("img").querySelectorAll("g")[1]!);
  expect(screen.getByText(/2 succeeded/)).toBeTruthy();
  view.rerender(chart(2));
  expect(screen.getByText(/2 succeeded/)).toBeTruthy();
  view.rerender(chart(3));
  expect(screen.getByText(/^Hover for/)).toBeTruthy();
});

test("a sample stands for the time since the one before it, up to one interval, and not across a gap or a missing value", () => {
  const at = (...minutes: number[]) => minutes.map((m) => m * MIN);
  const steps = (minutes: number[], values: (number | null)[]) => stepsOf(at(...minutes), values, 5 * MIN).map((run) => run.map((s) => [s.from / MIN, s.to / MIN, s.value]));
  expect(steps([], [])).toEqual([]);
  expect(steps([10], [3])).toEqual([[[5, 10, 3]]]); // one alone is one interval wide
  expect(steps([10, 15, 17], [1, 2, 3])).toEqual([[[5, 10, 1], [10, 15, 2], [15, 17, 3]]]);
  expect(steps([10, 20], [1, 2])).toEqual([[[5, 10, 1], [10, 20, 2]]]); // one sample missed
  expect(steps([10, 60], [1, 2])).toEqual([[[5, 10, 1]], [[55, 60, 2]]]);
  expect(steps([10, 15, 20], [1, null, 3])).toEqual([[[5, 10, 1]], [[15, 20, 3]]]);
  expect(steps([10, 15], [null, null])).toEqual([]);
});

test("a capacity plot cuts off what is above the total and what is before its window", () => {
  const to = 1000 * MIN;
  const { container } = render(<CapacityPlot times={[to - 100 * MIN, to - 95 * MIN, to]} scheduled={[1, 2, 4]} measured={[0, 9, null]} total={4} from={to - 98 * MIN} to={to} sampleMs={50 * MIN} height={22} />);
  const d = (mark: string) => container.querySelector(`[data-mark="${mark}"]`)!.getAttribute("d");
  expect(d("scheduled")).toBe("M0,11H30.6V1H1000"); // full is one pixel from the top, so that the line keeps its width
  expect(d("measured")).toBe("M0,1H30.6V22H0Z"); // 9 of 4 is full
});
