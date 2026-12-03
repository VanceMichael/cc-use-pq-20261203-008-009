import { test } from "node:test";
import { strict as assert } from "node:assert";
import { Session, blocked } from "./session.js";
import { base, carrier, evidence, finance } from "../src/operations/fixtures.js";
import type { Bill } from "../src/finance/settlement.js";
import type { Statement } from "../src/finance/statements.js";

function prepareBill(s: Session) {
  const slot = s.bootstrap();
  const booking = s.book("goods", 180, 2);
  const note = s.weigh("goods", booking.revision, 190, 2);
  s.approve("goods", note);
  s.place("goods", note.result);
  const manifest = s.depart(slot.revision).result;
  const receipt = s.receive(manifest, "goods", 190, 2);
  const period = { carrier: carrier.scope, from: base, to: base + 8_500 };
  return { period, receipt };
}

test("对账周期按发车件归集，迟来的到站账单必须补齐才能出件", t => {
  const s = new Session();
  t.after(() => s.close());
  const { period, receipt } = prepareBill(s);
  const partial = s.query<{ token: string; unbilled: string[] }>(finance, "statement.preview", period);
  assert.deepEqual(partial.unbilled, ["goods"]);
  const args = { ...period, id: "main" };
  blocked(() => s.command(finance, "statement.issue", { ...args, token: partial.token }), "unbilled-bookings");
  const bill = s.command<Bill>(finance, "bill.issue", { id: "bill", booking: "goods", revision: receipt.revision });
  assert.ok(bill.result.issuedAt >= period.to);
  blocked(() => s.command(finance, "statement.issue", { ...args, token: partial.token }), "statement-preview-stale");
  const preview = s.query<{ token: string; unbilled: string[] }>(finance, "statement.preview", period);
  assert.equal(preview.unbilled.length, 0);
  const issued = s.command<Statement>(finance, "statement.issue", { ...args, token: preview.token });
  assert.equal(issued.result.items[0]?.bill, "bill");
  assert.equal(issued.result.due, 2010);
  blocked(() => s.command(finance, "statement.issue", { ...args, id: "overlap", token: preview.token }),
    "statement-period-overlap");
  blocked(() => s.query({ ...carrier, scope: "unrelated" }, "statement.get", { id: "main" }), "forbidden-scope");
});

test("贷项须由另一人及不同凭据复核，冻结对账仍可按原内容重导", t => {
  const s = new Session();
  t.after(() => s.close());
  const { period, receipt } = prepareBill(s);
  const bill = s.command<Bill>(finance, "bill.issue", { id: "bill", booking: "goods", revision: receipt.revision }).result;
  const credit = { id: "credit", bill: "bill", hash: bill.hash, cents: 100,
    reason: "额外处理费用冲抵", evidence: evidence("e") };
  const other = { ...finance, name: "finance-reviewer" };
  blocked(() => s.command(finance, "bill.credit", credit), "independent-review");
  s.command(other, "bill.credit", credit);
  const preview = s.query<{ token: string }>(finance, "statement.preview", period);
  const published = s.command<Statement>(finance, "statement.issue", { ...period, id: "main", token: preview.token });
  assert.equal(published.result.due, 1910);
  const frozen = s.query<{ csv: string; checksum: string }>(carrier, "statement.get", { id: "main" });
  s.now += 200;
  blocked(() => s.command(other, "bill.credit", { ...credit, id: "duplicate" }), "duplicate-credit-evidence");
  blocked(() => s.command(other, "bill.credit", { ...credit, id: "huge", evidence: evidence("f"), cents: 2011 }),
    "credit-exceeds-due");
  s.command(other, "bill.credit", { ...credit, id: "second", evidence: evidence("f"), cents: 120 });
  assert.deepEqual(s.query(carrier, "statement.get", { id: "main" }), {
    ...frozen, statement: published.result,
  });
  const live = s.query<{ balance: number }>(carrier, "bill.balance", { carrier: carrier.scope, through: s.now });
  assert.equal(live.balance, 1790);
  const original = s.query<{ balance: number }>(carrier, "bill.balance", { carrier: carrier.scope, through: s.now - 200 });
  assert.equal(original.balance, 1910);
  const portfolio = s.query<{ page: { status: string; due: number }[] }>(carrier, "bill.portfolio", { carrier: carrier.scope });
  assert.equal(portfolio.page[0]?.status, "stated");
  assert.equal(portfolio.page[0]?.due, 1790);
});

test("同一时段的取消票无需账单，爽约和退运按预约时费率出件", t => {
  const s = new Session();
  t.after(() => s.close());
  const { planner, carrier, clerk } = s.store.query(() => ({
    planner: { name: "planner", role: "planner", scope: "kunming" } as const,
    carrier: { name: "carrier", role: "carrier", scope: "acme" } as const,
    clerk: { name: "clerk", role: "clerk", scope: "kunming" } as const,
  }));
  const slot = s.bootstrap();
  const absent = s.book("absent", 130, 1);
  const rejected = s.book("rejected", 120, 1);
  const cancelled = s.book("cancelled", 100, 1);
  s.command(carrier, "booking.cancel", { booking: "cancelled", revision: cancelled.revision, reason: "提前取消" });
  const weighed = s.weigh("rejected", rejected.revision, 120, 1);
  s.command(clerk, "gate.deny", { booking:"rejected", revision:weighed.revision, note:weighed.result.hash,
    reason:"拒收", evidence:evidence("d") });
  const manifest = s.depart(slot.revision);
  assert.equal(manifest.result.rows.length, 0);
  assert.equal(absent.result.quote.noShowFee, 450);
  const status = s.query<{ actions: Record<string, { count: number }> }>(planner, "handover.board", { slot: "slot-one" });
  assert.equal(status.actions.needBill?.count, 2);
  const a = s.command<Bill>(finance, "bill.issue", { id: "absent-bill", booking: "absent", revision: manifest.revision });
  const b = s.command<Bill>(finance, "bill.issue", { id: "denied-bill", booking: "rejected", revision: manifest.revision });
  blocked(() => s.command(finance, "bill.issue", { id: "unused", booking: "cancelled", revision: manifest.revision }),
    "not-billable");
  assert.deepEqual(a.result.lines, [{ basis: "no-show", cents: 450 }]);
  assert.deepEqual(b.result.lines, [{ basis: "denial", cents: 800 }]);
});
