import { test } from "node:test";
import { strict as assert } from "node:assert";
import { once } from "node:events";
import { Session, blocked } from "./session.js";
import { base, carrier, clerk, evidence, finance, planner } from "../src/operations/fixtures.js";
import { sampleRates, sampleSlot } from "../src/operations/acceptance.js";
import { inspectState } from "../src/ledger/audit.js";
import { Store } from "../src/ledger/sqlite.js";
import { freightServer } from "../src/http.js";
import type { Actor } from "../src/rules.js";
import type { Booking } from "../src/booking/reservations.js";
import type { Bill } from "../src/finance/settlement.js";
import type { WindowLoad } from "../src/booking/calendar.js";
import type {
  Eligibility, EntryView, PumpReport, WaitlistEntry, WaitlistPolicy,
} from "../src/booking/waitlist.js";

const carrierB: Actor = { name: "carrier-b", role: "carrier", scope: "beta" };
const carrierC: Actor = { name: "carrier-c", role: "carrier", scope: "gamma" };
const clerkOther: Actor = { ...clerk, scope: "other-terminal" };

interface BoardRow extends EntryView {
  eligibility: Eligibility | null;
}
interface Board {
  actual: WindowLoad;
  holds: WindowLoad;
  remaining: WindowLoad;
  waitable: WindowLoad;
  counts: Record<string, number>;
  queue: BoardRow[];
}

function setup(t: { after: (f: () => void) => void }) {
  const s = new Session();
  t.after(() => s.close());
  const boot = s.bootstrap();
  return { s, boot };
}

function slotRevision(s: Session): number {
  return s.store.query(state => state.slots["slot-one"]!.revision);
}

function publishPolicy(s: Session, overrides: Record<string, unknown> = {}) {
  return s.command<WaitlistPolicy>(planner, "waitlist.policy", {
    slot: "slot-one",
    order: ["dry", "chilled"],
    allowed: ["dry", "chilled"],
    offerTtl: 1_000,
    blocked: "skip",
    reason: "节前候补按货类分组公布受理先后",
    ...overrides,
  });
}

function join(s: Session, actor: Actor, id: string, kg: number, units: number,
  kind: "dry" | "chilled" = "dry", slot = "slot-one", consignment?: string) {
  return s.command<WaitlistEntry>(actor, "waitlist.join", {
    id, consignment: consignment ?? id + "-piece", slot, kind, load: { kg, units },
  });
}

function board(s: Session): Board {
  return s.query<Board>(planner, "waitlist.board", { slot: "slot-one" });
}

function assertAuditClean(s: Session) {
  const inspected = s.store.inspect();
  assert.deepEqual(inspected.faults, []);
  assert.deepEqual(inspectState(inspected.state), []);
}

