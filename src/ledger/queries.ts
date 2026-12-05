import { estimate, getBooking, slotLoad } from "../booking/reservations.js";
import { waitlistBoard, waitlistGet, waitlistMine } from "../booking/waitlist.js";
import { viewBill } from "../finance/settlement.js";
import { readStatement, statementRows } from "../finance/statements.js";
import { unsettled } from "../terminal/receipts.js";
import { pending } from "../delivery/mailbox.js";
import { allow, fields, id, lookup, requireThat, scoped } from "../rules.js";
import type { Data, Context } from "../rules.js";
import { bayStatus } from "../terminal/yard.js";
import { board, billOutstanding } from "./handover.js";
import { reviewDeparture } from "../terminal/readiness.js";
import { portfolio } from "../finance/exceptions.js";
import type { State } from "./state.js";

function checkReference(state: State, data: Data, ctx: Context) {
  allow(ctx.actor, "carrier", "planner", "gate", "clerk", "receiver", "finance");
  fields(data, ["booking"]);
  const booking = getBooking(state.bookings, data, ctx);
  const slot = lookup(state.slots, booking.slot, "slot");
  if (ctx.actor.role === "gate") {
    scoped(ctx.actor, slot.origin);
  }
  if (ctx.actor.role === "clerk" || ctx.actor.role === "receiver") {
    const dispatched = booking.state === "departed" || booking.state === "received";
    const accessible = (ctx.actor.role === "clerk" && ctx.actor.scope === slot.origin)
      || (dispatched && ctx.actor.scope === slot.destination);
    requireThat(accessible, "forbidden-scope", booking.id, 403);
  }
  const measurements = Object.values(state.gates.notes).filter(entry => entry.booking === booking.id);
  const inspections = Object.values(state.decisions.records).filter(entry => entry.booking === booking.id);
  const receiptLink = state.receiving.byBooking[booking.id];
  const receipt = receiptLink && state.receiving.batches[receiptLink.batch]?.rows[receiptLink.index];
  const resolution = state.receiving.resolutions[booking.id];
  return {
    booking, measurements, inspections, receipt, resolution,
    refusal: state.refusals[booking.id],
    bill: state.ledger.byBooking[booking.id],
    manifest: state.manifests.bySlot[slot.id],
  };
}

function terminalManifests(state: State, data: Data, ctx: Context) {
  allow(ctx.actor, "clerk", "receiver", "planner", "finance");
  fields(data, ["id"]);
  const manifest = lookup(state.manifests.items, id(data.id), "manifest");
  if (ctx.actor.role === "clerk" || ctx.actor.role === "receiver") {
    requireThat(ctx.actor.scope === manifest.origin || ctx.actor.scope === manifest.destination,
      "forbidden-scope", manifest.id, 403);
  }
  return { manifest, unsettled: unsettled(manifest, state.receiving) };
}

function slotStatus(state: State, data: Data, ctx: Context) {
  allow(ctx.actor, "carrier", "planner", "gate", "clerk");
  fields(data, ["id"]);
  const slot = lookup(state.slots, id(data.id), "slot");
  if (ctx.actor.role === "clerk" || ctx.actor.role === "gate") {
    scoped(ctx.actor, slot.origin);
  }
  const assigned = slotLoad(state.bookings, slot.id);
  return { slot, assigned, remaining: { kg: slot.capacityKg - assigned.kg, units: slot.capacityUnits - assigned.units } };
}

function deliveryArtifact(state: State, data: Data, ctx: Context): unknown {
  allow(ctx.actor, "relay");
  fields(data, ["id", "lease"]);
  const entry = lookup(state.mailbox, id(data.id), "delivery");
  scoped(ctx.actor, entry.audience);
  const lease = entry.lease;
  requireThat(lease && lease.id === data.lease && lease.operator === ctx.actor.name && lease.until > ctx.now && !entry.ack,
    "stale-lease", entry.id);
  if (entry.topic === "manifest") {
    return lookup(state.manifests.items, entry.item, "manifest artifact");
  }
  if (entry.topic === "receipt") {
    return lookup(state.receiving.batches, entry.item, "receipt artifact");
  }
  return lookup(state.statements, entry.item, "statement artifact");
}

export function readModel(state: State, command: string, data: Data, ctx: Context): unknown {
  switch (command) {
    case "handover.board":
      return board(state, data, ctx);
    case "yard.status":
      return bayStatus(state.yard, data, ctx);
    case "bill.balance":
      return billOutstanding(state, data, ctx);
    case "manifest.preview":
      return reviewDeparture(state, data, ctx);
    case "bill.portfolio":
      return portfolio(state, data, ctx);
    case "slot.status":
      return slotStatus(state, data, ctx);
    case "waitlist.board":
    case "waitlist.status":
    case "slot.waitlist":
      return waitlistBoard(state.waitlists, state.bookings, state.slots, state.prices, data, ctx);
    case "waitlist.mine":
    case "waitlist.list":
    case "waitlist.my":
    case "booking.waitlist.mine":
    case "booking.waitlist.list":
      return waitlistMine(state.waitlists, data, ctx);
    case "waitlist.get":
    case "booking.waitlist.get":
      return waitlistGet(state.waitlists, state.slots, data, ctx);
    case "booking.estimate":
      return estimate(state.bookings, state.slots, state.prices, data, ctx);
    case "booking.trace":
      return checkReference(state, data, ctx);
    case "manifest.status":
      return terminalManifests(state, data, ctx);
    case "bill.get":
      fields(data, ["id"]);
      return viewBill(state.ledger, id(data.id), ctx);
    case "statement.preview":
      return statementRows(state.ledger, state.manifests, state.bookings, data, ctx);
    case "statement.get":
      return readStatement(state.statements, data, ctx);
    case "delivery.pending":
      fields(data, []);
      return pending(state.mailbox, ctx);
    case "delivery.artifact":
      return deliveryArtifact(state, data, ctx);
    default:
      requireThat(false, "query-not-found", command, 404);
  }
}
