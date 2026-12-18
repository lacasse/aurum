import type { AssetClass, Currency } from "./types";

/**
 * An exchange listing carries a venue suffix — XEQT.TO, RETL.NEO, CRYP-A.TO.
 * A bare ticker does not.
 */
export function isExchangeListed(ticker: string): boolean {
  return ticker.trim().includes(".");
}

/**
 * Bare tickers that are coins rather than listed securities.
 *
 * Needed because an import has no column saying so: it carries a ticker and a
 * currency, and nothing else. Without this, a coin is filed as an equity, which
 * routes it to the Canadian equity feed as "BTC.TO" — a symbol that does not
 * exist — and spends one of a strictly limited twenty daily calls on it every
 * time. An exchange-listed crypto product (CRYP-A.TO) is not in this set: it
 * really is a listed security.
 */
const COIN_TICKERS = new Set([
  "BTC", "ETH", "SOL", "XRP", "ADA", "DOGE", "DOT", "AVAX", "MATIC", "LINK",
  "LTC", "UNI", "ATOM", "NEAR", "FIL", "BCH", "TRX", "XLM", "ETC", "HBAR",
  "ICP", "APT", "ARB", "OP", "SUI", "INJ", "TIA", "SEI", "RNDR", "IMX",
]);

/** Whether a ticker names a coin traded directly, rather than a listed security. */
export function isCoinTicker(ticker: string): boolean {
  const t = ticker.trim().toUpperCase();
  if (t.includes(".")) return false; // a venue suffix means a listing
  return COIN_TICKERS.has(t.split("/")[0]);
}

/* ── Twelve Data symbols (US stocks, crypto, FX) ── */

/**
 * Crypto is quoted as a pair. The quote currency is the one the position is
 * recorded in, so a holding kept in CAD is priced in CAD rather than being
 * converted after the fact.
 */
export function toTwelveDataSymbol(
  ticker: string,
  assetClass: AssetClass,
  currency: Currency = "USD",
): string {
  const t = ticker.trim().toUpperCase();
  if (assetClass !== "Crypto" || isExchangeListed(t)) return t;
  if (t.includes("/")) return t; // already a pair
  return `${t}/${currency}`;
}

/** The same coin quoted in USD — every pair Twelve Data carries has one. */
export function toUsdCryptoSymbol(ticker: string): string {
  const t = ticker.trim().toUpperCase();
  if (t.includes("/")) return `${t.split("/")[0]}/USD`;
  return `${t}/USD`;
}

/* ── EODHD symbols (Canadian stocks on TSX/TSXV/NEO) ── */

export function toEodhdSymbol(ticker: string): string {
  const t = ticker.trim().toUpperCase();
  if (isExchangeListed(t)) return t; // already has suffix (XEQT.TO, AAPL.NEO)
  return `${t}.TO`; // default to TSX
}

/**
 * The symbol to try when EODHD does not know a `.NEO` listing.
 *
 * Cboe Canada, formerly NEO, lists depositary receipts, and EODHD files some
 * of them under Toronto instead: XYZ.NEO is unknown to it while XYZ.TO
 * answers. Null for any other suffix, which has nowhere else to look.
 */
export function eodhdFallbackSymbol(symbol: string): string | null {
  const s = symbol.trim().toUpperCase();
  return s.endsWith(".NEO") ? `${s.slice(0, -".NEO".length)}.TO` : null;
}

/** How far a fallback listing's price may sit from the last known one and still be the same security. */
const SAME_SECURITY_BAND = 0.25;

export interface ListingRename {
  from: string;
  to: string;
  /** Why a person is asked rather than the rename simply done; absent when it is safe. */
  doubt?: "already-held" | "price-jump" | "no-price";
}

/**
 * Holdings to rename to the listing the feed actually answered under.
 *
 * A `.NEO` ticker that EODHD only knows as `.TO` costs two calls every day,
 * so it is renamed once the `.TO` price is in. A rename that looks unsafe is
 * returned with its doubt for a person to decide: the new name already held,
 * which would merge two positions into one; a price more than a quarter away
 * from the last one, which says the `.TO` symbol may be a different security
 * that shares the letters; or no earlier price to compare with.
 */
