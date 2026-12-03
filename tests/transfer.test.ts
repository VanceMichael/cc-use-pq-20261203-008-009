import { test } from "node:test";
import { strict as assert } from "node:assert";
import { Session, blocked } from "./session.js";
import { base, carrier, clerk, evidence, finance, gate, planner, receiver } from "../src/operations/fixtures.js";
import { inspectState } from "../src/ledger/audit.js";
import type { ReceiptBatch, Resolution } from "../src/terminal/receipts.js";
import type { Bill } from "../src/finance/settlement.js";

test("截装失败回滚整份清单，编组仍可补仓后再次发车", t => {
  const s = new Session();
  t.after(() => s.close());
  const slot = s.bootstrap();
  const booking = s.book("good", 400, 2);
  const note = s.weigh("good", booking.revision, 397, 2);
  s.approve("good", note);
  const ready = s.query<{ token: string; problems: object[] }>(clerk, "manifest.preview", { slot: "slot-one" });
  assert.equal(ready.problems.length, 1);
  s.now = base + 8_000;
  blocked(() => s.depart(slot.revision), "cargo-not-staged");
  assert.deepEqual(s.store.query(state => state.manifests.items), {});
  assert.deepEqual(s.store.query(state => state.mailbox), {});
  s.place("good", note.result);
  const requested = { slot: "slot-one", id: "manifest-one", revision: slot.revision, token: ready.token };
  blocked(() => s.command(clerk, "manifest.issue", requested), "departure-preview-stale");
  const departed = s.depart(slot.revision);
  assert.equal(departed.result.rows[0]?.measurement, note.result.hash);
  const yard = s.query<{ remaining: number }>(gate, "yard.status", { id: "cold" });
  assert.equal(yard.remaining, 6);
  const snapshot = s.store.inspect();
  assert.deepEqual(snapshot.faults, []);
  assert.deepEqual(inspectState(snapshot.state), []);
});

test("同一清单不能重复使用铅封，未到班次在出件时记为爽约", t => {
  const s = new Session();
  t.after(() => s.close());
  const { revision } = s.bootstrap();
  const first = s.book("first", 400, 1);
  const second = s.book("second", 400, 1);
  s.book("missing", 600, 2);
  const one = s.weigh("first", first.revision, 390, 1);
  const input = {id: "scale-second", booking: "second", revision: second.revision,
    at: s.now, load: {kg: 401, units: 1}, seal: "seal-first", evidence: evidence("a") };
  const two = s.command<typeof one.result>(gate, "gate.measure", input);
  s.approve("first", one);
  const approved = s.approve("second", two);
  s.place("first", one.result);
  s.place("second", two.result);
  const preview = s.query<{ problems: { booking: string; blocker: string }[] }>(clerk,
    "manifest.preview", { slot: "slot-one" });
  assert.deepEqual(preview.problems.map(item => [item.booking, item.blocker]),
    [["first", "seal-conflict"], ["second", "seal-conflict"]]);
  blocked(() => s.depart(revision), "duplicate-value");
  s.command(gate, "yard.remove", {id:s.store.query(state => state.yard.byBooking.second),
    hash:s.store.query(state => state.yard.placements[state.yard.byBooking.second!]!.hash),reason:"处理退运"});
  s.command(clerk, "gate.inspect", {id:"hold-second", booking:"second", revision: approved.revision,
    measurement:two.result.hash,result:"hold",evidence:evidence("c"),reason:"封签冲突"});
  const current = s.store.query(state => state.bookings.second!);
  s.command(clerk, "gate.deny", { booking:"second", revision:current.revision,
    note:two.result.hash,reason:"封签无法单独确认",evidence:evidence("d") });
  const manifest = s.depart(revision).result;
  assert.deepEqual(manifest.rows.map(item => item.booking), ["first"]);
  assert.deepEqual(manifest.omissions.map(item => item.outcome), ["no-show", "denied"]);
});

