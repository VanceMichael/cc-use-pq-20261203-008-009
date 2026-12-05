import { digest, sum } from "../rules.js";
import { classes } from "../booking/calendar.js";
import { slotLoad } from "../booking/reservations.js";
import { holdLoad } from "../booking/waitlist.js";
import { yardIssues } from "../terminal/yard.js";
import type { State } from "./state.js";

export interface Issue {
  type: string;
  record: string;
}

type Sealed = { hash: string };
type Report = (type: string, record: string, healthy: unknown) => void;

function checkSeal(value: Sealed): boolean {
  const { hash, ...body } = value;
  return digest(body) === hash;
}

function verifyManifests(state: State, record: Report) {
  const measurements = new Map(Object.values(state.gates.notes).map(note => [note.hash, note]));
  const decisions = new Map(Object.values(state.decisions.records).map(item => [item.hash, item]));
  for (const manifest of Object.values(state.manifests.items)) {
    const slot = state.slots[manifest.slot];
    record("manifest fingerprint", manifest.id, checkSeal(manifest) && Boolean(slot));
    record("manifest slot", manifest.id, slot?.state === "closed"
      && state.manifests.bySlot[slot.id] === manifest.id && slot.origin === manifest.origin
      && slot.destination === manifest.destination);
    const combined = manifest.rows.reduce((load, row) => ({
      kg: load.kg + row.load.kg, units: load.units + row.load.units,
    }), { kg: 0, units: 0 });
    record("manifest quantity", manifest.id, digest(manifest.total) === digest(combined));
    for (const row of manifest.rows) {
      const placement = Object.values(state.yard.placements).find(item => item.booking === row.booking
        && item.measurement === row.measurement && item.removed?.reason === "departed");
      record("loading placement", row.booking, placement?.removed?.at === manifest.issuedAt);
      const note = measurements.get(row.measurement);
      const decision = decisions.get(row.clearance);
      record("manifest row", row.booking, note?.booking === row.booking
        && note.slot === manifest.slot && note.seal === row.seal && digest(note.load) === digest(row.load)
        && decision?.measurement === row.measurement && decision.result === "approve"
        && state.bookings[row.booking]?.quote.book === row.priceBook);
    }
    for (const omitted of manifest.omissions) {
      const booking = state.bookings[omitted.booking];
      record("omission", omitted.booking, booking?.state === omitted.outcome
        && (omitted.outcome !== "denied" || state.refusals[omitted.booking]?.hash === omitted.evidence));
    }
  }
}

function verifyReceipts(state: State, record: Report) {
  for (const batch of Object.values(state.receiving.batches)) {
    const manifest = state.manifests.items[batch.manifest];
    record("receipt batch", batch.id, checkSeal(batch) && manifest?.destination === batch.terminal);
    batch.rows.forEach((row, index) => {
      const link = state.receiving.byBooking[row.booking];
      const declared = manifest?.rows.find(item => item.booking === row.booking);
      record("receipt row", row.booking, checkSeal(row) && link?.batch === batch.id && link.index === index
        && row.manifest === batch.manifest && declared);
      if (declared) {
        const matched = digest(declared.load) === digest(row.measured) && declared.seal === row.seal;
        record("receipt classification", row.booking, matched === (row.status === "matched"));
      }
    });
  }
  for (const item of Object.values(state.receiving.resolutions)) {
    const link = state.receiving.byBooking[item.booking];
    const row = link && state.receiving.batches[link.batch]?.rows[link.index];
    record("receipt ruling", item.booking, checkSeal(item) && row?.hash === item.receipt
      && row.status === "disputed" && row.recordedBy !== item.recordedBy);
  }
}

function verifyFinancials(state: State, record: Report) {
  for (const bill of Object.values(state.ledger.bills)) {
    const credits = Object.values(state.ledger.credits).filter(credit => credit.bill === bill.id);
    const booking = state.bookings[bill.booking];
    const manifestHash = booking && state.manifests.items[state.manifests.bySlot[booking.slot] ?? ""]?.hash;
    record("bill", bill.id, checkSeal(bill) && state.ledger.byBooking[bill.booking] === bill.id
      && manifestHash === bill.manifest && bill.tariff === booking?.quote.book
      && bill.lines.reduce((value, line) => value + line.cents, 0) === bill.total);
    record("credit limit", bill.id, credits.reduce((value, item) => value + item.cents, 0) <= bill.total);
    for (const credit of credits) {
      record("credit", credit.id, credit.billHash === bill.hash && checkSeal(credit)
        && credit.issuedBy !== bill.issuedBy);
    }
  }
  for (const statement of Object.values(state.statements)) {
    record("statement", statement.id, checkSeal(statement)
      && statement.items.reduce((value, item) => value + item.due, 0) === statement.due);
    for (const item of statement.items) {
      const bill = state.ledger.bills[item.bill];
      record("statement bill", item.bill, bill?.hash === item.billHash && bill.carrier === statement.carrier
        && item.original === bill.total && item.booking === bill.booking
        && item.due === item.original - item.credits.reduce((value, credit) => value + credit.cents, 0));
      for (const credit of item.credits) {
        const issued = state.ledger.credits[credit.id];
        record("statement credit", credit.id, issued?.hash === credit.hash && issued.bill === item.bill
          && issued.cents === credit.cents);
      }
    }
  }
}

