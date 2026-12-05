import { allow, digest, fields, id, integer, list, option, requireThat,
  scoped, sum, text, Refusal } from "../rules.js";
import type { Context, Data } from "../rules.js";
import { bookingWindow, classes, normalizeLoad, summarizeUsage, useCapacity } from "./calendar.js";
import type { CargoClass, Slot, Slots, WindowLoad } from "./calendar.js";
import { slotLoad } from "./reservations.js";
import type { Booking, Bookings } from "./reservations.js";
import { effective, quote } from "../finance/prices.js";
import type { PriceBooks, Quote } from "../finance/prices.js";

/**
 * 候补台账（waitlist）。
 *
 * 班次满员时承运人先登记候补请求（waiting）。容量事件（取消、改班转出、
 * 实测下降、计划员调高容量）驱动 reconcileSlot：把当前已过确认期限的邀请
 * 作废回收暂留，再按计划员公布的分组受理先后挑选“当前真的放得下”的请求，
 * 发出带锁定价格与截止时刻的候补邀请（offered）。邀请在确认期限内以
 * 暂留（hold）形式占用重量与件数，普通预约的容量核对必须把暂留计入。
 * 承运人接受邀请即生成正式 Booking（沿用邀请中锁定的报价）；拒绝或放弃
 * 立即释放暂留并继续补发；过期由下一次处理（命令或显式 waitlist.sweep）
 * 回收，额度发给下一位可兑现请求或回到普通预约余量。
 */

export type WaitlistStatus = "waiting" | "offered" | "accepted"
  | "rejected" | "abandoned" | "expired";

/** 计划员公布的同班次分组受理规则。order 为货类分组的优先顺序，组内按登记先后。 */
export interface WaitlistPolicy {
  slot: string;
  order: CargoClass[];
  allowed: CargoClass[];
  /** 每张邀请自发出起的确认窗口（毫秒），截止时刻 = 发出时刻 + offerTtl，且不晚于发车。 */
  offerTtl: number;
  /** 较早请求放不下时的规则：skip=暂时跳过、先服务可兑现的后票；strict=按受理先后继续等。 */
  blocked: "skip" | "strict";
  reason: string;
  publishedAt: number;
  publishedBy: string;
  revision: number;
}

/** 候补邀请（对承运人生效的承诺）。价格在发出时锁定，之后改价不改本承诺。 */
export interface OfferCommitment {
  offerId: string;
  issuedAt: number;
  deadline: number;
  slotRevision: number;
  quote: Quote;
  termsHash: string;
  hold: WindowLoad;
  issueReason: string;
  acceptedAt?: number;
  booking?: string;
  rejectedAt?: number;
  abandonedAt?: number;
  expiredAt?: number;
  endReason?: string;
}

export interface WaitlistEntry {
  id: string;
  slot: string;
  carrier: string;
  consignment: string;
  kind: CargoClass;
  load: WindowLoad;
  /** 同班次内的登记序号，单调递增，决定组内 FIFO。 */
  position: number;
  joinedAt: number;
  revision: number;
  status: WaitlistStatus;
  offer?: OfferCommitment;
  closedAt?: number;
  closeReason?: string;
}

export interface WaitlistBook {
  policies: Record<string, WaitlistPolicy>;
  entries: Record<string, WaitlistEntry>;
}

export interface SkipObservation {
  id: string;
  reason: "mass-capacity" | "unit-capacity" | "both-capacity" | "class-not-allowed"
    | "price-inactive";
  needed: WindowLoad;
  remaining: WindowLoad;
}

export interface PumpReport {
  at: number;
  slot: string;
  expired: string[];
  issued: string[];
  skipped: SkipObservation[];
}

export interface SuggestedSlot {
  id: string;
  origin: string;
  destination: string;
  departs: number;
  remaining: WindowLoad;
}