test("公布受理规则后登记即获带价限时邀请，接受生成锁定报价的预约，暂留阻挡普通下单", t => {
  const { s } = setup(t);
  const revisionBeforePolicy = slotRevision(s);
  const policy = publishPolicy(s).result;
  assert.equal(policy.slot, "slot-one");
  assert.deepEqual(policy.order, ["dry", "chilled"]);
  assert.ok(policy.revision > revisionBeforePolicy);

  const w1 = join(s, carrier, "w1", 100, 1).result;
  assert.equal(w1.status, "offered");
  assert.equal(w1.offer!.deadline, base + 1_000);
  assert.equal(w1.offer!.quote.book, "winter");
  // 常温 100kg/1件：基础 1500 + 件费 180 + 整百公斤 1*75 = 1755 分
  assert.equal(w1.offer!.quote.projected, 1755);
  assert.equal(w1.offer!.termsHash.length, 64);

  const before = board(s);
  assert.deepEqual(before.actual, { kg: 0, units: 0 });
  assert.deepEqual(before.holds, { kg: 100, units: 1 });
  assert.deepEqual(before.remaining, { kg: 2300, units: 7 });
  assert.equal(before.waitable.kg, before.remaining.kg);
  const row = before.queue.find(item => item.id === "w1")!;
  assert.equal(row.status, "offered");
  assert.equal(row.confirmationValid, true);
  assert.equal(row.offer!.valid, true);

  // 另一个承运人直接下单，必须把有效期内的暂留计入容量：
  // 超出暂留后余量的普通预约被拒，恰好填满的一单成功。
  const racerBadTerms = s.query<{ termsHash: string }>(carrierB, "booking.estimate",
    { slot: "slot-one", kind: "dry", load: { kg: 2301, units: 7 } });
  blocked(() => s.command(carrierB, "booking.reserve", {
    id: "racer-bad", consignment: "racer-bad-piece", slot: "slot-one", kind: "dry",
    load: { kg: 2301, units: 7 }, termsHash: racerBadTerms.termsHash,
  }), "mass-capacity");
  const racerTerms = s.query<{ termsHash: string }>(carrierB, "booking.estimate",
    { slot: "slot-one", kind: "dry", load: { kg: 2300, units: 7 } });
  const racer = s.command<Booking>(carrierB, "booking.reserve", {
    id: "racer1", consignment: "racer-piece", slot: "slot-one", kind: "dry",
    load: { kg: 2300, units: 7 }, termsHash: racerTerms.termsHash,
  });
  assert.equal(racer.result.state, "booked");

  // 超过普通报价确认的竞争窗口后，候补承诺仍在自己的截止时刻内，接受即出票。
  s.now = base + 500;
  const accepted = s.command<Booking>(carrier, "waitlist.accept", { id: "w1" });
  assert.equal(accepted.result.id, "wl-w1");
  assert.equal(accepted.result.waitlist, "w1");
  assert.equal(accepted.result.state, "booked");
  assert.equal(accepted.result.quote.projected, 1755); // 沿用邀请价而非重估

  const after = board(s);
  assert.deepEqual(after.actual, { kg: 2400, units: 8 });
  assert.deepEqual(after.holds, { kg: 0, units: 0 });
  assert.deepEqual(after.remaining, { kg: 0, units: 0 });
  assert.equal(after.counts.accepted, 1);

  const mine = s.query<{ entries: EntryView[] }>(carrier, "waitlist.mine", {});
  assert.equal(mine.entries.length, 1);
  assert.equal(mine.entries[0]!.status, "accepted");
  assert.equal(mine.entries[0]!.offer!.booking, "wl-w1");

  // 相同请求号重放获得原回执；新请求再次接受已接受的邀请返回同一预约。
  const first = s.command<Booking>(carrier, "waitlist.accept", { id: "w1" }, "accept-once");
  const replay = s.command<Booking>(carrier, "waitlist.accept", { id: "w1" }, "accept-once");
  assert.deepEqual(replay.result, first.result);
  assert.equal(replay.revision, first.revision);

  assertAuditClean(s);
});

