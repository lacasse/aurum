"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  ArrowRight,
  CheckCircle2,
  CircleAlert,
  TriangleAlert,
} from "lucide-react";
import { Shell } from "@/components/shell";
import { EmptyState, cn } from "@/components/ui";
import { YearSankey } from "@/components/charts";
import { MonthlyChecklistButton, MonthlyChecklistModal } from "@/components/monthly-checklist";
import { useFinance } from "@/lib/store";
import { PageSkeleton, useReady, useRemembered, useSpendGroups, useIncomeTransactions } from "@/lib/hooks";
import { yearToDate } from "@/lib/spans";
import {
  portfolioHistory,
  fiProgress,
  netWorthOver,
  portfolioSeries,
  runwayMonths,
  savingsRate,
  DEFAULT_WITHDRAWAL_RATE,
} from "@/lib/analytics";
import { groupOf } from "@/lib/expenses";
import { periodShape, spendableCashAt, yearFlow, yearWaterfall } from "@/lib/year";
import { coverage, driverPhrase, perMonth, watchList, type WatchItem } from "@/lib/story";
import {
  fmtCAD,
  fmtCompact,
  labelMonth,
  lastCompleteMonthKey,
  lastMonthKeys,
  previousMonthKey,
} from "@/lib/format";
import { snapshotGaps } from "@/lib/checklist";
import { roundMoney } from "@/lib/money";
/**
 * Where you stand.
 *
 * The dashboard this replaces had ten tiles and four charts, every figure
 * right and none of them connected: net worth in one card, the months that
 * built it in another, and the reader left to work out that the two were the
 * same story. This page reads the record in the order the questions arrive —
 * what it is worth and what deserves attention, what it is made of, what
 * changed it, what the money now does, and where the money went.
 *
 * One window for all of it: the last twelve complete months. Every figure on
 * the page answers for the same months, so nothing on it can disagree with
 * anything else, which was most of what made the old page hard to read. The
 * horizon behind the headline is the one exception: it is the long view, and
 * its range is its own.
 *
 * Nothing here is calculated for this page alone. The roll-forward and the
 * flow chart are the Year page's own, over a different window; the expenses are
 * the Expenses page's; the withdrawal arithmetic is the one the old dashboard
 * used. What this page adds is the order, and the few judgements in story.ts.
 */

/** How much of the net worth history the long view draws. */
type Range = "ytd" | "12" | "60" | "all";
const RANGES: Range[] = ["ytd", "12", "60", "all"];

const WINDOW = 12;

/** A money move against the year before, as a badge: unsigned, with the arrow as the sign. */
function against(
  now: number,
  before: number | null,
  good: "up" | "down",
): { deltaValue?: string; deltaDir?: "up" | "down"; tone: "positive" | "negative" | "neutral" } {
  if (before === null) return { tone: "neutral" };
  const change = roundMoney(now - before);
  if (change === 0) return { deltaValue: fmtCAD(0), tone: "neutral" };
  const rose = change > 0;
  return {
    deltaValue: fmtCAD(Math.abs(change)),
    deltaDir: rose ? "up" : "down",
    tone: rose === (good === "up") ? "positive" : "negative",
  };
}

const RANGE_LABEL: Record<Range, string> = { ytd: "YTD", "12": "1Y", "60": "5Y", all: "All" };

/**
 * The page's one palette, as the money-flow chart's roles. The same meaning
 * as everywhere else on the page: violet is money and the cash it lands in,
 * gold is what is invested, rose is the pension, and red-rose is spending.
 */
const FLOW_TONES: Record<string, string> = {
  source: "var(--brand)",
  account: "var(--brand-strong)",
  idle: "var(--brand-strong)",
  kept: "var(--aurum-violet)",
  investing: "var(--gold)",
  pension: "var(--rose-gold)",
  necessity: "var(--negative)",
  discretionary: "color-mix(in oklab, var(--negative) 55%, var(--rose-gold))",
  debt: "var(--ink-faint)",
};

/**
 * A gently curved path through the points, as SVG path data.
 *
 * Monotone cubic (Fritsch–Carlson): each month is still passed through exactly,
 * and between two months the curve never rises above the higher or dips below
 * the lower, so the shape softens without inventing a peak or a trough the
 * record does not have.
 */
function curveThrough(pts: { x: number; y: number }[]): string {
  const n = pts.length;
  if (n < 3) return pts.map((p, i) => `${i === 0 ? "M" : "L"}${p.x},${p.y}`).join(" ");
  const slope = pts.slice(1).map((p, i) => (p.y - pts[i].y) / (p.x - pts[i].x || 1));
  const tangent = pts.map((_, i) =>
    i === 0
      ? slope[0]
      : i === n - 1
        ? slope[n - 2]
        : slope[i - 1] * slope[i] <= 0
          ? 0
          : (slope[i - 1] + slope[i]) / 2,
  );
  for (let i = 0; i < n - 1; i++) {
    if (slope[i] === 0) {
      tangent[i] = 0;
      tangent[i + 1] = 0;
      continue;
    }
    const a = tangent[i] / slope[i];
    const b = tangent[i + 1] / slope[i];
    const s = a * a + b * b;
    if (s > 9) {
      const t = 3 / Math.sqrt(s);
      tangent[i] = t * a * slope[i];
      tangent[i + 1] = t * b * slope[i];
    }
  }
  let d = `M${pts[0].x},${pts[0].y}`;
  for (let i = 0; i < n - 1; i++) {
    const dx = (pts[i + 1].x - pts[i].x) / 3;
    d += ` C${pts[i].x + dx},${pts[i].y + tangent[i] * dx} ${pts[i + 1].x - dx},${pts[i + 1].y - tangent[i + 1] * dx} ${pts[i + 1].x},${pts[i + 1].y}`;
  }
  return d;
}