export interface Eligibility {
  disposition: "offerable" | "temporarily-skipped" | "wait-order"
    | "blocked-by-order" | "out-of-scope" | "policy-missing";
  blocker?: SkipObservation["reason"];
  remaining: WindowLoad;
  explanation: string;
  suggestedSlots: SuggestedSlot[];
}

export const cargoLabels: Record<CargoClass, string> = { dry: "常温", chilled: "冷藏" };

const TERMINAL_BOOKING_STATES = ["cancelled", "denied", "no-show"];
const ACTIVE_ENTRY_STATES: WaitlistStatus[] = ["waiting", "offered"];

export function emptyWaitlists(): WaitlistBook {
  return { policies: {}, entries: {} };
}

export function addLoad(a: WindowLoad, b: WindowLoad): WindowLoad {
  return { kg: sum([a.kg, b.kg]), units: sum([a.units, b.units]) };
}

/** 当前以暂留形式占用容量的邀请（仅 offered；过期但尚未清扫的记录仍在账上）。 */
export function holdLoad(wl: WaitlistBook, slot: string, excludeEntry?: string): WindowLoad {
  return summarizeUsage(Object.values(wl.entries)
    .filter(entry => entry.slot === slot && entry.status === "offered" && entry.id !== excludeEntry)
    .map(entry => entry.load));
}

/** 按给定时刻仍在确认期限内的暂留（看板与查询使用，过期邀请视为已失效）。 */
export function liveHoldLoad(wl: WaitlistBook, slot: string, now: number): WindowLoad {
  return summarizeUsage(Object.values(wl.entries)
    .filter(entry => entry.slot === slot && entry.status === "offered" && Boolean(entry.offer)
      && now < entry.offer!.deadline)
    .map(entry => entry.load));
}

function groupRank(policy: WaitlistPolicy | undefined, kind: CargoClass): number {
  if (!policy) {
    return classes.indexOf(kind);
  }
  const ranked = policy.order.indexOf(kind);
  return ranked === -1 ? classes.length + classes.indexOf(kind) : ranked;
}

/** 公布的受理先后：先按货类分组优先级，组内按登记序号，最后以 id 兜底保证确定。 */
export function orderedEntries(wl: WaitlistBook, slot: string): WaitlistEntry[] {
  const policy = wl.policies[slot];
  return Object.values(wl.entries)
    .filter(entry => entry.slot === slot)
    .sort((left, right) => groupRank(policy, left.kind) - groupRank(policy, right.kind)
      || left.position - right.position || left.id.localeCompare(right.id));
}

function fitCheck(slot: Slot, used: WindowLoad, load: WindowLoad): {
  ok: boolean; kgOk: boolean; unitsOk: boolean; remaining: WindowLoad;
} {
  const remaining = { kg: slot.capacityKg - used.kg, units: slot.capacityUnits - used.units };
  const kgOk = used.kg + load.kg <= slot.capacityKg;
  const unitsOk = used.units + load.units <= slot.capacityUnits;
  return { ok: kgOk && unitsOk, kgOk, unitsOk, remaining };
}

function blockerOf(check: { kgOk: boolean; unitsOk: boolean }): SkipObservation["reason"] {
  if (!check.kgOk && !check.unitsOk) {
    return "both-capacity";
  }
  return check.kgOk ? "unit-capacity" : "mass-capacity";
}

export function commitmentBody(entry: WaitlistEntry, slot: Slot, offer: OfferCommitment): Data {
  return {
    offerId: offer.offerId,
    entry: entry.id,
    slot: entry.slot,
    slotRevision: offer.slotRevision,
    carrier: entry.carrier,
    consignment: entry.consignment,
    kind: entry.kind,
    load: entry.load,
    quote: offer.quote,
    issuedAt: offer.issuedAt,
    deadline: offer.deadline,
  };
}