test("较早票重量合格但件数放不下时暂时跳过；取消释放后补发；过期回收与接受互斥", t => {
  const { s } = setup(t);
  publishPolicy(s);
  s.book("filler", 1000, 7);

  // w1：重量 1000+1200=2200 合格，件数 7+2=9 超出 8。
  const w1 = join(s, carrier, "w1", 1200, 2);
  assert.equal(w1.result.status, "waiting");
  const skipped = board(s).queue.find(row => row.id === "w1")!;
  assert.equal(skipped.eligibility?.disposition, "temporarily-skipped");
  assert.equal(skipped.eligibility?.blocker, "unit-capacity");
  assert.deepEqual(skipped.eligibility?.remaining, { kg: 1400, units: 1 });
  assert.match(skipped.eligibility!.explanation, /件数放不下/);
  assert.match(skipped.eligibility!.explanation, /暂时跳过/);

  // 后到的小票双容量都放得下，立即拿到邀请。
  const w2 = join(s, carrierB, "w2", 100, 1);
  assert.equal(w2.result.status, "offered");
  assert.equal(w2.result.offer!.quote.projected, 1755); // 1500+180+75

  // 取消 filler 释放 1000kg/7 件，系统按顺序给最早的 w1 发出可兑现邀请。
  const filler = s.store.query(state => state.bookings.filler)!;
  s.command(carrier, "booking.cancel", { booking: "filler", revision: filler.revision, reason: "客户取消" });
  const w1AfterCancel = s.query<{ entry: EntryView }>(carrier, "waitlist.get", { id: "w1" }).entry;
  assert.equal(w1AfterCancel.status, "offered");
  assert.equal(w1AfterCancel.offer!.deadline, base + 1_000);
  // 1200kg/2件：1500 + 360 + 12*75 = 2760
  assert.equal(w1AfterCancel.offer!.quote.projected, 2760);

  // 超过截止时刻后清扫：两张邀请同时过期，额度回到普通余量。
  s.now = base + 1_001;
  const report = s.command<PumpReport>(planner, "waitlist.sweep", { slot: "slot-one" }).result;
  assert.deepEqual(report.expired.sort(), ["w1", "w2"]);
  assert.deepEqual(report.issued, []);

  const expiredBoard = board(s);
  assert.deepEqual(expiredBoard.remaining, { kg: 2400, units: 8 });
  assert.equal(expiredBoard.counts.expired, 2);
  const expiredRow = expiredBoard.queue.find(row => row.id === "w1")!;
  assert.equal(expiredRow.status, "expired");
  assert.equal(expiredRow.confirmationValid, false);
  assert.equal(expiredRow.expiryReason, "confirmation-deadline");

  // 过期回收已落账后，迟到的接受不能再占容量。
  blocked(() => s.command(carrier, "waitlist.accept", { id: "w1" }), "offer-expired");
  assert.equal(s.store.query(state => state.bookings["wl-w1"]), undefined);
  assertAuditClean(s);
});

test("期限内接受优先于过期清扫；之后清扫不影响已接受承诺", t => {
  const { s } = setup(t);
  publishPolicy(s);
  s.book("filler", 1000, 7);
  join(s, carrier, "w1", 1200, 2);
  const filler = s.store.query(state => state.bookings.filler)!;
  s.command(carrier, "booking.cancel", { booking: "filler", revision: filler.revision, reason: "改期" });
  const offered = s.query<{ entry: EntryView }>(carrier, "waitlist.get", { id: "w1" }).entry;
  assert.equal(offered.status, "offered");

  s.now = base + 500;
  // 承运人可以用邀请号（offerId）确认，而非候补登记号。
  const booking = s.command<Booking>(carrier, "waitlist.accept", { id: offered.offer!.offerId }).result;
  assert.equal(booking.id, "wl-w1");
  assert.deepEqual(booking.booked, { kg: 1200, units: 2 });

  s.now = base + 2_000;
  const report = s.command<PumpReport>(planner, "waitlist.sweep", { slot: "slot-one" }).result;
  assert.deepEqual(report.expired, []);
  const b = board(s);
  assert.deepEqual(b.actual, { kg: 1200, units: 2 });
  assert.deepEqual(b.holds, { kg: 0, units: 0 });
  assert.deepEqual(b.remaining, { kg: 1200, units: 6 });
  assertAuditClean(s);
});