/**
 * Net worth over time as the hero's horizon.
 *
 * Drawn by hand rather than through the chart library because it is not a
 * chart to be read point by point but a shape to be seen at once: the line in
 * the logo's gradient, gold where the record begins and violet where it ends,
 * over a fill that fades into the band. It carries no axis; pointing at the
 * line, or focusing it and using the arrow keys, reads out the month under the
 * pointer and what net worth was then.
 */
function Horizon({ points }: { points: { label: string; net: number }[] }) {
  const [active, setActive] = useState<number | null>(null);
  if (points.length < 2) return null;
  const values = points.map((p) => p.net);
  const max = Math.max(...values);
  const min = Math.min(...values);
  const spread = max - min || Math.abs(max) || 1;
  /* Headroom above, and a floor below so the lowest month still has a hill under it. */
  const hi = max + spread * 0.08;
  const lo = min - spread * 0.35;
  const x = (i: number) => (i / (points.length - 1)) * 100;
  const y = (v: number) => 100 - ((v - lo) / (hi - lo)) * 100;
  const line = curveThrough(points.map((p, i) => ({ x: x(i), y: y(p.net) })));
  const area = `${line} L100 100 L0 100 Z`;
  const endY = y(values[values.length - 1]);
  const last = points.length - 1;

  /* The month nearest the pointer, from where it sits across the line's width. */
  const pick = (clientX: number, box: DOMRect) =>
    Math.round(Math.max(0, Math.min(1, (clientX - box.left) / box.width)) * last);

  const shown = active === null ? null : points[active];

  return (
    <div
      className="absolute bottom-0 left-0 right-12 h-[55%] cursor-crosshair rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-aurum-gold lg:right-16"
      role="img"
      tabIndex={0}
      aria-label={
        shown
          ? `${shown.label}: ${fmtCAD(shown.net)}`
          : `Net worth from ${points[0].label}, ${fmtCAD(points[0].net)}, to ${points[last].label}, ${fmtCAD(points[last].net)}. Use the arrow keys to read each month.`
      }
      onPointerMove={(e) => setActive(pick(e.clientX, e.currentTarget.getBoundingClientRect()))}
      onPointerLeave={() => setActive(null)}
      onFocus={() => setActive((a) => a ?? last)}
      onBlur={() => setActive(null)}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") setActive((a) => Math.max(0, (a ?? last) - 1));
        else if (e.key === "ArrowRight") setActive((a) => Math.min(last, (a ?? last) + 1));
        else if (e.key === "Home") setActive(0);
        else if (e.key === "End") setActive(last);
        else return;
        e.preventDefault();
      }}
    >
      <svg
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        className="pointer-events-none h-full w-full overflow-visible motion-safe:animate-reveal"
        aria-hidden
      >
        <defs>
          <linearGradient id="horizon-stroke" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0" style={{ stopColor: "var(--aurum-gold)" }} />
            <stop offset="0.45" style={{ stopColor: "var(--aurum-rose)" }} />
            <stop offset="0.8" style={{ stopColor: "var(--aurum-violet)" }} />
            <stop offset="1" style={{ stopColor: "var(--aurum-deep)" }} />
          </linearGradient>
          <linearGradient id="horizon-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" style={{ stopColor: "var(--aurum-violet)", stopOpacity: 0.34 }} />
            <stop offset="0.6" style={{ stopColor: "var(--aurum-rose)", stopOpacity: 0.08 }} />
            <stop offset="1" style={{ stopColor: "var(--aurum-gold)", stopOpacity: 0 }} />
          </linearGradient>
        </defs>
        <path d={area} fill="url(#horizon-fill)" />
        <path
          d={line}
          fill="none"
          stroke="url(#horizon-stroke)"
          strokeWidth={2.5}
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
      {/* Today, as a point of light at the end of the line. */}
      <span
        className="pointer-events-none absolute right-0 h-3 w-3 translate-x-1/2 -translate-y-1/2 rounded-full bg-aurum-violet shadow-[0_0_0_6px_color-mix(in_oklab,var(--aurum-violet)_25%,transparent),0_0_24px_var(--aurum-violet)]"
        style={{ top: `${endY}%` }}
      />

      {/* The month under the pointer: a hairline down to the floor, a point on the line, and its figure. */}
      {shown && active !== null && (
        <div className="pointer-events-none absolute inset-y-0" style={{ left: `${x(active)}%` }} aria-hidden>
          <span
            className="absolute bottom-0 w-px -translate-x-1/2 bg-hero-ink/30"
            style={{ top: `${y(shown.net)}%` }}
          />
          <span
            className="absolute h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-hero-ink ring-4 ring-hero-ink/20"
            style={{ top: `${y(shown.net)}%` }}
          />
          <div
            className={cn(
              "absolute whitespace-nowrap rounded-lg bg-hero-ink px-3 py-2 text-hero shadow-lg",
              active > last * 0.8 ? "-translate-x-full" : active < last * 0.2 ? "" : "-translate-x-1/2",
            )}
            style={{ top: `calc(${y(shown.net)}% - 4.25rem)` }}
          >
            <p className="text-[0.6875rem] text-hero/70">{shown.label}</p>
            <p className="text-sm font-semibold tabular-nums">{fmtCAD(shown.net)}</p>
          </div>
        </div>
      )}

      <span className="pointer-events-none absolute bottom-4 left-4 text-[0.6875rem] text-hero-dim sm:left-6 lg:left-8">
        {points[0].label}
      </span>
      <span className="pointer-events-none absolute bottom-4 right-0 translate-x-1/2 text-[0.6875rem] text-hero-dim">
        {points[points.length - 1].label}
      </span>
    </div>
  );
}

