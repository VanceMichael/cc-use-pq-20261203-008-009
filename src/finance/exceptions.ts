import { allow, fields, id, integer, lookup, scoped, sum } from "../rules.js";
import type { Context, Data } from "../rules.js";
import type { State } from "../ledger/state.js";
import { due } from "./settlement.js";

export function portfolio(state: State, input: Data, ctx: Context) {
  allow(ctx.actor, "finance", "carrier");
  fields(input, ["carrier", "after", "limit"]);
  const carrier = id(input.carrier, "carrier");
  if (ctx.actor.role === "carrier") {
    scoped(ctx.actor, carrier);
  }
  const after = input.after === undefined ? "" : id(input.after, "after booking");
  const limit = input.limit === undefined ? 40 : integer(input.limit, "limit", 1, 200);
  const selected = Object.values(state.bookings)
    .filter(booking => booking.carrier === carrier)
    .sort((a, b) => a.id < b.id ? -1 : a.id === b.id ? 0 : 1);
  const rows = selected.map(booking => {
    const manifestKey = state.manifests.bySlot[booking.slot];
    const billKey = state.ledger.byBooking[booking.id];
    if (billKey) {
      const bill = lookup(state.ledger.bills, billKey, "bill");
      const final = Object.values(state.statements).find(item => item.items.some(row => row.bill === bill.id));
      return { id: booking.id, status: final ? "stated" : "invoiced",
        projected: booking.quote.projected, actual: bill.total, due: due(state.ledger, bill), statement: final?.id };
    }
    if (booking.state === "cancelled") {
      return { id: booking.id, status: "cancelled" };
    }
    const receipt = state.receiving.byBooking[booking.id];
    let status = "pre-departure";
    if (manifestKey) {
      if (booking.state === "departed") {
        status = receipt ? "awaiting-ruling" : "awaiting-receipt";
      } else {
        status = "awaiting-bill";
      }
    }
    return { id: booking.id, status, projected: booking.quote.projected };
  });
  const allRemaining = rows.filter(row => row.id > after);
  const page = allRemaining.slice(0, limit);
  const totals = {
    invoices: rows.filter(row => row.actual !== undefined).length,
    pendingReceipts: rows.filter(row => row.status === "awaiting-receipt" || row.status === "awaiting-ruling").length,
    payable: sum(rows.map(row => row.due ?? 0)),
  };
  return { carrier, revision: ctx.revision, page, totals,
    next: allRemaining.length > page.length ? page.at(-1)?.id : undefined };
}
