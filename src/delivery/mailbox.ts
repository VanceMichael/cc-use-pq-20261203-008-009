import { allow, available, digest, fields, fingerprint, id, integer, lookup,
  requireThat, scoped, text } from "../rules.js";
import type { Context, Data } from "../rules.js";

export type Topic = "manifest" | "receipt" | "statement";
export interface Lease {
  id: string;
  operator: string;
  grantedAt: number;
  until: number;
}

export interface Delivery {
  id: string;
  topic: Topic;
  item: string;
  audience: string;
  artifact: string;
  position: number;
  attempt: number;
  notBefore: number;
  lease?: Lease;
  lastError?: string;
  ack?: {
    lease: string;
    evidence: string;
    acknowledgedAt: number;
  };
}

export type Mailbox = Record<string, Delivery>;

export function enqueue(mail: Mailbox, topic: Topic, item: string, audience: string, artifact: string,
  ctx: Context): Delivery {
  const key = topic + "." + item;
  available(mail, key, "delivery");
  const message = { id: key, topic, item, audience, artifact, position: ctx.revision,
    attempt: 0, notBefore: ctx.now };
  mail[key] = message;
  return message;
}

function candidates(mail: Mailbox, ctx: Context): Delivery[] {
  return Object.values(mail)
    .filter(message => message.audience === ctx.actor.scope && !message.ack)
    .sort((left, right) => left.position - right.position);
}

export function pending(mail: Mailbox, ctx: Context) {
  allow(ctx.actor, "relay");
  const items = candidates(mail, ctx);
  return {
    pending: items.map(item => ({ id: item.id, topic: item.topic, item: item.item,
      attempt: item.attempt, blockedUntil: Math.max(item.notBefore, item.lease?.until ?? 0) })),
  };
}

export function claim(mail: Mailbox, input: Data, ctx: Context) {
  allow(ctx.actor, "relay");
  fields(input, ["count", "duration"]);
  const count = integer(input.count, "maximum deliveries", 1, 32);
  const duration = integer(input.duration, "lease milliseconds", 100, 60_000);
  const items = candidates(mail, ctx)
    .filter(item => item.notBefore <= ctx.now && (item.lease === undefined || item.lease.until <= ctx.now))
    .slice(0, count);
  for (const message of items) {
    message.attempt += 1;
    message.lease = {
      id: digest({ worker: ctx.actor.name, sequence: ctx.revision, id: message.id, attempt: message.attempt }),
      operator: ctx.actor.name,
      grantedAt: ctx.now,
      until: ctx.now + duration,
    };
  }
  return items;
}

function active(mail: Mailbox, input: Data, ctx: Context): Delivery {
  allow(ctx.actor, "relay");
  const message = lookup(mail, id(input.id, "delivery"), "delivery");
  scoped(ctx.actor, message.audience);
  requireThat(!message.ack && message.lease?.id === input.lease && message.lease?.operator === ctx.actor.name
    && message.lease.until > ctx.now,
  "stale-lease", "delivery can only be resolved by current lease");
  return message;
}

export function acknowledge(mail: Mailbox, input: Data, ctx: Context) {
  fields(input, ["id", "lease", "artifact", "evidence"]);
  const message = active(mail, input, ctx);
  requireThat(input.artifact === message.artifact, "artifact-mismatch", message.id);
  message.ack = {
    lease: message.lease!.id,
    evidence: fingerprint(input.evidence),
    acknowledgedAt: ctx.now,
  };
  return message;
}

export function delay(mail: Mailbox, input: Data, ctx: Context) {
  fields(input, ["id", "lease", "reason"]);
  const message = active(mail, input, ctx);
  const shift = Math.min(message.attempt - 1, 8);
  message.notBefore = ctx.now + 500 * (2 ** shift);
  message.lastError = text(input.reason, "delivery failure");
  delete message.lease;
  return message;
}