function issueOffer(wl: WaitlistBook, entry: WaitlistEntry, slot: Slot, policy: WaitlistPolicy,
  prices: PriceBooks, ctx: Context, reason: string): OfferCommitment | undefined {
  let committedQuote: Quote;
  try {
    committedQuote = quote(effective(prices, slot.priceBook, ctx.now), entry.kind, entry.load);
  } catch (error) {
    if (error instanceof Refusal) {
      return undefined;
    }
    throw error;
  }
  const deadline = Math.min(ctx.now + policy.offerTtl, slot.departs);
  const offerId = entry.id + "-offer";
  const draft: OfferCommitment = {
    offerId,
    issuedAt: ctx.now,
    deadline,
    slotRevision: slot.revision,
    quote: committedQuote,
    termsHash: "",
    hold: { ...entry.load },
    issueReason: reason,
  };
  draft.termsHash = digest(commitmentBody(entry, slot, draft));
  entry.offer = draft;
  entry.status = "offered";
  entry.revision = ctx.revision;
  return draft;
}

/**
 * 推进一个班次的候补状态机：先清扫过期邀请并释放暂留，再在受理窗口内按
 * 公布顺序发出“放得下”的邀请。所有调用都在单个台账写入事务内，与接受/
 * 拒绝等动作串行，不会重复占用。
 */
export function reconcileSlot(wl: WaitlistBook, bookings: Bookings, slots: Slots,
  prices: PriceBooks, slotKey: string, ctx: Context, reason = "capacity-reconcile"): PumpReport {
  const slot = lookupSlot(slots, slotKey);
  const report: PumpReport = { at: ctx.now, slot: slotKey, expired: [], issued: [], skipped: [] };

  for (const entry of Object.values(wl.entries)) {
    if (entry.slot !== slotKey || entry.status !== "offered" || !entry.offer) {
      continue;
    }
    if (ctx.now >= entry.offer.deadline) {
      entry.status = "expired";
      entry.closedAt = ctx.now;
      entry.closeReason = "confirmation-deadline";
      entry.offer.expiredAt = ctx.now;
      entry.offer.endReason = "confirmation-deadline";
      entry.revision = ctx.revision;
      report.expired.push(entry.id);
    }
  }

  const policy = wl.policies[slotKey];
  const intakeOpen = slot.state === "open" && ctx.now >= slot.opens && ctx.now < slot.cutoff;
  if (!policy || !intakeOpen) {
    return report;
  }

  let used = addLoad(slotLoad(bookings, slotKey), holdLoad(wl, slotKey));
  for (const entry of orderedEntries(wl, slotKey).filter(candidate => candidate.status === "waiting")) {
    if (!policy.allowed.includes(entry.kind)) {
      report.skipped.push({ id: entry.id, reason: "class-not-allowed", needed: { ...entry.load },
        remaining: { kg: slot.capacityKg - used.kg, units: slot.capacityUnits - used.units } });
      continue;
    }
    const check = fitCheck(slot, used, entry.load);
    if (check.ok) {
      const offer = issueOffer(wl, entry, slot, policy, prices, ctx, reason);
      if (offer) {
        used = addLoad(used, entry.load);
        report.issued.push(entry.id);
      } else {
        report.skipped.push({ id: entry.id, reason: "price-inactive", needed: { ...entry.load },
          remaining: check.remaining });
      }
      continue;
    }
    report.skipped.push({ id: entry.id, reason: blockerOf(check), needed: { ...entry.load },
      remaining: check.remaining });
    if (policy.blocked === "strict") {
      break;
    }
  }
  return report;
}

function lookupSlot(slots: Slots, key: string): Slot {
  return requireSlot(slots, key);
}

function requireSlot(slots: Slots, key: string): Slot {
  const slot = slots[key];
  requireThat(Boolean(slot), "missing-record", "slot: " + key, 404);
  return slot!;
}

