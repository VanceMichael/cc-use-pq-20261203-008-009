import { DatabaseSync } from "node:sqlite";
import { canonical, digest, fields, id, integer, object, requireThat } from "../rules.js";
import type { Actor, Context, Data } from "../rules.js";
import { emptyState } from "./state.js";
import type { State } from "./state.js";

export interface Write {
  key: string;
  command: string;
  data: Data;
  expected?: number;
}

export interface Outcome {
  revision: number;
  event: string;
  result: unknown;
}

interface Snapshot {
  state: State;
  revision: number;
  event: string;
  at: number;
}

interface EventBody {
  actor: Actor;
  at: number;
  command: string;
  key: string;
  revision: number;
  request: string;
  previous: string;
  result: string;
  state: string;
}

export interface EventRecord extends EventBody {
  hash: string;
}

export type Mutation = (state: State, command: string, data: Data, ctx: Context) => unknown;

const genesis = digest({ ledger: "terminal-freight", schema: 1 });

export function decodeWrite(value: unknown): Write {
  const input = object(value);
  fields(input, ["key", "command", "data", "expected"]);
  return {
    key: id(input.key, "request key"),
    command: id(input.command, "command"),
    data: object(input.data, "command data"),
    ...(input.expected === undefined ? {} : { expected: integer(input.expected, "expected revision") }),
  };
}

export function verifySnapshot(snapshot: Snapshot, events: EventRecord[]): string[] {
  let previous = genesis;
  let lastTime = 0;
  const faults: string[] = [];
  events.forEach((entry, index) => {
    const { hash, ...body } = entry;
    if (body.previous !== previous || digest(body) !== hash || body.revision !== index + 1 || body.at < lastTime) {
      faults.push("invalid event " + body.revision);
    }
    previous = hash;
    lastTime = body.at;
  });
  if (snapshot.revision !== events.length || snapshot.event !== previous || snapshot.at !== lastTime) {
    faults.push("snapshot chain position");
  }
  if (events.length && events.at(-1)?.state !== digest(snapshot.state)) {
    faults.push("snapshot content");
  }
  return faults;
}

export class Store {
  private db: DatabaseSync;

  constructor(path: string, private readonly clock: () => number = Date.now) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS snapshot (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1),
        revision INTEGER NOT NULL,
        at INTEGER NOT NULL,
        event TEXT NOT NULL,
        state TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        revision INTEGER PRIMARY KEY,
        hash TEXT NOT NULL UNIQUE,
        body TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS receipts (
        scope TEXT NOT NULL,
        key TEXT NOT NULL,
        request TEXT NOT NULL,
        reply TEXT NOT NULL,
        PRIMARY KEY (scope,key)
      );
    `);
    this.db.prepare("INSERT OR IGNORE INTO snapshot VALUES (1,0,0,?,?)").run(genesis, canonical(emptyState()));
  }

  private snapshot(): Snapshot {
    const row = this.db.prepare("SELECT revision, at, event, state FROM snapshot WHERE singleton=1").get()!;
    return { revision: Number(row.revision), at: Number(row.at), event: String(row.event),
      state: JSON.parse(String(row.state)) as State };
  }

  query<T>(read: (state: State, revision: number, at: number) => T): T {
    const current = this.snapshot();
    return read(current.state, current.revision, Math.max(current.at, this.clock()));
  }

  write(actor: Actor, write: Write, mutate: Mutation): Outcome {
    const scope = canonical(actor);
    const request = digest(write);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const prior = this.db.prepare("SELECT request, reply FROM receipts WHERE scope=? AND key=?").get(scope, write.key);
      if (prior) {
        requireThat(prior.request === request, "request-key-reused", write.key);
        const value = JSON.parse(String(prior.reply)) as Outcome;
        this.db.exec("COMMIT");
        return value;
      }
      const current = this.snapshot();
      requireThat(write.expected === undefined || write.expected === current.revision,
        "stale-revision", "ledger revision has changed");
      const revision = current.revision + 1;
      const now = Math.max(current.at, integer(this.clock(), "server time"));
      const result = mutate(current.state, write.command, write.data, { actor, now, revision });
      const event: EventBody = {
        actor, at: now, command: write.command, key: write.key, revision, request,
        previous: current.event, result: digest(result), state: digest(current.state),
      };
      const hash = digest(event);
      const reply = { revision, event: hash, result };
      this.db.prepare("INSERT INTO events VALUES (?,?,?)").run(revision, hash, canonical(event));
      this.db.prepare("UPDATE snapshot SET revision=?,at=?,event=?,state=? WHERE singleton=1")
        .run(revision, now, hash, canonical(current.state));
      this.db.prepare("INSERT INTO receipts VALUES (?,?,?,?)").run(scope, write.key, request, canonical(reply));
      this.db.exec("COMMIT");
      return reply;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  inspect(): { state: State; events: EventRecord[]; faults: string[] } {
    this.db.exec("BEGIN");
    try {
      const current = this.snapshot();
      const events = this.db.prepare("SELECT hash,body FROM events ORDER BY revision").all()
        .map(row => ({ ...JSON.parse(String(row.body)), hash: String(row.hash) } as EventRecord));
      const faults = verifySnapshot(current, events);
      const saved = this.db.prepare("SELECT scope,key,request,reply FROM receipts").all();
      const byRequest = new Map(saved.map(row => [canonical([row.scope, row.key]), row]));
      for (const entry of events) {
        const row = byRequest.get(canonical([canonical(entry.actor), entry.key]));
        requireThat(row, "missing-idempotency-receipt", entry.key, 500);
        const reply = JSON.parse(String(row.reply)) as Outcome;
        if (row.request !== entry.request || reply.revision !== entry.revision || reply.event !== entry.hash
          || digest(reply.result) !== entry.result) {
          faults.push("write receipt " + entry.revision);
        }
      }
      if (saved.length !== events.length) {
        faults.push("write receipt count");
      }
      this.db.exec("COMMIT");
      return { state: current.state, events, faults };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}
