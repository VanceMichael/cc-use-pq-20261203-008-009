import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Session, blocked } from "./session.js";
import { base, carrier, evidence, planner } from "../src/operations/fixtures.js";
import { inspectState } from "../src/ledger/audit.js";
import { acceptance, sampleSlot } from "../src/operations/acceptance.js";
import type { Delivery } from "../src/delivery/mailbox.js";

test("重启后同一请求仍读到原回执，旧全局版本不能写", t => {
  const dir = mkdtempSync(join(tmpdir(), "freight-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "store.sqlite");
  const first = new Session(path);
  const boot = first.bootstrap();
  const key = "retry-resize";
  const data = { slot: "slot-one", revision: boot.revision, capacityKg: 2500, capacityUnits: 8,
    reason: "加开班前额外载重" };
  const original = first.command(planner, "slot.resize", data, key, boot.revision);
  first.close();
  const resumed = new Session(path);
  t.after(() => resumed.close());
  const replay = resumed.command(planner, "slot.resize", data, key, boot.revision);
  assert.deepEqual(replay, original);
  blocked(() => resumed.command(planner, "slot.resize", { ...data, capacityKg: 5000 }, key, boot.revision),
    "request-key-reused");
  blocked(() => resumed.command(planner, "slot.open", sampleSlot("other"), "other", boot.revision),
    "stale-revision");
  assert.equal(resumed.store.inspect().events.length, 5);
});

test("两连接基于同一预估竞争最后重量时只产生一个写入", t => {
  const dir = mkdtempSync(join(tmpdir(), "freight-connections-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "store.sqlite");
  const first = new Session(path);
  const other = new Session(path);
  t.after(() => {
    first.close();
    other.close();
  });
  first.bootstrap();
  const requested = { slot: "slot-one", kind: "dry", load: { kg: 1700, units: 2 } };
  const preview = first.query<{ termsHash: string }>(carrier, "booking.estimate", requested);
  const body = { ...requested, termsHash: preview.termsHash };
  other.command(carrier, "booking.reserve", { ...body, id: "winner", consignment: "one" });
  blocked(() => first.command(carrier, "booking.reserve", { ...body, id: "loser", consignment: "two" },
    "independent"), "mass-capacity");
  assert.deepEqual(first.store.query(state => Object.keys(state.bookings)), ["winner"]);
  assert.deepEqual(first.store.inspect().faults, []);
});

test("交接出件与装车同提交，过期租约不能取件或确认新租约", t => {
  const session = new Session();
  t.after(() => session.close());
  const slot = session.bootstrap();
  const booking = session.book("parcel", 250, 2);
  const note = session.weigh("parcel", booking.revision, 245, 2);
  session.approve("parcel", note);
  session.place("parcel", note.result);
  const manifest = session.depart(slot.revision).result;
  const relay = { name: "relay-1", role: "relay", scope: "vientiane" } as const;
  const second = { ...relay, name: "relay-2" };
  const cross = { ...relay, scope: "elsewhere" };
  const params = { count: 1, duration: 100 };
  assert.deepEqual(session.command(cross, "delivery.claim", params).result, []);
  const first = session.command<Delivery[]>(relay, "delivery.claim", params).result[0]!;
  assert.equal(first.artifact, manifest.hash);
  assert.deepEqual(session.command(second, "delivery.claim", params).result, []);
  const firstRef = { id: first.id, lease: first.lease!.id };
  assert.deepEqual(session.query(relay, "delivery.artifact", firstRef), manifest);
  session.now += 100;
  const reclaimed = session.command<Delivery[]>(second, "delivery.claim", params).result[0]!;
  assert.equal(reclaimed.attempt, 2);
  blocked(() => session.query(relay, "delivery.artifact", firstRef), "stale-lease");
  const ack = { ...firstRef, artifact: manifest.hash, evidence: evidence("5") };
  blocked(() => session.command(relay, "delivery.ack", ack), "stale-lease");
  const secondRef = { id: reclaimed.id, lease: reclaimed.lease!.id };
  blocked(() => session.command(second, "delivery.ack", { ...ack, ...secondRef,
    artifact: evidence("6") }), "artifact-mismatch");
  session.command(second, "delivery.ack", { ...ack, ...secondRef });
  assert.deepEqual(session.query(relay, "delivery.pending", {}), { pending: [] });
  assert.deepEqual(inspectState(session.store.inspect().state), []);
});

test("审计可区分事件链和快照业务凭证的损坏", t => {
  const dir = mkdtempSync(join(tmpdir(), "freight-audit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "store.sqlite");
  const session = new Session(path);
  t.after(() => session.close());
  session.bootstrap();
  session.book("cargo", 1250, 5);
  const db = new DatabaseSync(path);
  db.prepare("UPDATE snapshot SET state = json_set(state,'$.slots.slot-one.capacityKg',1000)").run();
  db.close();
  const inspection = session.store.inspect();
  assert.deepEqual(inspection.faults, ["snapshot content"]);
  assert.deepEqual(inspectState(inspection.state), [{ type: "active capacity", record: "slot-one" }]);
});

test("真实 HTTP 验收贯通发车、到站争议和财务出件", async () => {
  await acceptance();
});
