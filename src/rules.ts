import { createHash } from "node:crypto";

export class Refusal extends Error {
  constructor(readonly code: string, message: string, readonly status = 409) {
    super(message);
  }
}

export function requireThat(value: unknown, code: string, message: string, status = 409): asserts value {
  if (!value) {
    throw new Refusal(code, message, status);
  }
}

export type Data = Record<string, unknown>;

export function object(value: unknown, label = "body"): Data {
  requireThat(value !== null && typeof value === "object" && !Array.isArray(value),
    "invalid-object", label, 400);
  return value as Data;
}

export function fields(data: Data, allowed: readonly string[]): void {
  for (const field of Object.keys(data)) {
    requireThat(allowed.includes(field), "unknown-field", field, 400);
  }
}

export function text(value: unknown, label: string, maximum = 120): string {
  requireThat(typeof value === "string" && value.trim().length > 0 && value.length <= maximum
    && !/[\u0000-\u001f\u007f]/.test(value), "invalid-text", label, 400);
  return value.trim();
}

export function id(value: unknown, label = "id"): string {
  const identifier = text(value, label, 72);
  requireThat(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(identifier)
    && !Object.hasOwn(Object.prototype, identifier), "invalid-id", label, 400);
  return identifier;
}

export function integer(value: unknown, label: string, start = 0, end = Number.MAX_SAFE_INTEGER): number {
  requireThat(typeof value === "number" && Number.isSafeInteger(value) && value >= start && value <= end,
    "invalid-integer", label, 400);
  return value;
}

export function option<T extends string>(value: unknown, items: readonly T[], label: string): T {
  requireThat(typeof value === "string" && items.includes(value as T), "invalid-option", label, 400);
  return value as T;
}

export function list<T>(value: unknown, label: string, parse: (item: unknown) => T, limit = 100): T[] {
  requireThat(Array.isArray(value) && value.length > 0 && value.length <= limit, "invalid-list", label, 400);
  return value.map(parse);
}

export function distinct(values: readonly string[], label: string): void {
  requireThat(new Set(values).size === values.length, "duplicate-value", label, 400);
}

export function lookup<T>(map: Record<string, T>, key: string, kind: string): T {
  requireThat(Object.hasOwn(map, key), "missing-record", kind + ": " + key, 404);
  return map[key]!;
}

export function available<T>(map: Record<string, T>, key: string, kind: string): void {
  requireThat(!Object.hasOwn(map, key), "existing-record", kind + ": " + key);
}

export function sum(numbers: Iterable<number>): number {
  let result = 0;
  for (const n of numbers) {
    result += n;
    requireThat(Number.isSafeInteger(result), "quantity-overflow", "quantity exceeds safe range");
  }
  return result;
}

export function product(a: number, b: number): number {
  const result = a * b;
  requireThat(Number.isSafeInteger(result), "quantity-overflow", "quantity exceeds safe range");
  return result;
}

export function canonical(value: unknown): string {
  if (Array.isArray(value)) {
    return "[" + value.map(canonical).join(",") + "]";
  }
  if (value && typeof value === "object") {
    const data = value as Data;
    return "{" + Object.keys(data).sort().filter(key => data[key] !== undefined)
      .map(key => JSON.stringify(key) + ":" + canonical(data[key])).join(",") + "}";
  }
  if (value === undefined) {
    throw new TypeError("Undefined is not a ledger value");
  }
  return JSON.stringify(value);
}

export function digest(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

export function fingerprint(value: unknown): string {
  requireThat(typeof value === "string" && /^[a-f0-9]{64}$/.test(value),
    "invalid-digest", "expected 64 lower-case hexadecimal digits", 400);
  return value;
}

export const roles = ["planner", "carrier", "gate", "clerk", "receiver", "finance", "relay"] as const;
export type Role = typeof roles[number];
export interface Actor {
  name: string;
  role: Role;
  scope: string;
}

export interface Context {
  actor: Actor;
  now: number;
  revision: number;
}

export function allow(actor: Actor, ...allowed: Role[]): void {
  requireThat(allowed.includes(actor.role), "forbidden-role", "role cannot perform this operation", 403);
}

export function scoped(actor: Actor, expected: string): void {
  requireThat(actor.scope === expected, "forbidden-scope", "record belongs to another organization", 403);
}

export function exactInstant(value: unknown, now: number): number {
  return integer(value, "observation time", 0, now);
}