test("严格受理顺序下较早票阻塞后续，看板说明继续等并建议同线路稍后班次", t => {
  const { s } = setup(t);
  s.command(finance, "tariff.publish", {
    ...sampleRates("winter-long"), start: base, end: base + 30_000,
  });
  s.command(planner, "slot.open", {
    ...sampleSlot("slot-later"), opens: base, cutoff: base + 12_000,
    departs: base + 20_000, priceBook: "winter-long",
  });
  publishPolicy(s, { order: ["dry"], blocked: "strict" });
  s.command(planner, "waitlist.policy", {
    slot: "slot-later", order: ["dry", "chilled"], allowed: ["dry", "chilled"],
    offerTtl: 1_000, blocked: "skip", reason: "后续班次候补规则",
  });

  s.book("filler", 1000, 7);
  const w1 = join(s, carrier, "w1", 1200, 2);
  const w2 = join(s, carrierB, "w2", 100, 1);
  assert.equal(w1.result.status, "waiting");
  assert.equal(w2.result.status, "waiting"); // 严格顺序：不越过 w1

  const b = board(s);
  const r1 = b.queue.find(row => row.id === "w1")!;
  assert.equal(r1.eligibility?.disposition, "wait-order");
  assert.equal(r1.eligibility?.blocker, "unit-capacity");
  assert.match(r1.eligibility!.explanation, /继续等/);
  assert.ok(r1.eligibility!.suggestedSlots.some(slot => slot.id === "slot-later"));
  const laterSuggestion = r1.eligibility!.suggestedSlots.find(slot => slot.id === "slot-later")!;
  assert.deepEqual(laterSuggestion.remaining, { kg: 2400, units: 8 });
  const r2 = b.queue.find(row => row.id === "w2")!;
  assert.equal(r2.eligibility?.disposition, "blocked-by-order");
  assert.match(r2.eligibility!.explanation, /前序/);
  assert.deepEqual(b.holds, { kg: 0, units: 0 });

  // 承运人可按建议改在稍后班次登记，且那里立即给出邀请。
  const alt = join(s, carrier, "alt1", 1200, 2, "dry", "slot-later");
  assert.equal(alt.result.status, "offered");
  assert.equal(alt.result.offer!.quote.book, "winter-long");

  // 权限：只有计划员能公布规则；承运人不能接受他人候补；站务限本场站。
  blocked(() => s.command(carrier, "waitlist.policy", {
    slot: "slot-one", order: ["dry"], allowed: ["dry"], offerTtl: 1000, reason: "越权",
  }), "forbidden-role");
  blocked(() => s.command(carrierB, "waitlist.accept", { id: "w1" }), "forbidden-scope");
  blocked(() => s.command(carrier, "waitlist.accept", { id: "w1" }), "offer-not-issued");
  blocked(() => s.query(clerkOther, "waitlist.board", { slot: "slot-one" }), "forbidden-scope");
  assert.equal(s.query<Board>(clerk, "waitlist.board", { slot: "slot-one" }).queue.length, 2);
  blocked(() => s.command(carrier, "waitlist.sweep", { slot: "slot-one" }), "forbidden-role");
  assertAuditClean(s);
});

test("拒绝与放弃释放暂留并依次补发，终态动作和越权被拒绝", t => {
  const { s } = setup(t);
  publishPolicy(s, { offerTtl: 5_000 });
  s.book("filler", 2000, 6);
  join(s, carrier, "q1", 300, 1);
  join(s, carrierB, "q2", 100, 1);
  join(s, carrierC, "q3", 1, 1);

  const rejected = s.command<WaitlistEntry>(carrier, "waitlist.reject",
    { id: "q1", reason: "预算不足，拒绝该邀请" });
  assert.equal(rejected.result.status, "rejected");
  assert.equal(rejected.result.offer?.rejectedAt, s.now);
  // q1 释放的 300kg/1 件立即让队首 q3 兑现。
  let b = board(s);
  assert.deepEqual(b.holds, { kg: 101, units: 2 }); // q2 100/1 + q3 1/1
  assert.equal(b.queue.find(r => r.id === "q3")!.status, "offered");
  assert.equal(b.counts.rejected, 1);

  const abandoned = s.command<WaitlistEntry>(carrierB, "waitlist.abandon", { id: "q2" });
  assert.equal(abandoned.result.status, "abandoned");
  b = board(s);
  assert.deepEqual(b.holds, { kg: 1, units: 1 }); // 只剩 q3

  // 放弃持邀请的 q3，额度全部回到普通余量。
  s.command(carrierC, "waitlist.abandon", { id: "q3", reason: "不再需要" });
  b = board(s);
  assert.deepEqual(b.holds, { kg: 0, units: 0 });
  assert.deepEqual(b.remaining, { kg: 400, units: 2 }); // 2400-2000 / 8-6
  assert.equal(b.counts.abandoned, 2);

  // 重复拒绝/接受终态请求不再产生承诺；他人不能操作。
  blocked(() => s.command(carrier, "waitlist.reject", { id: "q1" }), "offer-not-issued");
  blocked(() => s.command(carrierC, "waitlist.accept", { id: "q3" }), "offer-not-issued");
  blocked(() => s.command(carrierB, "waitlist.abandon", { id: "q1" }), "forbidden-scope");
  blocked(() => s.command(clerkOther, "waitlist.sweep", { slot: "slot-one" }), "forbidden-scope");

  const mine = s.query<{ entries: EntryView[] }>(carrier, "waitlist.mine", {});
  const q1View = mine.entries.find(e => e.id === "q1")!;
  assert.equal(q1View.status, "rejected");
  assert.equal(q1View.confirmationValid, false);
  assert.equal(q1View.offer?.endReason, "预算不足，拒绝该邀请");
  assertAuditClean(s);
});

