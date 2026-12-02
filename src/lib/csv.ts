import Papa from "papaparse";
import {
  type Account,
  EXPENSE_CATEGORIES,
  INCOME_CATEGORIES,
  TRANSFER_CATEGORY,
  type Transaction,
  TxnType,
  sidesFor,
} from "./types";
import { daysApart } from "./format";
import type { TradeRow } from "./trades";
import { DEBT_CATEGORY, DONATIONS_CATEGORY } from "./expenses";

export type CsvFormat = "amex" | "simple" | "debit-credit";

export interface ImportedRow {
  id: string;
  date: string; // ISO YYYY-MM-DD
  payee: string;
  amount: number; // always positive
  type: TxnType;
  note?: string;
  sourceFile: string;
  /**
   * The account this row belongs to, when the file said so.
   *
   * A card statement is one account from top to bottom, so the account is
   * chosen per file. An activity export is not: most of it is the chequing
   * account, but the withholding tax on a US dividend belongs to the RRSP that
   * received it. That row carries its registration here and the per-file choice
   * does not apply to it.
   */
  accountHint?: string;
  csvCategory?: string;
  category: string; // current selection (suggestion, possibly edited)
  suggestedCategory: string; // original auto-suggestion
  confident: boolean; // suggestion came from a strong match
  include: boolean;
  dup: boolean; // matches an existing transaction or a row in this import
  /**
   * True when the direction came from the file's own words — a "Debit" or a
   * "Charge" column — rather than from the sign convention worked out for the
   * file as a whole.
   */
  explicitType: boolean;
  /**
   * For a repayment, the debt it pays off.
   *
   * A repayment is spending in the sense that the money is gone, but it is
   * also the only kind of spending that changes what is owed — and nothing in
   * a statement line says which debt it went to. Chosen by hand, and used as
   * the far side of the transaction so the balance actually moves.
   */
  debtAccountId?: string;
  /**
   * The bank's line for a card payment recorded from the card's statement.
   * Left out so the payment is not also counted as spending, and labelled as
   * that rather than as a duplicate, which it is not.
   */
  paysCard?: boolean;
  /**
   * The other side of a deposit into, or withdrawal from, an investment
   * account in this import — the bank's own export of the same movement. Left
   * out so the money is counted once, as the transfer.
   */
  fundsMove?: boolean;
  /**
   * Another file in this import that carries the same movement under a
   * different name. Left unticked so it is counted once.
   */
  alsoIn?: string;
}

export interface ParseResult {
  fileName: string;
  format: CsvFormat | null;
  rows: ImportedRow[];
  skippedInvalid: number;
  /** How the file's signs were read. Null when nothing needed reading. */
  signs: SignConvention | null;
  error?: string;
}

let seq = 0;
function rowId(): string {
  seq += 1;
  return `imp-${Date.now().toString(36)}-${seq}-${Math.random().toString(36).slice(2, 6)}`;
}

/* ------------------------------------------------------------------ */
/* Format detection                                                    */
/* ------------------------------------------------------------------ */

/**
 * Column names, as the banks actually write them.
 *
 * Every export names the same four things differently — a date is "Date",
 * "Transaction Date", "Posting Date" or "Date Posted" depending on who wrote
 * the exporter — so the names are matched against a list rather than assumed.
 */
const DATE_COLUMNS = [
  "date",
  "transaction date",
  "transaction_date",
  "posted date",
  "post date",
  "posting date",
  "date posted",
  "effective date",
];

const DESC_COLUMNS = [
  "description",
  "description 1",
  "merchant",
  "payee",
  "name",
  "details",
  "transaction description",
  "narrative",
  "memo",
];

/** Columns that hold money leaving the account. */
const DEBIT_COLUMNS = [
  "debit",
  "debits",
  "debit amount",
  "amount debit",
  "withdrawal",
  "withdrawals",
  "withdrawal amount",
  "money out",
  "paid out",
  "funds out",
];

/** …and the ones that hold money arriving. */
const CREDIT_COLUMNS = [
  "credit",
  "credits",
  "credit amount",
  "amount credit",
  "deposit",
  "deposits",
  "deposit amount",
  "money in",
  "paid in",
  "funds in",
];

function normalizeHeaders(fields: string[] | undefined): Set<string> {
  return new Set(
    (fields ?? []).map((f) => f.replace(/^\uFEFF/, "").trim().toLowerCase()),
  );
}

const hasAny = (set: Set<string>, names: string[]) => names.some((n) => set.has(n));

export function detectFormat(fields: string[] | undefined): CsvFormat | null {
  if (!fields || fields.length === 0) return null;
  const set = normalizeHeaders(fields);
  if (
    set.has("merchant name") &&
    (set.has("activity type") || set.has("reference number"))
  ) {
    return "amex";
  }
  /*
   * Checked before the single-amount format, because a file that has both a
   * signed amount column and a debit/credit pair has told us the direction
   * outright — and a column that names the direction beats any amount of
   * inference from signs.
   */
  if (
    hasAny(set, DEBIT_COLUMNS) &&
    hasAny(set, CREDIT_COLUMNS) &&
    hasAny(set, DATE_COLUMNS)
  ) {
    return "debit-credit";
  }
  if (set.has("transaction_date") && set.has("merchant")) return "simple";
  return null;
}

/* ------------------------------------------------------------------ */
/* Primitive parsers                                                   */
/* ------------------------------------------------------------------ */

export function parseAmount(raw: string | undefined): number | null {
  if (raw == null) return null;
  let t = String(raw)
    .trim()
    // Anywhere, not only first: a card export writes a credit as "-$80.00",
    // and reading only a leading "$" dropped every one of them as unreadable.
    .replace(/\$/g, "")
    .replace(/,/g, "")
    .replace(/\s/g, "");
  if (!t) return null;
  let neg = false;
  if (/^\((.*)\)$/.test(t)) {
    neg = true;
    t = t.slice(1, -1);
  }
  if (t.endsWith("-")) {
    neg = true;
    t = t.slice(0, -1);
  }
  if (t.startsWith("-")) {
    neg = true;
    t = t.slice(1);
  }
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  const v = Number.parseFloat(t);
  return Number.isFinite(v) ? (neg ? -v : v) : null;
}

