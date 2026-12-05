import { gateWindow, normalizeLoad } from "../booking/calendar.js";
import type { Slots, WindowLoad } from "../booking/calendar.js";
import { getBooking, updateMeasured } from "../booking/reservations.js";
import type { Bookings } from "../booking/reservations.js";
import { allow, available, digest, exactInstant, fields, fingerprint, id, integer,
  lookup, requireThat, scoped, text } from "../rules.js";
import type { Context, Data } from "../rules.js";

export interface GateNote {
  id: string;
  booking: string;
  slot: string;
  at: number;
  recordedAt: number;
  terminal: string;
  operator: string;
  load: WindowLoad;
  seal: string;
  evidence: string;
  estimate: number;
  predecessor?: string;
  hash: string;
}

export interface GateBook {
  notes: Record<string, GateNote>;
  byBooking: Record<string, string>;
}

export function gateNote(gates: GateBook, booking: string): GateNote {
  return lookup(gates.notes, lookup(gates.byBooking, booking, "gate reference"), "gate note");
}

export function measure(gates: GateBook, bookings: Bookings, slots: Slots, input: Data, ctx: Context,
  holds?: WindowLoad): GateNote {
  allow(ctx.actor, "gate");
  fields(input, ["id", "booking", "revision", "at", "load", "seal", "evidence", "previous"]);
  const key = id(input.id);
  available(gates.notes, key, "gate note");
  const booking = getBooking(bookings, input, ctx);
  integer(input.revision, "booking revision");
  requireThat(booking.state === "booked" || booking.state === "present", "gate-state", booking.id);
  const slot = lookup(slots, booking.slot, "slot");
  scoped(ctx.actor, slot.origin);
  gateWindow(slot, ctx.now);
  const at = exactInstant(input.at, ctx.now);
  requireThat(at >= Math.max(slot.opens, booking.createdAt) && at < slot.departs, "arrival-window", slot.id);
  const previousKey = gates.byBooking[booking.id];
  if (previousKey) {
    const before = lookup(gates.notes, previousKey, "gate note");
    requireThat(input.previous === before.hash && at >= before.at,
      "gate-version", "correction must cite current measurement");
  } else {
    requireThat(input.previous === undefined, "gate-version", "first measurement has no predecessor");
  }
  const load = normalizeLoad(input.load);
  const seal = id(input.seal, "seal");
  const evidence = fingerprint(input.evidence);
  const estimate = updateMeasured(booking, slot, bookings, load, holds);
  const terms = { id: key, booking: booking.id, slot: slot.id, at, recordedAt: ctx.now, terminal: slot.origin,
    operator: ctx.actor.name, load, seal, evidence, estimate, predecessor: previousKey };
  const note = { ...terms, hash: digest(terms) };
  gates.notes[key] = note;
  gates.byBooking[booking.id] = key;
  booking.state = "present";
  booking.revision = ctx.revision;
  return note;
}

export interface GateRefusal {
  booking: string;
  slot: string;
  note: string;
  reason: string;
  evidence: string;
  actor: string;
  at: number;
  hash: string;
}

export type Refusals = Record<string, GateRefusal>;

export function deny(gates: GateBook, refusals: Refusals, bookings: Bookings, slots: Slots, input: Data, ctx: Context) {
  allow(ctx.actor, "clerk");
  fields(input, ["booking", "revision", "note", "reason", "evidence"]);
  const booking = getBooking(bookings, input, ctx);
  integer(input.revision, "booking revision");
  requireThat(booking.state === "present", "gate-state", booking.id);
  const slot = lookup(slots, booking.slot, "slot");
  scoped(ctx.actor, slot.origin);
  requireThat(slot.state !== "closed", "manifest-sealed", slot.id);
  const note = gateNote(gates, booking.id);
  requireThat(note.hash === input.note, "gate-version", booking.id);
  const evidence = fingerprint(input.evidence);
  requireThat(evidence !== note.evidence, "independent-evidence", "refusal requires separate evidence");
  const body = { booking: booking.id, slot: slot.id, note: note.hash,
    reason: text(input.reason, "refusal reason"), evidence, actor: ctx.actor.name, at: ctx.now };
  const refusal = { ...body, hash: digest(body) };
  refusals[booking.id] = refusal;
  booking.state = "denied";
  booking.revision = ctx.revision;
  return refusal;
}
