import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Store, decodeWrite } from "./ledger/sqlite.js";
import { apply } from "./ledger/commands.js";
import { readModel } from "./ledger/queries.js";
import { inspectState } from "./ledger/audit.js";
import { allow, fields, id, object, option, Refusal, requireThat, roles } from "./rules.js";
import type { Actor, Data } from "./rules.js";

function actor(request: IncomingMessage): Actor {
  const role = option(request.headers["x-freight-role"], roles, "role");
  const scope = id(request.headers["x-freight-scope"], "scope");
  const name = id(request.headers["x-freight-user"], "user");
  return { name, role, scope };
}

function send(response: ServerResponse, status: number, body: unknown): void {
  const buffer = Buffer.from(JSON.stringify(body));
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": buffer.byteLength,
    "cache-control": "no-store",
  });
  response.end(buffer);
}

const requestLimit = 96 * 1024;

async function readBody(request: IncomingMessage): Promise<Data> {
  const type = request.headers["content-type"]?.split(";")[0]?.trim();
  requireThat(type === "application/json", "content-type", "expected application/json", 415);
  const size = Number(request.headers["content-length"] ?? 0);
  requireThat(size <= requestLimit, "request-too-large", "request body too large", 413);
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.byteLength;
    requireThat(bytes <= requestLimit, "request-too-large", "request body too large", 413);
    chunks.push(buffer);
  }
  return object(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}

function handleAudit(store: Store, who: Actor) {
  allow(who, "planner", "finance");
  const report = store.inspect();
  const issues = inspectState(report.state);
  const last = report.events.at(-1);
  return {
    ok: issues.length === 0 && report.faults.length === 0,
    revision: last?.revision ?? 0,
    event: last?.hash,
    chainFaults: report.faults,
    issues,
  };
}

export function freightServer(store: Store) {
  return createServer(async (request, response) => {
    try {
      if (request.method === "GET" && request.url === "/health") {
        send(response, 200, { ok: true, service: "terminal-freight" });
        return;
      }
      if (request.method === "GET" && request.url === "/audit") {
        send(response, 200, handleAudit(store, actor(request)));
        return;
      }
      const path = request.url;
      requireThat(path === "/commands" || path === "/queries", "endpoint-not-found", "unknown endpoint", 404);
      requireThat(request.method === "POST", "method", "expected POST", 405);
      const who = actor(request);
      const body = await readBody(request);
      if (path === "/commands") {
        send(response, 200, store.write(who, decodeWrite(body), apply));
      } else {
        fields(body, ["command", "data"]);
        const command = id(body.command, "query");
        const data = object(body.data, "data");
        const value = store.query((state, revision, now) => ({
          revision,
          result: readModel(state, command, data, { actor: who, now, revision }),
        }));
        send(response, 200, value);
      }
    } catch (error) {
      if (!request.complete) {
        response.setHeader("connection", "close");
        request.resume();
      }
      const issue = error instanceof Refusal ? error
        : error instanceof SyntaxError ? new Refusal("invalid-json", "malformed JSON", 400)
          : new Refusal("service-error", "ledger operation could not be completed", 500);
      send(response, issue.status, { error: { code: issue.code, message: issue.message } });
    }
  });
}
