import { handle } from "@/db/http";
import { readPriceCache, recordPrices } from "@/db/price-cache";
import {
  eodhdLastFetched,
  eodhdUsage,
  recordEodhdFetched,
  reserveEodhdCalls,
} from "@/db/eodhd";
import { selectEodhdDue, utcDay } from "@/lib/eodhd-quota";
import {
  priceSource,
  staleTickers,
  eodhdFallbackSymbol,
  toEodhdSymbol,
  toTwelveDataSymbol,
  toUsdCryptoSymbol,
  twelveDataPrice,
} from "@/lib/market";
import { usdCadRate } from "@/lib/fx";
import { reserveTwelveDataCredits, twelveDataUsage } from "@/db/twelvedata";
import type { AssetClass, Currency } from "@/lib/types";
import { apiKeys } from "@/db/api-keys";

export const dynamic = "force-dynamic";

/*
 * The keys are read per request, not at import: they are settings now, so a
 * key saved on the settings page takes effect on the next refresh rather than
 * the next deployment. See src/db/api-keys.ts.
 */

/* ── Twelve Data (US equities + crypto + FX, batch endpoint, free 800/day) ── */

async function fetchTwelveData(
  userId: string,
  items: { ticker: string; symbol: string }[],
  key: string,
  force = false,
): Promise<Map<string, number>> {
  if (items.length === 0 || !key) return new Map();
  const out = new Map<string, number>();
  // Batch in chunks that fit the remaining per-minute Quota; reserve credits
  // only for what we actually send, so a burst never exceeds 8/min.
  const CHUNK = 8;
  for (let start = 0; start < items.length; start += CHUNK) {
    const chunk = items.slice(start, start + CHUNK);
    if (!(await reserveTwelveDataCredits(userId, chunk.length, new Date(), force))) {
      console.warn(
        `[prices] Twelve Data skipped (rate/quota): ${chunk.length} credit(s)`,
      );
      break; // stop; remaining credits are budgeted out for now
    }
    const symbols = chunk.map((i) => i.symbol).join(",");
    let prices: Map<string, number>;
    try {
      const res = await fetch(
        `https://api.twelvedata.com/price?symbol=${encodeURIComponent(symbols)}&apikey=${encodeURIComponent(key)}`,
        { signal: AbortSignal.timeout(10_000) },
      );
      if (!res.ok) {
        console.warn(`[prices] Twelve Data ${res.status}`);
        break;
      }
      const data = (await res.json()) as unknown;
      prices = new Map();
      for (const item of chunk) {
        const raw = twelveDataPrice(data, item.symbol, chunk.length);
        const px = raw != null ? parseFloat(raw) : NaN;
        if (Number.isFinite(px) && px > 0) {
          prices.set(item.ticker, Math.round(px * 100) / 100);
        }
      }
    } catch {
      break;
    }
    for (const [ticker, price] of prices) out.set(ticker, price);
    // Pace chunks so multiple chunks never exceed the per-minute budget anyway,
    // and to be polite to the API.
    if (start + CHUNK < items.length) await new Promise((r) => setTimeout(r, 250));
  }
  return out;
}

/* ── EODHD (Canadian equities, free 20/day, EOD only) ── */