test("目的站多票确认具有原子性，错误铅封形成争议", t => {
  const s = new Session();
  t.after(() => s.close());
  const slot = s.bootstrap();
  for (const key of ["alpha", "beta"]) {
    const booking = s.book(key, 300, 1);
    const note = s.weigh(key, booking.revision, 290, 1);
    s.approve(key, note);
    s.place(key, note.result);
  }
  const manifest = s.depart(slot.revision).result;
  s.now += 100;
  const a = { booking: "alpha", at: s.now, load: { kg: 290, units: 1 },
    seal: "seal-alpha", evidence: evidence("c") };
  const b = { ...a, booking: "beta", seal: "changed-seal" };
  const body = { id: "receipt-one", manifest: manifest.id, hash: manifest.hash };
  blocked(() => s.command(receiver, "receipt.record", { ...body, rows: [a, b] }), "invalid-text");
  assert.deepEqual(s.store.query(state => state.receiving.byBooking), {});
  const request = { ...body, rows: [a, { ...b, explanation: "封签不同" }] };
  blocked(() => s.command({ ...receiver, scope: "kunming" }, "receipt.record", request), "forbidden-scope");
  const batch = s.command<ReceiptBatch>(receiver, "receipt.record", request);
  assert.deepEqual(batch.result.rows.map(row => row.status), ["matched", "disputed"]);
  const view = s.query<{ unsettled: string[] }>(receiver, "manifest.status", { id: manifest.id });
  assert.deepEqual(view.unsettled, ["beta"]);
  blocked(() => s.command(receiver, "receipt.record", { ...body, id: "repeat", rows: [a] }), "existing-record");
  assert.equal(s.store.query(state => state.bookings.alpha?.state), "received");
  assert.equal(s.store.query(state => state.bookings.beta?.state), "departed");
});

test("争议裁决权限与凭证影响实际账单，原报价和两站来件仍可查", t => {
  const s = new Session();
  t.after(() => s.close());
  const slot = s.bootstrap();
  const booking = s.book("box", 460, 2);
  const weigh = s.weigh("box", booking.revision, 470, 2);
  s.approve("box", weigh);
  s.place("box", weigh.result);
  const manifest = s.depart(slot.revision);
  const receipt = s.receive(manifest.result, "box", 320, 2, "复磅落差");
  const submitted = receipt.result as ReceiptBatch;
  const disputed = submitted.rows[0]!;
  blocked(() => s.command(finance, "bill.issue", { id: "bill", booking: "box", revision: receipt.revision }),
    "not-billable");
  const data = { booking: "box", receipt: disputed.hash, basis: "destination",
    reason: "独立现场复核", evidence: evidence("d") };
  blocked(() => s.command(clerk, "receipt.resolve", data), "forbidden-scope");
  const judge = { ...clerk, scope: "vientiane" };
  blocked(() => s.command(judge, "receipt.resolve", { ...data, evidence: evidence("c") }), "independent-evidence");
  const ruling = s.command<Resolution>(judge, "receipt.resolve", data);
  assert.equal(ruling.result.billable.kg, 320);
  const bill = s.command<Bill>(finance, "bill.issue", { id: "bill", booking: "box", revision: ruling.revision });
  assert.equal(bill.result.total, 2160);
  assert.equal(bill.result.evidence, ruling.result.hash);
  const view = s.query<{ receipt: { hash: string }; measurements: unknown[] }>(carrier, "booking.trace", { booking: "box" });
  assert.equal(view.receipt.hash, disputed.hash);
  assert.equal(view.measurements.length, 1);
});

test("目的站只能查看已经发车的实装货物，交接看板只列本辖工作", t => {
  const s = new Session();
  t.after(() => s.close());
  const slot = s.bootstrap();
  const booked = s.book("alpha", 100, 1);
  s.book("no-show", 300, 1);
  blocked(() => s.query(receiver, "booking.trace", { booking: "alpha" }), "forbidden-scope");
  const note = s.weigh("alpha", booked.revision, 100, 1);
  s.approve("alpha", note);
  s.place("alpha", note.result);
  s.depart(slot.revision);
  const board = s.query<{ rows: { id: string }[]; actions: Record<string, {count:number}> }>(receiver,
    "handover.board", { slot: "slot-one" });
  assert.deepEqual(board.rows.map(row => row.id), ["alpha"]);
  assert.equal(board.actions.missingReceipt?.count, 1);
  assert.equal(board.actions.needBill?.count, 0);
  blocked(() => s.query({ ...receiver, scope: "elsewhere" }, "handover.board", { slot: "slot-one" }),
    "forbidden-scope");
  assert.ok(s.query(receiver, "booking.trace", { booking: "alpha" }));
});
