import type { Bookings } from "../booking/reservations.js";
import { lookup, allow, scoped, id, available, requireThat, fields, distinct,
  object, list, option, exactInstant, fingerprint, digest, text, integer } from "../rules.js";
import type { Context, Data } from "../rules.js";
import { normalizeLoad } from "../booking/calendar.js";
import type { WindowLoad } from "../booking/calendar.js";
import { findManifestRow } from "./manifests.js";
import type { Manifests, Manifest, ManifestRow } from "./manifests.js";

export interface ReceiptRow {
  booking: string;
  manifest: string;
  measured: WindowLoad;
  seal: string;
  status: "matched" | "disputed";
  explanation?: string;
  evidence: string;
  at: number;
  recordedBy: string;
  hash: string;
}

export interface ReceiptBatch {
  id: string;
  manifest: string;
  terminal: string;
  at: number;
  rows: ReceiptRow[];
  hash: string;
}

export interface Resolution {
  booking: string;
  receipt: string;
  recordedBy: string;
  evidence: string;
  reason: string;
  billable: WindowLoad;
  at: number;
  hash: string;
}

export interface Receiving {
  batches: Record<string, ReceiptBatch>;
  byBooking: Record<string, { batch: string; index: number }>;
  resolutions: Record<string, Resolution>;
}

function compare(expected: ManifestRow, measured: WindowLoad, seal: string): boolean {
  return seal === expected.seal && measured.kg === expected.load.kg && measured.units === expected.load.units;
}

function decodeRow(raw: unknown, manifest: Manifest, bookings: Bookings, receiving: Receiving, ctx: Context) {
  const item = object(raw, "receipt row");
  fields(item, ["booking", "at", "load", "seal", "evidence", "explanation"]);
  const key = id(item.booking, "booking");
  available(receiving.byBooking, key, "booking receipt");
  const booking = lookup(bookings, key, "booking");
  requireThat(booking.state === "departed", "receipt-state", key);
  const expected = findManifestRow(manifest, key);
  const measured = normalizeLoad(item.load);
  const seal = id(item.seal, "seal");
  const at = exactInstant(item.at, ctx.now);
  requireThat(at >= manifest.issuedAt, "receipt-time", "handoff must follow manifest");
  const status = compare(expected, measured, seal) ? "matched" : "disputed";
  const explanation = status === "disputed" ? text(item.explanation, "difference reason") : undefined;
  const body = {
    booking: key, manifest: manifest.id, measured, seal, status, explanation,
    evidence: fingerprint(item.evidence), at, recordedBy: ctx.actor.name,
  } as const;
  return { ...body, hash: digest(body) };
}

export function recordReceipt(receiving: Receiving, manifests: Manifests, bookings: Bookings, input: Data, ctx: Context) {
  allow(ctx.actor, "receiver");
  fields(input, ["id", "manifest", "hash", "rows"]);
  const key = id(input.id);
  available(receiving.batches, key, "receipt batch");
  const manifest = lookup(manifests.items, id(input.manifest), "manifest");
  scoped(ctx.actor, manifest.destination);
  requireThat(manifest.hash === input.hash, "manifest-version", manifest.id);
  const rows = list(input.rows, "receipts", raw => decodeRow(raw, manifest, bookings, receiving, ctx));
  distinct(rows.map(row => row.booking), "received booking");
  const body = { id: key, manifest: manifest.id, terminal: manifest.destination, at: ctx.now, rows };
  const batch = { ...body, hash: digest(body) };
  receiving.batches[key] = batch;
  rows.forEach((row, index) => {
    receiving.byBooking[row.booking] = { batch: key, index };
    if (row.status === "matched") {
      bookings[row.booking]!.state = "received";
    }
    bookings[row.booking]!.revision = ctx.revision;
  });
  return batch;
}

export function receiptFor(receiving: Receiving, booking: string): ReceiptRow {
  const link = lookup(receiving.byBooking, booking, "receipt reference");
  const batch = lookup(receiving.batches, link.batch, "receipt batch");
  const row = batch.rows[link.index];
  requireThat(row?.booking === booking, "receipt-reference", booking, 500);
  return row;
}

export function resolveReceipt(receiving: Receiving, manifests: Manifests, bookings: Bookings, input: Data, ctx: Context) {
  allow(ctx.actor, "clerk");
  fields(input, ["booking", "receipt", "basis", "evidence", "reason"]);
  const key = id(input.booking, "booking");
  available(receiving.resolutions, key, "receipt resolution");
  const receipt = receiptFor(receiving, key);
  requireThat(receipt.status === "disputed" && receipt.hash === input.receipt, "receipt-version", key);
  const manifest = lookup(manifests.items, receipt.manifest, "manifest");
  scoped(ctx.actor, manifest.destination);
  requireThat(receipt.recordedBy !== ctx.actor.name, "independent-review", "recipient must not resolve", 403);
  const evidence = fingerprint(input.evidence);
  requireThat(evidence !== receipt.evidence, "independent-evidence", "resolution needs separate evidence");
  const expected = findManifestRow(manifest, key);
  const source = option(input.basis, ["origin", "destination"] as const, "ruling basis");
  const body = { booking: key, receipt: receipt.hash, evidence, reason: text(input.reason, "ruling reason"),
    billable: source === "origin" ? expected.load : receipt.measured,
    recordedBy: ctx.actor.name, at: ctx.now };
  const decision = { ...body, hash: digest(body) };
  receiving.resolutions[key] = decision;
  const booking = lookup(bookings, key, "booking");
  booking.state = "received";
  booking.revision = ctx.revision;
  return decision;
}

export function unsettled(manifest: Manifest, receiving: Receiving): string[] {
  return manifest.rows.filter(row => {
    if (!receiving.byBooking[row.booking]) {
      return true;
    }
    const receipt = receiptFor(receiving, row.booking);
    return receipt.status === "disputed" && !receiving.resolutions[row.booking];
  }).map(row => row.booking);
}