/** One symbol's last close; `missing` when EODHD says it has no such symbol. */
async function fetchEodhdClose(symbol: string, token: string): Promise<number | "missing" | null> {
  const to = new Date();
  const from = new Date(to);
  from.setDate(from.getDate() - 7);
  const fmt = (d: Date) => d.toISOString().slice(0, 10);
  try {
    const url = `https://eodhd.com/api/eod/${encodeURIComponent(symbol)}?api_token=${encodeURIComponent(token)}&fmt=json&period=1d&from=${fmt(from)}&to=${fmt(to)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (res.status === 404) return "missing";
    if (!res.ok) {
      console.warn(`[prices] EODHD ${res.status} for ${symbol}`);
      return null;
    }
    const data = (await res.json()) as
      | { close?: number }[]
      | { Message?: string };
    if (!Array.isArray(data) || data.length === 0) return null;
    const px = data[data.length - 1]?.close;
    return px != null && Number.isFinite(px) && px > 0 ? Math.round(px * 100) / 100 : null;
  } catch {
    console.warn(`[prices] EODHD fetch failed for ${symbol}`);
    return null;
  }
}

async function fetchEodhd(
  items: { ticker: string; symbol: string }[],
  token: string,
  userId: string,
  now: Date,
  force: boolean,
): Promise<{ prices: Map<string, number>; listings: Map<string, string> }> {
  const out = new Map<string, number>();
  /** Tickers EODHD answered for only under their fallback symbol, and that symbol. */
  const listings = new Map<string, string>();
  if (items.length === 0 || !token) return { prices: out, listings };

  /*
   * Every ticker reached for is recorded, whether or not a price came back.
   *
   * Recording only successes meant a symbol the provider cannot price — a
   * delisted holding, a wrong suffix — went back into the queue on the very
   * next poll and spent another call, every hour, until the day's twenty were
   * gone. Twenty calls for two prices. A failure now waits for tomorrow, which
   * is also what a stale price is supposed to mean.
   */
  const attempted: string[] = [];

  const retry: { ticker: string; symbol: string }[] = [];

  for (const item of items) {
    attempted.push(item.ticker);
    const px = await fetchEodhdClose(item.symbol, token);
    if (typeof px === "number") out.set(item.ticker, px);
    const fallback = px === "missing" ? eodhdFallbackSymbol(item.symbol) : null;
    if (fallback) retry.push({ ticker: item.ticker, symbol: fallback });
    if (items.length > 1) await new Promise((r) => setTimeout(r, 250));
  }

  /*
   * A retry is a call of its own, so it is reserved like any other: the
   * allowance the caller reserved covered one call per ticker, not two.
   * The page renames such a holding to the symbol that answered (see
   * `listingRenames`), so the second call is spent once, not every day.
   */
  const extra = retry.length > 0 ? await reserveEodhdCalls(userId, retry.length, now, undefined, force) : 0;
  for (const item of retry.slice(0, extra)) {
    const px = await fetchEodhdClose(item.symbol, token);
    if (typeof px === "number") {
      out.set(item.ticker, px);
      listings.set(item.ticker, item.symbol);
      console.warn(`[prices] EODHD knows ${item.ticker} only as ${item.symbol}`);
    }
  }

  await recordEodhdFetched(attempted);
  return { prices: out, listings };
}

/* ── End-of-day gating for EODHD ── */

// North American equities close at 16:00 Eastern. EODHD only publishes the
// daily bar after the close, so we only fetch after that time. The polling
// loop (hourly) will then capture the day's close exactly once, and the
// 24h cache keeps it from being re-fetched until the next day's close.

const CLOSE_HOUR_ET = 16;

function isAfterMarketClose(now: Date): boolean {
  // 4pm Eastern (Toronto) is our close boundary.
  const est = new Date(
    now.toLocaleString("en-US", { timeZone: "America/Toronto" }),
  );
  const hour = est.getHours();
  const minute = est.getMinutes();
  return hour > CLOSE_HOUR_ET || (hour === CLOSE_HOUR_ET && minute >= 0);
}

/* ── Persisted cache with per-source TTL ── */

/*
 * The cache lives in the database, not in this process. Held here it was empty
 * after every restart, so each deploy made every ticker look unfetched and the
 * next page load re-bought the whole portfolio. See `src/db/price-cache.ts`.
 */

const CACHE_TTL: Record<string, number> = {
  twelvedata: 5 * 60_000,   // 5 minutes — real-time during market hours
  eodhd: 24 * 60 * 60_000,  // 24 hours — EOD data doesn't change intraday
};

/* ── GET handler ── */

export async function GET(req: Request) {
  return handle(async (user) => {
    const keys = await apiKeys(user.id);
    const url = new URL(req.url);
    const tickers = (url.searchParams.get("tickers") ?? "")
      .split(",")
      .map((t) => t.trim().toUpperCase())
      .filter(Boolean)
      .slice(0, 30);
    const classesRaw = url.searchParams.get("classes") ?? "";
    const currenciesRaw = url.searchParams.get("currencies") ?? "";
    const classes = classesRaw.split(",").map((c) => c.trim());
    const currencies = currenciesRaw.split(",").map((c) => c.trim());
    /*
     * A refresh the user asked for, rather than one the page asked for on its
     * own schedule.
     *
     * Three things hold an automatic refresh back, and this lifts all three:
     * the stored price cache, the rule that EOD data is only worth buying
     * after the close, and the providers' daily and per-minute allowances. Each
     * exists to stop the app spending an allowance quietly; none is a reason to
     * refuse someone who has been shown the cost and asked for it anyway.
     *
     * The spend is still written to both ledgers, so what it took is visible
     * and the next automatic refresh sees a smaller allowance.
     */
    const force = url.searchParams.get("force") === "1";

    if (tickers.length === 0) {
      return { prices: {} as Record<string, number>, ts: Date.now() };
    }

    const now = Date.now();
    const nowDate = new Date(now);
    const afterClose = isAfterMarketClose(nowDate);

    const twelveDataItems: {
      ticker: string;
      symbol: string;
      assetClass: AssetClass;
      currency: Currency;
    }[] = [];
    const eodhdItems: { ticker: string; symbol: string }[] = [];
    const cachedPrices: Record<string, number> = {};
    const priceCache = await readPriceCache();

    for (let i = 0; i < tickers.length; i++) {
      const ac = (classes[i] ?? "US Equity") as AssetClass;
      const cu = (currencies[i] ?? "USD") as Currency;

      const cached = priceCache.get(tickers[i]);
      const source = priceSource(tickers[i]);
      const ttl = CACHE_TTL[source] ?? 60_000;
      if (!force && cached && now - cached.at < ttl) {
        cachedPrices[tickers[i]] = cached.price;
        continue;
      }

      if (source === "eodhd") {
        // Deliberately no "fetch immediately when uncached" escape hatch here.
        // The cache is per-process, so after a restart every ticker looks new,
        // and with a 20-call day that one bypass could spend the entire
        // allowance in a single page load. A brand-new holding still gets a
        // price the moment it is added, from /api/prices/validate.
        eodhdItems.push({ ticker: tickers[i], symbol: toEodhdSymbol(tickers[i]) });
      } else {
        twelveDataItems.push({
          ticker: tickers[i],
          symbol: toTwelveDataSymbol(tickers[i], ac, cu),
          assetClass: ac,
          currency: cu,
        });
      }
    }

    /*
     * Spend the day's remaining EODHD calls on the tickers that have gone
     * longest without a refresh. With far more holdings than calls, taking
     * them in request order would refresh the same handful every day and
     * leave the rest permanently stale.
     */
    const lastFetched = await eodhdLastFetched();
    const eodhdDue = selectEodhdDue(eodhdItems, lastFetched, utcDay(nowDate));

    // EOD data only changes after the close, so before it there is nothing new
    // to buy with the allowance -- unless the refresh was asked for, in which
    // case the person asking may want yesterday's close on a ticker that has
    // never been priced at all.
    const budget =
      afterClose || force
        ? await reserveEodhdCalls(user.id, eodhdDue.length, nowDate, undefined, force)
        : 0;
    const eodhdToFetch = eodhdDue.slice(0, budget);

    const [twelvePrices, { prices: eodhdPrices, listings }] = await Promise.all([
      fetchTwelveData(user.id, twelveDataItems, keys.twelvedata, force),
      fetchEodhd(eodhdToFetch, keys.eodhd, user.id, nowDate, force),
    ]);

    /*
     * Twelve Data does not document which quote currencies each coin carries,
     * so a CAD pair may simply not exist. Rather than let that show as a stale
     * price, ask again in USD — every pair has one — and convert. Twelve Data's
     * allowance is 800 a day, so the retry is cheap; the EODHD cap is untouched.
     */
    const cryptoMissing = twelveDataItems.filter(
      (i) => i.assetClass === "Crypto" && i.currency === "CAD" && !twelvePrices.has(i.ticker),
    );
    if (cryptoMissing.length > 0) {
      const { rate } = await usdCadRate(user.id);
      const usdPrices = await fetchTwelveData(
        user.id,
        cryptoMissing.map((i) => ({ ...i, symbol: toUsdCryptoSymbol(i.ticker) })),
        keys.twelvedata,
        force,
      );
      for (const [ticker, usd] of usdPrices) {
        twelvePrices.set(ticker, Math.round(usd * rate * 100) / 100);
      }
    }

    await recordPrices(new Map([...twelvePrices, ...eodhdPrices]), now);

    const prices: Record<string, number> = { ...cachedPrices };
    for (const [ticker, price] of twelvePrices) prices[ticker] = price;
    for (const [ticker, price] of eodhdPrices) prices[ticker] = price;

    /*
     * Anything we could not price keeps whatever the client already holds — its
     * last known price — and is reported as stale so the UI can say so rather
     * than showing a figure that looks current.
     */
    const stale = staleTickers(tickers, prices);

    return {
      prices,
      stale,
      quota: await eodhdUsage(user.id, nowDate),
      twelveData: await twelveDataUsage(user.id, nowDate),
      ts: now,
      afterClose,
      forced: force,
      /** Tickers that answered only under another listing, and that listing. */
      listings: Object.fromEntries(listings),
      /** What the call actually asked the providers for, so the UI can say. */
      spent: { twelveData: twelveDataItems.length, eodhd: eodhdToFetch.length },
    };
  });
}
