import { test } from "node:test";
import { strict as assert } from "node:assert";
import { Session, blocked } from "./session.js";
import { base, carrier, clerk, evidence, gate, planner } from "../src/operations/fixtures.js";
import { sampleSlot } from "../src/operations/acceptance.js";
import type { Booking } from "../src/booking/reservations.js";
import type { Slot } from "../src/booking/calendar.js";

function open(t: { after: (f: () => void) => void }) {
  const session = new Session();
  t.after(() => session.close());
  const slot = session.bootstrap();
  return { session, revision: slot.revision };
}

test("承运方预估不锁定容量，后一张预约事务仍核验重量和件数", t => {
  const { session } = open(t);
  const terms = { slot: "slot-one", kind: "dry", load: { kg: 1201, units: 2 } };
  const preview = session.query<{ termsHash: string }>(carrier, "booking.estimate", terms);
  session.book("first", 1200, 2);
  blocked(() => session.command(carrier, "booking.reserve", { ...terms, termsHash: preview.termsHash,
    id: "second", consignment: "second" }), "mass-capacity");
  blocked(() => session.book("third", 5, 7), "unit-capacity");
  const last = session.book("exact", 1200, 6);
  assert.equal(last.result.quote.rate.perUnit, 180);
  assert.deepEqual(session.query<{ remaining: object }>(planner, "slot.status", { id: "slot-one" }).remaining,
    { kg: 0, units: 0 });
});

test("改班容量不足保留原班预约，成功改班保留承运方报价", t => {
  const { session } = open(t);
  const next = session.command<Slot>(planner, "slot.open", { ...sampleSlot("slot-two"), capacityKg: 700 });
  const first = session.book("box", 800, 2);
  const data = { booking: "box", to: "slot-two", revision: first.revision, reason: "换至后续批次" };
  blocked(() => session.command(carrier, "booking.move", data), "mass-capacity");
  const before = session.query<{ booking: Booking }>(carrier, "booking.trace", { booking: "box" });
  assert.equal(before.booking.slot, "slot-one");
  assert.equal(before.booking.history.length, 0);
  session.command(planner, "slot.resize", { slot: "slot-two", revision: next.revision,
    capacityKg: 900, capacityUnits: 8, reason: "增加载重范围" });
  const moved = session.command<Booking>(carrier, "booking.move", data);
  assert.equal(moved.result.slot, "slot-two");
  assert.equal(moved.result.history[0]?.source, "slot-one");
  assert.deepEqual(moved.result.quote, first.result.quote);
  const after = session.query<{ remaining: object }>(planner, "slot.status", { id: "slot-one" });
  assert.deepEqual(after.remaining, { kg: 2400, units: 8 });
});

test("报价随班次版本失效，截止时不再接受新预约或取消", t => {
  const { session, revision } = open(t);
  const terms = { slot: "slot-one", kind: "dry", load: { kg: 120, units: 1 } };
  const preview = session.query<{ termsHash: string }>(carrier, "booking.estimate", terms);
  session.command(planner, "slot.resize", { slot: "slot-one", revision,
    capacityKg: 2200, capacityUnits: 8, reason: "月计划核准" });
  blocked(() => session.command(carrier, "booking.reserve", { ...terms, id: "stale",
    consignment: "pallet", termsHash: preview.termsHash }), "quote-changed");
  const item = session.book("fresh", 120, 1);
  session.now = base + 4_000;
  blocked(() => session.book("late", 1, 1), "booking-closed");
  blocked(() => session.command(carrier, "booking.cancel",
    { booking: "fresh", revision: item.revision, reason: "取消" }), "cancellation-closed");
  const accepted = session.weigh("fresh", item.revision, 121, 1);
  assert.equal(accepted.result.at, session.now);
});

test("隔离不同承运人的同名货物并拒绝越权改班", t => {
  const { session } = open(t);
  const third = { ...carrier, scope: "outside" };
  const booked = session.book("case", 60, 1);
  assert.equal(booked.result.carrier, carrier.scope);
  blocked(() => session.query(third, "booking.trace", { booking: "case" }), "forbidden-scope");
  blocked(() => session.command(third, "booking.cancel", { booking: "case",
    revision: booked.revision, reason: "请求撤销" }), "forbidden-scope");
  const unrelated = session.book("other", 60, 1, "dry", third);
  assert.equal(unrelated.result.carrier, third.scope);
  blocked(() => session.command(carrier, "booking.cancel", { booking: "case",
    revision: booked.revision - 1, reason: "过时的版本" }), "stale-booking");
});

test("称重替换不允许超出班次预留，已有仓位须先撤出", t => {
  const { session } = open(t);
  const item = session.book("cold", 700, 2, "chilled");
  session.book("other", 1300, 3);
  const first = session.weigh("cold", item.revision, 750, 2);
  blocked(() => session.weigh("cold", first.revision, 1200, 2, first.result.hash, "2"), "mass-capacity");
  blocked(() => session.place("cold", first.result, "dry"), "bay-too-warm");
  const placement = session.place("cold", first.result);
  blocked(() => session.weigh("cold", first.revision, 750, 3, first.result.hash, "2"), "cargo-staged");
  const itemPlaced = placement.result as { hash: string; id: string };
  session.command(gate, "yard.remove", { id: itemPlaced.id, hash: itemPlaced.hash, reason: "准备复磅" });
  const updated = session.weigh("cold", first.revision, 710, 3, first.result.hash, "2");
  assert.equal(updated.result.predecessor, first.result.id);
  assert.deepEqual(updated.result.load, { kg: 710, units: 3 });
});

test("退运留存独立凭证并释放班次重量，冻结后仍可办理已预约货物", t => {
  const { session } = open(t);
  const first = session.book("first", 900, 3);
  const second = session.book("second", 900, 3);
  session.command(planner, "slot.freeze", { slot: "slot-one", reason: "停止接单" });
  blocked(() => session.book("extra", 60, 1), "booking-closed");
  const measure = session.weigh("first", first.revision, 950, 3);
  const data = { booking: "first", revision: measure.revision, note: measure.result.hash,
    reason: "包装破损", evidence: evidence("b") };
  blocked(() => session.command(clerk, "gate.deny", { ...data, evidence: evidence("a") }), "independent-evidence");
  session.command(clerk, "gate.deny", data);
  const stillPresent = session.weigh("second", second.revision, 1000, 4);
  assert.equal(stillPresent.result.load.units, 4);
  assert.deepEqual(session.query<{ assigned: object }>(planner, "slot.status", { id: "slot-one" }).assigned,
    { kg: 1000, units: 4 });
});
