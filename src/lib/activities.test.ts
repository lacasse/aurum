/*
 * ALL-FIXTURES-INVENTED. Every row below has the shape of a real export and
 * none of its content: account codes, symbols, names, quantities, prices and
 * amounts are all made up. Statement rows were once pasted in here verbatim,
 * which put account identifiers and real trades into a public repository.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  CHEQUING_HINT,
  cashActivityRecords,
  isActivityExport,
  isCashActivityExport,
  parseActivitiesCsv,
  parseActivityRecords,
} from "./activities";
import { accountForHint } from "./import-router";
import type { Account } from "./types";
import { ACTIVITY_HEADER as HEADER, activityRow, cashRow, tradeRow } from "./activities.fixture";

function parse(...rows: string[]) {
  return parseActivitiesCsv(
    "activities.csv",
    [HEADER, ...rows].join("\n"),
    new Set(),
    new Set(),
    {},
    ["Groceries", "Dining", "Housing", "Taxes", "Fees", "Other"],
  );
}

describe("isActivityExport", () => {
  test("recognises the export by its columns", () => {
    assert.equal(isActivityExport(HEADER.split(",")), true);
  });

  test("does not claim a card statement", () => {
    assert.equal(
      isActivityExport(["transaction_date", "merchant", "amount", "category"]),
      false,
    );
  });
});

describe("the account a row names", () => {
  const accounts = [
    { id: "chq", name: "Everyday", kind: "checking" },
    { id: "visa", name: "Visa", kind: "credit" },
    { id: "rrsp", name: "RRSP", kind: "investment", registration: "RRSP" },
    { id: "tfsa", name: "TFSA", kind: "investment", registration: "TFSA" },
  ] as unknown as Account[];

  test("a chequing row says so, rather than saying nothing", () => {
    const res = parse(
      cashRow({ date: "2026-08-12", subType: "AFT_OUT", description: "Pre-authorized Debit", netCash: -175 }),
    );
    assert.equal(res.cash.length, 1);
    assert.equal(res.cash[0].accountHint, CHEQUING_HINT);
    assert.equal(accountForHint(res.cash[0].accountHint, accounts), "chq");
  });

  test("a withholding tax belongs to the plan that paid it", () => {
    const res = parse(
      activityRow({
        date: "2026-08-05", accountId: "BB2", accountType: "RRSP",
        activityType: "Tax", subType: "NRT", description: "Non-resident tax",
        currency: "CAD", netCash: -2.15,
      }),
    );
    assert.equal(res.cash[0].accountHint, "RRSP");
    assert.equal(accountForHint(res.cash[0].accountHint, accounts), "rrsp");
  });

  test("a row that named no account is nobody's to guess", () => {
    assert.equal(accountForHint(undefined, accounts), null);
  });

  test("a registration nobody holds does not fall back to the wrong account", () => {
    assert.equal(accountForHint("FHSA", accounts), null);
  });
});

describe("parseActivitiesCsv", () => {
  test("a buy becomes a trade in the account it settled in", () => {
    const res = parse(
      tradeRow({
        date: "2026-08-17", settled: "2026-08-18", accountId: "CC3",
        accountType: "Non-registered margin", side: "BUY", symbol: "WEQT",
        name: "Broadline Global Equity Index ETF",
        quantity: 270.5512, unitPrice: 46.21, commission: 0, netCash: -12503.17,
      }),
    );
    assert.equal(res.trades.length, 1);
    const [t] = res.trades;
    assert.equal(t.type, "buy");
    assert.equal(t.ticker, "WEQT");
    assert.equal(t.registration, "non-registered");
    assert.equal(t.transactedAmount, 12503.17);
  });

  test("a US trade converts at the rate on the row, not today's", () => {
    const res = parse(
      tradeRow({
        date: "2026-06-30", settled: "2026-07-01", accountId: "BB2", accountType: "RRSP",
        side: "SELL", symbol: "ZLMN", name: "Zellmann Instruments N.V.",
        quantity: 5, unitPrice: 842.6, fxRate: 1.38,
        currency: "USD", commission: 0, netCash: 4213.03,
      }),
    );
    const [t] = res.trades;
    assert.equal(t.type, "sell");
    assert.equal(t.currency, "USD");
    // The rate written on the row, and emphatically not whatever USD is worth now.
    assert.ok(Math.abs(t.amountCad - 4213.03 * 1.38) < 0.01);
  });

  test("a dividend is recorded against the security, not as loose income", () => {
    const res = parse(
      '2026-07-06,00:00:00,,DD4,TFSA,Dividend,-,"DVFD: Cash dividend distribution",,DVFD,Dividend Focus Fund,CAD,52.40,,,52.40',
    );
    assert.equal(res.cash.length, 0);
    assert.equal(res.trades[0].type, "dividend");
    assert.equal(res.trades[0].ticker, "DVFD");
  });

  test("salary is income and a pre-authorized debit is spending", () => {
    const res = parse(
      cashRow({ date: "2026-06-02", subType: "AFT_IN", description: "Direct deposit received", netCash: 2870.55 }),
      cashRow({ date: "2026-06-01", subType: "AFT_OUT", description: "Pre-authorized Debit", netCash: -58.2 }),
    );
    assert.equal(res.cash.length, 2);
    assert.equal(res.cash[0].type, "income");
    assert.equal(res.cash[0].amount, 2870.55);
    assert.equal(res.cash[1].type, "expense");
    assert.equal(res.cash[1].amount, 58.20);
  });

  test("an internal transfer becomes one deposit, not spending and income", () => {
    // The same amount leaving chequing and arriving in the RRSP. The chequing
    // side is the mirror and is dropped; the RRSP side is the contribution.
    const res = parse(
      cashRow({ date: "2026-07-15", subType: "TRANSFER", description: "Money transfer out of the account", netCash: -500 }),
      cashRow({ date: "2026-07-15", accountId: "BB2", accountType: "RRSP", subType: "EFT", description: "Deposit", netCash: 500 }),
    );
    assert.equal(res.cash.length, 0);
    assert.equal(res.skipped.find((s) => s.reason.includes("your own accounts"))?.count, 1);
    assert.equal(res.trades.length, 1);
    assert.equal(res.trades[0].type, "deposit");
    assert.equal(res.trades[0].registration, "RRSP");
    assert.equal(res.trades[0].amountCad, 500);
  });

  test("money moved between two investment accounts is one transfer between them", () => {
    const res = parse(
      cashRow({ date: "2026-08-15", accountId: "FF6", accountType: "Non-registered margin", subType: "TRANSFER", description: "Money transfer out of the account", netCash: -700 }),
      cashRow({ date: "2026-08-15", accountId: "BB2", accountType: "RRSP", subType: "EFT", description: "Deposit", netCash: 700 }),
    );
    assert.equal(res.trades.length, 1);
    const [t] = res.trades;
    assert.equal(t.type, "deposit");
    assert.equal(t.registration, "RRSP");
    assert.equal(t.fromRegistration, "non-registered");
    assert.equal(res.skipped.find((s) => s.reason === "moves between your investment accounts")?.count, 1);
  });

  test("an account moved in from another institution is surfaced as a question, not recorded as a guess", () => {
    const res = parse(
      cashRow({ date: "2026-08-14", accountId: "FF6", accountType: "Non-registered margin", subType: "TRANSFER_TF", description: "Money transfer into the account", netCash: 9000 }),
    );
    assert.equal(res.cash.length, 0);
    assert.equal(res.trades.length, 1);
    assert.equal(res.trades[0].ask, true, "nothing is saved until a person says where it came from");
  });

  test("every investment account records its deposits and withdrawals", () => {
    const res = parse(
      cashRow({ date: "2026-08-15", accountId: "DD4", accountType: "TFSA", subType: "EFT", description: "Deposit", netCash: 300 }),
      cashRow({ date: "2026-08-16", accountId: "EE5", accountType: "FHSA", subType: "EFT", description: "Deposit", netCash: 200 }),
      cashRow({ date: "2026-08-17", accountId: "FF6", accountType: "Non-registered margin", subType: "EFT", description: "Withdrawal", netCash: -100 }),
    );
    assert.equal(res.cash.length, 0);
    assert.deepEqual(
      res.trades.map((t) => [t.registration, t.type, t.amountCad]),
      [
        ["TFSA", "deposit", 300],
        ["FHSA", "deposit", 200],
        ["non-registered", "withdrawal", 100],
      ],
    );
  });

  test("a credit card payment is dropped, since the card's own export has the spending", () => {
    const res = parse(
      cashRow({ date: "2026-08-05", subType: "TRANSFER", description: "Credit card payment", netCash: -1240 }),
    );
    assert.equal(res.cash.length, 0);
    assert.equal(res.skipped.find((s) => s.reason === "credit card payments")?.count, 1);
  });

  test("a corporate action nothing explains is surfaced rather than guessed at", () => {
    const res = parse(
      "2026-07-01,00:00:00,,BB2,RRSP,CorporateAction,SPLIT,OMNI: 10 for 1,LONG,OMNI,Omnitech,,120,,,",
    );
    assert.equal(res.trades.length, 0);
    assert.equal(res.needsAttention.length, 1);
    assert.match(res.needsAttention[0], /OMNI/);
  });

  test("journalled shares are one security, not a sale of shares never bought", () => {
    // Norbert's Gambit: buy the US listing, journal the shares to the Canadian
    // one, sell that. Read literally the file sells shares of a ticker
    // nothing ever bought.
    const res = parse(
      '2026-06-30,11:57:39,2026-07-02,BB2,RRSP,Trade,BUY,"USDX.U: Bought 430.0000 shares at $12.44 per share, FX Rate: 1.3800",LONG,USDX.U,Meridian US Dollar Currency ETF,USD,430,12.4400,0,-5349.20',
      "2026-07-03,09:30:03,,BB2,RRSP,ListingSwap,-,,LONG,USDX,Meridian US Dollar Currency ETF,,430,,,",
      "2026-07-03,09:30:03,,BB2,RRSP,ListingSwap,-,,LONG,USDX.U,Meridian US Dollar Currency ETF,,-430,,,",
      "2026-07-03,10:47:56,2026-07-06,BB2,RRSP,Trade,SELL,USDX: Sold 430.0000 shares at $16.05 per share,LONG,USDX,Meridian US Dollar Currency ETF,CAD,-430,16.05,0,6901.50",
    );
    const tickers = res.trades.map((t) => t.ticker);
    assert.deepEqual(tickers, ["USDX", "USDX"], "the buy is recorded under the ticker it was sold as");
    assert.deepEqual(
      res.trades.map((t) => t.type),
      ["buy", "sell"],
    );
  });

  test("the journalling fee is money even though the journal is not", () => {
    const res = parse(
      activityRow({
        date: "2026-07-03", accountId: "BB2", accountType: "RRSP",
        activityType: "ListingSwap", subType: "-", currency: "CAD", netCash: -9.75,
      }),
    );
    assert.equal(res.cash.length, 1);
    assert.equal(res.cash[0].type, "expense");
    assert.equal(res.cash[0].amount, 9.75);
  });

  test("a demerger becomes an action on the parent, and the sale stays a sale", () => {
    const res = parse(
      "2026-07-01,00:00:00,,BB2,RRSP,CorporateAction,DEMERGER,TRVM: Corrected quantity of shares by 24.0000,LONG,TRVM,Trevaine Mobility Inc.,,24,,,",
      "2026-07-01,00:00:00,,BB2,RRSP,CorporateAction,DEMERGER,TRVN: Corrected quantity of shares by 0.0000,LONG,TRVN,Trevaine Group plc,,0,,,",
      '2026-07-31,13:18:27,2026-08-03,BB2,RRSP,Trade,SELL,"TRVM: Sold 24.0000 shares at $15.75 per share, FX Rate: 1.3650",LONG,TRVM,Trevaine Mobility Inc.,USD,-24,15.7500,0,378.00',
    );
    // The shares are a real position carved out of the parent, so the sale is
    // an ordinary sale measured against whatever basis came across with them.
    assert.equal(res.actions.length, 1);
    const [a] = res.actions;
    assert.equal(a.kind, "demerger");
    assert.equal(a.from, "TRVN");
    assert.equal(a.to, "TRVM");
    assert.equal(a.shares, 24);
    assert.equal(a.registration, "RRSP");
    assert.equal(a.allocationPct, 0, "the company's allocation is asked for, not guessed");

    assert.equal(res.trades.length, 1);
    assert.equal(res.trades[0].type, "sell");
    assert.equal(res.trades[0].ticker, "TRVM");
    assert.equal(res.needsAttention.length, 0);
  });

  test("the same amount leaving month after month is rent, and says which one", () => {
    const res = parse(
      "2026-06-01,04:00:00,,AA1,Chequing,MoneyMovement,E_TRFOUT,Interac e-Transfer® Out,,,,CAD,-1450,,,-1450",
      "2026-07-01,04:00:00,,AA1,Chequing,MoneyMovement,E_TRFOUT,Interac e-Transfer® Out,,,,CAD,-1450,,,-1450",
      "2026-08-01,04:00:00,,AA1,Chequing,MoneyMovement,E_TRFOUT,Interac e-Transfer® Out,,,,CAD,-1450,,,-1450",
      "2026-08-05,12:00:00,,AA1,Chequing,MoneyMovement,E_TRFOUT,Interac e-Transfer® Out,,,,CAD,-80,,,-80",
    );
    const rent = res.cash.filter((r) => r.category === "Housing");
    assert.equal(rent.length, 3);
    // INVENTED
    assert.match(rent[0].payee, /\$1450\.00$/, "the payee names the amount, so correcting it teaches this transfer only"); // INVENTED
    const oneOff = res.cash.find((r) => r.amount === 80);
    assert.notEqual(oneOff?.category, "Housing", "a one-off transfer is not rent");
  });

  test("the trailing 'as of' line is not a transaction", () => {
    const res = parse('"As of 2026-08-30 09:23 GMT-04:00"');
    assert.equal(res.cash.length, 0);
    assert.equal(res.trades.length, 0);
  });

  test("a row already recorded arrives switched off", () => {
    const res = parseActivitiesCsv(
      "a.csv",
      [
        HEADER,
        "2026-06-02,10:00:53,,AA1,Chequing,MoneyMovement,AFT_IN,Direct deposit received,,,,CAD,2870.55,,,2870.55",
      ].join("\n"),
      new Set(["2026-06-02|2870.55|direct deposit received"]),
      new Set(),
      {},
    );
    assert.equal(res.cash[0].dup, true);
    assert.equal(res.cash[0].include, false);
  });
});

/*
 * The export writes a depositary receipt under the bare symbol, so `ZQX` may be
 * either the CAD-hedged receipt or the US share and the symbol cannot say
 * which. Only the name and currency can, and the parser used to read neither —
 * so US trades were filed onto the receipt's position and priced as receipts.
 *
 * ALL-FIXTURES-INVENTED
 */
