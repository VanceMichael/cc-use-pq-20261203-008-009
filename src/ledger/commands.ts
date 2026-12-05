import { changeCapacity, createSlot, freezeSlot, repriceSlot } from "../booking/calendar.js";
import { summarizeUsage } from "../booking/calendar.js";
import { cancel, move, reserve, slotLoad } from "../booking/reservations.js";
import {
  abandonWaitlist, acceptOffer, holdLoad, joinWaitlist, publishPolicy,
  reconcileSlot, rejectOffer, sweepWaitlist,
} from "../booking/waitlist.js";
import { effective, publishPrice } from "../finance/prices.js";
import { generateBill, issueCredit } from "../finance/settlement.js";
import { issueStatement } from "../finance/statements.js";
import { measure, deny } from "../terminal/gates.js";
import { inspect } from "../terminal/clearance.js";
import { issueManifest } from "../terminal/manifests.js";
import { recordReceipt, resolveReceipt } from "../terminal/receipts.js";
import { acknowledge, claim, delay, enqueue } from "../delivery/mailbox.js";
import { reviewDeparture } from "../terminal/readiness.js";
import { id, requireThat } from "../rules.js";
import type { Context, Data } from "../rules.js";
import { clearBay, loadTrain, place, preventStagedChange, registerBay } from "../terminal/yard.js";
import type { State } from "./state.js";