/** One thing worth a look, as a pill in the hero that opens where it is fixed. */
function WatchPill({ item }: { item: WatchItem }) {
  const Icon = item.tone === "concern" ? CircleAlert : TriangleAlert;
  return (
    <Link
      href={item.href}
      title={item.detail}
      className="group inline-flex max-w-full items-center gap-2 rounded-full border border-hero-line bg-hero-ink/5 py-1.5 pl-3 pr-2.5 text-xs text-hero-ink transition-colors hover:border-hero-dim hover:bg-hero-ink/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-aurum-gold"
    >
      <Icon
        size={14}
        className={cn("shrink-0", item.tone === "concern" ? "text-aurum-rose" : "text-aurum-gold")}
      />
      <span className="truncate">{item.title}</span>
      <ArrowRight
        size={12}
        className="shrink-0 text-hero-dim transition-transform group-hover:translate-x-0.5"
      />
    </Link>
  );
}

/**
 * One chapter of the page: a statement in large, light type on the left, the
 * picture behind it on the right, and room around both. A wide chapter puts
 * its picture underneath, for a chart that needs the whole width.
 */
function Chapter({
  label,
  statement,
  note,
  action,
  wide = false,
  children,
}: {
  label: string;
  statement: React.ReactNode;
  note?: React.ReactNode;
  action?: React.ReactNode;
  wide?: boolean;
  children: React.ReactNode;
}) {
  return (
    <section
      className={cn(
        "border-t border-line py-14 first:border-t-0 first:pt-6 lg:py-20 lg:first:pt-10",
        !wide && "grid gap-10 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:gap-20",
      )}
    >
      <div className="min-w-0">
        {/*
          * The statement is the heading. What it covers follows it in the
          * quiet voice, rather than announcing it from above.
          */}
        <div className="flex items-start justify-between gap-4">
          <h2 className="max-w-2xl text-3xl font-light leading-[1.15] tracking-tight text-ink text-balance sm:text-4xl">
            {statement}
          </h2>
          {action ? <div className="shrink-0 pt-2">{action}</div> : null}
        </div>
        <p className="mt-3 text-sm font-medium text-ink-dim">{label}</p>
        {note ? <div className="mt-5 max-w-md text-sm leading-relaxed text-ink-dim">{note}</div> : null}
      </div>
      <div className={cn("min-w-0", wide ? "mt-10" : "lg:pt-8")}>{children}</div>
    </section>
  );
}

/**
 * What the net worth is made of, as a short ledger.
 *
 * One line to a part, its value set like the headline's and a thread beneath
 * it at its share of the largest side, so what is owed reads on the same scale
 * as what is owned. A pension is its own line: it is yours, but it is not money.
 */
function Ledger({
  parts,
  owed,
}: {
  parts: { label: string; value: number; fill: string }[];
  owed: number;
}) {
  const owned = parts.reduce((s, p) => s + p.value, 0);
  const scale = Math.max(owned, owed) || 1;
  const rows = [
    ...parts.map((p) => ({ ...p, owed: false })),
    ...(owed > 0 ? [{ label: "Owed", value: owed, fill: "bg-negative", owed: true }] : []),
  ];
  return (
    <dl className="divide-y divide-line">
      {rows.map((r) => (
        <div key={r.label} className="py-5 first:pt-0 last:pb-0">
          <div className="flex items-baseline justify-between gap-4">
            <dt className="text-sm text-ink-dim">{r.label}</dt>
            <dd className="flex items-baseline gap-3">
              {!r.owed && (
                <span className="text-xs tabular-nums text-ink-faint">
                  {Math.round((r.value / (owned || 1)) * 100)}%
                </span>
              )}
              <span
                className={cn(
                  "text-2xl font-light tracking-tight tabular-nums",
                  r.owed && "text-negative",
                )}
              >
                {r.owed ? `−${fmtCAD(r.value)}` : fmtCAD(r.value)}
              </span>
            </dd>
          </div>
          <div className="mt-3 h-1 rounded-full bg-elevated">
            <div
              className={cn("h-full rounded-full", r.fill)}
              style={{ width: `${(r.value / scale) * 100}%` }}
            />
          </div>
        </div>
      ))}
    </dl>
  );
}

/** The year's five figures, read off the roll-forward's steps. */
function partsOf(steps: ReturnType<typeof yearWaterfall>) {
  const delta = (role: string) => steps.find((s) => s.role === role)?.delta ?? 0;
  return {
    opening: steps[0].top,
    income: delta("income"),
    spending: -delta("spending"),
    markets: delta("market"),
    closing: steps[steps.length - 1].top,
  };
}

const signed = (n: number) => `${n >= 0 ? "+" : "−"}${fmtCompact(Math.abs(n))}`;