test("实测量下降触发候补补发", t => {
  const { s } = setup(t);
  publishPolicy(s);
  const m = s.book("m", 2000, 6);
  const w = join(s, carrier, "w", 500, 2);
  assert.equal(w.result.status, "waiting"); // 2000+500>2400 重量放不下
  s.weigh("m", m.revision, 1400, 6); // 实测下降 600kg
  const wView = s.query<{ entry: EntryView }>(carrier, "waitlist.get", { id: "w" }).entry;
  assert.equal(wView.status, "offered");
  assert.equal(wView.offer!.quote.projected, 2235); // 1500+360+5*75
  assertAuditClean(s);
});

test("计划员调高容量触发候补补发，且扩容需引用班次当前版本", t => {
  const { s } = setup(t);
  publishPolicy(s);
  const revision = slotRevision(s);
  s.book("r", 2400, 8); // 双容量恰好占满
  const rq = join(s, carrierB, "rq", 100, 1);
  assert.equal(rq.result.status, "waiting");

  blocked(() => s.command(planner, "slot.resize", {
    slot: "slot-one", revision: revision + 100, capacityKg: 2600, capacityUnits: 10,
    reason: "过时版本",
  }), "stale-slot");
  const resized = s.command<{ revision: number; capacityKg: number; capacityUnits: number }>(
    planner, "slot.resize", {
      slot: "slot-one", revision, capacityKg: 2600, capacityUnits: 10, reason: "节前追加载重与件数",
    });
  assert.equal(resized.result.capacityKg, 2600);
  assert.equal(resized.result.capacityUnits, 10);
  assert.equal(s.query<{ entry: EntryView }>(carrierB, "waitlist.get", { id: "rq" }).entry.status, "offered");
  assertAuditClean(s);
});

test("改班转出释放本班容量，等待者获邀", t => {
  const { s } = setup(t);
  publishPolicy(s);
  s.command(planner, "slot.open", sampleSlot("slot-two"));
  const mover = s.book("mover", 2400, 8, "dry", carrierC);
  const mv = join(s, carrierC, "mv", 100, 1);
  assert.equal(mv.result.status, "waiting");
  const moved = s.command<Booking>(carrierC, "booking.move", {
    booking: "mover", to: "slot-two", revision: mover.revision, reason: "转至同线路后续批次",
  });
  assert.equal(moved.result.slot, "slot-two");
  assert.equal(s.query<{ entry: EntryView }>(carrierC, "waitlist.get", { id: "mv" }).entry.status, "offered");
  assertAuditClean(s);
});

