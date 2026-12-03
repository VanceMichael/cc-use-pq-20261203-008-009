import type { Slot, Slots, WindowLoad } from "../booking/calendar.js";
import type { Booking, Bookings } from "../booking/reservations.js";
import { clearanceFor } from "./clearance.js";
import type { Decisions } from "./clearance.js";
import { gateNote } from "./gates.js";
import type { GateBook, Refusals } from "./gates.js";
import { allow, available, digest, distinct, fields, id, integer,
  lookup, requireThat, scoped, sum } from "../rules.js";
import type { Context, Data } from "../rules.js";

export interface ManifestRow {
  booking: string;
  consignment: string;
  carrier: string;
  seal: string;
  load: WindowLoad;
  measurement: string;
  clearance: string;
  priceBook: string;
}

export interface Omission {
  booking: string;
  outcome: "cancelled" | "denied" | "no-show";
  evidence?: string;
}

export interface Manifest {
  id: string;
  slot: string;
  origin: string;
  destination: string;
  issuedAt: number;
  issuedBy: string;
  rows: ManifestRow[];
  omissions: Omission[];
  total: WindowLoad;
  hash: string;
}

export interface Manifests {
  items: Record<string, Manifest>;
  bySlot: Record<string, string>;
}

export function draftManifest(slot: Slot, bookings: Bookings, gates: GateBook,
  decisions: Decisions, refusals: Refusals): Pick<Manifest, "rows" | "omissions" | "total"> {
  const candidates = Object.values(bookings).filter(item => item.slot === slot.id)
    .sort((left, right) => left.id.localeCompare(right.id));
  const rows: ManifestRow[] = [];
  const omissions: Omission[] = [];
  for (const booking of candidates) {
    switch (booking.state) {
      case "ready": {
        const note = gateNote(gates, booking.id);
        const approval = clearanceFor(decisions, booking.id, note.hash);
        rows.push({
          booking: booking.id, consignment: booking.consignment, carrier: booking.carrier,
          load: note.load, seal: note.seal, measurement: note.hash, clearance: approval.hash,
          priceBook: booking.quote.book,
        });
        break;
      }
      case "present":
        requireThat(false, "arrival-unresolved", booking.id);
        break;
      case "booked":
        omissions.push({ booking: booking.id, outcome: "no-show" });
        break;
      case "cancelled":
        omissions.push({ booking: booking.id, outcome: "cancelled" });
        break;
      case "denied":
        omissions.push({ booking: booking.id, outcome: "denied",
          evidence: lookup(refusals, booking.id, "gate refusal").hash });
        break;
      default:
        requireThat(false, "wrong-manifest-state", booking.id);
    }
  }
  distinct(rows.map(row => row.seal), "manifest seal");
  const total = { kg: sum(rows.map(row => row.load.kg)), units: sum(rows.map(row => row.load.units)) };
  requireThat(total.kg <= slot.capacityKg && total.units <= slot.capacityUnits, "manifest-capacity", slot.id);
  return { rows, omissions, total };
}

export function issueManifest(manifests: Manifests, slots: Slots, bookings: Bookings, gates: GateBook,
  decisions: Decisions, refusals: Refusals, input: Data, ctx: Context): Manifest {
  allow(ctx.actor, "clerk");
  fields(input, ["id", "slot", "revision"]);
  const key = id(input.id);
  available(manifests.items, key, "manifest");
  const slot = lookup(slots, id(input.slot), "slot");
  scoped(ctx.actor, slot.origin);
  requireThat(slot.state !== "closed", "manifest-sealed", slot.id);
  requireThat(slot.revision === integer(input.revision, "slot revision"), "stale-slot", slot.id);
  requireThat(ctx.now >= slot.departs, "departure-too-early", slot.id);
  const material = draftManifest(slot, bookings, gates, decisions, refusals);
  const body = { ...material, id: key, slot: slot.id, origin: slot.origin, destination: slot.destination,
    issuedAt: ctx.now, issuedBy: ctx.actor.name };
  const manifest = { ...body, hash: digest(body) };
  manifests.items[key] = manifest;
  manifests.bySlot[slot.id] = key;
  for (const row of manifest.rows) {
    closeBooking(bookings[row.booking]!, "departed", ctx);
  }
  for (const row of manifest.omissions) {
    closeBooking(bookings[row.booking]!, row.outcome, ctx);
  }
  slot.state = "closed";
  slot.revision = ctx.revision;
  return manifest;
}

function closeBooking(booking: Booking, state: Booking["state"], ctx: Context) {
  booking.state = state;
  booking.revision = ctx.revision;
}

export function manifestForBooking(manifests: Manifests, slots: Slots, booking: Booking): Manifest {
  const slot = lookup(slots, booking.slot, "slot");
  const key = lookup(manifests.bySlot, slot.id, "slot manifest");
  return lookup(manifests.items, key, "manifest");
}

export function findManifestRow(manifest: Manifest, booking: string): ManifestRow {
  const row = manifest.rows.find(entry => entry.booking === booking);
  requireThat(row, "cargo-not-dispatched", booking);
  return row;
}
