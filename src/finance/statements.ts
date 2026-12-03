import type { Bookings } from "../booking/reservations.js";
import type { Manifests } from "../terminal/manifests.js";
import type { Ledger } from "./settlement.js";
import { due } from "./settlement.js";
import { allow, available, digest, fields, id, integer, lookup, requireThat, scoped, sum } from "../rules.js";
import type { Context, Data } from "../rules.js";

export interface StatementLine {
  bill: string;
  booking: string;
  billHash: string;
  credits: { id: string; hash: string; cents: number }[];
  original: number;
  due: number;
}

export interface Statement {
  id: string;
  carrier: string;
  currency: "CNY";
  from: number;
  to: number;
  cutRevision: number;
  issuedAt: number;
  issuedBy: string;
  items: StatementLine[];
  due: number;
  hash: string;
}

export type Statements = Record<string, Statement>;

function candidates(ledger: Ledger, carrier: string, scoped: ReadonlySet<string>): StatementLine[] {
  const bills = Object.values(ledger.bills)
    .filter(bill => bill.carrier === carrier && scoped.has(bill.booking))
    .sort((a, b) => a.id.localeCompare(b.id));
  return bills.map(bill => {
    const credits = Object.values(ledger.credits).filter(item => item.bill === bill.id)
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(credit => ({ id: credit.id, hash: credit.hash, cents: credit.cents }));
    return { bill: bill.id, booking: bill.booking, billHash: bill.hash, credits,
      original: bill.total, due: due(ledger, bill) };
  });
}

export function statementRows(ledger: Ledger, manifests: Manifests, bookings: Bookings, input: Data, ctx: Context) {
  allow(ctx.actor, "finance");
  fields(input, ["carrier", "from", "to"]);
  const carrier = id(input.carrier, "carrier");
  const from = integer(input.from, "statement start", 0, ctx.now);
  const to = integer(input.to, "statement end", from + 1, ctx.now);
  const scope = Object.values(manifests.items).filter(item => item.issuedAt >= from && item.issuedAt < to);
  const eligible = scope.flatMap(item => [
    ...item.rows.map(row => row.booking),
    ...item.omissions.filter(row => row.outcome !== "cancelled").map(row => row.booking),
  ]).filter(key => bookings[key]?.carrier === carrier).sort();
  const unbilled = eligible.filter(key => !ledger.byBooking[key]);
  const items = candidates(ledger, carrier, new Set(eligible));
  const amount = sum(items.map(item => item.due));
  const terms = { carrier, from, to, items, unbilled, due: amount };
  return { ...terms, token: digest(terms) };
}

export function issueStatement(statements: Statements, ledger: Ledger, manifests: Manifests, bookings: Bookings,
  input: Data, ctx: Context): Statement {
  allow(ctx.actor, "finance");
  fields(input, ["id", "carrier", "from", "to", "token"]);
  const key = id(input.id);
  available(statements, key, "statement");
  const preview = statementRows(ledger, manifests, bookings,
    { carrier: input.carrier, from: input.from, to: input.to }, ctx);
  requireThat(input.token === preview.token, "statement-preview-stale", key);
  requireThat(preview.unbilled.length === 0, "unbilled-bookings", preview.unbilled.join(","));
  requireThat(preview.items.length > 0, "statement-empty", key);
  requireThat(!Object.values(statements).some(
    item => item.carrier === preview.carrier && preview.from < item.to && item.from < preview.to),
  "statement-period-overlap", preview.carrier);
  const body = {
    id: key, carrier: preview.carrier, from: preview.from, to: preview.to, items: preview.items,
    due: preview.due, currency: "CNY" as const, issuedAt: ctx.now, issuedBy: ctx.actor.name,
    cutRevision: ctx.revision,
  };
  const statement = { ...body, hash: digest(body) };
  statements[key] = statement;
  return statement;
}

function csvText(value: string): string {
  return '"' + value.replaceAll('"', '""') + '"';
}

export function readStatement(statements: Statements, input: Data, ctx: Context) {
  allow(ctx.actor, "finance", "carrier");
  fields(input, ["id"]);
  const statement = lookup(statements, id(input.id), "statement");
  if (ctx.actor.role === "carrier") {
    scoped(ctx.actor, statement.carrier);
  }
  const body = ["bill,booking,originalCents,creditCents,dueCents",
    ...statement.items.map(row => [csvText(row.bill), csvText(row.booking), row.original,
      row.original - row.due, row.due].join(","))].join("\r\n") + "\r\n";
  return { statement, csv: body, checksum: digest({ body, statement: statement.hash }) };
}