describe("a receipt and its underlying, as the export writes them", () => {
  const CDR_NAME = "Zephyr Industries CDR (CAD Hedged)";
  const US_NAME = "Zephyr Industries Incorporated (Class A)";

  test("a CAD receipt row is filed under the suffixed ticker", () => {
    const res = parse(
      tradeRow({
        date: "2026-04-01",
        accountType: "RRSP",
        symbol: "ZQX",
        name: CDR_NAME,
        currency: "CAD",
        quantity: 10,
        unitPrice: 30,
        side: "BUY",
      }),
    );
    assert.equal(res.trades[0].ticker, "ZQX.NEO");
    assert.equal(res.trades[0].currency, "CAD");
  });

  test("a USD row under the same symbol stays the US listing", () => {
    const res = parse(
      tradeRow({
        date: "2026-04-02",
        accountType: "RRSP",
        symbol: "ZQX",
        name: US_NAME,
        currency: "USD",
        quantity: 4,
        unitPrice: 500,
        side: "BUY",
      }),
    );
    assert.equal(res.trades[0].ticker, "ZQX");
    assert.equal(res.trades[0].currency, "USD");
  });

  test("both in one file stay apart", () => {
    const res = parse(
      tradeRow({
        date: "2026-04-01", accountType: "RRSP", symbol: "ZQX", name: CDR_NAME,
        currency: "CAD", quantity: 10, unitPrice: 30, side: "SELL",
      }),
      tradeRow({
        date: "2026-04-01", accountType: "RRSP", symbol: "ZQX", name: US_NAME,
        currency: "USD", quantity: 4, unitPrice: 500, side: "BUY",
      }),
    );
    assert.deepEqual(res.trades.map((t) => t.ticker), ["ZQX.NEO", "ZQX"]);
  });

  test("an ordinary Canadian security is not mistaken for a receipt", () => {
    const res = parse(
      tradeRow({
        date: "2026-04-03", accountType: "TFSA", symbol: "BMIX",
        name: "Broad Market Index ETF Portfolio",
        currency: "CAD", quantity: 5, unitPrice: 40, side: "BUY",
      }),
    );
    assert.equal(res.trades[0].ticker, "BMIX");
  });
});

