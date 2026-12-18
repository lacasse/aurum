"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  CalendarDays,
  TrendingDown,
  Pencil,
  Plus,
  RefreshCw,
  Zap,
  TrendingUp,
} from "lucide-react";
import { Shell } from "@/components/shell";
import {
  Badge,
  Button,
  Card,
  CardHeader,
  Input,
  Modal,
  Progress,
  Segmented,
  cn,
} from "@/components/ui";
import {
  classArcColors,
  ExposurePie,
  SeriesChart,
  TwrChart,
  MonthGainBars,
} from "@/components/charts";
import { HoldingForm, TradeEntry } from "@/components/forms";
import { useFinance } from "@/lib/store";
import { listingRenames, type ListingRename } from "@/lib/market";
import { PageSkeleton, useReady, useRemembered } from "@/lib/hooks";
import { yearToDate } from "@/lib/spans";
import type { SortKey } from "@/lib/analytics";
import {
  chainedReturns,
  firstFlowMonth,
  netExternalFlows,
  annualized,
  holdingRows,
  monthsSince,
  portfolioMwrr,
  sortHoldingRows,
  simpleReturn,
  portfolioSeries,
  holdingExposure,
  monthToDate,
  monthlyGains,
  portfolioHistory,
} from "@/lib/analytics";
import {
  fmtCompact,
  fmtPct,
  fmtSignedCAD,
  fmtCAD,
  labelDate,
  labelMonth,
  currentMonthKey,
  previousMonthKey,
} from "@/lib/format";
import type { Holding } from "@/lib/types";
import { awaitingPrice, priceReward } from "@/lib/rewards";
import { replayFlows } from "@/lib/analytics";
import { isDemo } from "@/lib/demo";
import Link from "next/link";
import { noKeysAtAll, type KeyStates } from "@/lib/api-keys";
import { DEMO_HOLDING_ID_PREFIX } from "@/lib/sample";

const POLL_MS = 60 * 60_000;

/*
 * Windows the growth and return charts can be read over.
 *
 * "All" is every month since the first recorded trade — not a fixed span. The
 * series behind it replays the trades and prices each month at its own close,
 * so it is the portfolio as it actually stood, back to the day it started.
 */
const RANGE_MONTHS = { "3M": 3, "6M": 6, "1Y": 12, "3Y": 36, ALL: Infinity } as const;

type RangeKey = keyof typeof RANGE_MONTHS | "YTD";

const RANGE_OPTIONS: { value: RangeKey; label: string }[] = [
  { value: "3M", label: "3M" },
  { value: "6M", label: "6M" },
  { value: "YTD", label: "YTD" },
  { value: "1Y", label: "1Y" },
  { value: "3Y", label: "3Y" },
  { value: "ALL", label: "All" },
];

const RANGE_KEYS = RANGE_OPTIONS.map((o) => o.value);

/**
 * Keep the last `n` months, or the year to date.
 *
 * Both charts cut here are levels — a value, a compounded return — so a window
 * of n months needs n+1 month-ends: the close it opened on, and one per month
 * after it. Slicing n points covered n-1 months of movement, so "3M" drew two
 * months and said so in the label beside it. The year to date takes the same
 * shape, opening on last December.
 */
function windowed<T>(rows: T[], range: RangeKey, keyOf: (row: T) => string): T[] {
  if (range === "YTD") return yearToDate(rows, keyOf, { withBase: true });
  const n = RANGE_MONTHS[range];
  return Number.isFinite(n) ? rows.slice(-(n + 1)) : rows;
}

/** "since Feb 2022" for the full run, "last 6 months" for a window of it. */
function rangeLabel(range: RangeKey, points: { label: string }[]): string {
  if (range === "YTD") return "year to date";
  // Intervals, not points: the first month-end is where the window opens.
  if (range !== "ALL") return `last ${Math.max(1, points.length - 1)} months`;
  return points.length > 0 ? `since ${points[0].label}` : "all time";
}

interface BenchmarkData {
  symbol: string;
  name: string;
  note?: string;
  series: { month: string; price: number }[];
}

/**
 * A column header that sorts. The arrow only appears on the active column, so
 * the header row stays quiet until it is being used.
 */
function SortHeader({
  label,
  unit,
  sortKey,
  sort,
  onSort,
  align = "left",
  className,
}: {
  label: string;
  unit?: string;
  sortKey: SortKey;
  sort: { key: SortKey; dir: "asc" | "desc" };
  onSort: (key: SortKey) => void;
  align?: "left" | "right";
  className?: string;
}) {
  const active = sort.key === sortKey;
  const Arrow = sort.dir === "asc" ? ArrowUp : ArrowDown;
  return (
    <th
      className={cn("px-3 py-2.5 font-medium", align === "right" && "text-right", className)}
      aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}
    >
      <button
        type="button"
        onClick={() => onSort(sortKey)}
        className={cn(
          "inline-flex items-center gap-1 uppercase tracking-wider transition-colors hover:text-ink",
          active && "text-ink",
        )}
      >
        <span>{label}</span>
        {unit && <span className="text-muted font-normal normal-case">{unit}</span>}
        <Arrow size={10} className={cn("shrink-0", !active && "invisible")} />
      </button>
    </th>
  );
}

/*
 * One fact under a tile's rule: a name, a figure ranged right, and an optional
 * bar behind them.
 *
 * The tiles used to end in a run-on caption that wrapped to three lines at any
 * width the card actually gets. A row per fact fits the space the tile already
 * has, holds its shape as the figures change, and never wraps: the name
 * truncates, the figure does not.
 */
function FactRow({
  name,
  figure,
  share,
  tone = "neutral",
  color,
}: {
  name: string;
  figure: string;
  /** 0-100. Given, the row is drawn over a bar of that width. */
  share?: number;
  tone?: "neutral" | "positive" | "negative";
  color?: string;
}) {
  return (
    <div className="relative flex items-baseline gap-2 rounded px-1.5 py-1">
      {share !== undefined && (
        <span
          className="absolute inset-y-0 left-0 rounded bg-elevated"
          style={{
            width: `${Math.max(2, Math.min(100, share))}%`,
            ...(color ? { background: color, opacity: 0.28 } : {}),
          }}
          aria-hidden
        />
      )}
      <span className="relative min-w-0 flex-1 truncate text-[0.6875rem] text-ink-dim">
        {name}
      </span>
      <span
        className={cn(
          "relative shrink-0 text-[0.6875rem] font-medium tabular-nums",
          tone === "positive" && "text-positive",
          tone === "negative" && "text-negative",
          tone === "neutral" && "text-ink",
        )}
      >
        {figure}
      </span>
    </div>
  );
}

type HoldingView = "simple" | "detailed";
const HOLDING_VIEWS: { value: HoldingView; label: string }[] = [
  { value: "simple", label: "Simple" },
  { value: "detailed", label: "Detailed" },
];
const HOLDING_VIEW_KEY = "aurum.holdings.view";



/**
 * Rewards that arrived without a value, waiting for one.
 *
 * Left alone they are units with no cost, which quietly turns their whole
 * eventual sale into a capital gain and leaves the income they were never
 * recorded as. So they are listed until someone types what a unit was worth
 * on the day it landed — the one figure the app cannot work out for itself,
 * since it fetches today's price and nothing else.
 */
