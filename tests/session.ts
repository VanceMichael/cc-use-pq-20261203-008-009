import { strict as assert } from "node:assert";
import { Store } from "../src/ledger/sqlite.js";
import { apply } from "../src/ledger/commands.js";
import { readModel } from "../src/ledger/queries.js";
import type { Actor, Data } from "../src/rules.js";
import { Refusal } from "../src/rules.js";
import { base, carrier, clerk, evidence, finance, gate, planner, receiver } from "../src/operations/fixtures.js";
import { sampleRates, sampleSlot } from "../src/operations/acceptance.js";
import type { Booking } from "../src/booking/reservations.js";
import type { GateNote } from "../src/terminal/gates.js";
import type { Manifest } from "../src/terminal/manifests.js";

export class Session {
  now = base;
  commandId = 0;
  store: Store;

  constructor(path = ":memory:") {
    this.store = new Store(path, () => this.now);
  }

  command<T = unknown>(actor: Actor, command: string, data: Data, key?: string, expected?: number) {
    return this.store.write(actor, { key: key ?? "q" + ++this.commandId, command, data, expected },
      apply) as { revision: number; result: T; event: string };
  }

  query<T = unknown>(actor: Actor, command: string, data: Data): T {
    return this.store.query((state, revision, now) => readModel(state, command, data,
      { actor, revision, now }) as T);
  }

  book(id: string, kg: number, units: number, kind = "dry", actor = carrier, slot = "slot-one") {
    const terms = { slot, load: { kg, units }, kind };
    const quote = this.query<{ termsHash: string }>(actor, "booking.estimate", terms);
    return this.command<Booking>(actor, "booking.reserve", {
      ...terms, id, consignment: id + "-piece", termsHash: quote.termsHash,
    });
  }

  bootstrap() {
    this.command(finance, "tariff.publish", sampleRates());
    this.command(planner, "yard.open", { id: "cold", terminal: "kunming", capacity: 6, chilled: true });
    this.command(planner, "yard.open", { id: "dry", terminal: "kunming", capacity: 3, chilled: false });
    return this.command(planner, "slot.open", sampleSlot());
  }

  weigh(id: string, revision: number, kg: number, units: number, previous?: string, suffix = "1") {
    const note = "scale-" + id + "-" + suffix;
    return this.command<GateNote>(gate, "gate.measure", {
      id: note, booking: id, revision, at: this.now, load: { kg, units },
      seal: "seal-" + id, evidence: evidence("a"), previous,
    });
  }

  approve(booking: string, note: ReturnType<Session["weigh"]>, outcome = "approve") {
    return this.command(clerk, "gate.inspect", { id: "inspect-" + booking + "-" + this.commandId,
      booking, revision: note.revision, measurement: note.result.hash,
      result: outcome, evidence: evidence("b"), reason: "check from the terminal log",
    });
  }

  place(booking: string, note: GateNote, bay = "cold") {
    return this.command(gate, "yard.place", { id: "place-" + booking + "-" + this.commandId,
      booking, bay, measurement: note.hash });
  }

  depart(slotRevision: number) {
    this.now = base + 8_000;
    return this.command<Manifest>(clerk, "manifest.issue", {
      id: "manifest-one", slot: "slot-one", revision: slotRevision,
    });
  }

  receive(manifest: Manifest, booking: string, kg: number, units: number, explanation?: string) {
    this.now = base + 9_000;
    return this.command(receiver, "receipt.record", {
      id: "receipt-" + booking, manifest: manifest.id, hash: manifest.hash,
      rows: [{ booking, at: this.now, load: { kg, units },
        seal: "seal-" + booking, evidence: evidence("c"), explanation }],
    });
  }

  close() {
    this.store.close();
  }
}

export function blocked(fn: () => void, code: string): void {
  assert.throws(fn, (error: unknown) => error instanceof Refusal && error.code === code);
}