/** 计划员公布（或修订）同班次分组受理先后与允许候补范围。 */
export function publishPolicy(wl: WaitlistBook, slots: Slots, input: Data, ctx: Context): WaitlistPolicy {
  allow(ctx.actor, "planner");
  fields(input, ["slot", "order", "allowed", "offerTtl", "blocked", "reason"]);
  const slotKey = id(input.slot, "slot");
  const slot = requireSlot(slots, slotKey);
  requireThat(slot.state !== "closed" && ctx.now < slot.departs, "waitlist-policy-closed", slotKey);
  const order = list(input.order, "order", raw => option(raw, classes, "cargo class"));
  requireThat(new Set(order).size === order.length, "duplicate-value", "group order");
  requireThat(order.length > 0, "invalid-list", "order");
  const allowed = list(input.allowed, "allowed", raw => option(raw, classes, "cargo class"));
  requireThat(new Set(allowed).size === allowed.length, "duplicate-value", "allowed scope");
  for (const kind of allowed) {
    requireThat(slot.accepts.includes(kind), "cargo-not-accepted", kind);
  }
  const offerTtl = integer(input.offerTtl, "offerTtl", 1, 7 * 24 * 60 * 60 * 1000);
  const blocked = input.blocked === undefined ? "skip"
    : option(input.blocked, ["skip", "strict"] as const, "blocked rule");
  const reason = text(input.reason, "policy reason");
  const policy: WaitlistPolicy = {
    slot: slotKey, order, allowed, offerTtl, blocked, reason,
    publishedAt: ctx.now, publishedBy: ctx.actor.name, revision: ctx.revision,
  };
  wl.policies[slotKey] = policy;
  return policy;
}

/** 承运人登记候补请求；登记后立即尝试发出可兑现邀请。 */
export function joinWaitlist(wl: WaitlistBook, bookings: Bookings, slots: Slots,
  prices: PriceBooks, input: Data, ctx: Context): WaitlistEntry {
  allow(ctx.actor, "carrier");
  fields(input, ["id", "consignment", "slot", "kind", "load"]);
  const key = id(input.id, "waitlist id");
  requireThat(!Object.hasOwn(wl.entries, key), "existing-record", "waitlist entry: " + key);
  const consignment = id(input.consignment, "consignment");
  const slotKey = id(input.slot, "slot");
  const slot = requireSlot(slots, slotKey);
  bookingWindow(slot, ctx.now);
  const kind = option(input.kind, classes, "cargo class");
  requireThat(slot.accepts.includes(kind), "cargo-not-accepted", slotKey);
  const load = normalizeLoad(input.load);
  const policy = wl.policies[slotKey];
  requireThat(policy, "waitlist-policy-missing",
    "planner has not published the waitlist order and scope for this slot");
  requireThat(policy.allowed.includes(kind), "waitlist-class-not-allowed",
    "cargo class is outside the published waitlist scope");
  const scope = ctx.actor.scope;
  requireThat(!Object.values(bookings).some(booking => booking.carrier === scope
    && booking.consignment === consignment && !TERMINAL_BOOKING_STATES.includes(booking.state)),
  "consignment-in-use", consignment);
  requireThat(!Object.values(wl.entries).some(entry => entry.carrier === scope
    && entry.consignment === consignment && ACTIVE_ENTRY_STATES.includes(entry.status)),
  "consignment-in-use", consignment);
  const position = Object.values(wl.entries)
    .filter(entry => entry.slot === slotKey)
    .reduce((maximum, entry) => Math.max(maximum, entry.position), 0) + 1;
  const entry: WaitlistEntry = {
    id: key, slot: slotKey, carrier: scope, consignment, kind, load,
    position, joinedAt: ctx.now, revision: ctx.revision, status: "waiting",
  };
  wl.entries[key] = entry;
  reconcileSlot(wl, bookings, slots, prices, slotKey, ctx, "waitlist-join");
  return wl.entries[key]!;
}

