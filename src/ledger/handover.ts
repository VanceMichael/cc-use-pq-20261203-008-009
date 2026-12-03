import { allow, fields, id, integer, lookup, requireThat, scoped, sum } from "../rules.js";
import type { Context, Data } from "../rules.js";
import { activeLoad } from "../booking/reservations.js";
import type { Booking, BookingState } from "../booking/reservations.js";
import type { State } from "./state.js";

const priority: Readonly<Record<BookingState, number>> = {
  present: 0,
  ready: 1,
  booked: 2,
  departed: 3,
  denied: 4,
  "no-show": 5,
  cancelled: 6,
  received: 7,
};

function bookingRow(booking: Booking, state: State) {
  const stagedAt = state.yard.byBooking[booking.id];
  const bill = state.ledger.byBooking[booking.id];
  const receipt = state.receiving.byBooking[booking.id];
  const acceptance = state.receiving.resolutions[booking.id];
  const placement = stagedAt && state.yard.placements[stagedAt];
  return {
    id: booking.id,
    carrier: booking.carrier,
    consignment: booking.consignment,
    state: booking.state,
    load: activeLoad(booking),
    originalLoad: booking.booked,
    bay: placement ? placement.bay : undefined,
    receipt: receipt?.batch,
    acceptedDifference: acceptance?.hash,
    bill,
  };
}

export function board(state: State, input: Data, ctx: Context) {
  allow(ctx.actor, "planner", "gate", "clerk", "receiver", "finance");
  fields(input, ["slot", "limit"]);
  const slot = lookup(state.slots, id(input.slot), "slot");
  if (ctx.actor.role !== "planner" && ctx.actor.role !== "finance") {
    scoped(ctx.actor, ctx.actor.role === "receiver" ? slot.destination : slot.origin);
  }
  const limit = input.limit === undefined ? 40 : integer(input.limit, "limit", 1, 200);
  const selected = Object.values(state.bookings).filter(item => item.slot === slot.id
    && (ctx.actor.role !== "receiver" || item.state === "departed" || item.state === "received"));
  selected.sort((a, b) => priority[a.state] - priority[b.state]
    || a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const actions: Record<string, string[]> = {
    expectedArrival: [],
    needInspection: [],
    needPlacement: [],
    missingReceipt: [],
    needRuling: [],
    needBill: [],
  };
  for (const booking of selected) {
    const receipt = state.receiving.byBooking[booking.id];
    if (booking.state === "booked" && ctx.now < slot.departs) {
      actions.expectedArrival!.push(booking.id);
    }
    if (booking.state === "present") {
      actions.needInspection!.push(booking.id);
    }
    if (booking.state === "ready" && !state.yard.byBooking[booking.id]) {
      actions.needPlacement!.push(booking.id);
    }
    if (booking.state === "departed") {
      (receipt ? actions.needRuling : actions.missingReceipt)!.push(booking.id);
    }
    if (["received", "denied", "no-show"].includes(booking.state) && slot.state === "closed"
      && !state.ledger.byBooking[booking.id]) {
      actions.needBill!.push(booking.id);
    }
  }
  const manifestKey = state.manifests.bySlot[slot.id];
  const manifest = manifestKey ? state.manifests.items[manifestKey] : undefined;
  return {
    slot: slot.id,
    asOf: ctx.now,
    manifest: manifest?.hash,
    totalBookings: selected.length,
    rows: selected.slice(0, limit).map(item => bookingRow(item, state)),
    actions: Object.fromEntries(Object.entries(actions).map(([key, items]) => [key,
      { count: items.length, first: items.slice(0, limit) },
    ])),
  };
}

export function billOutstanding(state: State, input: Data, ctx: Context) {
  allow(ctx.actor, "finance", "carrier");
  fields(input, ["carrier", "through"]);
  const carrier = id(input.carrier);
  if (ctx.actor.role === "carrier") {
    scoped(ctx.actor, carrier);
  }
  const through = integer(input.through, "through", 0, ctx.now);
  const bills = Object.values(state.ledger.bills).filter(item => item.carrier === carrier && item.issuedAt <= through);
  const issued = new Set(bills.map(bill => bill.id));
  const credits = Object.values(state.ledger.credits).filter(item => issued.has(item.bill) && item.at <= through);
  const principal = sum(bills.map(item => item.total));
  const reduction = sum(credits.map(item => item.cents));
  requireThat(reduction <= principal, "invalid-credit-total", carrier, 500);
  return { carrier, through, bills: bills.length, credits: credits.length, principal, reduction,
    balance: principal - reduction };
}
