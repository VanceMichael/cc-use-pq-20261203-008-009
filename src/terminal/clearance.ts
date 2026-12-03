import type { Slots } from "../booking/calendar.js";
import { getBooking } from "../booking/reservations.js";
import type { Bookings } from "../booking/reservations.js";
import { gateNote } from "./gates.js";
import type { GateBook } from "./gates.js";
import { allow, available, digest, fields, fingerprint, id, integer, lookup,
  option, requireThat, scoped, text } from "../rules.js";
import type { Context, Data } from "../rules.js";

export interface Clearance {
  id: string;
  booking: string;
  slot: string;
  measurement: string;
  result: "approve" | "hold";
  reviewer: string;
  recordedAt: number;
  evidence: string;
  reason: string;
  supersedes?: string;
  hash: string;
}

export interface Decisions {
  records: Record<string, Clearance>;
  byBooking: Record<string, string>;
}

export function inspect(graph: Decisions, gates: GateBook, bookings: Bookings, slots: Slots, input: Data, ctx: Context) {
  allow(ctx.actor, "clerk");
  fields(input, ["id", "booking", "revision", "measurement", "result", "evidence", "reason"]);
  const key = id(input.id);
  available(graph.records, key, "inspection");
  const booking = getBooking(bookings, input, ctx);
  integer(input.revision, "booking revision");
  requireThat(booking.state === "present" || booking.state === "ready", "inspection-state", booking.id);
  const slot = lookup(slots, booking.slot, "slot");
  scoped(ctx.actor, slot.origin);
  requireThat(slot.state !== "closed", "manifest-sealed", slot.id);
  const note = gateNote(gates, booking.id);
  requireThat(input.measurement === note.hash, "gate-version", booking.id);
  requireThat(ctx.actor.name !== note.operator, "independent-review", "reviewer also issued measurement", 403);
  const evidence = fingerprint(input.evidence);
  requireThat(note.evidence !== evidence, "independent-evidence", "inspection evidence repeats the gate note");
  const result = option(input.result, ["approve", "hold"] as const, "inspection result");
  const supersedes = graph.byBooking[booking.id];
  const recordBody = {
    id: key,
    booking: booking.id,
    slot: slot.id,
    measurement: note.hash,
    result,
    reviewer: ctx.actor.name,
    recordedAt: ctx.now,
    evidence,
    reason: text(input.reason, "inspection reason"),
    supersedes,
  };
  const record = { ...recordBody, hash: digest(recordBody) };
  graph.records[record.id] = record;
  graph.byBooking[booking.id] = record.id;
  booking.state = result === "approve" ? "ready" : "present";
  booking.revision = ctx.revision;
  return record;
}

export function clearanceFor(graph: Decisions, booking: string, measurement: string): Clearance {
  const key = lookup(graph.byBooking, booking, "current inspection reference");
  const record = lookup(graph.records, key, "current inspection");
  requireThat(record.result === "approve" && record.measurement === measurement,
    "inspection-required", "current measurement needs approval");
  return record;
}
