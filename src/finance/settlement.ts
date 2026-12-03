import type { Slots } from "../booking/calendar.js";
import type { Booking, Bookings } from "../booking/reservations.js";
import { charges } from "./prices.js";
import { manifestForBooking } from "../terminal/manifests.js";
import type { Manifests } from "../terminal/manifests.js";
import type { Refusals } from "../terminal/gates.js";
import { receiptFor } from "../terminal/receipts.js";
import type { Receiving } from "../terminal/receipts.js";
import { allow, available, digest, fields, fingerprint, id, integer, lookup, requireThat,
  scoped, sum, text } from "../rules.js";
import type { Context, Data } from "../rules.js";

export interface Line {
  basis: "basic" | "handling" | "mass" | "denial" | "no-show" | "credit";
  cents: number;
}

export interface Bill {
  id: string;
  booking: string;
  carrier: string;
  tariff: string;
  currency: "CNY";
  manifest: string;
  evidence: string;
  lines: Line[];
  total: number;
  issuedAt: number;
  issuedBy: string;
  hash: string;
}

export interface Credit {
  id: string;
  bill: string;
  billHash: string;
  reason: string;
  evidence: string;
  cents: number;
  at: number;
  issuedBy: string;
  hash: string;
}

export interface Ledger {
  bills: Record<string, Bill>;
  byBooking: Record<string, string>;
  credits: Record<string, Credit>;
}

function billable(booking: Booking, receiving: Receiving, refusals: Refusals): { evidence: string; lines: Line[] } {
  const quote = booking.quote;
  if (booking.state === "denied") {
    return { evidence: lookup(refusals, booking.id, "gate denial").hash,
      lines: [{ basis: "denial", cents: quote.denialFee }] };
  }
  if (booking.state === "no-show") {
    return { evidence: digest({ booking: booking.id, state: booking.state }),
      lines: [{ basis: "no-show", cents: quote.noShowFee }] };
  }
  requireThat(booking.state === "received", "not-billable", booking.id);
  const receipt = receiptFor(receiving, booking.id);
  const decision = receiving.resolutions[booking.id];
  requireThat(receipt.status === "matched" || decision !== undefined, "unresolved-receipt", booking.id);
  const amounts = charges(decision?.billable ?? receipt.measured, quote.rate);
  return {
    evidence: decision?.hash ?? receipt.hash,
    lines: [{ basis: "basic", cents: amounts.basic }, { basis: "handling", cents: amounts.handling },
      { basis: "mass", cents: amounts.mass }],
  };
}

export function generateBill(ledger: Ledger, slots: Slots, bookings: Bookings, manifests: Manifests,
  receiving: Receiving, refusals: Refusals, input: Data, ctx: Context) {
  allow(ctx.actor, "finance");
  fields(input, ["id", "booking", "revision"]);
  const key = id(input.id);
  available(ledger.bills, key, "bill");
  const booking = lookup(bookings, id(input.booking, "booking"), "booking");
  available(ledger.byBooking, booking.id, "booking bill");
  requireThat(booking.revision === integer(input.revision, "booking revision"), "stale-booking", booking.id);
  const manifest = manifestForBooking(manifests, slots, booking);
  const { evidence, lines } = billable(booking, receiving, refusals);
  const body = { id: key, booking: booking.id, carrier: booking.carrier, tariff: booking.quote.book,
    currency: booking.quote.currency, manifest: manifest.hash, evidence, lines,
    total: sum(lines.map(line => line.cents)), issuedAt: ctx.now, issuedBy: ctx.actor.name };
  const bill = { ...body, hash: digest(body) };
  ledger.bills[key] = bill;
  ledger.byBooking[booking.id] = key;
  return bill;
}

export function due(ledger: Ledger, bill: Bill): number {
  return bill.total - sum(Object.values(ledger.credits)
    .filter(credit => credit.bill === bill.id).map(credit => credit.cents));
}

export function issueCredit(ledger: Ledger, input: Data, ctx: Context) {
  allow(ctx.actor, "finance");
  fields(input, ["id", "bill", "hash", "cents", "evidence", "reason"]);
  const key = id(input.id);
  available(ledger.credits, key, "credit");
  const bill = lookup(ledger.bills, id(input.bill, "bill"), "bill");
  requireThat(bill.hash === input.hash, "bill-version", bill.id);
  requireThat(bill.issuedBy !== ctx.actor.name, "independent-review", "bill issuer cannot approve credit", 403);
  const evidence = fingerprint(input.evidence);
  requireThat(evidence !== bill.evidence && !Object.values(ledger.credits)
    .some(item => item.bill === bill.id && item.evidence === evidence),
  "duplicate-credit-evidence", bill.id);
  const cents = integer(input.cents, "credit cents", 1);
  requireThat(cents <= due(ledger, bill), "credit-exceeds-due", bill.id);
  const body = {
    id: key, bill: bill.id, billHash: bill.hash, reason: text(input.reason, "credit reason"),
    evidence, cents, at: ctx.now, issuedBy: ctx.actor.name,
  };
  const credit = { ...body, hash: digest(body) };
  ledger.credits[key] = credit;
  return { credit, remaining: due(ledger, bill) };
}

export function viewBill(ledger: Ledger, key: string, ctx: Context) {
  allow(ctx.actor, "finance", "carrier");
  const bill = lookup(ledger.bills, key, "bill");
  if (ctx.actor.role === "carrier") {
    scoped(ctx.actor, bill.carrier);
  }
  const credits = Object.values(ledger.credits).filter(item => item.bill === key);
  return { bill, credits, due: due(ledger, bill) };
}