export function listingRenames(
  listings: Record<string, string>,
  holdings: { ticker: string; price: number }[],
  prices: Record<string, number>,
): ListingRename[] {
  const held = new Set(holdings.map((h) => h.ticker.trim().toUpperCase()));
  const out: ListingRename[] = [];
  for (const [from, to] of Object.entries(listings)) {
    const now = prices[from];
    if (!held.has(from) || !(now > 0)) continue;
    const was = holdings.find((h) => h.ticker.trim().toUpperCase() === from)?.price ?? 0;
    const doubt = held.has(to)
      ? "already-held"
      : !(was > 0)
        ? "no-price"
        : Math.abs(now / was - 1) > SAME_SECURITY_BAND
          ? "price-jump"
          : undefined;
    out.push(doubt ? { from, to, doubt } : { from, to });
  }
  return out;
}

/* ── Price source routing ── */

/**
 * Which feed quotes this ticker.
 *
 * The exchange suffix decides, and nothing else: "XEQT.TO" and "RETL.NEO" name
 * a Canadian listing, so EODHD answers for them; a bare "AAPL" or "REIT" does
 * not, so Twelve Data does.
 *
 * This used to route on the currency, which read well until you notice the
 * currency is a form field that defaults to CAD. Somebody typing a US stock
 * into a fresh trade row never said "Canadian" — the default did — and the app
 * went looking for "AAPL.TO", a symbol that does not exist, spending one of a
 * strictly limited twenty daily calls to find that out. A suffix is something
 * the user writes down on purpose, so routing on it replaces an inference with
 * a statement, and leaves no ambiguous case for the app to guess at.
 *
 * A coin is bare and lands on Twelve Data, which is where it belongs. An
 * exchange-listed crypto product (CRYP-A.TO) carries a suffix and stays on
 * EODHD, which is also where it belongs — the same rule reaches both.
 */
export function priceSource(ticker: string): "twelvedata" | "eodhd" {
  return isExchangeListed(ticker) ? "eodhd" : "twelvedata";
}

/**
 * Which of the requested tickers this refresh could not price.
 *
 * A ticker is stale when the response carries no price for it — the provider
 * refused, the request failed, or the day's allowance was gone — and the UI
 * therefore goes on showing the last value it holds. Anything served from the
 * server's cache counts as priced: it is a real quote inside its own lifetime,
 * not a gap.
 *
 * Both providers are covered. This used to look only at the EODHD side, a
 * leftover from when that was the only rationed feed, so a Twelve Data ticker
 * that failed to quote showed its last known price with nothing to say the
 * figure was not current. Rare, given Twelve Data's allowance is hundreds a day
 * against EODHD's twenty — but a missing guarantee rather than a small one.
 */
export function staleTickers(
  tickers: readonly string[],
  prices: Readonly<Record<string, number>>,
): string[] {
  return tickers.filter((ticker) => prices[ticker] === undefined);
}

/**
 * Read one price out of a Twelve Data response.
 *
 * The shape depends on how many symbols were asked for, which is easy to miss
 * and was: a batch comes back keyed by symbol,
 *
 *   {"BTC/USD":{"price":"79189.72"},"ETH/USD":{"price":"2497.71"}}
 *
 * and a single symbol comes back flat, with no key at all.
 *
 *   {"price":"79180.59"}
 *
 * Reading only the keyed form meant any request that happened to carry one
 * symbol silently returned nothing. Crypto suffered worst, because the retry
 * that re-asks in USD for coins with no CAD pair usually carries exactly one —
 * so a portfolio's coins went unpriced for weeks while the rest refreshed, and
 * the credits were spent either way.
 */
export function twelveDataPrice(data: unknown, symbol: string, asked: number): string | undefined {
  if (data === null || typeof data !== "object") return undefined;
  const flat = (data as { price?: unknown }).price;
  // Trusted only when one symbol was asked for; a batch response has no
  // top-level price, and reading one would attribute it to the wrong symbol.
  if (asked === 1 && typeof flat === "string") return flat;
  const keyed = (data as Record<string, { price?: unknown }>)[symbol];
  return typeof keyed?.price === "string" ? keyed.price : undefined;
}