/**
 * The year's roll-forward as two columns and a receipt.
 *
 * A year ago on the left. Beside it the same balance carried forward, with
 * everything that arrived stacked on top: income, then any market gain. What
 * left is struck off the top in stripes, spending one way and a market loss
 * the other, so the two never read as one, and a dark line across the column
 * marks where today landed. The scale is zoomed to the year's range so a quiet
 * year still shows its moves, and the columns fade out at the foot when zero
 * is out of view.
 *
 * The receipt beside it is the legend: the year read as a sum, each line keyed
 * to its band by the same swatch, closing on the year's change and today's
 * total under a double rule.
 */
function YearColumns({ steps }: { steps: ReturnType<typeof yearWaterfall> }) {
  const { opening, income, spending, markets, closing } = partsOf(steps);
  /* Everything that arrived, stacked; what left is then struck off the top. */
  const stack = [
    /* The same purple as the column beside it: it is the same money, carried forward. */
    { label: "A year ago", value: opening, colour: "var(--brand)" },
    { label: "Income", value: income, colour: "var(--positive)" },
    ...(markets > 0 ? [{ label: "Markets & other", value: markets, colour: "var(--gold)" }] : []),
  ];
  const loss = Math.max(0, -markets);
  const top = stack.reduce((s, p) => s + p.value, 0);
  /*
   * Spending struck off the very top, a market loss beneath it down to today.
   * Their stripes lean opposite ways, so the two never read as one band even
   * where their colours sit close.
   */
  const hatch = (colour: string, angle = 135) =>
    `repeating-linear-gradient(${angle}deg, color-mix(in oklab, ${colour} 85%, transparent) 0 4px, color-mix(in oklab, ${colour} 25%, transparent) 4px 8px)`;
  const struck = [
    { label: "Spending", from: top - spending, value: spending, colour: "var(--negative)", angle: 135 },
    ...(loss > 0 ? [{ label: "Markets & other", from: closing, value: loss, colour: "var(--gold)", angle: 45 }] : []),
  ];
  /*
   * Zoomed to the year's range, so a quiet year still shows its changes; the
   * columns fade out at the foot only when zero is out of view.
   */
  const low = Math.min(opening, closing);
  const span = top - low || Math.abs(top) || 1;
  const base = Math.max(0, low - span * 0.9);
  const ceil = top + span * 0.04;
  const at = (v: number) => ((v - base) / (ceil - base)) * 100;
  const pos = (v: number) => `${at(v)}%`;
  /*
   * The fade is a fixed distance up from the floor rather than a share of each
   * column's height, so both columns fade exactly alike whatever their heights.
   */
  const fixedFade = "linear-gradient(to top, transparent, black 5.5rem)";
  const foot = base > 0 ? { maskImage: fixedFade, WebkitMaskImage: fixedFade } : {};
  const net = closing - opening;
  let floor = 0;

  return (
    <div className="flex items-end justify-center gap-10">
      <div className="flex flex-col items-center">
        <div className="relative h-72 w-20">
          <div className="absolute inset-x-0 bottom-0 rounded-t-xl bg-brand" style={{ height: pos(opening), ...foot }} />
        </div>

      </div>

      <div className="flex flex-col items-center">
        <div className="relative h-72 w-20">
          {/* One clip for the whole column, so its top stays round however thin the top band is. */}
          <div className="absolute inset-x-0 bottom-0 overflow-hidden rounded-t-xl" style={{ height: pos(top), ...foot }}>
            {stack.map((p, i) => {
              const bottom = floor;
              floor += p.value;
              return (
                <div
                  key={p.label}
                  className={cn("absolute inset-x-0", i === stack.length - 1 && "rounded-t-xl")}
                  style={{ bottom: `${(at(bottom) / at(top)) * 100}%`, height: `${((at(bottom + p.value) - at(bottom)) / at(top)) * 100}%`, background: p.colour }}
                />
              );
            })}
            {struck.map((st) => (
              <div
                key={st.label}
                className={cn("absolute inset-x-0", st.from + st.value >= top && "rounded-t-xl")}
                style={{ bottom: `${(at(st.from) / at(top)) * 100}%`, height: `${((at(st.from + st.value) - at(st.from)) / at(top)) * 100}%`, background: hatch(st.colour, st.angle) }}
              />
            ))}
          </div>
          {/* Today: a line across the column, with a halo so it reads over any band. Its value closes the receipt. */}
          <div
            className="absolute -left-2 flex translate-y-1/2 items-center"
            style={{ bottom: pos(closing) }}
          >
            <span className="h-[3px] w-24 rounded-full bg-ink shadow-[0_0_0_3px_var(--background)]" />
          </div>
        </div>

      </div>

      {/*
        * The receipt as the legend: the year read as a sum, each line keyed to
        * its band by the same swatch, and today's total under a double rule.
        */}
      <div className="w-64">
        <dl className="text-sm">
          {[
            { label: "A year ago", value: fmtCAD(opening), tone: "text-ink", swatch: "var(--brand)", sign: "" },
            { label: "Income", value: fmtCAD(income), tone: "text-positive", swatch: "var(--positive)", sign: "+" },
            {
              label: "Spending",
              value: fmtCAD(spending),
              tone: "text-negative",
              swatch: hatch("var(--negative)"),
              sign: "−",
            },
            {
              label: "Markets & other",
              value: fmtCAD(Math.abs(markets)),
              tone: markets >= 0 ? "text-gold" : "text-negative",
              swatch: markets >= 0 ? "var(--gold)" : hatch("var(--gold)", 45),
              sign: markets >= 0 ? "+" : "−",
            },
          ].map((r, k) => (
            <div
              key={r.label}
              className={cn("flex items-baseline gap-2.5 py-1.5", k > 0 && "border-t border-line")}
            >
              <span className="h-2.5 w-2.5 shrink-0 translate-y-px rounded-sm" style={{ background: r.swatch }} />
              <dt className="flex-1 text-ink-dim">{r.label}</dt>
              <dd className={cn("font-light tabular-nums", r.tone)}>
                {r.sign && <span className="mr-1 text-ink-faint">{r.sign}</span>}
                {r.value}
              </dd>
            </div>
          ))}
          <div className="mt-1 flex items-baseline gap-2.5 border-t-[3px] border-double border-line pt-2.5">
            {/* The year's change, beside the total it led to. */}
            <dt className="flex-1 text-2xl font-light tracking-tight tabular-nums text-brand">{signed(net)}</dt>
            <dd className="text-2xl font-light tracking-tight tabular-nums">{fmtCAD(closing)}</dd>
          </div>
        </dl>
      </div>
    </div>
  );
}

