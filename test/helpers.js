import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openStore } from "../src/store.js";
import { createWorld } from "../src/world-clients.js";
import { createServer } from "../src/server.js";
import { WorldError } from "../src/world.js";

/** Fake world services: records every call; `script(tool, args, facts)` may return a result or throw. */
export function fakeWorld(script = () => ({})) {
  const calls = [];
  const call = async (tool, args, facts) => {
    calls.push({ tool, args, facts });
    return script(tool, args, facts, calls.length);
  };
  return { calls, call, WorldError };
}

export async function startApp({ script, ticketHandler, attempts = 3 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tra-"));
  const store = openStore(dir);
  const fake = fakeWorld(script);
  const world = createWorld({ call: fake.call, attempts, delayMs: 1 });
  const server = createServer({ store, world, version: "t1", ticketHandler });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const deliver = async (msg) => {
    const res = await fetch(base + "/deliver", { method: "POST", body: JSON.stringify(msg), headers: { "content-type": "application/json" } });
    return { status: res.status, body: await res.json() };
  };
  const stop = async () => {
    await new Promise((r) => server.close(r));
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { base, deliver, stop, calls: fake.calls, store, dir };
}

export const msg = (request_id, kind, payload = {}, virtual_now = "2026-03-01T10:00:00Z") =>
  ({ request_id, kind, virtual_now, payload, attempt: 1 });
