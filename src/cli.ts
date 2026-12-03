import { Store } from "./ledger/sqlite.js";
import { freightServer } from "./http.js";
import { inspectState } from "./ledger/audit.js";
import { acceptance } from "./operations/acceptance.js";
import { integer } from "./rules.js";

async function main(): Promise<void> {
  const mode = process.argv[2] ?? "acceptance";
  const path = process.argv[3] ?? "./freight.sqlite";
  if (mode === "acceptance") {
    await acceptance();
    return;
  }
  if (mode === "verify") {
    const store = new Store(path);
    try {
      const inspected = store.inspect();
      const issues = inspectState(inspected.state);
      const ok = inspected.faults.length === 0 && issues.length === 0;
      console.log(JSON.stringify({ ok, issues, chainFaults: inspected.faults }, null, 2));
      if (!ok) {
        process.exitCode = 1;
      }
    } finally {
      store.close();
    }
    return;
  }
  if (mode !== "serve") {
    throw new Error("Expected serve, acceptance or verify");
  }
  const port = integer(Number(process.env.PORT ?? 3040), "port", 1, 65535);
  const store = new Store(path);
  const server = freightServer(store);
  const stop = () => server.close(() => store.close());
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  server.once("error", error => {
    store.close();
    console.error(error.message);
    process.exitCode = 1;
  });
  server.listen(port, "127.0.0.1", () => {
    console.log("货运台账监听 127.0.0.1:" + port);
  });
}

await main();
