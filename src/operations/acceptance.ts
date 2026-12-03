import { once } from "node:events";
import { strict as assert } from "node:assert";
import { freightServer } from "../http.js";
import { Store } from "../ledger/sqlite.js";
import { base, carrier, clerk, evidence, finance, gate, planner, receiver } from "./fixtures.js";
import type { Actor } from "../rules.js";
import type { Manifest } from "../terminal/manifests.js";
import type { ReceiptBatch, Resolution } from "../terminal/receipts.js";
import type { Bill } from "../finance/settlement.js";
import type { Statement } from "../finance/statements.js";
import type { GateNote } from "../terminal/gates.js";

export const dryRate = { base: 1500, perUnit: 180, per100Kg: 75 };
export const coldRate = { base: 3000, perUnit: 320, per100Kg: 95 };

export function sampleRates(id = "winter") {
  return { id, start: base, end: base + 15_000, rates: { dry: dryRate, chilled: coldRate },
    noShowFee: 450, denialFee: 800 };
}

export function sampleSlot(id = "slot-one") {
  return { id, origin: "kunming", destination: "vientiane", opens: base, cutoff: base + 4_000,
    departs: base + 8_000, capacityKg: 2400, capacityUnits: 8, accepts: ["dry", "chilled"],
    priceBook: "winter" };
}

export async function acceptance(): Promise<void> {
  let now = base;
  const store = new Store(":memory:", () => now);
  const server = freightServer(store);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const origin = "http://127.0.0.1:" + address.port;
  let next = 0;
  async function call<T>(actor: Actor, command: string, data: object, write = true, key?: string) {
    const response = await fetch(origin + (write ? "/commands" : "/queries"), {
      method: "POST",
      headers: { "content-type": "application/json", "x-freight-role": actor.role,
        "x-freight-user": actor.name, "x-freight-scope": actor.scope },
      body: JSON.stringify({ command, data, ...(write ? { key: key ?? "r" + ++next } : {}) }),
    });
    const value = await response.json() as { revision: number; result: T; error?: { code: string } };
    return { response, ...value };
  }
  async function accepted<T>(...args: Parameters<typeof call>) {
    const result = await call<T>(...args);
    assert.equal(result.response.status, 200, JSON.stringify(result.error));
    return result;
  }
  try {
    await accepted(finance, "tariff.publish", sampleRates());
    const slot = await accepted(planner, "slot.open", sampleSlot());
    await accepted(planner, "yard.open", { id: "cold", terminal: "kunming", capacity: 4, chilled: true });
    const terms = { slot: "slot-one", kind: "chilled", load: { kg: 735, units: 3 } };
    const { result: estimate } = await accepted<{ termsHash: string }>(carrier, "booking.estimate", terms, false);
    const request = { ...terms, id: "cargo", consignment: "crate", termsHash: estimate.termsHash };
    const booked = await accepted(carrier, "booking.reserve", request, true, "book-once");
    const replay = await accepted(carrier, "booking.reserve", request, true, "book-once");
    assert.equal(replay.revision, booked.revision);
    now += 500;
    const proof = await accepted<GateNote>(gate, "gate.measure", { id: "scale-1", booking: "cargo",
      revision: booked.revision, at: now, load: { kg: 760, units: 3 }, seal: "seal-one", evidence: evidence("a") });
    const inspection = { id: "inspection-1", booking: "cargo", revision: proof.revision,
      measurement: proof.result.hash, result: "approve", evidence: evidence("b"), reason: "独立检查通过" };
    await accepted(clerk, "gate.inspect", inspection);
    now = base + 8_000;
    const manifestRequest = { id: "departure", slot: "slot-one", revision: slot.revision };
    const blocked = await call(clerk, "manifest.issue", manifestRequest);
    assert.equal(blocked.error?.code, "cargo-not-staged");
    await accepted(gate, "yard.place", { id: "loading-position", booking: "cargo",
      bay: "cold", measurement: proof.result.hash });
    const manifest = await accepted<Manifest>(clerk, "manifest.issue", manifestRequest);
    assert.equal(manifest.result.total.kg, 760);
    const departure = manifest.result.hash;
    now += 1_000;
    const receipt = await accepted<ReceiptBatch>(receiver, "receipt.record", { id: "arrival", manifest: "departure",
      hash: departure, rows: [{ booking: "cargo", at: now, load: { kg: 670, units: 3 },
        seal: "seal-one", evidence: evidence("c"), explanation: "到站复磅差异" }] });
    const prematureBill = await call(finance, "bill.issue", { id: "bill", booking: "cargo", revision: receipt.revision });
    assert.equal(prematureBill.error?.code, "not-billable");
    now += 2_000;
    const ruling = await accepted<Resolution>({ ...clerk, scope: "vientiane" }, "receipt.resolve", {
      booking: "cargo", receipt: receipt.result.rows[0]!.hash, basis: "destination",
      evidence: evidence("d"), reason: "独立复核确认目的地磅单" });
    const bill = await accepted<Bill>(finance, "bill.issue", { id: "bill", booking: "cargo", revision: ruling.revision });
    assert.equal(bill.result.total, 4625);
    now += 500;
    const period = { carrier: carrier.scope, from: base, to: now };
    const view = await accepted<{ token: string }>(finance, "statement.preview", period, false);
    const statement = await accepted<Statement>(finance, "statement.issue", { ...period, id: "close", token: view.result.token });
    const download = await accepted<{ csv: string; statement: Statement }>(carrier, "statement.get", { id: "close" }, false);
    assert.equal(statement.result.hash, download.result.statement.hash);
    assert.match(download.result.csv, /4625,0,4625/);
    const inspected = store.inspect();
    assert.deepEqual(inspected.faults, []);
    console.log(JSON.stringify({
      运单: manifest.result.rows.length,
      发货公斤: manifest.result.total.kg,
      结算公斤: ruling.result.billable.kg,
      结算金额分: statement.result.due,
      重试回执一致: replay.revision === booked.revision,
      交接待办: Object.keys(inspected.state.mailbox).length,
    }, null, 2));
  } finally {
    const stopped = once(server, "close");
    server.close();
    await stopped;
    store.close();
  }
}
