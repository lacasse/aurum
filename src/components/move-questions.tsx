"use client";

import { Select, cn } from "./ui";
import { fmtCAD } from "@/lib/format";
import { accountForHint } from "@/lib/import-router";
import { SKIP_MOVE, type TradeRow } from "@/lib/trades";
import { type Account, REGISTRATION_LABELS, isInvestmentAccount } from "@/lib/types";

/** The answer that keeps a US-dollar movement in the account's US cash. */
const KEEP_IN_USD = "self";

/**
 * Money that moved where the files cannot show the other side.
 *
 * Shared by the import page and the monthly checklist, so the question is the
 * same whichever door the file came through. A deposit with no matching line
 * from chequing, a whole account moved in from another institution, or US
 * dollars leaving: each is asked about rather than guessed, and nothing is
 * saved until it is answered. A wrong answer is fixed afterwards like any
 * transfer, on the Transactions page.
 */
export function MoveQuestions({
  rows,
  accounts,
  onAnswer,
}: {
  rows: TradeRow[];
  accounts: Account[];
  onAnswer: (id: string, counterAccountId: string) => void;
}) {
  const asked = rows.filter((r) => r.ask && r.include && !r.duplicate);
  if (asked.length === 0) return null;
  const others = accounts.filter((a) => a.kind !== "credit" && a.kind !== "loan" && a.kind !== "pension");
  return (
    <div className="space-y-1.5 rounded-lg border border-amber-500/40 bg-amber-500/5 p-3">
      <p className="text-xs font-medium">Where did this money go?</p>
      <p className="text-[0.6875rem] text-ink-faint">
        The files do not show the other side of{" "}
        {asked.length === 1 ? "this movement" : "these movements"}. Answer before saving.
      </p>
      <ul className="space-y-1.5">
        {asked.map((r) => {
          const own = accountForHint(r.registration ?? undefined, accounts);
          const into = r.type === "deposit" || (r.type === "cash" && r.incoming);
          const where = r.registration ? REGISTRATION_LABELS[r.registration] : r.registrationRaw;
          return (
            <li key={r.id} className="flex flex-wrap items-center gap-2 text-xs">
              <span className="tabular-nums text-ink-faint">{r.date}</span>
              <span className="min-w-0 flex-1">
                {fmtCAD(r.transactedAmount, 2)}
                {r.currency === "USD" ? " USD" : ""} {into ? "into" : "out of"} {where}
              </span>
              <Select
                value={r.counterAccountId ?? ""}
                onChange={(e) => onAnswer(r.id, e.target.value)}
                aria-label={`Other side of ${r.date} ${where}`}
                className={cn(
                  "h-7 w-52 py-0 text-[0.6875rem]",
                  !r.counterAccountId && "border-amber-500/50",
                )}
              >
                <option value="">{into ? "Came from…" : "Went to…"}</option>
                {r.type === "cash" ? (
                  <option value={KEEP_IN_USD}>Record in the US-dollar cash</option>
                ) : (
                  others
                    .filter((a) => a.id !== own)
                    .sort((a, b) => Number(isInvestmentAccount(a.kind)) - Number(isInvestmentAccount(b.kind)))
                    .map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))
                )}
                <option value={SKIP_MOVE}>Don&apos;t record it</option>
              </Select>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
