import { allow, available, distinct, fields, id, integer, list, lookup, object, option,
  requireThat, sum, text } from "../rules.js";
import type { Context, Data } from "../rules.js";
import { effective } from "../finance/prices.js";
import type { PriceBooks } from "../finance/prices.js";

export const classes = ["dry", "chilled"] as const;
export type CargoClass = typeof classes[number];

export interface Slot {
  id: string;
  origin: string;
  destination: string;
  opens: number;
  cutoff: number;
  departs: number;
  capacityKg: number;
  capacityUnits: number;
  accepts: CargoClass[];
  priceBook: string;
  state: "open" | "frozen" | "closed";
  revision: number;
}

export interface WindowLoad {
  kg: number;
  units: number;
}

export interface SlotUsage extends WindowLoad {
  id: string;
}

export type Slots = Record<string, Slot>;

export function createSlot(slots: Slots, input: Data, ctx: Context): Slot {
  allow(ctx.actor, "planner");
  fields(input, ["id", "origin", "destination", "opens", "cutoff", "departs", "capacityKg",
    "capacityUnits", "accepts", "priceBook"]);
  const key = id(input.id);
  available(slots, key, "slot");
  const opens = integer(input.opens, "opens", ctx.now);
  const cutoff = integer(input.cutoff, "cutoff", opens + 1);
  const departs = integer(input.departs, "departs", cutoff + 1);
  const origin = id(input.origin, "origin");
  const destination = id(input.destination, "destination");
  requireThat(origin !== destination, "same-terminal", "origin and destination must differ", 400);
  const accepts = list(input.accepts, "accepts", raw => option(raw, classes, "cargo class"));
  distinct(accepts, "cargo class");
  const slot: Slot = {
    id: key,
    origin,
    destination,
    opens,
    cutoff,
    departs,
    capacityKg: integer(input.capacityKg, "capacityKg", 1, 9_000_000),
    capacityUnits: integer(input.capacityUnits, "capacityUnits", 1, 10_000),
    accepts,
    priceBook: id(input.priceBook, "priceBook"),
    state: "open",
    revision: ctx.revision,
  };
  slots[key] = slot;
  return slot;
}

export function bookingWindow(slot: Slot, now: number): void {
  requireThat(slot.state === "open" && now >= slot.opens && now < slot.cutoff,
    "booking-closed", "slot is outside its booking window");
}

export function gateWindow(slot: Slot, now: number): void {
  requireThat(slot.state !== "closed" && now >= slot.opens && now < slot.departs,
    "gate-closed", "slot no longer accepts arrivals");
}

export function useCapacity(slot: Slot, usage: WindowLoad, requested: WindowLoad): void {
  requireThat(sum([usage.kg, requested.kg]) <= slot.capacityKg,
    "mass-capacity", "slot mass capacity would be exceeded");
  requireThat(sum([usage.units, requested.units]) <= slot.capacityUnits,
    "unit-capacity", "slot handling unit capacity would be exceeded");
}

export function summarizeUsage(occupants: Iterable<WindowLoad>): WindowLoad {
  const rows = [...occupants];
  return { kg: sum(rows.map(row => row.kg)), units: sum(rows.map(row => row.units)) };
}

export function changeCapacity(slots: Slots, input: Data, usage: WindowLoad, ctx: Context): Slot {
  allow(ctx.actor, "planner");
  fields(input, ["slot", "capacityKg", "capacityUnits", "revision", "reason"]);
  const slot = lookup(slots, id(input.slot), "slot");
  requireThat(slot.state !== "closed" && ctx.now < slot.departs, "immutable-slot", slot.id);
  requireThat(integer(input.revision, "revision") === slot.revision, "stale-slot", slot.id);
  const candidate: Slot = {
    ...slot,
    capacityKg: integer(input.capacityKg, "capacityKg", 1, 9_000_000),
    capacityUnits: integer(input.capacityUnits, "capacityUnits", 1, 10_000),
    revision: ctx.revision,
  };
  text(input.reason, "capacity reason");
  useCapacity(candidate, usage, { kg: 0, units: 0 });
  slots[slot.id] = candidate;
  return candidate;
}

export function freezeSlot(slots: Slots, input: Data, ctx: Context): Slot {
  allow(ctx.actor, "planner");
  fields(input, ["slot", "reason"]);
  const slot = lookup(slots, id(input.slot), "slot");
  requireThat(slot.state === "open" && ctx.now < slot.departs, "immutable-slot", slot.id);
  text(input.reason, "freeze reason");
  const frozen: Slot = { ...slot, state: "frozen", revision: ctx.revision };
  slots[slot.id] = frozen;
  return frozen;
}

/**
 * 计划员为班次切换生效费率本（改价）。已发出的候补邀请与已生成预约都按各自
 * 锁定的报价核对，切换只影响之后发出的邀请与新预约。
 */
export function repriceSlot(slots: Slots, prices: PriceBooks, input: Data, ctx: Context): Slot {
  allow(ctx.actor, "planner");
  fields(input, ["slot", "priceBook", "revision", "reason"]);
  const slot = lookup(slots, id(input.slot), "slot");
  requireThat(slot.state !== "closed" && ctx.now < slot.departs, "immutable-slot", slot.id);
  requireThat(integer(input.revision, "revision") === slot.revision, "stale-slot", slot.id);
  const priceBook = id(input.priceBook, "priceBook");
  effective(prices, priceBook, ctx.now);
  text(input.reason, "price reason");
  const repriced: Slot = { ...slot, priceBook, revision: ctx.revision };
  slots[slot.id] = repriced;
  return repriced;
}

export function routeMatches(before: Slot, after: Slot): void {
  requireThat(before.origin === after.origin && before.destination === after.destination,
    "route-mismatch", "target slot has a different itinerary");
}

export function normalizeLoad(raw: unknown): WindowLoad {
  const value = object(raw, "cargo quantities");
  fields(value, ["kg", "units"]);
  return {
    kg: integer(value.kg, "kg", 1, 9_000_000),
    units: integer(value.units, "units", 1, 10_000),
  };
}