function resolveEntry(wl: WaitlistBook, input: Data, ctx: Context): WaitlistEntry {
  const key = id(input.id, "waitlist id");
  let entry: WaitlistEntry | undefined = wl.entries[key];
  if (!entry) {
    entry = Object.values(wl.entries).find(candidate => candidate.offer?.offerId === key);
    requireThat(Boolean(entry), "missing-record", "waitlist entry: " + key, 404);
  }
  const found = entry!;
  if (ctx.actor.role === "carrier") {
    scoped(ctx.actor, found.carrier);
  }
  if (input.revision !== undefined) {
    requireThat(integer(input.revision, "entry revision") === found.revision,
      "stale-waitlist", found.id);
  }
  return found;
}

function afterSettle(wl: WaitlistBook, bookings: Bookings, slots: Slots, prices: PriceBooks,
  entry: WaitlistEntry, ctx: Context): WaitlistEntry {
  reconcileSlot(wl, bookings, slots, prices, entry.slot, ctx, "waitlist-action");
  return wl.entries[entry.id]!;
}

/** 承运人接受候补邀请：在期限内把暂留转为正式预约，价格沿用邀请承诺。 */
export function acceptOffer(wl: WaitlistBook, bookings: Bookings, slots: Slots,
  prices: PriceBooks, input: Data, ctx: Context): Booking {
  allow(ctx.actor, "carrier");
  fields(input, ["id", "revision"]);
  const entry = resolveEntry(wl, input, ctx);
  reconcileSlot(wl, bookings, slots, prices, entry.slot, ctx, "accept-check");
  const current = wl.entries[entry.id]!;
  if (current.status === "accepted" && current.offer?.booking) {
    return lookupBooking(bookings, current.offer.booking);
  }
  if (current.status === "expired") {
    throw new Refusal("offer-expired",
      "the confirmation deadline has passed and the quota was recycled: "
        + (current.closeReason ?? "confirmation-deadline"), 409);
  }
  requireThat(current.status === "offered" && current.offer, "offer-not-issued",
    "this waitlist request has no outstanding invitation");
  const offer = current.offer!;
  requireThat(ctx.now < offer.deadline, "offer-expired",
    "the confirmation deadline has passed: " + new Date(offer.deadline).toISOString());
  const slot = requireSlot(slots, current.slot);
  requireThat(offer.termsHash === digest(commitmentBody(current, slot, offer)),
    "offer-commitment-stale", current.id);
  // 转换前按“实际预约 + 其他暂留 + 本票”复核双容量；本票暂留即将转为预约。
  useCapacity(slot, summarizeUsage([slotLoad(bookings, slot.id), holdLoad(wl, slot.id, current.id)]),
    current.load);
  const bookingId = "wl-" + current.id;
  requireThat(!Object.hasOwn(bookings, bookingId), "existing-record", "booking: " + bookingId);
  const booking: Booking = {
    id: bookingId,
    carrier: current.carrier,
    consignment: current.consignment,
    slot: current.slot,
    kind: current.kind,
    booked: { ...current.load },
    quote: offer.quote,
    createdAt: ctx.now,
    state: "booked",
    revision: ctx.revision,
    history: [],
    waitlist: current.id,
  };
  bookings[bookingId] = booking;
  current.status = "accepted";
  current.revision = ctx.revision;
  current.closedAt = ctx.now;
  current.closeReason = "accepted";
  offer.acceptedAt = ctx.now;
  offer.booking = bookingId;
  return booking;
}

function lookupBooking(bookings: Bookings, key: string): Booking {
  const booking = bookings[key];
  requireThat(Boolean(booking), "missing-record", "booking: " + key, 404);
  return booking!;
}