export function inspectState(state: State): Issue[] {
  const issues: Issue[] = [];
  const record: Report = (type, key, healthy) => {
    if (!healthy) {
      issues.push({ type, record: key });
    }
  };
  for (const slot of Object.values(state.slots)) {
    const used = slotLoad(state.bookings, slot.id);
    record("active capacity", slot.id, used.kg <= slot.capacityKg && used.units <= slot.capacityUnits);
    const held = holdLoad(state.waitlists, slot.id);
    if (held.kg > 0 || held.units > 0) {
      record("waitlist capacity", slot.id,
        sum([used.kg, held.kg]) <= slot.capacityKg && sum([used.units, held.units]) <= slot.capacityUnits);
    }
    const policy = state.waitlists.policies[slot.id];
    if (policy) {
      record("waitlist policy", slot.id,
        policy.order.length > 0 && policy.allowed.length > 0
        && new Set(policy.order).size === policy.order.length
        && new Set(policy.allowed).size === policy.allowed.length
        && policy.order.every(kind => classes.includes(kind))
        && policy.allowed.every(kind => slot.accepts.includes(kind))
        && policy.offerTtl > 0 && policy.offerTtl <= 7 * 24 * 60 * 60 * 1000);
    }
  }
  const positions = new Map<string, Set<number>>();
  for (const entry of Object.values(state.waitlists.entries)) {
    const slot = state.slots[entry.slot];
    record("waitlist slot", entry.id, Boolean(slot));
    record("waitlist load", entry.id, entry.load.kg > 0 && entry.load.units > 0);
    const perSlot = positions.get(entry.slot) ?? new Set<number>();
    record("waitlist position", entry.id, !perSlot.has(entry.position));
    perSlot.add(entry.position);
    positions.set(entry.slot, perSlot);
    if (entry.status === "offered" && entry.offer && slot) {
      const offer = entry.offer;
      record("waitlist commitment seal", entry.id,
        offer.termsHash === digest({
          offerId: offer.offerId, entry: entry.id, slot: entry.slot,
          slotRevision: offer.slotRevision, carrier: entry.carrier, consignment: entry.consignment,
          kind: entry.kind, load: entry.load, quote: offer.quote,
          issuedAt: offer.issuedAt, deadline: offer.deadline,
        }) && offer.deadline > offer.issuedAt && offer.deadline <= slot.departs);
    }
    if (entry.status === "accepted" && entry.offer?.booking) {
      const booking = state.bookings[entry.offer.booking];
      record("waitlist acceptance", entry.id, Boolean(booking) && booking?.waitlist === entry.id
        && booking?.slot === entry.slot
        && digest(booking?.quote) === digest(entry.offer!.quote));
    }
  }
  for (const note of Object.values(state.gates.notes)) {
    const prior = note.predecessor ? state.gates.notes[note.predecessor] : undefined;
    record("gate note", note.id, checkSeal(note) && state.bookings[note.booking]
      && (!note.predecessor || (prior?.booking === note.booking && prior.at <= note.at)));
  }
  for (const item of Object.values(state.decisions.records)) {
    const note = Object.values(state.gates.notes).find(candidate => candidate.hash === item.measurement);
    record("inspection", item.id, checkSeal(item) && note?.booking === item.booking && note.slot === item.slot);
  }
  for (const item of Object.values(state.refusals)) {
    record("gate refusal", item.booking, checkSeal(item) && state.bookings[item.booking]?.state === "denied");
  }
  for (const key of yardIssues(state.yard, state.bookings, state.gates)) {
    record("yard occupancy", key, false);
  }
  verifyManifests(state, record);
  verifyReceipts(state, record);
  verifyFinancials(state, record);
  for (const entry of Object.values(state.mailbox)) {
    const source = entry.topic === "manifest" ? state.manifests.items[entry.item]
      : entry.topic === "receipt" ? state.receiving.batches[entry.item] : state.statements[entry.item];
    record("delivery artifact", entry.id, source?.hash === entry.artifact
      && (!entry.ack || (entry.ack.lease === entry.lease?.id && entry.ack.acknowledgedAt < entry.lease.until)));
  }
  return issues;
}