test("班次冻结后新登记被拒，已发出邀请仍按承诺兑现；过期清扫只回收不新发", t => {
  const { s } = setup(t);
  publishPolicy(s, { offerTtl: 1_000 });
  const w = join(s, carrier, "w", 100, 1);
  assert.equal(w.result.status, "offered");

  s.command(planner, "slot.freeze", { slot: "slot-one", reason: "停止新接单，已有承诺继续有效" });
  blocked(() => join(s, carrierB, "w2", 1, 1), "booking-closed");

  s.now = base + 500;
  const booking = s.command<Booking>(carrier, "waitlist.accept", { id: "w" }).result;
  assert.equal(booking.state, "booked");
  assert.equal(booking.quote.projected, 1755);

  s.now = base + 2_000;
  const report = s.command<PumpReport>(planner, "waitlist.sweep", { slot: "slot-one" }).result;
  assert.deepEqual(report.expired, []);
  assertAuditClean(s);
});

test("改价后已发与已接受邀请按各自锁定报价核对，新邀请用新费率", t => {
  const { s } = setup(t);
  const revision = slotRevision(s);
  s.command(finance, "tariff.publish", {
    id: "winter-new", start: base, end: base + 30_000,
    rates: {
      dry: { base: 2000, perUnit: 200, per100Kg: 100 },
      chilled: { base: 4000, perUnit: 360, per100Kg: 120 },
    },
    denialFee: 800, noShowFee: 450,
  });
  publishPolicy(s, { offerTtl: 60_000 }); // 截止受发车时刻 base+8000 约束
  s.book("filler", 2000, 6);
  const w = join(s, carrier, "w", 300, 1).result;
  assert.equal(w.offer!.quote.book, "winter");
  assert.equal(w.offer!.quote.projected, 1905);

  blocked(() => s.command(planner, "slot.reprice", {
    slot: "slot-one", priceBook: "winter-new", revision: revision + 99, reason: "过时版本",
  }), "stale-slot");
  blocked(() => s.command(planner, "slot.reprice", {
    slot: "slot-one", priceBook: "missing-book", revision, reason: "不存在费率",
  }), "missing-record");
  const repriced = s.command<{ priceBook: string }>(planner, "slot.reprice", {
    slot: "slot-one", priceBook: "winter-new", revision, reason: "节前调价切新费率本",
  }).result;
  assert.equal(repriced.priceBook, "winter-new");

  // 改价不影响已发出邀请的承诺。
  const committed = s.query<{ entry: EntryView }>(carrier, "waitlist.get", { id: "w" }).entry;
  assert.equal(committed.offer!.quote.book, "winter");
  assert.equal(committed.offer!.quote.projected, 1905);

  s.now = base + 500;
  const booking = s.command<Booking>(carrier, "waitlist.accept", { id: "w" }).result;
  assert.equal(booking.quote.book, "winter");
  assert.equal(booking.quote.projected, 1905);

  // 改价后新发出的邀请按新费率。
  const w2 = join(s, carrierB, "w2", 100, 1);
  assert.equal(w2.result.status, "offered");
  assert.equal(w2.result.offer!.quote.book, "winter-new");
  assert.equal(w2.result.offer!.quote.projected, 2300); // 2000+200+100
  assertAuditClean(s);
});

test("候补参数与范围校验返回约定错误码", t => {
  const { s } = setup(t);
  blocked(() => s.command(planner, "waitlist.policy", {
    slot: "slot-one", order: ["banana"], allowed: ["dry"], offerTtl: 1000, reason: "x",
  }), "invalid-option");
  blocked(() => s.command(planner, "waitlist.policy", {
    slot: "missing", order: ["dry"], allowed: ["dry"], offerTtl: 1000, reason: "x",
  }), "missing-record");
  publishPolicy(s);
  blocked(() => join(s, carrier, "w-bad", 0, 1), "invalid-integer");

  s.command(planner, "slot.open", { ...sampleSlot("dry-only"), accepts: ["dry"] });
  blocked(() => s.command(planner, "waitlist.policy", {
    slot: "dry-only", order: ["dry", "chilled"], allowed: ["chilled"], offerTtl: 1000, reason: "范围越界",
  }), "cargo-not-accepted");
  s.command(planner, "waitlist.policy", {
    slot: "dry-only", order: ["dry"], allowed: ["dry"], offerTtl: 1000, reason: "仅常温",
  });
  blocked(() => join(s, carrier, "w-chill", 10, 1, "chilled", "dry-only"), "cargo-not-accepted");

  // 计划员收窄 slot-one 允许范围后，冷藏登记被拒。
  s.command(planner, "waitlist.policy", {
    slot: "slot-one", order: ["dry"], allowed: ["dry"], offerTtl: 1000,
    blocked: "skip", reason: "节前仅收常温",
  });
  blocked(() => join(s, carrier, "w-cold", 10, 1, "chilled", "slot-one"), "waitlist-class-not-allowed");
});