const MONTH_IDX: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

function iso(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1 || d > 31 || y < 1990 || y > 2100) return null;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

export function parseFlexibleDate(raw: string | undefined): string | null {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return iso(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (m) {
    const y = +m[3] < 100 ? 2000 + +m[3] : +m[3];
    return iso(y, +m[1], +m[2]);
  }
  m = s.match(/^(\d{1,2})-(\d{1,2})-(\d{4})/);
  if (m) return iso(+m[3], +m[1], +m[2]);
  m = s.match(/^([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})$/);
  if (m) {
    const mo = MONTH_IDX[m[1].slice(0, 3).toLowerCase()];
    if (mo) return iso(+m[3], mo, +m[2]);
  }
  const d = new Date(s);
  if (!Number.isNaN(d.getTime())) {
    return iso(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Categorization                                                      */
/* ------------------------------------------------------------------ */

/** Ordered keyword rules — first match wins, so specific rules come first. */
const EXPENSE_RULES: [string, string[]][] = [
  ["Housing", ["rent", "mortgage", "landlord", "hoa", "property mgmt", "property management", "apartments", "leasing office"]],
  ["Insurance", ["insurance", "geico", "progressive", "allstate", "state farm", "lemonade", "esurance"]],
  ["Utilities", ["electric", "power co", "water bill", "sewer", "utility", "utilities", "internet", "comcast", "xfinity", "spectrum", "verizon", "at&t", "t-mobile", "tmobile", "fiber", "broadband", "cable tv", "con edison", "coned", "pg&e", "national grid", "waste management", "recycling"]],
  ["Subscriptions", ["netflix", "spotify", "hulu", "disney+", "disney plus", "hbo", "max.com", "peacock", "paramount+", "apple.com/bill", "icloud", "prime video", "youtube premium", "audible", "dropbox", "adobe", "notion", "figma", "1password", "patreon", "substack", "subscription", "apple one", "nytimes", "wsj.com", "anthropic", "openai", "claude", "onlyfans", "crave", "freedom mobile", "rogers", "bell canada", "telus", "koodo", "fido"]],
  ["Health", ["pharmacy", "cvs", "walgreens", "rite aid", "dentist", "dental", "doctor", "clinic", "hospital", "medical", "optometry", "vision", "lenscrafters", "gym", "fitness", "equinox", "planet fitness", "yoga", "pilates", "peloton", "therapy", "therapist", "labcorp", "quest diagnostics", "urgent care"]],
  ["Groceries", ["whole foods", "trader joe", "safeway", "costco", "kroger", "aldi", "wegmans", "publix", "sprouts", "heb ", "grocery", "supermarket", "fresh market", "food lion", "stop & shop", "giant eagle", "winco", "meijer", "grocery store", "supermarkets", "loblaw", "no frills", "food basics", "sobeys", "farm boy", "independent grocer", "yig", "giant tiger", "fortinos", "provigo", "maxi ", "iga ", "walmart supercenter", "real canadian"]],
  ["Dining", ["restaurant", "cafe", "coffee", "starbucks", "dunkin", "peet", "chipotle", "sweetgreen", "pizzeria", "pizza", "sushi", "ramen", "grill", "diner", "mcdonald", "burger", "shake shack", "five guys", "taco", "doordash", "uber eats", "ubereats", "grubhub", "seamless", "postmates", "bakery", "bistro", "deli", "poke", "curry", "noodle", "steakhouse", "wendy", "panera", "chick-fil-a", "kfc", "jersey mike", "delis", "quick food", "eating place", "food & drink", "tim horton", "a&w", "harvey", "swiss chalet", "st-hubert", "boston pizza", "osmow", "shawarma", "banh mi", "chatime", "happy goat", "second cup", "lcbo", "beer store", "saq ", "brewery", "winery", "vineyard", "pub "]],
  ["Transport", ["shell", "chevron", "exxon", "mobil ", "gas station", "fuel", "uber ", "lyft", "taxi", "metro", "transit", "parking", "toll", "zipcar", "car wash", "jiffy lube", "autozone", "pep boys", "valvoline", "service station", "petroleum", "petro-canada", "petro canada", "esso", "husky", "ultramar", "circle k", "presto", "oc transpo", "compass account", "translink", "via rail", "easypark", "impark", "indigo park", "green p"]],
  ["Travel", ["delta air", "united air", "american air", "southwest", "jetblue", "alaska air", "spirit air", "frontier", "airbnb", "vrbo", "hotel", "marriott", "hilton", "hyatt", "holiday inn", "best western", "expedia", "booking.com", "priceline", "kayak", "airline", "airways", "flight", "airport", "cruise", "motel", "inn & suites"]],
  ["Entertainment", ["steam", "playstation", "xbox", "nintendo", "epic games", "battle.net", "cinema", "amc ", "regal", "movie", "theater", "concert", "ticketmaster", "live nation", "livenation", "stubhub", "seatgeek", "museum", "bowling", "arcade", "golf", "ski ", "eventbrite", "bandcamp"]],
  ["Shopping", ["amazon", "amzn", "target", "walmart", "best buy", "bestbuy", "ikea", "wayfair", "etsy", "ebay", "nordstrom", "macy", "kohl", "uniqlo", "h&m", "zara", "gap", "old navy", "banana republic", "nike", "adidas", "sephora", "ulta", "home depot", "lowes", "lowe's", "ace hardware", "apple store", "dell", "lenovo", "newegg", "b&h photo", "bhphoto", "shopify", "aliexpress", "temu", "shein", "marshalls", "tj maxx", "homegoods", "department store", "clothing", "apparel", "retail stores"]],
  ["Household", ["canadian tire", "home hardware", "rona ", "ritchie feed", "dollarama", "home depot", "cleaning", "hardware"]],
  ["Dog", ["pet valu", "petsmart", "petco", "pet food", "veterinar", "vet clinic", "grooming"]],
  ["Fees", ["atm fee", "service fee", "late fee", "interest charge", "foreign transaction", "annual fee", "overdraft", "maintenance fee", "wire fee", "convenience fee", "processing fee"]],
];

const INCOME_RULES: [string, string[]][] = [
  ["Salary", ["payroll", "direct dep", "salary", "paycheck", "pay cheque", "paycheque", "wages", "gusto", "adp ", "workday", "net pay", "pay - ", "dep pay"]],
  ["Freelance", ["freelance", "consulting", "invoice", "contract pay", "upwork", "fiverr", "stripe payout", "self-employ"]],
  ["Dividends", ["dividend", "distribution"]],
  ["Interest", ["interest", "int paid", "int credit"]],
  ["RSP / Pension", ["rrsp contribution", "rsp contribution", "employer match", "employer contribution", "pension contribution", "superannuation contribution"]],
  /*
   * Listed before the contribution rule would have matched a bare "pension":
   * a statement line saying only that, on money arriving, is far more likely
   * to be the plan paying than the plan being paid.
   */
  ["Pension Income", ["pension payment", "pension income", "annuity", "superannuation payment", "pension deposit", "pension"]],
  ["Loan Proceeds", ["loan advance", "loan proceeds", "line of credit advance", "mortgage advance", "loan disburs"]],
  ["Refund", ["refund", "reimburs", "cash back", "statement credit", "returned item", "return ", "rebate"]],
  ["Gifts", ["gift", "e-transfer from", "etransfer from"]],
];

/**
 * What card issuers call things, and what this app calls them.
 *
 * Every issuer ships its own taxonomy, and the names rarely line up: a card
 * statement's "Restaurants" is this app's "Dining", and its "Gas, parking, and
 * tolls" is "Transport". Without the translation every row falls through to
 * keyword guessing, which gets the obvious ones and files the rest under Other.
 */
const ISSUER_CATEGORIES: Record<string, string> = {
  restaurants: "Dining",
  "bars and nightlife": "Dining",
  "other food and drink": "Dining",
  "fast food": "Dining",
  coffee: "Dining",
  "other shopping": "Shopping",
  clothing: "Shopping",
  electronics: "Shopping",
  "home and auto": "Household",
  "house items": "Household",
  "gas, parking, and tolls": "Transport",
  "public transit": "Transport",
  "taxis and rideshares": "Transport",
  "other transportation": "Transport",
  "car payment": "Transport",
  "auto insurance": "Insurance",
  "home insurance": "Insurance",
  "life insurance": "Insurance",
  "internet and phone": "Utilities",
  "utilities and bills": "Utilities",
  medical: "Health",
  "other health": "Health",
  pharmacy: "Health",
  beauty: "Health",
  fitness: "Health",
  pets: "Dog",
  hotels: "Travel",
  flights: "Travel",
  "kids' activities": "Entertainment",
  entertainment: "Entertainment",
  "movies and music": "Entertainment",
  subscriptions: "Subscriptions",
  groceries: "Groceries",
  rent: "Housing",
  mortgage: "Housing",
  charity: DONATIONS_CATEGORY,
  donations: DONATIONS_CATEGORY,
  education: "Education",
  "bank fees": "Fees",
  services: "Other",
  miscellaneous: "Other",
  "other personal": "Other",
  uncategorized: "Other",
};

export interface Suggestion {
  category: string;
  confident: boolean;
}

export function suggestCategory(
  payee: string,
  desc: string,
  note: string,
  csvCategory: string | undefined,
  type: TxnType,
  merchantRules: Record<string, string>,
  userCategories?: readonly string[],
): Suggestion {
  /*
   * The user-managed list (Budgets page) is a list of *expense* categories —
   * there is no user-managed income list, and `categoriesFor` in types.ts says
   * the same. Offering it for an income row meant every deposit was matched
   * against Housing, Groceries and Dining, matched nothing, and arrived as
   * Other: a month of payroll, interest and dividends imported as
   * uncategorised, which then had to be fixed by hand one row at a time.
   */
  const allowed: readonly string[] =
    type === "income" ? INCOME_CATEGORIES : userCategories ?? EXPENSE_CATEGORIES;
  const fallback = allowed.includes("Other") ? "Other" : allowed[0] ?? "Other";

  // 1. Rules the user taught us on previous imports
  const rule = merchantRules[payee.trim().toLowerCase()];
  if (rule && allowed.includes(rule)) return { category: rule, confident: true };

  // 2. The CSV's own category column, matched against the allowed categories
  const csv = (csvCategory ?? "").trim().toLowerCase();
  if (csv) {
    if (allowed.some((c) => c.toLowerCase() === csv)) {
      return { category: titleCase(csv), confident: true };
    }
    const mapped = resolveCategory(ISSUER_CATEGORIES[csv], allowed);
    if (mapped) return { category: mapped, confident: true };
    for (const cat of allowed) {
      if (csv.includes(cat.toLowerCase())) return { category: cat, confident: true };
    }
  }

  // 3. Keyword heuristics over merchant + description + notes
  const text = `${payee} ${desc} ${note}`.toLowerCase();
  // Income has its own vocabulary. "Payroll" is not a merchant, and the
  // expense rules have nothing to say about it.
  const baseRules = type === "income" ? INCOME_RULES : EXPENSE_RULES;
  for (const [name, keywords] of baseRules) {
    const category = resolveCategory(name, allowed);
    if (category && keywords.some((k) => text.includes(k))) {
      return { category, confident: true };
    }
  }

  return { category: fallback, confident: false };
}

/**
 * The user's name for a category this code knows by another name.
 *
 * Categories are the user's to rename, and renaming one used to switch off
 * every rule that mentioned it: a list saying "Dining" matched nothing once
 * the category had become "Drinks & Dining", so every restaurant on the
 * statement arrived as Other. Matching is therefore by containment in either
 * direction rather than by equality.
 */
function resolveCategory(
  name: string | undefined,
  allowed: readonly string[],
): string | null {
  if (!name) return null;
  const wanted = name.toLowerCase();
  const exact = allowed.find((c) => c.toLowerCase() === wanted);
  if (exact) return exact;
  const near = allowed.find((c) => {
    const other = c.toLowerCase();
    return other.includes(wanted) || wanted.includes(other);
  });
  return near ?? null;
}

function titleCase(s: string): string {
  return s
    .split(/\s+/)
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w))
    .join(" ");
}

/* ------------------------------------------------------------------ */
/* Which sign means money out                                          */
/* ------------------------------------------------------------------ */

/**
 * There is no convention. Half the world writes a purchase as -42.00 and half
 * writes it as 42.00, and the same bank will do it differently on the card
 * export and the chequing export.
 *
 * A chequing statement is written from the account's point of view: money
 * leaving is negative. A card statement is written from the balance's point of
 * view: a purchase *increases* what you owe, so it is positive, and the
 * payment that clears it is the negative one. Reading either with the other's
 * rule inverts the whole file — every expense becomes income and the month
 * reports several thousand dollars that never arrived.
 *
 * So it is not assumed. It is worked out from the file, once, before any row
 * is given a direction.
 */
export type SignBasis = "columns" | "type-column" | "majority" | "unsigned";

export interface SignConvention {
  /** Which sign the file uses for money going out. */
  outflow: "negative" | "positive";
  /** What settled it, which is what the UI tells the reader. */
  basis: SignBasis;
  /** Rows that supported it, against rows that did not. */
  agreed: number;
  disagreed: number;
}

export interface SignSample {
  amount: number;
  /** The direction the file stated in words, when it stated one. */
  stated: TxnType | null;
}

/**
 * Decide, for one file, which sign means an expense.
 *
 * In order of authority:
 *
 * 1. **The file's own words.** A row labelled "Debit" or "Charge" is not a
 *    guess, so the sign those rows carry is the file's convention, and the
 *    rest of the file is read by it. This is exact whenever a type column
 *    exists, which is most of the time.
 * 2. **The majority.** Failing that: a statement is mostly spending. Forty
 *    charges and one payment, or forty debits and one deposit — either way the
 *    sign that appears most often is the one that means money out.
 * 3. **Neither.** A file with every amount the same sign says nothing at all
 *    through its signs, and is read as a statement of spending.
 */
export function detectSignConvention(samples: SignSample[]): SignConvention {
  let outNeg = 0;
  let outPos = 0;
  for (const s of samples) {
    if (s.stated === null || s.amount === 0) continue;
    // An outflow labelled in words says its sign means "money out"; an
    // inflow says the same about the sign it does not carry.
    const negativeMeansOut =
      s.stated === "expense" ? s.amount < 0 : s.amount > 0;
    if (negativeMeansOut) outNeg++;
    else outPos++;
  }
  /*
   * Two agreeing rows is the threshold. One row is an anecdote — a single
   * refund at the top of a card statement would otherwise invert everything
   * under it — and a file whose labelled rows contradict each other has not
   * told us anything, so it falls through to counting.
   */
  if (outNeg + outPos >= 2 && outNeg !== outPos) {
    const negative = outNeg > outPos;
    return {
      outflow: negative ? "negative" : "positive",
      basis: "type-column",
      agreed: negative ? outNeg : outPos,
      disagreed: negative ? outPos : outNeg,
    };
  }

  let neg = 0;
  let pos = 0;
  for (const s of samples) {
    if (s.amount < 0) neg++;
    else if (s.amount > 0) pos++;
  }
  if (neg === 0 || pos === 0) {
    // Nothing to read: one sign throughout. Treat the file as spending, which
    // is what a statement of one sign almost always is.
    return {
      outflow: neg > 0 ? "negative" : "positive",
      basis: "unsigned",
      agreed: neg + pos,
      disagreed: 0,
    };
  }
  const negative = neg >= pos;
  return {
    outflow: negative ? "negative" : "positive",
    basis: "majority",
    agreed: negative ? neg : pos,
    disagreed: negative ? pos : neg,
  };
}

/** How the reader is told what was decided. */
export function describeSigns(c: SignConvention): string {
  const side = c.outflow === "negative" ? "Negative" : "Positive";
  if (c.basis === "columns") {
    return "Direction taken from the file's separate debit and credit columns.";
  }
  if (c.basis === "unsigned") {
    return `Every amount has the same sign, so the file was read as spending.`;
  }
  const how =
    c.basis === "type-column"
      ? "matching the file's own debit and credit labels"
      : "since most rows on a statement are spending";
  return `${side} amounts read as money out, ${how}.`;
}

/* ------------------------------------------------------------------ */
/* Row extraction                                                      */
/* ------------------------------------------------------------------ */

const BAD_STATUS = /declin|fail|void|cancel|revers|error/;

/** The direction a row's own words claim, or null when it does not say. */
function statedType(format: CsvFormat, typeStr: string): TxnType | null {
  if (format === "amex") {
    if (["charge", "fee"].includes(typeStr)) return "expense";
    if (["credit", "return", "refund"].includes(typeStr)) return "income";
    // "Adjustment" goes either way, so it says nothing and is left to the sign.
    return null;
  }
  if (["debit", "sale", "purchase", "charge", "withdrawal", "fee"].includes(typeStr)) {
    return "expense";
  }
  if (["credit", "refund", "return", "deposit"].includes(typeStr)) return "income";
  return null;
}

/**
 * A record's values by lower-cased column name.
 *
 * The Amex and simple formats know their exact headers; a bank export does
 * not — the same bank ships "Withdrawal" one year and "withdrawal amount" the
 * next — so those columns are matched without regard to case or padding.
 */
function normalizeRecord(r: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(r)) {
    out[k.replace(/^\uFEFF/, "").trim().toLowerCase()] = v;
  }
  return out;
}

function pickFrom(r: Record<string, string>, names: string[]): string {
  for (const n of names) {
    const v = r[n];
    if (v != null && String(v).trim() !== "") return String(v).trim();
  }
  return "";
}

interface RawRow {
  date: string;
  payee: string;
  signed: number;
  stated: TxnType | null;
  desc: string;
  note?: string;
  csvCategory?: string;
  /** Paying the card off: money moving from the everyday account, not spending or income. */
  payment: boolean;
}

/**
 * A card statement's payment line, by what the file calls it.
 *
 * Some exports give it a type of its own; others list it among the purchases
 * and only the merchant name says what it is.
 */
const CARD_PAYMENT_NAME = /payment[\s-]*thank/i;

/** The payee every card payment is recorded under, whatever the file wrote. */
export const CARD_PAYMENT_PAYEE = "Credit card payment";

export function rowsFromRecords(
  fileName: string,
  format: CsvFormat,
  records: Record<string, string>[],
  existingKeys: StoredKeys,
  merchantRules: Record<string, string>,
  userCategories?: readonly string[],
): {
  rows: ImportedRow[];
  skippedInvalid: number;
  signs: SignConvention | null;
} {
  let skippedInvalid = 0;
  const pick = (r: Record<string, string>, ...names: string[]): string => {
    for (const n of names) {
      const v = r[n];
      if (v != null && String(v).trim() !== "") return String(v).trim();
    }
    return "";
  };

  /*
   * Read every row first, then decide what the signs mean, then hand out
   * directions. The direction of a row is a fact about the file, not about
   * the row, so it cannot be settled while still reading the file.
   */
  const raw: RawRow[] = [];

  for (const r of records) {
    let dateStr = "";
    let payee = "";
    let amountStr = "";
    let typeStr = "";
    let desc = "";
    let note: string | undefined;
    let csvCategory: string | undefined;

    if (format === "debit-credit") {
      const n = normalizeRecord(r);
      dateStr = pickFrom(n, DATE_COLUMNS);
      payee = pickFrom(n, DESC_COLUMNS) || "Unknown merchant";
      const debit = parseAmount(pickFrom(n, DEBIT_COLUMNS)) ?? 0;
      const credit = parseAmount(pickFrom(n, CREDIT_COLUMNS)) ?? 0;
      /*
       * The column is the answer, so its own sign is not consulted: a file
       * that writes withdrawals as -84.20 under "Debit" means the same thing
       * as one that writes 84.20, and the magnitude is all that is wanted.
       * Both filled at once is netted, which is the only sane reading of a row
       * that claims to be a withdrawal and a deposit together.
       */
      const net = Math.abs(debit) - Math.abs(credit);
      amountStr = String(net);
      typeStr = net > 0 ? "debit" : net < 0 ? "credit" : "";
      desc = pickFrom(n, ["category", "transaction type", "type"]);
      csvCategory = pickFrom(n, ["category"]) || undefined;
      note = pickFrom(n, ["notes", "memo", "description 2"]) || undefined;
    } else if (format === "amex") {
      dateStr = pick(r, "Date", "Posted Date");
      payee = pick(r, "Merchant Name", "Merchant Category Description") || "Unknown merchant";
      amountStr = pick(r, "Amount");
      typeStr = pick(r, "Activity Type").toLowerCase();
      desc = pick(r, "Merchant Category Description");
      const city = pick(r, "Merchant City");
      const state = pick(r, "Merchant State or Province");
      note = [city, state].filter(Boolean).join(", ") || undefined;
    } else {
      dateStr = pick(r, "transaction_date", "date", "posted date");
      payee = pick(r, "merchant", "description", "name") || "Unknown merchant";
      amountStr = pick(r, "amount");
      typeStr = pick(r, "transaction_type", "type").toLowerCase();
      desc = pick(r, "category");
      csvCategory = pick(r, "category") || undefined;
      note = pick(r, "notes") || undefined;
    }

    const status = pick(r, "Activity Status", "status").toLowerCase();
    if (status && BAD_STATUS.test(status)) {
      skippedInvalid += 1;
      continue;
    }
    /*
     * Paying the card bill is not spending, but it is not nothing either: it
     * is what brings the balance owed back down. It used to be dropped here,
     * and the bank side of the same payment was dropped too, so a card's
     * balance only ever grew. Only a card statement can say which card was
     * paid, so the payment is recorded from this side.
     */
    const payment =
      format !== "debit-credit" &&
      (typeStr === "payment" || typeStr === "payment/credit" || CARD_PAYMENT_NAME.test(payee));

    const date = parseFlexibleDate(dateStr);
    const signed = parseAmount(amountStr);
    if (!date || signed == null || signed === 0) {
      skippedInvalid += 1;
      continue;
    }

    raw.push({
      date,
      payee,
      signed,
      stated: statedType(format, typeStr),
      desc,
      note,
      csvCategory,
      payment,
    });
  }

  const signs =
    raw.length === 0
      ? null
      : format === "debit-credit"
        ? {
            outflow: "positive" as const,
            basis: "columns" as const,
            agreed: raw.length,
            disagreed: 0,
          }
        : detectSignConvention(
            raw.filter((r) => !r.payment).map((r) => ({ amount: r.signed, stated: r.stated })),
          );
  const outflowIsNegative = signs?.outflow !== "positive";

  const rows: ImportedRow[] = [];
  /*
   * Compared with what is already stored and with earlier files, never with
   * the rest of this one: a file does not list one event twice, so two
   * identical lines in it are two purchases — two coffees on one card in one
   * day — and flagging the second dropped a real one.
   */
  const isStored = makeDupCheck(existingKeys);

  for (const r of raw) {
    if (r.payment) {
      const key = `${r.date}|${Math.abs(r.signed).toFixed(2)}|${CARD_PAYMENT_PAYEE.toLowerCase()}`;
      const dup = isStored(key);
      rows.push({
        id: rowId(),
        date: r.date,
        payee: CARD_PAYMENT_PAYEE,
        amount: Math.abs(Math.round(r.signed * 100) / 100),
        type: "transfer",
        note: r.note,
        sourceFile: fileName,
        csvCategory: r.csvCategory,
        category: TRANSFER_CATEGORY,
        suggestedCategory: TRANSFER_CATEGORY,
        confident: true,
        include: !dup,
        dup,
        explicitType: true,
      });
      continue;
    }
    // Words beat signs: a row the file called a credit is a credit, whatever
    // the rest of the file signs its amounts.
    const type: TxnType =
      r.stated ?? (r.signed < 0 === outflowIsNegative ? "expense" : "income");

    const key = `${r.date}|${Math.abs(r.signed).toFixed(2)}|${r.payee.toLowerCase()}`;
    const dup = isStored(key);

    const suggestion = suggestCategory(
      r.payee,
      r.desc,
      r.note ?? "",
      r.csvCategory,
      type,
      merchantRules,
      userCategories,
    );
    rows.push({
      id: rowId(),
      date: r.date,
      payee: r.payee,
      amount: Math.abs(Math.round(r.signed * 100) / 100),
      type,
      note: r.note,
      sourceFile: fileName,
      csvCategory: r.csvCategory,
      category: suggestion.category,
      suggestedCategory: suggestion.category,
      confident: suggestion.confident,
      include: !dup,
      dup,
      explicitType: r.stated !== null,
    });
  }

  return { rows, skippedInvalid, signs };
}

/* ------------------------------------------------------------------ */
/* File-level parsing                                                  */
/* ------------------------------------------------------------------ */

export function parseCsvRecords(
  fileName: string,
  fields: string[] | undefined,
  records: Record<string, string>[],
  existingKeys: StoredKeys,
  merchantRules: Record<string, string>,
  userCategories?: readonly string[],
): ParseResult {
  const format = detectFormat(fields);
  if (!format) {
    return {
      fileName,
      format: null,
      rows: [],
      skippedInvalid: 0,
      signs: null,
      error: "Unrecognized columns — expected an Amex-style export or transaction_date/merchant/amount format.",
    };
  }
  const { rows, skippedInvalid, signs } = rowsFromRecords(
    fileName,
    format,
    records,
    existingKeys,
    merchantRules,
    userCategories,
  );
  return { fileName, format, rows, skippedInvalid, signs };
}

export function parseCsvFile(
  file: File,
  existingKeys: StoredKeys,
  merchantRules: Record<string, string>,
  userCategories?: readonly string[],
): Promise<ParseResult> {
  return new Promise((resolve) => {
    Papa.parse<Record<string, string>>(file, {
      header: true,
      skipEmptyLines: "greedy",
      transformHeader: (h) => h.replace(/^\uFEFF/, "").trim(),
      complete: (res) =>
        resolve(
          parseCsvRecords(
            file.name,
            res.meta.fields,
            res.data,
            existingKeys,
            merchantRules,
            userCategories,
          ),
        ),
      error: () =>
        resolve({
          fileName: file.name,
          format: null,
          rows: [],
              skippedInvalid: 0,
          signs: null,
          error: "Could not read file.",
        }),
    });
  });
}

/**
 * What is already recorded, by key. A map says how many copies of each; a set
 * means one.
 */
export type StoredKeys = ReadonlySet<string> | ReadonlyMap<string, number>;

/** Every key with how many times it occurs. */
export function countKeys(keys: Iterable<string>): Map<string, number> {
  const out = new Map<string, number>();
  for (const k of keys) out.set(k, (out.get(k) ?? 0) + 1);
  return out;
}

/**
 * Whether a row is one already recorded, matched one for one.
 *
 * A key on record once accounts for one row, not for every row that shares
 * it: the same small interest payment lands in three accounts on one day, and
 * when one of them was already stored all three were turned away.
 */
export function makeDupCheck(stored: StoredKeys): (key: string) => boolean {
  const used = new Map<string, number>();
  return (key) => {
    const have = stored instanceof Map ? (stored.get(key) ?? 0) : stored.has(key) ? 1 : 0;
    const taken = used.get(key) ?? 0;
    if (taken >= have) return false;
    used.set(key, taken + 1);
    return true;
  };
}

export function txnKey(date: string, amount: number, payee: string): string {
  return `${date}|${amount.toFixed(2)}|${payee.trim().toLowerCase()}`;
}

/**
 * How far apart the two sides of one card payment may be dated: the card
 * posts it the day it arrives, the bank the day it left, and a weekend between
 * them is ordinary.
 */
const PAYMENT_SLACK_DAYS = 5;

/**
 * Card payments checked against everything else, so each is recorded once.
 *
 * A payment is saved from the card's statement as a transfer out of the
 * everyday account. Two things would count it a second time: the same
 * transfer already being stored, and the bank's own line for it — a
 * pre-authorized debit in the same import — being saved as spending beside
 * it. The first is marked as already had; the second as the payment's other
 * side. Both are excluded.
 *
 * `fromEveryday` says which rows are the everyday account's, which only the
 * caller knows: it depends on what kind of file each row came from.
 */
export function reconcileCardPayments(
  rows: ImportedRow[],
  existing: Pick<Transaction, "type" | "date" | "amount" | "destinationAccountId">[],
  accounts: Pick<Account, "id" | "kind">[],
  fromEveryday: (r: ImportedRow) => boolean,
): ImportedRow[] {
  const cards = new Set(accounts.filter((a) => a.kind === "credit").map((a) => a.id));
  const near = (a: { date: string; amount: number }, b: { date: string; amount: number }) =>
    Math.abs(a.amount - b.amount) < 0.005 && daysApart(a.date, b.date) <= PAYMENT_SLACK_DAYS;

  const stored = existing.filter(
    (t) => t.type === "transfer" && t.destinationAccountId && cards.has(t.destinationAccountId),
  );
  const used = new Set<number>();
  const out = rows.map((r) => {
    if (r.type !== "transfer" || r.payee !== CARD_PAYMENT_PAYEE || r.dup) return r;
    const i = stored.findIndex((t, idx) => !used.has(idx) && near(t, r));
    if (i < 0) return r;
    used.add(i);
    return { ...r, dup: true, include: false };
  });

  const payments = out.filter((r) => r.type === "transfer" && r.payee === CARD_PAYMENT_PAYEE);
  const mirrored = new Set<string>();
  for (const p of payments) {
    const mirror = out.find(
      (r) =>
        r.type === "expense" &&
        !r.dup &&
        !mirrored.has(r.id) &&
        r.sourceFile !== p.sourceFile &&
        fromEveryday(r) &&
        near(r, p),
    );
    if (mirror) mirrored.add(mirror.id);
  }
  /*
   * The bank's side of a payment whose card statement was saved in an earlier
   * import. The card's half is already a transfer on record, so the debit is
   * that transfer's other side, not spending of its own.
   */
  for (const r of out) {
    if (r.type !== "expense" || r.dup || mirrored.has(r.id) || !fromEveryday(r)) continue;
    const i = stored.findIndex((t, idx) => !used.has(idx) && near(t, r));
    if (i < 0) continue;
    used.add(i);
    mirrored.add(r.id);
  }
  return out.map((r) => (mirrored.has(r.id) ? { ...r, paysCard: true, include: false } : r));
}

/**
 * Everyday-account rows matched by what happened rather than by what it was
 * called.
 *
 * The exact check keys on the payee, and the payee is the part two exports
 * disagree on: the brokerage report and the bank's own export name the same
 * e-transfer differently, and a row renamed by hand no longer matches its
 * import. Money in or out of chequing on one day, of one amount and one
 * direction, is the same movement however it is named.
 *
 * Against the record such a row is already had, so it counts and is not
 * saved again. Against another file in the same import it is left unticked
 * and says where its twin is, because neither copy is recorded yet and only a
 * person can say which name to keep. Rows within one file are never matched
 * to each other: the same small interest payment can land twice in a day.
 */
export function reconcileEveryday(
  rows: ImportedRow[],
  existing: Pick<
    Transaction,
    "type" | "date" | "amount" | "sourceAccountId" | "destinationAccountId" | "granularity"
  >[],
  accounts: Pick<Account, "id" | "kind">[],
  fromEveryday: (r: ImportedRow) => boolean,
): ImportedRow[] {
  const everyday = new Set(accounts.filter((a) => a.kind === "checking").map((a) => a.id));
  const keyOf = (t: { type: string; date: string; amount: number }) =>
    `${t.type}|${t.date}|${t.amount.toFixed(2)}`;
  const stored = countKeys(
    existing
      .filter(
        (t) =>
          (t.type === "income" || t.type === "expense") &&
          (t.granularity ?? "individual") === "individual" &&
          ((t.sourceAccountId && everyday.has(t.sourceAccountId)) ||
            (t.destinationAccountId && everyday.has(t.destinationAccountId))),
      )
      .map(keyOf),
  );
  const firstSeen = new Map<string, ImportedRow>();
  return rows.map((r) => {
    if (
      (r.type !== "income" && r.type !== "expense") ||
      r.paysCard ||
      r.alsoIn ||
      !fromEveryday(r)
    ) {
      return r;
    }
    const k = keyOf(r);
    const left = stored.get(k) ?? 0;
    if (left > 0) {
      stored.set(k, left - 1);
      if (!firstSeen.has(k)) firstSeen.set(k, r);
      return r.dup ? r : { ...r, dup: true, include: false };
    }
    const twin = firstSeen.get(k);
    if (twin && twin.sourceFile !== r.sourceFile) {
      return { ...r, dup: false, include: false, alsoIn: twin.sourceFile };
    }
    if (!twin) firstSeen.set(k, r);
    return r;
  });
}

/**
 * Every cross-row check an import makes, in the order they depend on: card
 * payments paired first, unnamed debits named from the record, then what is
 * left matched by date, amount and direction. Both import doors call this,
 * so a file reconciles the same way whichever one it came through.
 */
/**
 * Pair each asked-about deposit or withdrawal with the bank's line for it.
 *
 * The broker's export shows money arriving; the bank's export, a different
 * file, shows the same money leaving. Same amount, opposite direction, within
 * a few days, on a chequing, savings or cash account: the deposit
 * came from there, and the bank's line is the transfer's other side rather
 * than spending of its own. One bank line pays for one deposit. What finds no
 * partner stays asked about.
 */
export function matchMoves(
  trades: TradeRow[],
  cash: ImportedRow[],
  accountFor: (r: ImportedRow) => string,
  accounts: Pick<Account, "id" | "kind">[],
): { trades: TradeRow[]; cash: ImportedRow[] } {
  // Never a card: a purchase of the same amount is not where a deposit came from.
  const banking = new Set(
    accounts
      .filter((a) => a.kind === "checking" || a.kind === "savings" || a.kind === "cash")
      .map((a) => a.id),
  );
  const used = new Set<string>();
  const out = trades.map((t) => {
    if (!t.ask || t.counterAccountId || (t.type !== "deposit" && t.type !== "withdrawal")) return t;
    const leaves = t.type === "deposit" ? "expense" : "income";
    const partner = cash.find(
      (r) =>
        !used.has(r.id) &&
        r.include &&
        !r.dup &&
        r.type === leaves &&
        Math.abs(r.amount - t.amountCad) < 0.005 &&
        Math.abs(daysApart(r.date, t.date)) <= 3 &&
        banking.has(accountFor(r)),
    );
    if (!partner) return t;
    used.add(partner.id);
    return { ...t, ask: false, counterAccountId: accountFor(partner) };
  });
  return {
    trades: out,
    cash: cash.map((r) => (used.has(r.id) ? { ...r, fundsMove: true, include: false } : r)),
  };
}

export function reconcileImport(
  rows: ImportedRow[],
  existing: Pick<
    Transaction,
    | "type"
    | "date"
    | "amount"
    | "payee"
    | "category"
    | "sourceAccountId"
    | "destinationAccountId"
    | "granularity"
  >[],
  accounts: Pick<Account, "id" | "kind">[],
  fromEveryday: (r: ImportedRow) => boolean,
): ImportedRow[] {
  return reconcileEveryday(
    nameFromHistory(reconcileCardPayments(rows, existing, accounts, fromEveryday), existing, accounts),
    existing,
    accounts,
    fromEveryday,
  );
}

/**
 * Both sides of the transaction a cash row is saved as.
 *
 * A card payment leaves the everyday account and lands on the card. A
 * repayment lands on the debt it paid off. Everything else has only the one
 * side that is an account of yours.
 */
export function cashRowSides(
  r: Pick<ImportedRow, "type" | "debtAccountId">,
  accountId: string,
  everydayAccountId: string,
): Pick<Transaction, "sourceAccountId" | "destinationAccountId"> {
  if (r.type === "transfer") {
    return { sourceAccountId: everydayAccountId, destinationAccountId: accountId };
  }
  return {
    ...sidesFor(r.type, accountId),
    ...(r.debtAccountId ? { destinationAccountId: r.debtAccountId } : {}),
  };
}

/** A bank line that says money left by pre-authorized debit and nothing about where to. */
export function isUnnamedDebit(payee: string): boolean {
  return /^pre-?authori[sz]ed debit$/i.test(payee.trim());
}

/**
 * Pre-authorized debits named from the record, where the record knows.
 *
 * The bank's export says only "Pre-authorized Debit" — never who was paid —
 * so on its own every one arrives nameless and filed as Other. But the same
 * debit recurs at the same amount, and once it has been given a name on any
 * earlier month that name and its category are the best guess there is. The
 * most recent named payment of the same amount out of an everyday account is
 * taken; nothing is guessed where there is none.
 *
 * Named, a row is checked against what is stored again under its name: an
 * earlier import that was renamed by hand would otherwise come in a second
 * time under the bank's word for it.
 */
export function nameFromHistory(
  rows: ImportedRow[],
  existing: Pick<
    Transaction,
    "type" | "date" | "amount" | "payee" | "category" | "sourceAccountId" | "destinationAccountId" | "granularity"
  >[],
  accounts: Pick<Account, "id" | "kind">[],
): ImportedRow[] {
  const everyday = new Set(accounts.filter((a) => a.kind === "checking").map((a) => a.id));
  const named = existing
    .filter(
      (t) =>
        t.type === "expense" &&
        (t.granularity ?? "individual") === "individual" &&
        t.sourceAccountId &&
        everyday.has(t.sourceAccountId) &&
        !isUnnamedDebit(t.payee),
    )
    .sort((a, b) => b.date.localeCompare(a.date));
  const isStored = makeDupCheck(countKeys(existing.map((t) => txnKey(t.date, t.amount, t.payee))));
  return rows.map((r) => {
    if (r.type !== "expense" || !isUnnamedDebit(r.payee)) return r;
    const match = named.find((t) => Math.abs(t.amount - r.amount) < 0.005);
    if (!match) return r;
    const dup = r.dup || isStored(txnKey(r.date, r.amount, match.payee));
    return {
      ...r,
      payee: match.payee,
      note: r.note ?? r.payee,
      category: match.category,
      suggestedCategory: match.category,
      // A repayment brings its debt with it, so a loan paid every month
      // arrives filed against the loan with nothing left to choose.
      ...(match.category === DEBT_CATEGORY && match.destinationAccountId
        ? { debtAccountId: match.destinationAccountId }
        : {}),
      confident: true,
      dup,
      include: r.include && !dup,
    };
  });
}

/** Whether a row came in as a pre-authorized debit with no name of its own. */
function cameUnnamed(r: Pick<ImportedRow, "note" | "payee">): boolean {
  return isUnnamedDebit(r.note ?? "") || isUnnamedDebit(r.payee);
}

/**
 * The change when a repayment is pointed at a debt.
 *
 * A pre-authorized debit filed as a repayment is named for the debt it paid.
 * Asking for the name as well repeated the answer just given in the debt
 * picker. A name typed or learned is left alone; only the bank's placeholder,
 * or the name of the debt chosen before, gives way.
 */
export function chooseDebt(
  r: Pick<ImportedRow, "note" | "payee" | "debtAccountId">,
  debtAccountId: string,
  debtName: (id: string) => string | undefined,
): Partial<ImportedRow> {
  const previous = r.debtAccountId ? debtName(r.debtAccountId) : undefined;
  const placeholder = isUnnamedDebit(r.payee) || (previous !== undefined && r.payee === previous);
  if (!cameUnnamed(r) || !placeholder) return { debtAccountId };
  return {
    debtAccountId,
    payee: (debtAccountId && debtName(debtAccountId)) || r.note || r.payee,
  };
}

/**
 * The change when a row's category moves.
 *
 * Moving off Debt Repayment drops the debt — a far side for spending that no
 * longer pays one off would still bring that balance down — and gives back the
 * placeholder if the debt's name had stood in for one.
 */
export function chooseCategory(
  r: Pick<ImportedRow, "note" | "payee" | "debtAccountId" | "category">,
  category: string,
  debtName: (id: string) => string | undefined,
): Partial<ImportedRow> {
  if (category === DEBT_CATEGORY || r.category !== DEBT_CATEGORY || !r.debtAccountId) {
    return { category };
  }
  const named = cameUnnamed(r) && r.payee === debtName(r.debtAccountId);
  return {
    category,
    debtAccountId: undefined,
    ...(named ? { payee: r.note ?? r.payee } : {}),
  };
}