export function apply(state: State, command: string, input: Data, ctx: Context): unknown {
  switch (command) {
    case "tariff.publish":
      return publishPrice(state.prices, input, ctx);
    case "slot.open": {
      const slot = createSlot(state.slots, input, ctx);
      effective(state.prices, slot.priceBook, slot.opens);
      return slot;
    }
    case "slot.resize": {
      const slotKey = id(input.slot);
      const usage = summarizeUsage([slotLoad(state.bookings, slotKey), holdLoad(state.waitlists, slotKey)]);
      const slot = changeCapacity(state.slots, input, usage, ctx);
      reconcileSlot(state.waitlists, state.bookings, state.slots, state.prices, slotKey, ctx, "capacity-increased");
      return slot;
    }
    case "slot.freeze": {
      const slot = freezeSlot(state.slots, input, ctx);
      reconcileSlot(state.waitlists, state.bookings, state.slots, state.prices, slot.id, ctx, "slot-frozen");
      return slot;
    }
    case "slot.reprice": {
      const slot = repriceSlot(state.slots, state.prices, input, ctx);
      reconcileSlot(state.waitlists, state.bookings, state.slots, state.prices, slot.id, ctx, "price-changed");
      return slot;
    }
    case "booking.reserve": {
      const slotKey = id(input.slot);
      // 先清扫过期承诺并补发下一位，再按“实际预约 + 有效暂留”核对普通预约容量。
      reconcileSlot(state.waitlists, state.bookings, state.slots, state.prices, slotKey, ctx, "direct-booking");
      return reserve(state.bookings, state.slots, state.prices, input, ctx,
        holdLoad(state.waitlists, slotKey));
    }
    case "booking.move": {
      const bookingKey = id(input.booking);
      const sourceSlot = state.bookings[bookingKey]?.slot;
      const targetKey = id(input.to);
      reconcileSlot(state.waitlists, state.bookings, state.slots, state.prices, targetKey, ctx, "move-target");
      const moved = move(state.bookings, state.slots, input, ctx, holdLoad(state.waitlists, targetKey));
      if (sourceSlot && sourceSlot !== moved.slot) {
        reconcileSlot(state.waitlists, state.bookings, state.slots, state.prices, sourceSlot, ctx, "move-released");
      }
      return moved;
    }
    case "booking.cancel": {
      const booking = cancel(state.bookings, state.slots, input, ctx);
      reconcileSlot(state.waitlists, state.bookings, state.slots, state.prices, booking.slot, ctx, "booking-cancelled");
      return booking;
    }
    case "waitlist.policy":
    case "waitlist.publish":
    case "waitlist.open":
    case "slot.waitlist.policy":
    case "slot.waitlist.publish": {
      const policy = publishPolicy(state.waitlists, state.slots, input, ctx);
      reconcileSlot(state.waitlists, state.bookings, state.slots, state.prices, policy.slot, ctx, "policy-published");
      return policy;
    }
    case "waitlist.join":
    case "waitlist.request":
    case "booking.waitlist":
    case "booking.waitlist.join":
    case "booking.standby":
      return joinWaitlist(state.waitlists, state.bookings, state.slots, state.prices, input, ctx);
    case "waitlist.accept":
    case "waitlist.confirm":
    case "booking.waitlist.accept":
    case "booking.waitlist.confirm":
      return acceptOffer(state.waitlists, state.bookings, state.slots, state.prices, input, ctx);
    case "waitlist.reject":
    case "waitlist.decline":
    case "booking.waitlist.reject":
      return rejectOffer(state.waitlists, state.bookings, state.slots, state.prices, input, ctx);
    case "waitlist.abandon":
    case "waitlist.withdraw":
    case "waitlist.cancel":
    case "booking.waitlist.abandon":
    case "booking.waitlist.cancel":
      return abandonWaitlist(state.waitlists, state.bookings, state.slots, state.prices, input, ctx);
    case "waitlist.sweep":
    case "waitlist.recycle":
      return sweepWaitlist(state.waitlists, state.bookings, state.slots, state.prices, input, ctx);
    case "yard.open":
      return registerBay(state.yard, input, ctx);
    case "yard.place":
      return place(state.yard, state.gates, state.bookings, state.slots, input, ctx);
    case "yard.remove":
      return clearBay(state.yard, input, ctx);
    case "gate.measure": {
      preventStagedChange(state.yard, id(input.booking));
      const measuredBooking = state.bookings[id(input.booking)];
      const holds = measuredBooking
        ? holdLoad(state.waitlists, measuredBooking.slot) : undefined;
      const note = measure(state.gates, state.bookings, state.slots, input, ctx, holds);
      reconcileSlot(state.waitlists, state.bookings, state.slots, state.prices, note.slot, ctx, "measured-load");
      return note;
    }
    case "gate.deny": {
      preventStagedChange(state.yard, id(input.booking));
      const refusal = deny(state.gates, state.refusals, state.bookings, state.slots, input, ctx);
      reconcileSlot(state.waitlists, state.bookings, state.slots, state.prices, refusal.slot, ctx, "gate-denied");
      return refusal;
    }
    case "gate.inspect":
      return inspect(state.decisions, state.gates, state.bookings, state.slots, input, ctx);
    case "manifest.issue": {
      const { token, ...payload } = input;
      if (token !== undefined) {
        const preview = reviewDeparture(state, {slot: input.slot}, ctx);
        requireThat(token === preview.token, "departure-preview-stale", preview.slot);
      }
      const manifest = issueManifest(state.manifests, state.slots, state.bookings, state.gates, state.decisions,
        state.refusals, payload, ctx);
      loadTrain(state.yard, manifest.rows, ctx);
      enqueue(state.mailbox, "manifest", manifest.id, manifest.destination, manifest.hash, ctx);
      reconcileSlot(state.waitlists, state.bookings, state.slots, state.prices, manifest.slot, ctx, "manifest-issued");
      return manifest;
    }
    case "receipt.record": {
      const receipt = recordReceipt(state.receiving, state.manifests, state.bookings, input, ctx);
      const manifest = state.manifests.items[receipt.manifest]!;
      enqueue(state.mailbox, "receipt", receipt.id, manifest.origin, receipt.hash, ctx);
      return receipt;
    }
    case "receipt.resolve":
      return resolveReceipt(state.receiving, state.manifests, state.bookings, input, ctx);
    case "bill.issue":
      return generateBill(state.ledger, state.slots, state.bookings, state.manifests, state.receiving,
        state.refusals, input, ctx);
    case "bill.credit":
      return issueCredit(state.ledger, input, ctx);
    case "statement.issue": {
      const statement = issueStatement(state.statements, state.ledger, state.manifests, state.bookings, input, ctx);
      enqueue(state.mailbox, "statement", statement.id, statement.carrier, statement.hash, ctx);
      return statement;
    }
    case "delivery.claim":
      return claim(state.mailbox, input, ctx);
    case "delivery.ack":
      return acknowledge(state.mailbox, input, ctx);
    case "delivery.retry":
      return delay(state.mailbox, input, ctx);
    default:
      requireThat(false, "operation-not-found", command, 404);
  }
}
