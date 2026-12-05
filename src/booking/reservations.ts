import { bookingWindow, classes, normalizeLoad, routeMatches, summarizeUsage, useCapacity } from "./calendar.js";
import type { CargoClass, Slot, Slots, WindowLoad } from "./calendar.js";
import { charges, effective, quote } from "../finance/prices.js";
import type { PriceBooks, Quote } from "../finance/prices.js";
import { allow, available, digest, fields, id, integer, lookup, option,
  requireThat, scoped, sum, text } from "../rules.js";
import type { Context, Data } from "../rules.js";

export type BookingState = "booked" | "present" | "ready" | "departed" | "received"
  | "cancelled" | "denied" | "no-show";

export interface Transfer {
  source: string;
  destination: string;
  version: number;
  changedAt: number;
  reason: string;
}

export interface Booking {
  id: string;
  carrier: string;
  consignment: string;
  slot: string;
  kind: CargoClass;
  booked: WindowLoad;
  measured?: WindowLoad;
  quote: Quote;
  state: BookingState;
  createdAt: number;
  revision: number;
  history: Transfer[];
  /** 由候补邀请接受生成时，对应的候补登记 id。 */
  waitlist?: string;
}

export type Bookings = Record<string, Booking>;

export function activeLoad(booking: Booking): WindowLoad | undefined {
  if (["cancelled", "denied", "no-show"].includes(booking.state)) {
    return undefined;
  }
  return booking.measured ?? booking.booked;
}

export function slotLoad(bookings: Bookings, slot: string, exclude?: string) {
  const active = Object.values(bookings)
    .filter(booking => booking.slot === slot && booking.id !== exclude)
    .map(activeLoad)
    .filter((load): load is WindowLoad => Boolean(load));
  return summarizeUsage(active);
}

function makeTerms(bookings: Bookings, slots: Slots, prices: PriceBooks, input: Data, now: number) {
  const slot = lookup(slots, id(input.slot), "slot");
  bookingWindow(slot, now);
  const cargoClass = option(input.kind, classes, "cargo class");
  requireThat(slot.accepts.includes(cargoClass), "cargo-not-accepted", slot.id);
  const load = normalizeLoad(input.load);
  useCapacity(slot, slotLoad(bookings, slot.id), load);
  return { slot, cargoClass, load, quote: quote(effective(prices, slot.priceBook, now), cargoClass, load) };
}

export function estimate(bookings: Bookings, slots: Slots, prices: PriceBooks, input: Data, ctx: Context) {
  allow(ctx.actor, "carrier");
  fields(input, ["slot", "kind", "load"]);
  const terms = makeTerms(bookings, slots, prices, input, ctx.now);
  const termsHash = digest({ slot: terms.slot.id, revision: terms.slot.revision,
    carrier: ctx.actor.scope, kind: terms.cargoClass, load: terms.load, quote: terms.quote });
  return { termsHash, ...terms };
}

export function reserve(bookings: Bookings, slots: Slots, prices: PriceBooks, input: Data, ctx: Context,
  holds?: WindowLoad): Booking {
  allow(ctx.actor, "carrier");
  fields(input, ["id", "consignment", "slot", "kind", "load", "termsHash"]);
  const key = id(input.id);
  available(bookings, key, "booking");
  const consignment = id(input.consignment, "consignment");
  requireThat(!Object.values(bookings).some(booking => booking.carrier === ctx.actor.scope
    && booking.consignment === consignment && !["cancelled", "denied", "no-show"].includes(booking.state)),
  "consignment-in-use", consignment);
  const terms = estimate(bookings, slots, prices, { slot: input.slot, kind: input.kind, load: input.load }, ctx);
  requireThat(terms.termsHash === input.termsHash, "quote-changed", "request a current estimate");
  if (holds) {
    // 候补邀请在确认期限内以暂留占用容量，普通预约不得越过这些承诺。
    useCapacity(terms.slot, summarizeUsage([slotLoad(bookings, terms.slot.id), holds]), terms.load);
  }
  const booking: Booking = {
    id: key,
    carrier: ctx.actor.scope,
    consignment,
    slot: terms.slot.id,
    kind: terms.cargoClass,
    booked: terms.load,
    quote: terms.quote,
    createdAt: ctx.now,
    state: "booked",
    revision: ctx.revision,
    history: [],
  };
  bookings[key] = booking;
  return booking;
}

export function getBooking(bookings: Bookings, input: Data, ctx: Context): Booking {
  const booking = lookup(bookings, id(input.booking), "booking");
  if (ctx.actor.role === "carrier") {
    scoped(ctx.actor, booking.carrier);
  }
  if (input.revision !== undefined) {
    requireThat(integer(input.revision, "booking revision") === booking.revision, "stale-booking", booking.id);
  }
  return booking;
}

export function move(bookings: Bookings, slots: Slots, input: Data, ctx: Context,
  targetHolds?: WindowLoad): Booking {
  allow(ctx.actor, "carrier", "planner");
  fields(input, ["booking", "to", "revision", "reason"]);
  const booking = getBooking(bookings, input, ctx);
  integer(input.revision, "booking revision");
  requireThat(booking.state === "booked", "booking-immovable", booking.id);
  const source = lookup(slots, booking.slot, "source slot");
  const target = lookup(slots, id(input.to), "target slot");
  requireThat(source.id !== target.id && ctx.now < source.cutoff, "move-window", source.id);
  routeMatches(source, target);
  bookingWindow(target, ctx.now);
  requireThat(target.accepts.includes(booking.kind), "cargo-not-accepted", target.id);
  useCapacity(target, summarizeUsage([slotLoad(bookings, target.id), targetHolds ?? { kg: 0, units: 0 }]),
    booking.booked);
  const transfer: Transfer = {
    source: source.id,
    destination: target.id,
    version: ctx.revision,
    changedAt: ctx.now,
    reason: text(input.reason, "reason"),
  };
  booking.slot = target.id;
  booking.revision = ctx.revision;
  booking.history.push(transfer);
  return booking;
}

export function cancel(bookings: Bookings, slots: Slots, input: Data, ctx: Context): Booking {
  allow(ctx.actor, "carrier", "planner");
  fields(input, ["booking", "revision", "reason"]);
  const booking = getBooking(bookings, input, ctx);
  integer(input.revision, "booking revision");
  requireThat(booking.state === "booked", "booking-immovable", booking.id);
  requireThat(ctx.now < lookup(slots, booking.slot, "slot").cutoff, "cancellation-closed", booking.id);
  text(input.reason, "reason");
  booking.state = "cancelled";
  booking.revision = ctx.revision;
  return booking;
}

export function updateMeasured(booking: Booking, slot: Slot, bookings: Bookings, load: WindowLoad,
  extra?: WindowLoad) {
  const occupied = extra
    ? summarizeUsage([slotLoad(bookings, slot.id, booking.id), extra])
    : slotLoad(bookings, slot.id, booking.id);
  useCapacity(slot, occupied, load);
  booking.measured = load;
  return sum(Object.values(charges(load, booking.quote.rate)));
}