function PendingRewards() {
  const holdings = useFinance((s) => s.holdings);
  const updateHolding = useFinance((s) => s.updateHolding);
  const usdCadRate = useFinance((s) => s.usdCadRate);
  const [values, setValues] = useState<Record<string, string>>({});
  const pending = useMemo(() => awaitingPrice(holdings), [holdings]);
  if (pending.length === 0) return null;

  const keyOf = (r: (typeof pending)[number]) =>
    `${r.holdingId}|${r.date}|${r.units}`;

  const apply = (r: (typeof pending)[number]) => {
    const perUnit = Number(values[keyOf(r)]);
    if (!Number.isFinite(perUnit) || perUnit <= 0) return;
    const holding = holdings.find((h) => h.id === r.holdingId);
    if (!holding) return;
    const flows = priceReward(holding.flows, r.date, r.units, perUnit * r.units);
    // Cost and income both follow from the flows, so they are replayed rather
    // than adjusted: the same arithmetic that reports them everywhere else.
    const { costCAD, shares, dividendsCAD } = replayFlows(flows);
    /*
     * Flows are in Canadian dollars and `avgCost` is in the listing currency,
     * so a US-listed position converts back on the way in — the store derives
     * the CAD mirror from this figure, and handing it a CAD number for a USD
     * holding would multiply the cost base by the exchange rate.
     */
    const toListing = (cad: number) =>
      holding.currency === "USD" && usdCadRate > 0 ? cad / usdCadRate : cad;
    updateHolding(holding.id, {
      ...holding,
      flows,
      avgCost:
        shares > 0 ? Math.round(toListing(costCAD / shares) * 10000) / 10000 : 0,
      dividendsReceived: Math.round(toListing(dividendsCAD) * 100) / 100,
    });
  };

  return (
    <Card className="border-amber-500/40 bg-amber-500/5 p-4">
      <p className="text-sm font-medium text-amber-400">
        {pending.length} staking reward{pending.length === 1 ? "" : "s"} without
        a value
      </p>
      <p className="mt-1 text-xs text-ink-dim">
        These units were recorded as arriving for nothing, so their whole value
        counts as a gain when sold and none of it as income. Enter what one unit
        was worth in Canadian dollars on the day it landed.
      </p>
      <ul className="mt-3 space-y-2">
        {pending.map((r) => (
          <li key={keyOf(r)} className="flex flex-wrap items-center gap-2 text-sm">
            <span className="tabular-nums text-ink-dim">{labelDate(r.date)}</span>
            <span className="font-medium">
              {r.units} {r.ticker}
            </span>
            <span className="ml-auto flex items-center gap-2">
              <Input
                type="number"
                step="any"
                min="0"
                className="w-28"
                placeholder="CAD each"
                value={values[keyOf(r)] ?? ""}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                  setValues((prev) => ({ ...prev, [keyOf(r)]: e.target.value }))
                }
              />
              <Button size="sm" variant="secondary" onClick={() => apply(r)}>
                Record
              </Button>
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

export default function InvestmentsPage() {
  const ready = useReady();
  const holdings = useFinance((s) => s.holdings);
  const accounts = useFinance((s) => s.accounts);
  const setHoldingPrice = useFinance((s) => s.setHoldingPrice);
  const updateSecurity = useFinance((s) => s.updateSecurity);
  /* Renamed through the same path as editing the security by hand, everywhere it is held. */
  const renameListing = useCallback(
    (from: string, to: string) => {
      const h = useFinance.getState().holdings.find((x) => x.ticker.toUpperCase() === from);
      if (h) updateSecurity(h.ticker, { ticker: to, name: h.name, assetClass: h.assetClass, currency: h.currency });
    },
    [updateSecurity],
  );


  /** Short label for the account a position sits in, e.g. "TFSA". */
  const accountLabel = (id: string) => {
    const account = accounts.find((a) => a.id === id);
    if (!account) return "—";
    return account.registration && account.registration !== "non-registered"
      ? account.registration
      : account.name;
  };

  const [formOpen, setFormOpen] = useState(false);
  const [tradesOpen, setTradesOpen] = useState(false);
  const [editing, setEditing] = useState<Holding | null>(null);
  const [benchmark, setBenchmark] = useState<BenchmarkData | null>(null);
  const [lastPriceUpdate, setLastPriceUpdate] = useState<Date | null>(null);
  /*
   * True while any price request is in flight, whoever started it: the mount
   * fetch, the hourly poll, or a forced refresh. The spinner reports that the
   * app is asking for prices, so it turns for all three — a page load really
   * does call the API, and hiding that would make the indicator lie in the
   * quieter direction.
   */
  const [priceRefreshing, setPriceRefreshing] = useState(false);
  const [staleTickers, setStaleTickers] = useState<Set<string>>(new Set());
  /** Listing renames that looked unsafe, waiting for a person to decide. */
  const [doubtfulRenames, setDoubtfulRenames] = useState<ListingRename[]>([]);
  /*
   * Whether this installation can fetch a price at all. Without a key nothing
   * refreshes and every price is simply the last one entered, which is worth
   * saying plainly rather than leaving as a page that never updates.
   */
  const [keysMissing, setKeysMissing] = useState(false);
  /*
   * Sort order for the holdings table. Value descending matches how a portfolio
   * is usually read — biggest position first — so it stays the default.
   */
  /*
   * Class first, and value inside it — which is the shape of the portfolio
   * rather than a ranking of twelve positions that happen to be held.
   * Ordering by value alone put a small crypto holding between two equities.
   */
  const [sort, setSort] = useState<{ key: SortKey; dir: "asc" | "desc" }>({
    key: "assetClass",
    dir: "desc",
  });

  const toggleSort = (key: SortKey) =>
    setSort((prev) =>
      prev.key === key
        ? { key, dir: prev.dir === "asc" ? "desc" : "asc" }
        : // Text reads naturally A-Z; numbers are most useful largest-first.
          { key, dir: key === "name" ? "asc" : "desc" },
    );

  /*
   * Which holdings view is showing, remembered per browser. Simple is the
   * default: the five figures actually read off the list. Detailed is the full
   * table — shares, cost, price, dividends, weight and the per-account lots —
   * for the times those are the question.
   */
  const [holdingView, chooseHoldingView] = useRemembered<HoldingView>(
    HOLDING_VIEW_KEY,
    "simple",
    ["simple", "detailed"],
  );

  /*
   * Fully-sold positions are hidden rather than deleted, so the cost basis and
   * dividends behind a realized gain survive for tax reporting.
   */
  const [showClosed, setShowClosed] = useState(false);
  const [growthRange, setGrowthRange] = useRemembered<RangeKey>(
    "aurum.span.investments.growth",
    "ALL",
    RANGE_KEYS,
  );
  const [twrRange, setTwrRange] = useRemembered<RangeKey>(
    "aurum.span.investments.returns",
    "ALL",
    RANGE_KEYS,
  );

  /* Tickers whose per-account lots are shown; only ever set for pooled rows. */
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const toggleExpanded = (ticker: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(ticker)) next.delete(ticker);
      else next.add(ticker);
      return next;
    });
  const [quota, setQuota] = useState<{
    used: number;
    limit: number;
    remaining: number;
    resetsAt: string;
  } | null>(null);
  const mountedRef = useRef(true);
  /*
   * Whether the closed positions have been priced this session. They are not
   * polled — see below — so this is what stops opening and shutting the section
   * from re-spending the allowance each time.
   */
  const closedPricedRef = useRef(false);

  /* ---- live price polling ---- */

  /**
   * Fetch prices for a set of holdings and write back the ones that moved.
   *
   * One request per security, not per position: the same ticker held in four
   * accounts asked for four prices before, which spent four calls out of a
   * strictly limited daily allowance to learn one number.
   */
  const fetchPricesFor = useCallback(
    async (
      subset: Holding[],
      { replaceStale, force = false }: { replaceStale: boolean; force?: boolean },
    ) => {
      const priceable = new Map<string, { assetClass: string; currency: string }>();
      for (const h of subset) {
        /*
         * The seeded demo holdings are invented, and their tickers are somebody
         * else's or nobody's. Looking them up spends an allowance of twenty a
         * day on prices that mean nothing, which on a fresh installation is the
         * whole allowance before the first real holding is entered.
         */
        if (h.id.startsWith(DEMO_HOLDING_ID_PREFIX)) continue;
        const key = h.ticker.trim().toUpperCase();
        if (!priceable.has(key)) {
          priceable.set(key, { assetClass: h.assetClass, currency: h.currency });
        }
      }
      if (priceable.size === 0) return;
      // The demo's holdings are the visitor's to invent; their tickers stay in the browser.
      if (isDemo()) return;

      setPriceRefreshing(true);
      try {
        const entries = [...priceable.entries()];
        const tickers = entries.map(([t]) => t).join(",");
        const classes = entries.map(([, v]) => v.assetClass).join(",");
        const currencies = entries.map(([, v]) => v.currency).join(",");
        const res = await fetch(
          `/api/prices?tickers=${encodeURIComponent(tickers)}&classes=${encodeURIComponent(classes)}&currencies=${encodeURIComponent(currencies)}` +
            (force ? "&force=1" : ""),
          { cache: "no-store" },
        );
        if (!res.ok) return;
        const { prices, stale, quota: q, listings } = (await res.json()) as {
          prices: Record<string, number>;
          stale?: string[];
          listings?: Record<string, string>;
          quota?: { used: number; limit: number; remaining: number; resetsAt: string };
          ts: number;
        };
        if (!mountedRef.current) return;
        // Prices we could not refresh keep their last known value; the badge is
        // what tells you the figure is not from today.
        setStaleTickers((prev) =>
          replaceStale
            ? new Set(stale ?? [])
            : // A closed-position fetch covers only part of the portfolio, so
              // its answer adds to what the poll found rather than replacing it.
              new Set([...prev, ...(stale ?? [])]),
        );
        setQuota(q ?? null);
        for (const h of subset) {
          const px = prices[h.ticker];
          if (px != null && px > 0 && px !== h.price) {
            setHoldingPrice(h.id, px);
          }
        }
        /*
         * A ticker the feed knows only under another listing is renamed to it,
         * through the same path as editing the security by hand, so the next
         * refresh asks once instead of twice.
         */
        const renames = listingRenames(listings ?? {}, useFinance.getState().holdings, prices);
        for (const r of renames.filter((x) => !x.doubt)) renameListing(r.from, r.to);
        // A rename that looks unsafe is asked about, once per pair a person has not already declined.
        const kept = readKeptListings();
        setDoubtfulRenames(renames.filter((x) => x.doubt && !kept.has(`${x.from}>${x.to}`)));
        setLastPriceUpdate(new Date());
      } catch {
        // silently keep existing prices
      } finally {
        if (mountedRef.current) setPriceRefreshing(false);
      }
    },
    [setHoldingPrice, renameListing],
  );

  /*
   * The poll covers open positions only. A sold-off holding's price changes
   * nothing — its realized gain is already settled by what it sold for — so
   * polling it every few minutes spends a scarce daily allowance to keep a
   * number nobody is looking at up to date.
   */
  const refreshPrices = useCallback(
    () => fetchPricesFor(holdings.filter((h) => h.shares > 0), { replaceStale: true }),
    [holdings, fetchPricesFor],
  );

  /*
   * The same refresh with every throttle lifted: the price cache, the rule that
   * end-of-day data is only worth buying after the close, and the providers'
   * own allowances.
   *
   * Behind a confirmation because it spends something finite and shared. The
   * allowances exist so the app cannot quietly exhaust a day of calls on its
   * own schedule; they are not a reason to refuse someone who has been told the
   * cost and wants the price anyway. What it spends is still recorded, so the
   * next automatic refresh sees a smaller allowance rather than a fresh one.
   */
  const [forceOpen, setForceOpen] = useState(false);
  const forceRefresh = useCallback(() => {
    setForceOpen(false);
    return fetchPricesFor(holdings.filter((h) => h.shares > 0), {
      replaceStale: true,
      force: true,
    });
  }, [holdings, fetchPricesFor]);
  const forceCount = holdings.filter((h) => h.shares > 0).length;

  useEffect(() => {
    mountedRef.current = true;
    /*
     * Nothing is priced until the server's holdings have landed. The store
     * starts on the bundled sample portfolio, and this effect runs before the
     * skeleton gives way to the page — so without the guard the first poll
     * asked the provider to quote VTI, AAPL and the rest of the demo data,
     * spending a strictly limited daily allowance on securities nobody owns.
     */
    if (!ready) {
      return () => {
        mountedRef.current = false;
      };
    }
    // Defer initial fetch to avoid setState synchronously in effect body
    const timer = setTimeout(refreshPrices, 0);
    const id = setInterval(refreshPrices, POLL_MS);
    return () => {
      mountedRef.current = false;
      clearTimeout(timer);
      clearInterval(id);
    };
  }, [ready, refreshPrices]);

  /*
   * Closed positions are priced once, the first time their section is opened.
   *
   * They are worth a current price when you are looking at them — a sold-off
   * row still shows a market value — but not one refreshed on a timer while
   * hidden. Once per session, on demand, is the whole cost.
   */
  useEffect(() => {
    if (!showClosed || closedPricedRef.current) return;
    const closed = holdings.filter((h) => h.shares <= 0);
    if (closed.length === 0) return;
    closedPricedRef.current = true;
    // Deferred for the same reason as the initial poll: calling straight
    // through would set state synchronously in the effect body.
    const timer = setTimeout(() => void fetchPricesFor(closed, { replaceStale: false }), 0);
    return () => clearTimeout(timer);
  }, [showClosed, holdings, fetchPricesFor]);

  /*
   * Recorded month-end values — the best source there is for what the
   * portfolio was worth, and the only one that reaches months with no trade
   * behind them. From the store: it is history, it does not move, and the
   * three other pages that chart it share this one fetch.
   */
  const snapshots = useFinance((s) => s.snapshotHistory);
  const loadSnapshotHistory = useFinance((s) => s.loadSnapshotHistory);
  useEffect(() => {
    loadSnapshotHistory();
  }, [loadSnapshotHistory]);

  /*
   * How far back the charts can go: the earlier of the first recorded trade
   * and the first recorded month-end value. The values reach further back —
   * positions were held before the trade log was kept — and a chart that
   * started at the first trade would simply omit them.
   * The benchmark is asked for the same span so the two lines start together.
   */
  const historyStart = useMemo(() => {
    const flow = firstFlowMonth(holdings);
    const recorded = Object.keys(snapshots).sort()[0];
    if (!flow) return recorded ?? null;
    if (!recorded) return flow;
    return recorded < flow ? recorded : flow;
  }, [holdings, snapshots]);

  const spanMonths = useMemo(
    () => (historyStart ? monthsSince(historyStart).length : 18),
    [historyStart],
  );

  useEffect(() => {
    // The demo fetches nothing and needs no key, so it is never missing one.
    if (isDemo()) return;
    let cancelled = false;
    fetch("/api/settings/api-keys", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((s: KeyStates) => {
        if (!cancelled) setKeysMissing(noKeysAtAll(s));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  /* ---- benchmark ---- */
  useEffect(() => {
    // Nothing is fetched in the demo; the comparison simply is not drawn.
    if (isDemo()) return;
    let cancelled = false;
    fetch(`/api/benchmark?months=${spanMonths}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((d: BenchmarkData) => {
        if (!cancelled) setBenchmark(d);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [spanMonths]);

  const data = useMemo(() => {
    const all = sortHoldingRows(holdingRows(holdings), sort.key, sort.dir);
    const closedCount = all.filter((r) => r.closed).length;
    const rows = showClosed ? all : all.filter((r) => !r.closed);
    // Derived figures describe the live portfolio, so a position closed years
    // ago never decides what the portfolio is doing now.
    const open = all.filter((r) => !r.closed);
    const series = portfolioSeries(holdings, 18);
    const exposure = holdingExposure(holdings);
    // A class's colour is its arc in the ring around the holdings.
    const classColors = classArcColors(exposure);
    const totalValue = open.reduce((s, r) => s + r.marketValue, 0);
    const totalCost = open.reduce((s, r) => s + r.costBasis, 0);
    const totalDividends = open.reduce((s, r) => s + r.totalDividends, 0);
    return {
      rows,
      closedCount,
      series,
      classColors,
      exposure,
      totalValue,
      totalCost,
      totalDividends,
    };
  }, [holdings, sort, showClosed]);

  /*
   * The whole run is computed once; the window only trims what is drawn, so
   * switching ranges is a change of view rather than of data and never
   * refetches.
   *
   * It is built whether or not any month has been closed. It used to wait for
   * recorded month-ends and fall back to today's share counts at past prices,
   * which a record with no closed months — the demo, anyone new — never
   * left: every purchase then read as money lost, since the shares it bought
   * were already counted in the months before it, and the time-weighted
   * return came out deeply negative for a portfolio that had gained. Months
   * with no record are valued from the replayed share count and each
   * holding's own monthly prices.
   */
  const snapshotsReady = useFinance((s) => s.snapshotHistoryReady);
  const allTime = useMemo(
    () => (snapshotsReady ? portfolioHistory(holdings, snapshots) : null),
    [holdings, snapshots, snapshotsReady],
  );

  const fullSeries = allTime?.points ?? data.series;

  const growthSeries = useMemo(
    () => windowed(fullSeries, growthRange, (p) => p.key),
    [fullSeries, growthRange],
  );

  const flowsByMonth = useMemo(() => netExternalFlows(holdings), [holdings]);

  /*
   * The month in progress, and the months before it for scale. The last bar
   * is this month's own figure rather than the series' last point, so the
   * headline and the highlighted bar can never disagree.
   */
  const mtd = useMemo(() => monthToDate(holdings, snapshots), [holdings, snapshots]);
  const gainBars = useMemo(() => {
    const past = monthlyGains(fullSeries, flowsByMonth).filter((g) => g.key < mtd.month);
    return [
      ...past.slice(-11),
      { key: mtd.month, label: labelMonth(mtd.month), gain: mtd.gain },
    ];
  }, [fullSeries, flowsByMonth, mtd]);

  /*
   * The three returns, always over the whole record rather than the chart's
   * window. They are here to be read against each other, and a range selector
   * would only invite the question of which of them it applied to.
   */
  const returns = useMemo(() => {
    const simple = simpleReturn(holdings, data.totalValue);
    const mwrr = portfolioMwrr(holdings, data.totalValue);
    /*
     * The month in progress is left out of the time-weighted figure. Its value
     * is today's, not a month-end's, so treating it as a completed monthly
     * return states a fraction of a month as a whole one — three weeks of a
     * good August took the all-time figure from 33% to 64%. It also put the
     * card at odds with the chart below, which stops at the last month the
     * benchmark has a close for. Both now measure completed months.
     */
    const complete =
      fullSeries.length > 1 &&
      fullSeries[fullSeries.length - 1].key === currentMonthKey()
        ? fullSeries.slice(0, -1)
        : fullSeries;
    const span = complete.length - 1;
    const chained = chainedReturns(complete, flowsByMonth);
    const twrTotal = chained[chained.length - 1] ?? null;
    const twrAnnual = twrTotal === null ? null : annualized(twrTotal, span);
    return {
      simple,
      mwrr,
      twrTotal,
      twrAnnual,
      months: span,
      through: complete[complete.length - 1]?.label ?? "",
      startKey: complete[0]?.key ?? null,
      endKey: complete[complete.length - 1]?.key ?? null,
      from: fullSeries[0]?.label ?? "",
      gap: mwrr !== null && twrAnnual !== null ? mwrr - twrAnnual : null,
    };
  }, [holdings, data.totalValue, fullSeries, flowsByMonth]);

  /*
   * XEQT over exactly the months the time-weighted row measures, so the row
   * and its comparison can never cover different periods. The chart has its
   * own range; this does not follow it.
   */
  const xeqtSameWindow = useMemo(() => {
    if (!benchmark || !returns.startKey || !returns.endKey || returns.months < 1) return null;
    const price = new Map(benchmark.series.map((p) => [p.month, p.price]));
    const p0 = price.get(returns.startKey);
    const p1 = price.get(returns.endKey);
    if (!p0 || !p1 || returns.twrTotal === null) return null;
    const total = (p1 / p0 - 1) * 100;
    const yearly = returns.months >= 12;
    const mine = yearly ? returns.twrAnnual : returns.twrTotal;
    const theirs = yearly ? annualized(total, returns.months) : total;
    if (mine === null || theirs === null) return null;
    return {
      name: benchmark.symbol.replace(/\.[A-Z]+$/, ""),
      figure: yearly ? `${fmtPct(theirs)}/yr` : fmtPct(theirs),
      gap: mine - theirs,
    };
  }, [benchmark, returns]);

  const twr = useMemo(() => {
    if (!benchmark || benchmark.series.length < 2) return null;
    const valueByMonth = new Map(fullSeries.map((p) => [p.key, p.value]));
    const priceByMonth = new Map(benchmark.series.map((p) => [p.month, p.price]));
    /*
     * Rebased to the first month of the window, not to the first month on
     * record. A time-weighted return over the last quarter has to start the
     * quarter at zero, otherwise the chart answers the all-time question on a
     * shorter x-axis.
     *
     * Months before the first holding was bought are dropped: dividing by a
     * portfolio worth nothing is not a return, it is an infinity.
     */
    const months = benchmark.series
      .map((p) => p.month)
      .filter((m) => valueByMonth.has(m) && valueByMonth.get(m)! > 0);
    const windowedMonths = windowed(months, twrRange, (m) => m);
    if (windowedMonths.length < 2) return null;
    const b0 = priceByMonth.get(windowedMonths[0])!;
    if (!b0) return null;
    /*
     * The portfolio line is chained monthly returns, not the ratio of its
     * first value to its last: deposits are not performance. The benchmark
     * needs no such treatment — an index price has no cash flows — so it stays
     * a simple ratio, and the two are finally measuring the same thing.
     */
    const windowPoints = windowedMonths.map((m) => ({
      key: m,
      label: labelMonth(m),
      value: valueByMonth.get(m)!,
      cost: 0,
    }));
    const growth = chainedReturns(windowPoints, flowsByMonth);
    const rows = windowedMonths.map((m, i) => ({
      key: m,
      label: labelMonth(m),
      portfolio: growth[i],
      benchmark: (priceByMonth.get(m)! / b0 - 1) * 100,
    }));
    const finalRow = rows[rows.length - 1];

    return {
      rows: rows as unknown as Record<string, unknown>[],
      portfolioTwr: finalRow.portfolio,
      benchmarkTwr: finalRow.benchmark,
      alpha: finalRow.portfolio - finalRow.benchmark,
      // Intervals, not points: n months of prices give n-1 monthly returns,
      // and this is the same count the returns card above reports.
      months: windowedMonths.length - 1,
      // Called by its ticker, the name people know it by, rather than the
      // fund's full legal name or "the market".
      name: benchmark.symbol.replace(/\.[A-Z]+$/, ""),
      note: benchmark.note,
    };
  }, [benchmark, fullSeries, flowsByMonth, twrRange]);

  /*
   * What the ring's key says about each position beyond its size: the same
   * per-holding figures the detailed table shows, looked up by ticker so the
   * key and the table cannot disagree about a position.
   */
  const exposureDetails = useMemo(
    () =>
      Object.fromEntries(
        data.rows.map((r) => [
          r.ticker,
          { gain: r.totalReturn, mwrr: r.mwrr, stale: staleTickers.has(r.ticker) },
        ]),
      ),
    [data.rows, staleTickers],
  );

  if (!ready) return <PageSkeleton />;

  const up = mtd.movers.filter((m) => m.gain > 0).slice(0, 3);
  const down = mtd.movers.filter((m) => m.gain < 0).slice(-2).reverse();
  const moverScale = Math.max(1, ...[...up, ...down].map((m) => Math.abs(m.gain)));
  /*
   * What the positions are worth above what they cost, and the share of the
   * bar that cost takes. Above cost the bar is cost then gain; below it, the
   * whole bar is the loss against a full-width cost.
   */
  const above = data.totalValue - data.totalCost;
  const largest = Math.max(data.totalValue, data.totalCost);
  // The bar is drawn against the larger of the two, so the tail is the gap
  // between them either way: gain above cost, shortfall below it.
  const costShare =
    largest > 0 ? (Math.min(data.totalValue, data.totalCost) / largest) * 100 : 100;

  return (
    <Shell
      title="Investments"
      subtitle={
        <span className="flex items-center gap-2">
          <span>{holdings.length} holdings · values are manually tracked</span>
          {lastPriceUpdate && (
            <span className="inline-flex items-center gap-1 text-[0.6875rem] text-ink-faint">
              <span className="inline-block h-1.5 w-1.5 rounded-full bg-positive animate-pulse" />
              Prices live {lastPriceUpdate.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
            </span>
          )}
        </span>
      }
      action={
        <div className="flex items-center gap-2">
          <Button onClick={() => setTradesOpen(true)}>
            <Plus size={15} /> Log trades
          </Button>
          {/*
            * Asks before it fetches, because this is the forced refresh: the
            * automatic one already runs on a timer and needs no button. A
            * button that quietly re-ran the same throttled refresh was the one
            * people pressed when prices looked wrong, and it was the one thing
            * that could not help them — everything it asked for was cached,
            * before the close, or out of allowance.
            */}
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setForceOpen(true)}
            disabled={priceRefreshing}
            aria-label="Refresh prices now, ignoring the usual limits"
            title="Refresh prices now — ignores the cache and the daily limits"
            aria-haspopup="dialog"
          >
            <RefreshCw size={15} className={priceRefreshing ? "animate-spin" : ""} />
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        {doubtfulRenames.length > 0 && (
          <Card className="border-amber-500/40 bg-amber-500/5 p-4">
            <p className="text-xs font-medium">Rename to the listing that answered?</p>
            <p className="mt-1 text-[0.6875rem] text-ink-faint">
              The price feed knows these only under another listing. Renaming saves a call a day,
              but something about each one looks unsafe.
            </p>
            <ul className="mt-2 space-y-2">
              {doubtfulRenames.map((r) => (
                <li key={r.from} className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="min-w-0 flex-1">
                    <strong>{r.from}</strong> answered as <strong>{r.to}</strong>
                    {" — "}
                    {r.doubt === "already-held"
                      ? `you already hold ${r.to}, so renaming would put two positions under one name. Sort it out by hand.`
                      : r.doubt === "price-jump"
                        ? `its price is more than a quarter away from the last one, so ${r.to} may be a different security.`
                        : `there is no earlier price to check ${r.to} against.`}
                  </span>
                  {r.doubt !== "already-held" && (
                    <Button
                      size="sm"
                      onClick={() => {
                        renameListing(r.from, r.to);
                        setDoubtfulRenames((prev) => prev.filter((x) => x.from !== r.from));
                      }}
                    >
                      Rename to {r.to}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      keepListing(r);
                      setDoubtfulRenames((prev) => prev.filter((x) => x.from !== r.from));
                    }}
                  >
                    Keep {r.from}
                  </Button>
                </li>
              ))}
            </ul>
          </Card>
        )}
        {(staleTickers.size > 0 || keysMissing) && (
          <Card className="border-amber-500/40 bg-amber-500/5 p-4">
            <p className="text-sm font-medium text-amber-400">
              {keysMissing
                ? "Prices are not being updated"
                : `${staleTickers.size} price${staleTickers.size === 1 ? "" : "s"} not updated today`}
            </p>
            <p className="mt-1 text-xs text-ink-dim">
              {keysMissing ? (
                <>
                  No market-data key has been added, so nothing here can be
                  priced: every holding shows the last price it was given.{" "}
                  <Link
                    href="/settings"
                    className="font-medium text-amber-400 underline underline-offset-2 hover:text-amber-300"
                  >
                    Add a key in Settings
                  </Link>
                  . Both providers have a free plan.{" "}
                </>
              ) : null}
              {keysMissing ? null : "Showing the last known price for these holdings. "}
              {/*
                * The daily cap is named only when it is actually the cause.
                * Staleness now covers both providers, and a Twelve Data ticker
                * that failed to quote has nothing to do with the EODHD
                * allowance — saying so would send you looking in the wrong
                * place, or waiting for a reset that changes nothing.
                */}
              {keysMissing
                ? null
                : quota && quota.remaining === 0
                  ? `The EODHD free plan allows ${quota.limit} price lookups a day and all ${quota.used} have been used; they reset at ${new Date(quota.resetsAt).toLocaleString()}. `
                  : "They update on the next successful refresh. "}
            </p>

            {/*
              * Opens the same dialog as the header button. Offered here too
              * because this is the moment it is worth offering: an ordinary
              * refresh has already run and left these prices as they were.
              * One confirmation, reached two ways, so the two cannot drift.
              */}
            <button
              type="button"
              hidden={keysMissing}
              onClick={() => setForceOpen(true)}
              disabled={priceRefreshing}
              aria-haspopup="dialog"
              className="mt-3 inline-flex items-center gap-1.5 text-xs font-medium text-amber-400 underline underline-offset-2 hover:text-amber-300 disabled:opacity-50"
            >
              <Zap size={13} /> Fetch them anyway
            </button>
          </Card>
        )}
        <PendingRewards />
        {/*
          * The month in progress, first and largest: what the portfolio has
          * earned since the last month-end. Earned, not "changed": money added
          * this month is left out, so a month of contributions is not mistaken
          * for a good month in the market. Beside it, the eleven months before
          * it, and the positions that moved this one.
          */}
        <div className="grid gap-4 lg:grid-cols-4">
          <Card className="p-5 sm:p-6 lg:col-span-2">
            <div>
              <p className="flex items-center gap-1.5 text-xs font-medium text-ink-dim">
                <CalendarDays size={14} className="text-ink-faint" />
                {labelMonth(mtd.month)} so far
              </p>
              <p
                className={cn(
                  "mt-2 text-4xl font-semibold tracking-tight tabular-nums sm:text-5xl",
                  mtd.gain >= 0 ? "text-positive" : "text-negative",
                )}
              >
                {fmtSignedCAD(mtd.gain)}
              </p>
              <p className="mt-2 flex flex-wrap items-center gap-2 text-sm text-ink-dim">
                {mtd.pct !== null ? (
                  <Badge tone={mtd.gain >= 0 ? "positive" : "negative"}>
                    {mtd.gain >= 0 ? "▲" : "▼"} {Math.abs(mtd.pct).toFixed(1)}%
                  </Badge>
                ) : null}
                earned since the end of {labelMonth(previousMonthKey(mtd.month))}
              </p>
              {/*
                * The whole portfolio under the month, smaller: what it is worth,
                * what it cost, and the gap between them. The bar is that gap —
                * the filled part is what the positions cost, the rest is what
                * they have gained (or, below cost, the shortfall).
                */}
              <div className="mt-5 border-t border-line pt-4">
                <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                  <p className="flex items-baseline gap-2">
                    <span className="text-xs text-ink-faint">Portfolio value</span>
                    <span className="text-xl font-semibold tracking-tight tabular-nums text-ink">
                      {fmtCAD(data.totalValue)}
                    </span>
                  </p>
                  <p className="text-xs text-ink-faint">
                    <span
                      className={cn(
                        "font-medium tabular-nums",
                        above >= 0 ? "text-positive" : "text-negative",
                      )}
                    >
                      {fmtSignedCAD(above)}
                    </span>{" "}
                    on <span className="tabular-nums text-ink-dim">{fmtCAD(data.totalCost)}</span> invested
                  </p>
                </div>
                <div
                  className="mt-2 flex h-1.5 overflow-hidden rounded-full bg-elevated"
                  role="img"
                  aria-label={`${fmtCAD(data.totalCost)} invested, now worth ${fmtCAD(data.totalValue)}`}
                >
                  <span
                    className="bg-ink-faint/60"
                    style={{ width: `${Math.min(100, costShare)}%` }}
                  />
                  <span
                    className={above >= 0 ? "bg-positive" : "bg-negative"}
                    style={{ width: `${Math.max(0, 100 - costShare)}%` }}
                  />
                </div>
              </div>
            </div>
          </Card>

          {/* As tall as the cards either side, the bars filling it. */}
          <Card className="flex flex-col p-5 sm:p-6">
            <span className="text-xs font-medium text-ink-dim">
              Monthly gain
            </span>
            <div className="mt-3 min-h-[150px] flex-1">
              <MonthGainBars data={gainBars} fmt={(n) => fmtSignedCAD(n)} height="100%" />
            </div>
          </Card>

          {/*
            * The positions that moved the month, up and down, by what they
            * earned in dollars — a small position doubling moves less money
            * than a large one slipping. Each bar is against the largest move
            * shown, so the rows compare with one another.
            */}
          <Card className="p-5 sm:p-6">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-ink-dim">Top movers this month</span>
              <TrendingUp size={16} className="text-ink-faint" />
            </div>
            {up.length + down.length === 0 ? (
              <p className="mt-6 text-xs text-ink-faint">Nothing has moved yet this month.</p>
            ) : (
              <div className="-mx-1.5 mt-3 space-y-0.5">
                {up.map((m) => (
                  <FactRow
                    key={m.ticker}
                    name={m.name || m.ticker}
                    figure={`${fmtSignedCAD(m.gain)}${m.pct !== null ? ` · ${fmtPct(m.pct)}` : ""}`}
                    share={(Math.abs(m.gain) / moverScale) * 100}
                    tone="positive"
                  />
                ))}
                {down.length > 0 && up.length > 0 ? (
                  <div className="flex items-center gap-1.5 px-1.5 pt-2 text-[0.625rem] uppercase tracking-wider text-ink-faint">
                    <TrendingDown size={11} /> Down
                  </div>
                ) : null}
                {down.map((m) => (
                  <FactRow
                    key={m.ticker}
                    name={m.name || m.ticker}
                    figure={`${fmtSignedCAD(m.gain)}${m.pct !== null ? ` · ${fmtPct(m.pct)}` : ""}`}
                    share={(Math.abs(m.gain) / moverScale) * 100}
                    tone="negative"
                  />
                ))}
              </div>
            )}
          </Card>
        </div>

        {/* Then how it got here. */}
        <Card>
          <CardHeader
            title="Portfolio growth"
            subtitle={`Market value vs invested cost · ${rangeLabel(growthRange, growthSeries)}`}
            action={
              <Segmented
                options={RANGE_OPTIONS}
                value={growthRange}
                onChange={setGrowthRange}
              />
            }
          />
          <div className="px-3 pb-4">
            <SeriesChart
              data={growthSeries as unknown as Record<string, unknown>[]}
              xKey="label"
              series={[
                { key: "value", name: "Market value", color: "#22d3ee" },
                { key: "cost", name: "Cost basis", color: "#6e6e79", kind: "line", dashed: true },
              ]}
              height={300}
              yFmt={fmtCompact}
            />
            {allTime && allTime.unpriced.length > 0 && (
              <p className="mt-2 text-center text-[0.6875rem] text-ink-faint">
                No price history for {allTime.unpriced.join(", ")} — valued at
                book cost for the months held.
              </p>
            )}
          </div>
        </Card>

        {/*
          * One card for the holdings, two ways of reading them.
          *
          * Simple is the ring with its key as the list: each position's colour,
          * name, class, value, what it made, how fast, and its share. The
          * ring and a separate holdings list used to sit one above the other
          * naming the same positions twice. Detailed swaps the whole card for
          * the full table — shares, cost, price, dividends, weight and the
          * per-account lots — for when those are the question.
          */}
        <Card>
          <CardHeader
            title="Holdings"
            subtitle={
              holdingView === "simple"
                ? `${data.exposure.length} positions, grouped by class`
                : "Every figure per position · click a column to sort"
            }
            action={
              <div className="flex flex-wrap items-center justify-end gap-2">
                {holdingView === "detailed" && data.closedCount > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowClosed((v) => !v)}
                    className="rounded-md px-2 py-1 text-[0.6875rem] font-medium text-ink-faint hover:bg-elevated hover:text-ink"
                  >
                    {showClosed ? "Hide closed" : `+ ${data.closedCount} closed`}
                  </button>
                )}
                <Segmented<HoldingView>
                  options={HOLDING_VIEWS}
                  value={holdingView}
                  onChange={chooseHoldingView}
                />
              </div>
            }
          />
          {holdingView === "simple" ? (
            <div className="px-5 pb-5">
              {data.exposure.length > 0 ? (
                <ExposurePie
                  data={data.exposure}
                  height={320}
                  fmt={(n) => fmtCAD(n)}
                  legend="right"
                  details={exposureDetails}
                  order="class"
                />
              ) : (
                <p className="py-16 text-center text-xs text-ink-faint">
                  No holdings yet — use Log trades above to record your first.
                </p>
              )}
            </div>
          ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-line text-left text-[0.625rem] uppercase tracking-wider text-ink-faint">
                  <SortHeader label="Position" sortKey="name" sort={sort} onSort={toggleSort} />
                  {/* Sorting by class falls through to value, so it reads as
                      the classes in turn and, inside each, largest first. */}
                  <SortHeader label="Class" sortKey="assetClass" sort={sort} onSort={toggleSort} className="hidden sm:table-cell" />
                  <SortHeader label="Shares" sortKey="shares" sort={sort} onSort={toggleSort} align="right" className="hidden md:table-cell" />
                  <SortHeader label="Avg cost" unit="(CAD)" sortKey="avgCostCAD" sort={sort} onSort={toggleSort} align="right" className="hidden md:table-cell" />
                  <SortHeader label="Price" unit="(CAD)" sortKey="priceCAD" sort={sort} onSort={toggleSort} align="right" />
                  <SortHeader label="Value" unit="(CAD)" sortKey="marketValue" sort={sort} onSort={toggleSort} align="right" />
                  <SortHeader label="Dividends" sortKey="totalDividends" sort={sort} onSort={toggleSort} align="right" className="hidden lg:table-cell" />
                  <SortHeader label="Gain" sortKey="totalReturn" sort={sort} onSort={toggleSort} align="right" />
                  <SortHeader label="MWRR" sortKey="mwrr" sort={sort} onSort={toggleSort} align="right" />
                  <SortHeader label="Weight" sortKey="weightPct" sort={sort} onSort={toggleSort} className="hidden xl:table-cell" />
                  <th className="px-3 py-2.5 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map((r) => {
                  /*
                   * A security held in several accounts keeps its sold-off lots
                   * out of the breakdown on the same terms as the table itself:
                   * hidden by default, shown when closed positions are shown.
                   * The row's own totals still count them — a realized gain
                   * pooled across accounts is the point of pooling — so this
                   * hides the line, never the money.
                   */
                  const lots = showClosed ? r.lots : r.lots.filter((l) => l.shares > 0);
                  // Counted after the filter, so a position left in one account
                  // reads and behaves as the single holding it now is.
                  const pooled = lots.length > 1;
                  const open = expanded.has(r.ticker);
                  return (
                  <Fragment key={r.ticker}>
                  <tr
                    className={cn(
                      "border-b border-line/50 transition-colors last:border-0 hover:bg-elevated/60",
                      pooled && "cursor-pointer",
                      r.closed && "opacity-60",
                    )}
                    onClick={pooled ? () => toggleExpanded(r.ticker) : undefined}
                  >
                    <td className="px-3 py-2.5">
                      <span className="flex items-center gap-2">
                        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-elevated text-[0.5625rem] font-bold tracking-wide text-brand">
                          {r.ticker.slice(0, 3)}
                        </span>
                        <span className="min-w-0">
                          <span className="flex items-center gap-1 font-semibold text-ink">
                            <span className="truncate">{r.name || r.ticker}</span>
                            {pooled && (
                              <ChevronRight
                                size={12}
                                className={cn(
                                  "shrink-0 text-ink-faint transition-transform",
                                  open && "rotate-90",
                                )}
                              />
                            )}
                          </span>
                          <span className="flex items-center gap-1 text-ink-faint">
                            <span className="truncate max-w-[100px]">{r.ticker}</span>
                            {r.closed && (
                              <span
                                className="shrink-0 rounded bg-elevated px-1 py-px text-[0.5rem] font-medium text-ink-faint"
                                title="Every share has been sold. Kept for the record of the realized gain and the dividends it paid."
                              >
                                CLOSED
                              </span>
                            )}
                            {/* One tag per account the security sits in. */}
                            {r.accountIds.map((id) => (
                              <span
                                key={id}
                                className="shrink-0 rounded bg-elevated px-1 py-px text-[0.5rem] font-medium text-ink-faint"
                              >
                                {accountLabel(id)}
                              </span>
                            ))}
                            {staleTickers.has(r.ticker) && (
                              <span
                                className="shrink-0 rounded bg-amber-500/15 px-1 py-px text-[0.5rem] font-medium text-amber-400"
                                title="Last known price — the daily EODHD limit is used up, this updates automatically after 00:00 GMT"
                              >
                                STALE
                              </span>
                            )}
                            {r.currency === "USD" && (
                              /* Not amber: that is what STALE uses, and a
                                 listing currency is a fact about the security,
                                 not a warning about its price. */
                              <span className="shrink-0 rounded bg-info/15 px-1 py-px text-[0.5rem] font-medium text-info">
                                USD
                              </span>
                            )}
                          </span>
                        </span>
                      </span>
                    </td>
                    <td className="hidden px-3 py-2.5 sm:table-cell">
                      <span className="flex items-center gap-1.5 whitespace-nowrap text-ink-dim">
                        <span
                          className="h-2 w-2 shrink-0 rounded-full"
                          style={{
                            backgroundColor:
                              data.classColors[r.assetClass] ?? "var(--ink-faint)",
                          }}
                        />
                        {r.assetClass}
                      </span>
                    </td>
                    <td className="hidden px-3 py-2.5 text-right tabular-nums md:table-cell">
                      {r.shares.toLocaleString("en-US")}
                    </td>
                    <td className="hidden px-3 py-2.5 text-right tabular-nums text-ink-dim md:table-cell">
                      {fmtCAD(r.avgCostCAD, 2)}
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums">
                      {fmtCAD(r.priceCAD, 2)}
                    </td>
                    <td className="px-3 py-2.5 text-right font-semibold tabular-nums">
                      {fmtCAD(r.marketValue)}
                    </td>
                    <td className="hidden px-3 py-2.5 text-right tabular-nums text-ink-dim lg:table-cell">
                      {r.totalDividends > 0 ? (
                        <span className="text-positive">{fmtCAD(r.totalDividends)}</span>
                      ) : (
                        <span className="text-ink-faint">—</span>
                      )}
                    </td>
                    <td
                      className={
                        "px-3 py-2.5 text-right tabular-nums font-medium " +
                        (r.totalReturn >= 0 ? "text-positive" : "text-negative")
                      }
                    >
                      {fmtSignedCAD(r.totalReturn)}
                    </td>
                    <td
                      className={cn(
                        "px-3 py-2.5 text-right tabular-nums font-medium",
                        r.mwrr === null
                          ? "text-ink-faint"
                          : r.mwrr >= 0
                            ? "text-positive"
                            : "text-negative",
                      )}
                    >
                      {/* A dash, not a zero: no trade history means the return
                          is unknown, which is not the same as no return. */}
                      {r.mwrr === null ? (
                        <span title="No trade history for this position — import trades or log them to measure a return">
                          —
                        </span>
                      ) : (
                        fmtPct(r.mwrr)
                      )}
                    </td>
                    <td className="hidden px-3 py-2.5 xl:table-cell">
                      <div className="flex items-center gap-2">
                        <Progress value={r.weightPct} max={100} className="w-20" />
                        <span className="w-10 text-right text-[0.6875rem] tabular-nums text-ink-faint">
                          {r.weightPct.toFixed(1)}%
                        </span>
                      </div>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-right">
                      {/*
                        * The pencil edits the security — ticker, name, asset
                        * class — which is the same in every account holding it,
                        * so a pooled row can be edited from here directly and
                        * the change reaches all of its lots.
                        */}
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`Edit ${r.ticker}`}
                        onClick={() => {
                          setEditing(lots[0]);
                          setFormOpen(true);
                        }}
                      >
                        <Pencil size={14} />
                      </Button>
                    </td>
                  </tr>
                  {pooled &&
                    open &&
                    lots.map((lot) => (
                      <tr key={lot.id} className="border-b border-line/50 bg-elevated/30 last:border-0">
                        <td className="py-2 pl-12 pr-3">
                          <span className="text-[0.6875rem] text-ink-dim">
                            {accountLabel(lot.accountId)}
                          </span>
                          {lot.shares <= 0 && (
                            <span className="ml-1 rounded bg-elevated px-1 py-px text-[0.5rem] font-medium text-ink-faint">
                              CLOSED
                            </span>
                          )}
                        </td>
                        {/* The class belongs to the security, not the lot. */}
                        <td className="hidden px-3 py-2 sm:table-cell" />
                        <td className="hidden px-3 py-2 text-right tabular-nums text-ink-dim md:table-cell">
                          {lot.shares.toLocaleString("en-US")}
                        </td>
                        <td className="hidden px-3 py-2 text-right tabular-nums text-ink-dim md:table-cell">
                          {fmtCAD(lot.avgCostCAD ?? lot.avgCost, 2)}
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums text-ink-dim">
                          {fmtCAD(lot.priceCAD ?? lot.price, 2)}
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums text-ink-dim">
                          {fmtCAD(lot.shares * (lot.priceCAD ?? lot.price))}
                        </td>
                        <td className="hidden px-3 py-2 lg:table-cell" />
                        <td className="px-3 py-2" />
                        <td className="px-3 py-2" />
                        <td className="hidden px-3 py-2 xl:table-cell" />
                        {/*
                          * No pencil per account. Everything the form edits is
                          * a property of the security and saves to every
                          * account at once, so a pencil here would promise a
                          * per-account edit that does not exist.
                          */}
                        <td className="px-3 py-2" />
                      </tr>
                    ))}
                  </Fragment>
                  );
                })}
                {data.rows.length === 0 && (
                  <tr>
                    <td colSpan={11} className="py-12 text-center text-xs text-ink-faint">
                      No holdings yet — use Log trades above to record your first.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          )}
        </Card>

        {/*
          * Then whether it was any good: the three returns, and beside them
          * the time-weighted one racing XEQT. The Time-weighted row carries its
          * own XEQT comparison over the same months; the chart has its own
          * range, so the two cards never pretend to cover one period.
          */}
        <div className={cn("grid gap-4", twr && "lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]")}>
          <Card className="min-w-0">
            <CardHeader title="Returns" subtitle={`Since ${returns.from}`} />
            <div className="px-5 pb-5">

              <dl className="divide-y divide-line">
                {[
                  {
                    term: "Simple",
                    meaning: "What you put in against what it is worth",
                    value: returns.simple.pct === null ? "—" : fmtPct(returns.simple.pct),
                    sign: returns.simple.pct ?? 0,
                  },
                  {
                    term: "Money-weighted",
                    meaning: "What your dollars earned, counting when each arrived",
                    value: returns.mwrr === null ? "—" : `${fmtPct(returns.mwrr)}/yr`,
                    sign: returns.mwrr ?? 0,
                  },
                  {
                    term: "Time-weighted",
                    meaning: "How the holdings did, with deposits removed",
                    value: returns.twrAnnual === null ? "—" : `${fmtPct(returns.twrAnnual)}/yr`,
                    sign: returns.twrAnnual ?? 0,
                    compare: xeqtSameWindow,
                  },
                ].map((r) => (
                  <div key={r.term} className="flex items-baseline gap-3 py-2.5">
                    <div className="min-w-0 flex-1">
                      <dt className="text-xs font-medium text-ink">{r.term}</dt>
                      <p className="truncate text-[0.6875rem] text-ink-faint">{r.meaning}</p>
                      {"compare" in r && r.compare ? (
                        <p className="mt-0.5 text-[0.6875rem] text-ink-dim">
                          {r.compare.name} {r.compare.figure} ·{" "}
                          <span
                            className={cn(
                              "font-medium",
                              r.compare.gap >= 0 ? "text-positive" : "text-negative",
                            )}
                          >
                            {Math.abs(r.compare.gap).toFixed(1)} points{" "}
                            {r.compare.gap >= 0 ? "ahead" : "behind"}
                          </span>
                        </p>
                      ) : null}
                    </div>
                    <dd
                      className={cn(
                        "shrink-0 text-lg font-semibold tabular-nums",
                        r.sign >= 0 ? "text-positive" : "text-negative",
                      )}
                    >
                      {r.value}
                    </dd>
                  </div>
                ))}
              </dl>

              {returns.gap !== null && (
                <p className="mt-3 text-xs leading-relaxed text-ink-dim">
                  {Math.abs(returns.gap) < 1
                    ? "Your money and your holdings returned about the same: the timing of your contributions made little difference."
                    : returns.gap < 0
                      ? `Your money earned ${Math.abs(returns.gap).toFixed(1)} points a year less than the holdings did — more went in before the falls than before the rises.`
                      : `Your money earned ${returns.gap.toFixed(1)} points a year more than the holdings did — you tended to add money before the rises.`}
                </p>
              )}

              <details className="group mt-3">
                <summary className="flex cursor-pointer list-none items-center gap-1 text-xs font-medium text-brand">
                  <ChevronRight
                    size={12}
                    className="transition-transform group-open:rotate-90"
                    aria-hidden
                  />
                  What these mean
                </summary>
                <div className="mt-2 space-y-2 text-[0.6875rem] leading-relaxed text-ink-faint">
                  <p>
                    <span className="font-medium text-ink-dim">Simple</span> —{" "}
                    {fmtCAD(returns.simple.contributed)} in, {fmtCAD(returns.simple.returned)} in
                    dividends, {fmtCAD(returns.simple.held)} held.
                    {returns.simple.grossSold > 0
                      ? ` That is ${fmtCAD(returns.simple.grossBought)} of purchases less ${fmtCAD(returns.simple.grossSold)} of sale proceeds that paid for some of them.`
                      : ""}{" "}
                    It ignores time entirely, so the same figure could be one good year or
                    five slow ones.
                  </p>
                  <p>
                    <span className="font-medium text-ink-dim">Money-weighted</span> — money
                    added just before a fall drags it down; money added before a rise lifts
                    it. It is your return, and the one you cannot compare to an index: the
                    index never had your deposits.
                  </p>
                  <p>
                    <span className="font-medium text-ink-dim">Time-weighted</span> —{" "}
                    {returns.twrTotal === null
                      ? ""
                      : `${fmtPct(returns.twrTotal)} in total over ${returns.months} months, through ${returns.through}. `}
                    It ignores when money moved, so it judges what you bought rather than
                    when — which is why it is the one set against the market.
                  </p>
                </div>
              </details>
            </div>
          </Card>

          {twr ? (
            <Card className="min-w-0">
              <CardHeader
                title={`Against ${twr.name}`}
                subtitle="Time-weighted · deposits and withdrawals removed"
                action={
                  <Segmented options={RANGE_OPTIONS} value={twrRange} onChange={setTwrRange} />
                }
              />
              <div className="px-3 pb-4">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-1 pb-2">
                  <span className="flex items-center gap-2 text-xs text-ink-dim">
                    <span className="h-2 w-2 rounded-full bg-cyan-400" />
                    Your holdings{" "}
                    <span className="font-medium text-ink">{fmtPct(twr.portfolioTwr)}</span>
                  </span>
                  <span className="flex items-center gap-2 text-xs text-ink-dim">
                    <span className="h-2 w-2 rounded-full bg-amber-400" />
                    {twr.name}{" "}
                    <span className="font-medium text-ink">{fmtPct(twr.benchmarkTwr)}</span>
                  </span>
                </div>
                <TwrChart data={twr.rows} height={280} benchmarkName="XEQT" />
              </div>
            </Card>
          ) : null}
        </div>
      </div>

      {/*
        * The batch trade sheet, in a dialog rather than a card at the foot of
        * the page.
        *
        * It is the one thing here that writes rather than reads, and it sat
        * below a table of every holding — several screens down from the button
        * that would send you looking for it. Mounted only while open, so each
        * opening starts on an empty sheet, and closing on completion returns
        * to the holdings the trade just changed.
        */}
      {/*
        * A dialog rather than a panel on the page, because it asks a question
        * and waits for the answer. Opened from the header button and from the
        * stale-prices card, and it has to say the same thing either way — an
        * inline section could only appear where it was written, so the second
        * entry point would have needed a second copy of the warning.
        */}
      <Modal
        open={forceOpen}
        onClose={() => setForceOpen(false)}
        title={`Fetch ${forceCount} price${forceCount === 1 ? "" : "s"} now?`}
      >
        <p className="text-xs leading-relaxed text-ink-dim">
          This ignores the limits that normally hold a refresh back:
        </p>
        <ul className="mt-2 space-y-1 text-xs leading-relaxed text-ink-dim">
          <li>
            • Asks Twelve Data and EODHD for every open position, rather than
            only the ones due a refresh.
          </li>
          <li>
            • Ignores the cache, so a price fetched minutes ago is fetched
            again.
          </li>
          <li>
            • Ignores the rule that end-of-day prices are only worth buying
            after the market closes.
          </li>
          <li>
            • Spends past the daily allowance if it has to.{" "}
            {quota
              ? `EODHD has ${quota.remaining} of ${quota.limit} calls left today.`
              : ""}
          </li>
        </ul>
        <p className="mt-3 text-xs leading-relaxed text-ink-faint">
          What it spends is recorded, so the automatic refresh has that much
          less for the rest of the day. Going over the allowance may mean the
          provider refuses further calls until it resets
          {quota ? ` at ${new Date(quota.resetsAt).toLocaleString()}` : ""}.
        </p>
        <div className="mt-4 flex items-center gap-2">
          <Button onClick={forceRefresh} disabled={priceRefreshing}>
            <Zap size={14} /> Fetch now
          </Button>
          <Button variant="ghost" onClick={() => setForceOpen(false)}>
            Cancel
          </Button>
        </div>
      </Modal>

      {tradesOpen && (
        <Modal
          open
          onClose={() => setTradesOpen(false)}
          title="Log trades"
          size="2xl"
        >
          <p className="mb-4 text-xs text-ink-dim">
            Record buys, sells, and dividends. A ticker you have never held asks
            for its details on submit.
          </p>
          <TradeEntry onComplete={() => setTradesOpen(false)} />
        </Modal>
      )}

      <HoldingForm
        open={formOpen}
        initial={editing}
        onClose={() => {
          setFormOpen(false);
          setEditing(null);
        }}
      />
    </Shell>
  );
}

/** Listing renames a person declined, so the same question is not asked at every refresh. */
const KEPT_LISTINGS_KEY = "aurum.listings.kept";

function readKeptListings(): Set<string> {
  try {
    const raw = localStorage.getItem(KEPT_LISTINGS_KEY);
    const list: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(list) ? list.filter((k): k is string => typeof k === "string") : []);
  } catch {
    return new Set();
  }
}

function keepListing(r: ListingRename): void {
  try {
    const kept = readKeptListings().add(`${r.from}>${r.to}`);
    localStorage.setItem(KEPT_LISTINGS_KEY, JSON.stringify([...kept]));
  } catch {
    // Storage unavailable: the question comes back at the next refresh.
  }
}