describe("withholding tax and its dividend", () => {
  test("is paired with the one dividend paid in that account that day", () => {
    const res = parse(
      '2026-08-05,00:00:00,,BB2,RRSP,Dividend,-,"ZLMN: Cash dividend distribution",,ZLMN,Zellmann Instruments N.V.,CAD,,,,10.00', // INVENTED
      "2026-08-05,00:00:00,,BB2,RRSP,Tax,NRT,Non-resident tax,,,,CAD,-1.50,,,-1.50", // INVENTED
    );
    assert.equal(res.cash[0].payee, "Withholding tax · ZLMN");
    assert.equal(res.trades[0].taxWithheld, 1.5);
    assert.equal(res.needsAttention.length, 0);
  });

  test("with no dividend to pair it with, it is recorded but not guessed at", () => {
    const res = parse(
      "2026-08-05,00:00:00,,BB2,RRSP,Tax,NRT,Non-resident tax,,,,CAD,-1.50,,,-1.50", // INVENTED
    );
    assert.equal(res.cash[0].payee, "Withholding tax");
    assert.equal(res.needsAttention.length, 1);
  });

  test("a dividend in another account that day is not its dividend", () => {
    const res = parse(
      '2026-08-05,00:00:00,,DD4,TFSA,Dividend,-,"ZLMN: Cash dividend distribution",,ZLMN,Zellmann Instruments N.V.,CAD,,,,10.00', // INVENTED
      "2026-08-05,00:00:00,,BB2,RRSP,Tax,NRT,Non-resident tax,,,,CAD,-1.50,,,-1.50", // INVENTED
    );
    assert.equal(res.trades[0].taxWithheld, undefined);
  });
});