/**
 * An average month against the same months a year earlier, as a slope chart.
 *
 * Two upright rules, the year before on the left and this year on the right,
 * and one line for each of what came in, what went out and what was kept,
 * running between them. The slope is the change, so a rise, a fall and a line
 * crossing another (spending overtaking saving, say) read before any number
 * does. The scale is zoomed to the figures shown, because a year-on-year move
 * of a few hundred dollars disappears on an axis that starts at zero. Whether
 * a move was good news is said once, in the colour of the change.
 */
function MonthSlope({
  rows,
}: {
  rows: {
    label: string;
    now: number;
    before: number | null;
    good: "up" | "down";
    colour: string;
  }[];
}) {
  const values = rows.flatMap((r) => [r.now, r.before ?? r.now]);
  const max = Math.max(...values);
  const min = Math.min(...values);
  const pad = (max - min || Math.abs(max) || 1) * 0.08;
  const y = (v: number) => 100 - ((v - (min - pad)) / (max + pad - (min - pad))) * 100;

  /* Labels at each end, kept a line apart so close figures never collide. */
  const spaced = (ys: number[], gap = 13) => {
    const order = ys.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
    for (let k = 1; k < order.length; k++) order[k].v = Math.max(order[k].v, order[k - 1].v + gap);
    const over = order[order.length - 1].v - 100;
    if (over > 0) order.forEach((o) => (o.v -= over));
    const out = [...ys];
    order.forEach((o) => (out[o.i] = o.v));
    return out;
  };
  const right = spaced(rows.map((r) => y(r.now)));
  const left = spaced(rows.map((r) => y(r.before ?? r.now)));
  const hasBefore = rows.some((r) => r.before !== null);

  /* Where the two rules stand across the width, in percent. */
  const L = 22;
  const R = 58;

  return (
    <div>
      <div className="mb-3 flex text-xs text-ink-faint">
        <span className="text-right" style={{ width: `${L}%` }}>
          {hasBefore ? "Year before" : ""}
        </span>
        <span className="text-center" style={{ width: `${R - L}%` }} />
        <span>This year</span>
      </div>

      <div className="relative h-60">
        {/* The two rules. */}
        {hasBefore && <span className="absolute inset-y-0 border-l border-line" style={{ left: `${L}%` }} />}
        <span className="absolute inset-y-0 border-l border-line" style={{ left: `${R}%` }} />

        <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="absolute inset-0 h-full w-full overflow-visible" aria-hidden>
          {rows.map((r) =>
            r.before === null ? null : (
              <line
                key={r.label}
                x1={L}
                y1={y(r.before)}
                x2={R}
                y2={y(r.now)}
                stroke={r.colour}
                strokeWidth={2.5}
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            ),
          )}
        </svg>

        {rows.map((r, i) => {
          const move = against(r.now, r.before, r.good);
          return (
            <div key={r.label}>
              {r.before !== null && (
                <>
                  <span
                    className="absolute h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 bg-background"
                    style={{ left: `${L}%`, top: `${y(r.before)}%`, borderColor: r.colour }}
                  />
                  <span
                    className="absolute -translate-y-1/2 whitespace-nowrap pr-3 text-right text-xs tabular-nums text-ink-faint"
                    style={{ right: `${100 - L}%`, top: `${left[i]}%` }}
                  >
                    {fmtCAD(r.before)}
                  </span>
                </>
              )}
              <span
                className="absolute h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full ring-4 ring-background"
                style={{ left: `${R}%`, top: `${y(r.now)}%`, background: r.colour }}
              />
              <div
                className="absolute flex -translate-y-1/2 items-baseline gap-2.5 whitespace-nowrap pl-4"
                style={{ left: `${R}%`, top: `${right[i]}%` }}
              >
                <span className="text-sm text-ink-dim">{r.label}</span>
                <span className="text-lg font-light tracking-tight tabular-nums">{fmtCAD(r.now)}</span>
                {move.deltaValue && move.deltaDir ? (
                  <span
                    className={cn(
                      "text-xs tabular-nums",
                      move.tone === "positive" ? "text-positive" : move.tone === "negative" ? "text-negative" : "text-ink-faint",
                    )}
                  >
                    {move.deltaDir === "up" ? "▲" : "▼"} {move.deltaValue}
                  </span>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** A share drawn as a ring in the logo's gradient, the figure in its middle. */
function Ring({ pct, id }: { pct: number | null; id: string }) {
  const r = 52;
  const c = 2 * Math.PI * r;
  const share = Math.max(0, Math.min(1, (pct ?? 0) / 100));
  return (
    <div className="relative h-36 w-36 shrink-0">
      <svg viewBox="0 0 120 120" className="h-full w-full -rotate-90" aria-hidden>
        <defs>
          <linearGradient id={id} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" style={{ stopColor: "var(--aurum-gold)" }} />
            <stop offset="0.5" style={{ stopColor: "var(--aurum-rose)" }} />
            <stop offset="1" style={{ stopColor: "var(--aurum-deep)" }} />
          </linearGradient>
        </defs>
        <circle cx="60" cy="60" r={r} fill="none" strokeWidth="9" className="stroke-elevated" />
        <circle
          cx="60"
          cy="60"
          r={r}
          fill="none"
          strokeWidth="9"
          strokeLinecap="round"
          stroke={`url(#${id})`}
          strokeDasharray={c}
          strokeDashoffset={c * (1 - share)}
          opacity={share > 0 ? 1 : 0}
        />
      </svg>
      <div className="absolute inset-0 grid place-items-center">
        <p className="text-3xl font-semibold tracking-tight tabular-nums">
          {pct === null ? "—" : `${pct.toFixed(pct >= 100 ? 0 : 1)}%`}
        </p>
      </div>
    </div>
  );
}

export default function OverviewPage() {
  const ready = useReady();
  const accounts = useFinance((s) => s.accounts);
  const transactions = useIncomeTransactions();
  const holdings = useFinance((s) => s.holdings);
  const usdCadRate = useFinance((s) => s.usdCadRate);
  const spendGroups = useSpendGroups();
  const [range, setRange] = useRemembered<Range>("aurum.span.dashboard", "all", RANGES);
  const [checklistOpen, setChecklistOpen] = useState(false);
  const [rate, setRate] = useRemembered<string>(
    "aurum.fi.rate",
    String(DEFAULT_WITHDRAWAL_RATE),
    ["0.03", "0.035", "0.04"],
  );

  /*
   * Recorded month-end portfolio values, from the store: several pages draw a
   * chart from this history and it is fetched once for all of them.
   */
  const snapshots = useFinance((s) => s.snapshotHistory);
  const loadSnapshotHistory = useFinance((s) => s.loadSnapshotHistory);
  useEffect(() => {
    loadSnapshotHistory();
  }, [loadSnapshotHistory]);

  const data = useMemo(() => {
    const group = (c: string) => groupOf(c, spendGroups);

    /*
     * Whole months only. The month in progress holds a few days of spending
     * and drawn beside whole ones reads as a collapse in both directions.
     */
    const through = lastCompleteMonthKey();
    const from = lastMonthKeys(WINDOW, through)[0];

    /*
     * The line begins where the portfolio record does. A month with no
     * portfolio figure is not a month with no portfolio, and drawing it as
     * zero put net worth below nothing for months when the portfolio was the
     * largest thing owned.
     */
    const history = portfolioHistory(holdings, snapshots);
    const portfolio = history?.points ?? portfolioSeries(holdings, 18);
    const netWorth = netWorthOver(accounts, portfolio, usdCadRate);

    const shape = periodShape(transactions, netWorth, from, through, group);
    /* The same stretch a year earlier, on the same rules, for every comparison. */
    const before = periodShape(
      transactions,
      netWorth,
      lastMonthKeys(WINDOW, lastMonthKeys(WINDOW + 1, through)[0])[0],
      lastMonthKeys(WINDOW + 1, through)[0],
      group,
    );

    const byMonth = new Map(netWorth.map((p) => [p.key, p]));
    const closing = byMonth.get(through) ?? netWorth[netWorth.length - 1] ?? null;
    const opening = shape ? (byMonth.get(previousMonthKey(shape.from)) ?? null) : null;

    const flow = shape
      ? yearFlow(
          transactions,
          { from: shape.from, through, label: "These months" },
          {
            accounts,
            holdings,
            openingCash: spendableCashAt(accounts, previousMonthKey(shape.from)),
            closingCash: spendableCashAt(accounts, through),
            spendGroup: group,
          },
        )
      : null;


    const gaps = snapshotGaps(
      Object.fromEntries(Object.entries(snapshots).map(([m, t]) => [m, Object.keys(t).length])),
      through,
    ).length;

    return { through, shape, before, closing, opening, flow, netWorth, gaps };
  }, [accounts, transactions, holdings, snapshots, usdCadRate, spendGroups]);

  /*
   * Closed on the same month as everything above it. The record reaches into
   * the month in progress, and a line one point past the figures beside it
   * ends on a number the page never mentions.
   */
  const longView = useMemo(() => {
    const closed = data.netWorth.filter((p) => p.key <= data.through);
    if (range === "all") return closed;
    if (range === "ytd") return yearToDate(closed, (r) => r.key, { withBase: true });
    return closed.slice(-(Number(range) + 1));
  }, [data.netWorth, data.through, range]);

  if (!ready) return <PageSkeleton />;

  const monthName = labelMonth(data.through);
  const { shape, before, closing, opening } = data;

  if (!shape || !closing) {
    return (
      <Shell title="Where you stand" subtitle="The trailing twelve months">
        <EmptyState
          title="Not enough on record yet"
          subtitle="This page needs at least one recorded end of the month balance and a month of transactions."
        />
      </Shell>
    );
  }

  /* A month of these twelve, and a month of the twelve before. */
  const income = perMonth(shape.income, shape.months);
  const spending = perMonth(shape.expenses, shape.months);
  const saved = perMonth(shape.saved, shape.months);
  const incomeBefore = before ? perMonth(before.income, before.months) : null;
  const spendingBefore = before ? perMonth(before.expenses, before.months) : null;
  const savedBefore = before ? perMonth(before.saved, before.months) : null;
  const rateNow = savingsRate(shape.income, shape.expenses);

  const change = shape.netWorth - shape.openingNetWorth;
  const changePct =
    shape.openingNetWorth > 0 ? (change / shape.openingNetWorth) * 100 : null;
  const phrase = driverPhrase(shape);

  const passive = perMonth(shape.passive, shape.months);
  const covered = coverage(passive, spending);
  const fi = fiProgress(closing.net, spending, Number(rate) || DEFAULT_WITHDRAWAL_RATE);
  const runway = runwayMonths(closing.assets, spending);

  const watch = watchList({
    runway,
    spending,
    spendingBefore,
    income,
    incomeBefore,
    saved: shape.saved,
    debtOpening: opening?.liabilities ?? closing.liabilities,
    debtClosing: closing.liabilities,
    snapshotGaps: data.gaps,
  });

  const span =
    shape.months === WINDOW
      ? "the trailing twelve months"
      : `the trailing ${shape.months} month${shape.months === 1 ? "" : "s"}`;

  const steps = yearWaterfall(shape);
  const revaluation = steps.find((s) => s.role === "market")?.delta ?? 0;

  const parts = [
    { label: "Cash", value: closing.assets, fill: "bg-brand", phrase: "cash" },
    { label: "Invested", value: closing.portfolio, fill: "bg-gold", phrase: "invested" },
    { label: "Pension", value: closing.pension, fill: "bg-rose-gold", phrase: "in the pension" },
  ].filter((p) => p.value > 0);
  const owned = parts.reduce((s, p) => s + p.value, 0);
  const largest = parts.reduce<(typeof parts)[number] | null>(
    (top, p) => (top === null || p.value > top.value ? p : top),
    null,
  );

  const hero = (
    <section
      aria-label="Net worth"
      className="relative isolate overflow-hidden border-b border-hero-line bg-hero text-hero-ink"
    >
      <div className="pointer-events-none absolute -right-24 -top-40 -z-10 h-[28rem] w-[28rem] rounded-full bg-aurum-deep/25 blur-3xl" />
      <div className="pointer-events-none absolute -left-24 top-24 -z-10 h-72 w-72 rounded-full bg-aurum-gold/10 blur-3xl" />

      {/*
        * The text layer lets the pointer through to the line beneath it; only
        * its controls take it back.
        */}
      <div className="pointer-events-none relative z-10 mx-auto flex min-h-[32rem] max-w-7xl flex-col px-4 pb-44 pt-16 sm:px-6 lg:min-h-[38rem] lg:px-8 lg:pb-56 lg:pt-20">
        <div className="pointer-events-auto flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-hero-dim">Net worth, {monthName}</p>
          <div className="flex flex-wrap items-center gap-3">
            <div
              role="group"
              aria-label="How far back the line reaches"
              className="flex rounded-full border border-hero-line p-0.5"
            >
              {RANGES.map((r) => (
                <button
                  key={r}
                  type="button"
                  aria-pressed={range === r}
                  onClick={() => setRange(r)}
                  className={cn(
                    "rounded-full px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-aurum-gold",
                    range === r ? "bg-hero-ink text-hero" : "text-hero-dim hover:text-hero-ink",
                  )}
                >
                  {RANGE_LABEL[r]}
                </button>
              ))}
            </div>
            <MonthlyChecklistButton
              onOpen={() => setChecklistOpen(true)}
              gaps={data.gaps}
              className="rounded-full border-hero-line bg-hero-ink/5 text-hero-ink hover:border-hero-dim hover:bg-hero-ink/10 focus-visible:outline-aurum-gold"
            />
          </div>
        </div>

        <p className="mt-8 text-5xl font-light tracking-tight tabular-nums sm:text-7xl lg:text-8xl">
          {fmtCAD(shape.netWorth)}
        </p>
        <p className="mt-4 max-w-2xl text-base text-hero-dim">
          <span
            className={cn("font-medium tabular-nums", change >= 0 ? "text-aurum-gold" : "text-aurum-rose")}
          >
            {change >= 0 ? "Up" : "Down"} {fmtCAD(Math.abs(change))}
            {changePct !== null ? ` (${Math.abs(changePct).toFixed(1)}%)` : ""}
          </span>{" "}
          over {span}
          {phrase ? `, ${phrase}` : ""}.
        </p>

        <div className="pointer-events-auto mt-6 flex flex-wrap gap-2">
          {watch.length > 0 ? (
            watch.map((item) => <WatchPill key={item.key} item={item} />)
          ) : (
            <span className="inline-flex items-center gap-2 rounded-full border border-hero-line py-1.5 pl-3 pr-3 text-xs text-hero-dim">
              <CheckCircle2 size={14} className="text-aurum-gold" />
              Nothing stands out against the year before
            </span>
          )}
        </div>
      </div>

      <Horizon points={longView} />
    </section>
  );

  return (
    <Shell
      title="Where you stand"
      subtitle={`Everything below reads ${span}, through ${monthName}`}
      hero={hero}
    >
      {/*
        * Below the band, one question to a row: the answer in a sentence on
        * the left, the picture of it on the right, and space between them
        * rather than boxes.
        */}
      <div>
        <Chapter
          label={`Balance sheet composition, ${monthName}`}
          statement={
            largest
              ? `${Math.round((largest.value / (owned || 1)) * 100)}% of what you own is ${largest.phrase}.`
              : "Nothing owned on record yet."
          }
          note="Everything owned, line by line, with what is owed against it on the same scale."
        >
          <Ledger parts={parts} owed={closing.liabilities} />
        </Chapter>

        <Chapter
          label={`Net worth change, ${labelMonth(shape.from)} to ${monthName}`}
          statement={`${fmtCompact(shape.openingNetWorth)} to ${fmtCompact(shape.netWorth)}.`}
          note={
            <>
              A year ago you had{" "}
              <span className="font-medium tabular-nums text-ink">{fmtCAD(shape.openingNetWorth)}</span>. Income
              added <span className="font-medium tabular-nums text-positive">{fmtCAD(shape.income)}</span>,
              spending took <span className="font-medium tabular-nums text-negative">{fmtCAD(shape.expenses)}</span>,
              and markets and everything else {revaluation >= 0 ? "added" : "took"}{" "}
              <span className="font-medium tabular-nums text-ink">{fmtCAD(Math.abs(revaluation))}</span>, a change of{" "}
              <span className="font-medium tabular-nums text-brand">
                {shape.netWorth - shape.openingNetWorth >= 0 ? "+" : "−"}
                {fmtCAD(Math.abs(shape.netWorth - shape.openingNetWorth))}
              </span>{" "}
              in all.
            </>
          }
        >
          <YearColumns steps={steps} />
        </Chapter>

        <Chapter
          label={`Monthly cash flow, ${shape.months}-month average`}
          statement={
            saved > 0 && rateNow !== null
              ? `You kept ${rateNow.toFixed(0)}% of what came in.`
              : `Spending ran ahead of what came in.`
          }
          note={before ? "Each figure against the same months a year earlier." : undefined}
        >
          <MonthSlope
            rows={[
              { label: "Came in", now: income, before: incomeBefore, good: "up", colour: "var(--positive)" },
              { label: "Spent", now: spending, before: spendingBefore, good: "down", colour: "var(--negative)" },
              { label: "Saved", now: saved, before: savedBefore, good: "up", colour: "var(--brand)" },
            ]}
          />
        </Chapter>

        <Chapter
          label="What your money does for you"
          statement={`${fi.pct.toFixed(1)}% of the way to financial independence.`}
          note={
            <div className="space-y-4">
              <p>
                Measured against the{" "}
                <span className="font-medium tabular-nums text-ink">{fmtCAD(fi.target)}</span> that would pay
                for a month like yours for good.{" "}
                {fi.shortfall > 0 ? (
                  <>
                    Another <span className="font-medium tabular-nums text-ink">{fmtCAD(fi.shortfall)}</span> a
                    month to get there.
                  </>
                ) : (
                  "You are financially independent."
                )}
              </p>
              <div role="group" aria-label="Safe withdrawal rate" className="inline-flex rounded-full bg-elevated p-0.5">
                {[
                  { value: "0.03", label: "3%" },
                  { value: "0.035", label: "3.5%" },
                  { value: "0.04", label: "4%" },
                ].map(({ value: r, label }) => (
                  <button
                    key={r}
                    type="button"
                    aria-pressed={rate === r}
                    onClick={() => setRate(r)}
                    className={cn(
                      "rounded-full px-2.5 py-1 text-xs font-medium tabular-nums transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand",
                      rate === r ? "bg-surface text-ink shadow-sm" : "text-ink-faint hover:text-ink-dim",
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          }
        >
          <div className="grid gap-10 sm:grid-cols-2">
            <figure className="flex flex-col items-start gap-4">
              <Ring pct={fi.pct} id="ring-fi" />
              <figcaption className="text-sm text-ink-dim">Financial independence</figcaption>
            </figure>
            <figure className="flex flex-col items-start gap-4">
              <Ring pct={covered} id="ring-passive" />
              <figcaption className="max-w-xs text-sm leading-relaxed text-ink-dim">
                Passive income coverage.{" "}
                <span className="text-ink-faint">
                  Dividends, interest and pension paid you{" "}
                  <span className="font-medium tabular-nums text-ink-dim">{fmtCAD(passive)}</span> a month, against{" "}
                  <span className="font-medium tabular-nums text-ink-dim">{fmtCAD(spending)}</span> of{" "}
                  <Link href="/expenses" className="underline-offset-2 hover:underline">
                    average expenses
                  </Link>
                  .
                </span>
              </figcaption>
            </figure>
          </div>
        </Chapter>

        {data.flow && data.flow.links.length > 0 && (
          <Chapter
            wide
            label="Where the money went"
            statement="From each source, through the accounts, to what it became."
            action={
              <Link
                href="/year"
                className="inline-flex items-center gap-1 text-xs font-medium text-ink-dim hover:text-ink"
              >
                View by year <ArrowRight size={13} />
              </Link>
            }
          >
            <YearSankey
              nodes={data.flow.nodes}
              links={data.flow.links}
              format={(n) => fmtCompact(n)}
              tones={FLOW_TONES}
            />
          </Chapter>
        )}
      </div>

      <MonthlyChecklistModal open={checklistOpen} onClose={() => setChecklistOpen(false)} />
    </Shell>
  );
}