test("别名命令与查询路由到同一候补流程", t => {
  const { s } = setup(t);
  const policy = s.command<WaitlistPolicy>(planner, "waitlist.open", {
    slot: "slot-one", order: ["dry"], allowed: ["dry"], offerTtl: 1000,
    blocked: "skip", reason: "别名公布",
  }).result;
  assert.equal(policy.allowed[0], "dry");
  const joined = s.command<WaitlistEntry>(carrier, "waitlist.request", {
    id: "alias-w", consignment: "alias-piece", slot: "slot-one", kind: "dry",
    load: { kg: 10, units: 1 },
  }).result;
  assert.equal(joined.status, "offered"); // 空班次立即兑现
  const viaSlotBoard = s.query<Board>(planner, "slot.waitlist", { slot: "slot-one" });
  assert.equal(viaSlotBoard.queue.length, 1);
  const viaList = s.query<{ entries: EntryView[] }>(carrier, "waitlist.list", {});
  assert.equal(viaList.entries[0]!.id, "alias-w");
  const confirmed = s.command<Booking>(carrier, "waitlist.confirm", { id: "alias-w" }).result;
  assert.equal(confirmed.id, "wl-alias-w");
  assertAuditClean(s);
});

test("接受的候补预约贯通进场、清单、到站裁决与出账，全程使用邀请锁定报价", t => {
  const { s } = setup(t);
  const slotRev = slotRevision(s);
  s.command(planner, "waitlist.policy", {
    slot: "slot-one", order: ["chilled", "dry"], allowed: ["chilled", "dry"],
    offerTtl: 60_000, blocked: "skip", reason: "冷货优先分组",
  });

  // 冷藏 735kg/3件，空班登记即获邀：3000 + 3*320 + ceil(735/100)=8*95 = 4720。
  const joined = join(s, carrier, "wl-cargo", 735, 3, "chilled");
  assert.equal(joined.result.status, "offered");
  assert.equal(joined.result.offer!.quote.projected, 4720);
  assert.equal(joined.result.offer!.quote.rate.per100Kg, 95);

  s.now = base + 200;
  const booking = s.command<Booking>(carrier, "waitlist.accept", { id: "wl-cargo" }).result;
  assert.equal(booking.id, "wl-wl-cargo");
  assert.equal(booking.quote.projected, 4720);

  const note = s.weigh("wl-wl-cargo", booking.revision, 760, 3);
  s.approve("wl-wl-cargo", note);
  s.place("wl-wl-cargo", note.result, "cold");
  const manifest = s.depart(slotRev).result;
  assert.equal(manifest.rows.length, 1);
  assert.equal(manifest.rows[0]?.booking, "wl-wl-cargo");
  assert.equal(manifest.rows[0]?.priceBook, "winter");

  s.receive(manifest, "wl-wl-cargo", 670, 3, "到站复磅差异");
  const link = s.store.query(state => state.receiving.byBooking["wl-wl-cargo"]!);
  const batch = s.store.query(state => state.receiving.batches[link.batch]!);
  const disputed = batch.rows[link.index]!;
  s.now = base + 11_000;
  const destinationClerk: Actor = { ...clerk, scope: "vientiane" };
  const ruling = s.command(destinationClerk, "receipt.resolve", {
    booking: "wl-wl-cargo", receipt: disputed.hash, basis: "destination",
    evidence: evidence("d"), reason: "独立复核确认目的地磅单",
  });
  const bill = s.command<Bill>(finance, "bill.issue", {
    id: "bill-wl", booking: "wl-wl-cargo", revision: ruling.revision,
  }).result;
  // 裁决量 670kg/3件 按邀请锁定的冷藏费率：3000 + 960 + ceil(6.7)=7*95=665 => 4625。
  assert.equal(bill.total, 4625);
  assert.equal(bill.tariff, "winter");
  assertAuditClean(s);
});

