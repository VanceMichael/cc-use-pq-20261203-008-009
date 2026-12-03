import type { Slots } from "../booking/calendar.js";
import type { Bookings } from "../booking/reservations.js";
import type { GateBook } from "./gates.js";
import { gateNote } from "./gates.js";
import { allow, available, digest, fields, id, integer, lookup, requireThat, scoped, sum, text } from "../rules.js";
import type { Context, Data } from "../rules.js";

export interface Bay {
  id: string;
  terminal: string;
  capacity: number;
  chilled: boolean;
}

export interface Placement {
  id: string;
  booking: string;
  slot: string;
  bay: string;
  units: number;
  measurement: string;
  placedAt: number;
  placedBy: string;
  hash: string;
  removed?: {
    at: number;
    by: string;
    reason: string;
  };
}

export interface Yard {
  bays: Record<string, Bay>;
  placements: Record<string, Placement>;
  byBooking: Record<string, string>;
}

export function registerBay(yard: Yard, input: Data, ctx: Context): Bay {
  allow(ctx.actor, "planner");
  fields(input, ["id", "terminal", "capacity", "chilled"]);
  const key = id(input.id);
  available(yard.bays, key, "bay");
  requireThat(typeof input.chilled === "boolean", "invalid-refrigeration", "chilled must be boolean", 400);
  const bay = {
    id: key,
    terminal: id(input.terminal, "terminal"),
    capacity: integer(input.capacity, "handling units", 1, 5000),
    chilled: input.chilled,
  };
  yard.bays[key] = bay;
  return bay;
}

function occupancy(yard: Yard, bay: string) {
  return Object.values(yard.placements).filter(item => item.bay === bay && !item.removed);
}

export function place(yard: Yard, gates: GateBook, bookings: Bookings, slots: Slots, input: Data, ctx: Context) {
  allow(ctx.actor, "gate");
  fields(input, ["id", "booking", "bay", "measurement"]);
  const key = id(input.id);
  available(yard.placements, key, "placement");
  const booking = lookup(bookings, id(input.booking), "booking");
  requireThat(booking.state === "present" || booking.state === "ready", "placement-state", booking.id);
  requireThat(!yard.byBooking[booking.id], "already-staged", booking.id);
  const slot = lookup(slots, booking.slot, "slot");
  scoped(ctx.actor, slot.origin);
  const bay = lookup(yard.bays, id(input.bay), "bay");
  requireThat(bay.terminal === slot.origin, "wrong-terminal", bay.id);
  requireThat(booking.kind !== "chilled" || bay.chilled, "bay-too-warm", bay.id);
  const note = gateNote(gates, booking.id);
  requireThat(input.measurement === note.hash, "gate-version", note.id);
  const load = sum(occupancy(yard, bay.id).map(item => item.units));
  requireThat(sum([load, note.load.units]) <= bay.capacity, "bay-full", bay.id);
  const terms = { id: key, booking: booking.id, slot: slot.id, bay: bay.id,
    units: note.load.units, measurement: note.hash, placedAt: ctx.now, placedBy: ctx.actor.name };
  const placement = { ...terms, hash: digest(terms) };
  yard.placements[key] = placement;
  yard.byBooking[booking.id] = key;
  return placement;
}

function remove(yard: Yard, item: Placement, ctx: Context, reason: string): Placement {
  item.removed = { at: ctx.now, by: ctx.actor.name, reason };
  delete yard.byBooking[item.booking];
  return item;
}

export function clearBay(yard: Yard, input: Data, ctx: Context) {
  allow(ctx.actor, "gate");
  fields(input, ["id", "hash", "reason"]);
  const item = lookup(yard.placements, id(input.id), "placement");
  scoped(ctx.actor, lookup(yard.bays, item.bay, "bay").terminal);
  requireThat(!item.removed && item.hash === input.hash, "placement-version", item.id);
  return remove(yard, item, ctx, text(input.reason, "removal reason"));
}

export function staged(yard: Yard, booking: string, measurement: string): Placement {
  const key = yard.byBooking[booking];
  requireThat(key, "cargo-not-staged", booking);
  const item = lookup(yard.placements, key, "placement");
  requireThat(!item.removed && item.measurement === measurement, "placement-version", booking);
  return item;
}

export function loadTrain(yard: Yard, rows: ReadonlyArray<{ booking: string; measurement: string }>, ctx: Context) {
  const placements = rows.map(row => staged(yard, row.booking, row.measurement));
  return placements.map(item => remove(yard, item, ctx, "departed"));
}

export function preventStagedChange(yard: Yard, key: string) {
  requireThat(!yard.byBooking[key], "cargo-staged", "remove the cargo from its current bay first");
}

export function bayStatus(yard: Yard, input: Data, ctx: Context) {
  allow(ctx.actor, "gate", "clerk", "planner");
  fields(input, ["id"]);
  const bay = lookup(yard.bays, id(input.id), "bay");
  if (ctx.actor.role !== "planner") {
    scoped(ctx.actor, bay.terminal);
  }
  const items = occupancy(yard, bay.id).sort((a, b) => a.placedAt - b.placedAt || a.id.localeCompare(b.id));
  return { bay, items, remaining: bay.capacity - sum(items.map(item => item.units)) };
}

export function yardIssues(yard: Yard, bookings: Bookings, gates: GateBook): string[] {
  const issues: string[] = [];
  for (const bay of Object.values(yard.bays)) {
    if (sum(occupancy(yard, bay.id).map(item => item.units)) > bay.capacity) {
      issues.push(bay.id);
    }
  }
  const gateHashes = new Map(Object.values(gates.notes).map(note => [note.hash, note]));
  for (const entry of Object.values(yard.placements)) {
    const { hash, removed, ...material } = entry;
    const matched = gateHashes.get(entry.measurement);
    const linked = yard.byBooking[entry.booking] === entry.id;
    const booking = bookings[entry.booking];
    if (digest(material) !== hash || !matched || matched.booking !== entry.booking
      || matched.load.units !== entry.units || !booking || !yard.bays[entry.bay] || linked === Boolean(removed)) {
      issues.push(entry.id);
    }
  }
  return issues;
}