describe("a currency conversion", () => {
  test("is read as two legs, each signed by the side it moved", () => {
    const res = parse(
      activityRow({
        date: "2025-03-03",
        accountType: "TFSA",
        activityType: "FxExchange",
        currency: "CAD",
        description: "FX Rate: 1.38",
        netCash: -1380,
      }),
      activityRow({
        date: "2025-03-03",
        accountType: "TFSA",
        activityType: "FxExchange",
        currency: "USD",
        description: "FX Rate: 1.38",
        netCash: 1000,
      }),
    );
    const legs = res.trades.filter((t) => t.type === "conversion");
    assert.deepEqual(
      legs.map((t) => [t.currency, t.transactedAmount, t.incoming, t.registration]),
      [
        ["CAD", 1380, false, "TFSA"],
        ["USD", 1000, true, "TFSA"],
      ],
    );
    assert.equal(res.skipped.length, 0, "no longer dropped");
  });
});

describe("the bank account's own activity export", () => {
  const row = (
    type: string,
    sub: string,
    amount: number,
    over: Record<string, string> = {},
  ): Record<string, string> => ({
    transaction_date: "2026-03-01",
    account_type: "Chequing",
    transaction_type: type,
    transaction_sub_type: sub,
    status: "Completed",
    payee: "",
    amount: amount.toFixed(2),
    currency: "CAD",
    ...over,
  });
  const parseCash = (...rows: Record<string, string>[]) => {
    const { records, notCompleted } = cashActivityRecords(rows);
    return {
      notCompleted,
      ...parseActivityRecords("cash.csv", records, new Set(), new Set(), {}, [
        "Housing",
        "Salary",
        "Other",
      ]),
    };
  };

  test("is recognised by its columns, and is not the brokerage export", () => {
    const fields = ["transaction_date", "transaction_type", "transaction_sub_type", "status", "payee", "amount"];
    assert.equal(isCashActivityExport(fields), true);
    assert.equal(isActivityExport(fields), false);
    assert.equal(isCashActivityExport(HEADER.split(",")), false);
  });

  test("files every row against chequing, named by its payee", () => {
    const res = parseCash(row("Withdrawal", "Aft", -40, { payee: "ACME POWER" }));
    assert.equal(res.cash.length, 1);
    assert.equal(res.cash[0].payee, "ACME POWER");
    assert.equal(res.cash[0].type, "expense");
    assert.equal(res.cash[0].accountHint, CHEQUING_HINT);
  });

  test("drops card payments and transfers to your own accounts", () => {
    const res = parseCash(
      row("Credit Card Payment", "", -500),
      row("Internal Transfer", "Source", -250),
    );
    assert.equal(res.cash.length, 0);
  });

  test("leaves out a transaction the bank rejected", () => {
    const res = parseCash(row("Withdrawal", "E Transfer", -45, { status: "Rejected", payee: "Pat" }));
    assert.equal(res.cash.length, 0);
    assert.equal(res.notCompleted, 1);
  });

  test("reads the same e-transfer out three months running as rent", () => {
    const res = parseCash(
      ...["2026-01-01", "2026-02-01", "2026-03-01"].map((d) =>
        row("Withdrawal", "E Transfer", -900, { transaction_date: d, payee: "Landlord" }),
      ),
    );
    assert.equal(res.cash.length, 3);
    assert.ok(res.cash.every((c) => c.category === "Housing"));
  });

  test("money in is income: a payroll deposit, interest, a cashback", () => {
    const res = parseCash(
      row("Deposit", "Aft", 2000, { payee: "EMPLOYER" }),
      row("Interest", "", 2),
      row("Reimbursement", "Cashback", 7),
    );
    assert.deepEqual(res.cash.map((c) => c.type), ["income", "income", "income"]);
    assert.deepEqual(res.cash.map((c) => c.payee), ["EMPLOYER", "Interest", "Cash back"]);
  });
});