function closeByCarrier(wl: WaitlistBook, bookings: Bookings, slots: Slots, prices: PriceBooks,
  input: Data, ctx: Context, mode: "reject" | "abandon"): WaitlistEntry {
  allow(ctx.actor, "carrier");
  fields(input, ["id", "revision", "reason"]);
  const entry = resolveEntry(wl, input, ctx);
  // 先清扫：若期限已到，状态机先把邀请判为过期，与接受/回收互斥。
  reconcileSlot(wl, bookings, slots, prices, entry.slot, ctx, "carrier-action");
  const current = wl.entries[entry.id]!;
  if (mode === "reject") {
    if (current.status === "expired") {
      throw new Refusal("offer-expired", "the invitation already expired and its quota was recycled", 409);
    }
    requireThat(current.status === "offered" && current.offer, "offer-not-issued",
      "only an outstanding invitation can be rejected");
  } else {
    requireThat(current.status === "waiting" || current.status === "offered",
      "waitlist-closed", current.id);
  }
  const reason = input.reason === undefined
    ? (mode === "reject" ? "carrier-rejected" : "carrier-abandoned")
    : text(input.reason, "reason");
  current.status = mode === "reject" ? "rejected" : "abandoned";
  current.revision = ctx.revision;
  current.closedAt = ctx.now;
  current.closeReason = reason;
  if (current.offer) {
    if (mode === "reject") {
      current.offer.rejectedAt = ctx.now;
    } else {
      current.offer.abandonedAt = ctx.now;
    }
    current.offer.endReason = reason;
  }
  return afterSettle(wl, bookings, slots, prices, current, ctx);
}

/** 承运人拒绝收到的候补邀请：释放暂留，额度立即发给下一位。 */
export function rejectOffer(wl: WaitlistBook, bookings: Bookings, slots: Slots,
  prices: PriceBooks, input: Data, ctx: Context): WaitlistEntry {
  return closeByCarrier(wl, bookings, slots, prices, input, ctx, "reject");
}

/** 承运人放弃候补（排队中或持邀请均可）：退出队列并释放暂留。 */
export function abandonWaitlist(wl: WaitlistBook, bookings: Bookings, slots: Slots,
  prices: PriceBooks, input: Data, ctx: Context): WaitlistEntry {
  return closeByCarrier(wl, bookings, slots, prices, input, ctx, "abandon");
}

/** 站务/计划员显式清扫过期邀请并补发；返回本轮过期、发出与跳过明细。 */
export function sweepWaitlist(wl: WaitlistBook, bookings: Bookings, slots: Slots,
  prices: PriceBooks, input: Data, ctx: Context): PumpReport {
  allow(ctx.actor, "planner", "clerk", "gate");
  fields(input, ["slot"]);
  const slotKey = id(input.slot, "slot");
  const slot = requireSlot(slots, slotKey);
  if (ctx.actor.role !== "planner") {
    scoped(ctx.actor, slot.origin);
  }
  return reconcileSlot(wl, bookings, slots, prices, slotKey, ctx, "station-sweep");
}

/** 带当前时刻有效性注解的条目视图。 */
export interface EntryView extends WaitlistEntry {
  status: WaitlistStatus;
  canonicalStatus: WaitlistStatus;
  confirmationValid: boolean;
  expiryReason?: string;
  offer?: OfferCommitment & { valid: boolean; remainingMs: number };
}

export function entryView(entry: WaitlistEntry, now: number): EntryView {
  const offer = entry.offer;
  const pastDeadline = Boolean(offer && now >= offer.deadline);
  const effectiveStatus: WaitlistStatus = entry.status === "offered" && pastDeadline
    ? "expired" : entry.status;
  return {
    ...entry,
    status: effectiveStatus,
    canonicalStatus: entry.status,
    confirmationValid: entry.status === "offered" ? !pastDeadline : entry.status === "accepted",
    expiryReason: effectiveStatus === "expired"
      ? (entry.closeReason ?? offer?.endReason ?? "confirmation-deadline") : undefined,
    offer: offer ? {
      ...offer,
      valid: !pastDeadline,
      remainingMs: Math.max(0, offer.deadline - now),
    } : undefined,
  };
}