test("HTTP 贯通：看板、候补邀请、接受与过期回收的错误码", async t => {
  let now = base;
  const store = new Store(":memory:", () => now);
  const server = freightServer(store);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const origin = "http://127.0.0.1:" + address.port;
  let next = 0;
  async function call<T = unknown>(actor: Actor, command: string, data: object, write = true) {
    const response = await fetch(origin + (write ? "/commands" : "/queries"), {
      method: "POST",
      headers: {
        "content-type": "application/json", "x-freight-role": actor.role,
        "x-freight-user": actor.name, "x-freight-scope": actor.scope,
      },
      body: JSON.stringify({ command, data, ...(write ? { key: "http-" + ++next } : {}) }),
    });
    const value = await response.json() as {
      revision: number; result: T; error?: { code: string; message: string };
    };
    return { response, ...value };
  }
  async function ok<T>(actor: Actor, command: string, data: object, write = true) {
    const result = await call<T>(actor, command, data, write);
    assert.equal(result.response.status, 200, JSON.stringify(result.error));
    return result;
  }
  try {
    await ok(finance, "tariff.publish", sampleRates());
    await ok(planner, "slot.open", sampleSlot());
    await ok(planner, "waitlist.policy", {
      slot: "slot-one", order: ["dry"], allowed: ["dry"], offerTtl: 1_000,
      blocked: "skip", reason: "HTTP 验收规则",
    });
    const terms = await ok<{ termsHash: string }>(carrier, "booking.estimate",
      { slot: "slot-one", kind: "dry", load: { kg: 1000, units: 7 } }, false);
    const filler = await ok<Booking>(carrier, "booking.reserve", {
      id: "filler", consignment: "filler-piece", slot: "slot-one", kind: "dry",
      load: { kg: 1000, units: 7 }, termsHash: terms.result.termsHash,
    });
    const joined = await ok<WaitlistEntry>(carrier, "waitlist.join", {
      id: "w1", consignment: "w1-piece", slot: "slot-one", kind: "dry", load: { kg: 1200, units: 2 },
    });
    assert.equal(joined.result.status, "waiting");
    await ok(carrier, "booking.cancel", {
      booking: "filler", revision: filler.result.revision, reason: "HTTP 取消",
    });
    const board1 = await ok<Board>(planner, "waitlist.board", { slot: "slot-one" }, false);
    assert.equal(board1.result.queue.find(r => r.id === "w1")!.status, "offered");

    now += 1_001;
    await ok(planner, "waitlist.sweep", { slot: "slot-one" });
    const late = await call(carrier, "waitlist.accept", { id: "w1" });
    assert.equal(late.response.status, 409);
    assert.equal(late.error?.code, "offer-expired");

    const board2 = await ok<Board>(planner, "waitlist.board", { slot: "slot-one" }, false);
    assert.deepEqual(board2.result.remaining, { kg: 2400, units: 8 });

    const forbidden = await call(carrier, "waitlist.policy", {
      slot: "slot-one", order: ["dry"], allowed: ["dry"], offerTtl: 1000, reason: "x",
    });
    assert.equal(forbidden.response.status, 403);
    assert.equal(forbidden.error?.code, "forbidden-role");

    assert.deepEqual(store.inspect().faults, []);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
  }
});