describe("interest and tax paid in US dollars", () => {
  test("move the account's US-dollar cash instead of becoming Canadian income or spending", () => {
    const res = parse(
      activityRow({
        date: "2025-04-15",
        accountType: "RRSP",
        activityType: "Interest",
        subType: "-",
        description: "Stock lending monthly interest payment",
        currency: "USD",
        netCash: 0.05,
      }),
      activityRow({
        date: "2025-04-15",
        accountType: "RRSP",
        activityType: "Interest",
        subType: "-",
        description: "Stock lending monthly interest payment",
        currency: "CAD",
        netCash: 0.02,
      }),
      activityRow({
        date: "2025-04-01",
        accountType: "Non-registered margin",
        activityType: "InterestCharged",
        subType: "-",
        description: "Margin Interest Charges",
        currency: "USD",
        netCash: -0.03,
      }),
    );
    const cash = res.trades.filter((t) => t.type === "cash");
    assert.deepEqual(
      cash.map((t) => [t.typeRaw, t.currency, t.transactedAmount, t.incoming]),
      [
        ["interest", "USD", 0.05, true],
        ["margin interest", "USD", 0.03, false],
      ],
    );
    // The Canadian-dollar interest is still income, as before.
    assert.deepEqual(
      res.cash.map((r) => [r.payee, r.amount]),
      [["Interest", 0.02]],
    );
  });

  test("tax on a US-dollar dividend leaves US cash and is still paired with the dividend", () => {
    const res = parse(
      activityRow({
        date: "2025-05-05",
        accountType: "RRSP",
        activityType: "Dividend",
        subType: "-",
        description: "MSFT - Microsoft Corp: Cash dividend distribution",
        symbol: "MSFT",
        currency: "USD",
        netCash: 10,
      }),
      activityRow({
        date: "2025-05-05",
        accountType: "RRSP",
        activityType: "Tax",
        subType: "NRT",
        description: "Non-resident tax",
        currency: "USD",
        netCash: -1.5,
      }),
    );
    const tax = res.trades.find((t) => t.type === "cash");
    assert.equal(tax?.typeRaw, "withholding tax · MSFT");
    assert.equal(tax?.incoming, false);
    assert.equal(tax?.transactedAmount, 1.5);
    assert.equal(res.cash.length, 0, "no Canadian-dollar expense");
    assert.equal(res.trades.find((t) => t.type === "dividend")?.taxWithheld, 1.5);
  });
});