function suggestedLaterSlots(slots: Slots, current: Slot, entry: WaitlistEntry,
  bookings: Bookings, wl: WaitlistBook, now: number): SuggestedSlot[] {
  const suggestions: SuggestedSlot[] = [];
  for (const slot of Object.values(slots)) {
    if (slot.id === current.id || slot.origin !== current.origin
      || slot.destination !== current.destination) {
      continue;
    }
    if (slot.state !== "open" || now < slot.opens || now >= slot.cutoff) {
      continue;
    }
    if (!slot.accepts.includes(entry.kind)) {
      continue;
    }
    const used = addLoad(slotLoad(bookings, slot.id), liveHoldLoad(wl, slot.id, now));
    const check = fitCheck(slot, used, entry.load);
    if (check.ok) {
      suggestions.push({ id: slot.id, origin: slot.origin, destination: slot.destination,
        departs: slot.departs, remaining: check.remaining });
    }
  }
  return suggestions.sort((left, right) => left.departs - right.departs || left.id.localeCompare(right.id))
    .slice(0, 5);
}

/** 班次看板：实际预约、暂留、仍可候补/承诺的双容量余量，以及逐票规则说明。 */
export function waitlistBoard(wl: WaitlistBook, bookings: Bookings, slots: Slots,
  _prices: PriceBooks, input: Data, ctx: Context): Data {
  allow(ctx.actor, "planner", "clerk", "gate");
  fields(input, ["slot"]);
  const slotKey = id(input.slot, "slot");
  const slot = requireSlot(slots, slotKey);
  if (ctx.actor.role !== "planner") {
    scoped(ctx.actor, slot.origin);
  }
  const policy = wl.policies[slotKey] ?? null;
  const actual = slotLoad(bookings, slotKey);
  const holds = liveHoldLoad(wl, slotKey, ctx.now);
  const remaining = {
    kg: slot.capacityKg - actual.kg - holds.kg,
    units: slot.capacityUnits - actual.units - holds.units,
  };

  const rows = orderedEntries(wl, slotKey).map(entry => entryView(entry, ctx.now));
  const eligibility: Record<string, Eligibility> = {};
  const probe = addLoad(actual, holds);
  let headBlocked = false;
  const waiting = orderedEntries(wl, slotKey).filter(entry => entry.status === "waiting");
  for (const entry of waiting) {
    const baseRemaining = { kg: slot.capacityKg - probe.kg, units: slot.capacityUnits - probe.units };
    if (!policy) {
      eligibility[entry.id] = { disposition: "policy-missing", remaining: baseRemaining,
        explanation: "计划员尚未公布该班次的候补受理顺序与范围。", suggestedSlots: [] };
      continue;
    }
    if (headBlocked && policy.blocked === "strict") {
      eligibility[entry.id] = { disposition: "blocked-by-order", blocker: undefined,
        remaining: baseRemaining,
        explanation: "按公布的受理先后（" + policy.order.map(kind => cargoLabels[kind]).join(" → ")
          + "），前序请求尚未满足，本票继续等待，不越过前序受理。",
        suggestedSlots: suggestedLaterSlots(slots, slot, entry, bookings, wl, ctx.now) };
      continue;
    }
    if (!policy.allowed.includes(entry.kind)) {
      eligibility[entry.id] = { disposition: "out-of-scope", blocker: "class-not-allowed",
        remaining: baseRemaining,
        explanation: cargoLabels[entry.kind] + "货不在公布的允许候补范围（"
          + policy.allowed.map(kind => cargoLabels[kind]).join("、") + "）内。",
        suggestedSlots: suggestedLaterSlots(slots, slot, entry, bookings, wl, ctx.now) };
      continue;
    }
    const check = fitCheck(slot, probe, entry.load);
    if (check.ok) {
      eligibility[entry.id] = { disposition: "offerable", remaining: check.remaining,
        explanation: "当前重量与件数余量都放得下，下一次容量处理即发出可兑现邀请。",
        suggestedSlots: [] };
      probe.kg += entry.load.kg;
      probe.units += entry.load.units;
      continue;
    }
    const blocker = blockerOf(check);
    const dimensionText = blocker === "mass-capacity"
      ? "重量余量不足（需 " + entry.load.kg + "kg，余 " + check.remaining.kg + "kg），件数可放"
      : blocker === "unit-capacity"
        ? "件数放不下（需 " + entry.load.units + " 件，余 " + check.remaining.units
          + " 件），重量合格"
        : "重量与件数余量均不足";
    const suggestions = suggestedLaterSlots(slots, slot, entry, bookings, wl, ctx.now);
    if (policy.blocked === "strict") {
      headBlocked = true;
      eligibility[entry.id] = { disposition: "wait-order", blocker, remaining: check.remaining,
        explanation: "按公布的受理先后，本票" + dimensionText
          + "；规则为继续等：不跳过本票受理后续请求，容量释放后优先核对本票。",
        suggestedSlots: suggestions };
    } else {
      eligibility[entry.id] = { disposition: "temporarily-skipped", blocker,
        remaining: check.remaining,
        explanation: "本票" + dimensionText
          + "；按“暂时跳过”规则本轮先受理后续符合双容量的请求，本票保留队列，"
          + "在取消、改班、实测下降或扩容后重新核对。"
          + (suggestions.length ? "也可选择同线路稍后班次。" : ""),
        suggestedSlots: suggestions };
    }
  }

  const all = Object.values(wl.entries).filter(entry => entry.slot === slotKey);
  return {
    at: ctx.now,
    slot,
    policy,
    capacity: { kg: slot.capacityKg, units: slot.capacityUnits },
    actual,
    holds,
    remaining,
    waitable: { ...remaining },
    counts: {
      total: all.length,
      waiting: all.filter(entry => entry.status === "waiting").length,
      offered: all.filter(entry => entry.status === "offered" && ctx.now < entry.offer!.deadline).length,
      expired: all.filter(entry => entry.status === "expired"
        || (entry.status === "offered" && ctx.now >= entry.offer!.deadline)).length,
      accepted: all.filter(entry => entry.status === "accepted").length,
      rejected: all.filter(entry => entry.status === "rejected").length,
      abandoned: all.filter(entry => entry.status === "abandoned").length,
    },
    queue: rows.map(row => ({ ...row, eligibility: eligibility[row.id] ?? null })),
  };
}

/** 承运人查看自己收到的全部候补承诺及有效性、过期原因。 */
export function waitlistMine(wl: WaitlistBook, input: Data, ctx: Context): Data {
  allow(ctx.actor, "carrier");
  fields(input, []);
  const entries = Object.values(wl.entries)
    .filter(entry => entry.carrier === ctx.actor.scope)
    .sort((left, right) => left.joinedAt - right.joinedAt || left.position - right.position
      || left.id.localeCompare(right.id));
  return { at: ctx.now, entries: entries.map(entry => entryView(entry, ctx.now)) };
}

/** 查看单条候补（承运人限本组织；站务按班次权限）。 */
export function waitlistGet(wl: WaitlistBook, slots: Slots, input: Data, ctx: Context): Data {
  allow(ctx.actor, "carrier", "planner", "clerk", "gate");
  fields(input, ["id"]);
  const key = id(input.id, "waitlist id");
  let entry: WaitlistEntry | undefined = wl.entries[key];
  if (!entry) {
    entry = Object.values(wl.entries).find(candidate => candidate.offer?.offerId === key);
    requireThat(Boolean(entry), "missing-record", "waitlist entry: " + key, 404);
  }
  const found = entry!;
  if (ctx.actor.role === "carrier") {
    scoped(ctx.actor, found.carrier);
  } else if (ctx.actor.role === "clerk" || ctx.actor.role === "gate") {
    scoped(ctx.actor, requireSlot(slots, found.slot).origin);
  }
  return { at: ctx.now, entry: entryView(found, ctx.now) };
}