describe("a commission on the export", () => {
  test("is carried on the trade", () => {
    const res = parse(
      tradeRow({
        date: "2025-06-02",
        accountType: "TFSA",
        symbol: "VFV",
        name: "Vanguard S&P 500",
        quantity: 10,
        unitPrice: 100,
        side: "BUY",
        commission: 5,
        netCash: -1005,
      }),
    );
    assert.equal(res.trades[0].commission, 5);
  });
});

describe("money moving into an investment account", () => {
  const deposit = (over = {}) =>
    activityRow({
      date: "2025-07-02",
      accountType: "TFSA",
      activityType: "MoneyMovement",
      subType: "TRANSFER",
      description: "Money transfer into the account",
      currency: "CAD",
      netCash: 300,
      ...over,
    });

  test("is taken as from chequing when the chequing line is in the file", () => {
    const res = parse(
      deposit(),
      activityRow({
        date: "2025-07-02",
        accountType: "Chequing",
        activityType: "MoneyMovement",
        subType: "TRANSFER",
        description: "Money transfer out of the account",
        currency: "CAD",
        netCash: -300,
      }),
    );
    assert.equal(res.trades[0].type, "deposit");
    assert.equal(res.trades[0].ask, undefined);
  });

  test("is asked about when nothing in the file shows where it came from", () => {
    assert.equal(parse(deposit()).trades[0].ask, true);
  });

  test("a whole account moved in from another institution is asked about, not dropped", () => {
    const res = parse(deposit({ subType: "TRANSFER_TF", netCash: 5000 }));
    assert.equal(res.trades[0].type, "deposit");
    assert.equal(res.trades[0].ask, true);
  });

  test("US dollars leaving can only move US cash, and are asked about", () => {
    const res = parse(deposit({ currency: "USD", netCash: -40, description: "Money transfer out of the account" }));
    assert.deepEqual(
      [res.trades[0].type, res.trades[0].currency, res.trades[0].incoming, res.trades[0].ask],
      ["cash", "USD", false, true],
    );
  });
});

