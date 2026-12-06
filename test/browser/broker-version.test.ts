import assert from "node:assert/strict";
import { once } from "node:events";
import { createConnection, createServer } from "node:net";
import path from "node:path";
import test from "node:test";
import { BrowserClient } from "../../extensions/browser/broker/client.ts";
import { BROKER_PROTOCOL_VERSION, brokerPaths, receive } from "../../extensions/browser/broker/protocol.ts";
import { isolateBrokers } from "./helpers.ts";

test("a new client rejects an unversioned or mismatched broker before sending browser operations", async t => {
  const root = await isolateBrokers(t);
  const source = { browser: "chromium" as const, profileDir: path.join(root, "profile"), headless: true };
  const { socket } = await brokerPaths(source);
  const requests: string[] = [];
  let reply: number | null = null;
  const server = createServer(connection => {
    receive(connection, message => {
      const request = message as { id: number; method: string };
      requests.push(request.method);
      connection.write(JSON.stringify({ id: request.id, result: reply }) + "\n");
    });
  });
  server.listen(socket);
  await once(server, "listening");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  for (const version of [null, BROKER_PROTOCOL_VERSION + 1]) {
    reply = version;
    const client = new BrowserClient({ source, session: "client" });
    try {
      await assert.rejects(client.list(), /Browser broker protocol mismatch.*reload sessions running old code/);
    } finally { await client.close(); }
  }
  assert.deepEqual(requests, ["hello", "hello"]);
});

test("a new broker rejects old clients at hello and still serves compatible clients", async t => {
  const root = await isolateBrokers(t);
  const source = { browser: "chromium" as const, profileDir: path.join(root, "profile"), headless: true };
  const client = new BrowserClient({ source, session: "current", idleMs: 100 });
  t.after(() => client.close());
  // Release a nonexistent lease to start the broker without launching a browser.
  assert.equal(await client.request("release", { lease: 0 }), null);
  const peer = createConnection((await brokerPaths(source)).socket);
  await once(peer, "connect");
  try {
    const request = (id: number, method: string, params: object) => {
      const response = once(peer, "data").then(([data]) => JSON.parse(String(data)));
      peer.write(JSON.stringify({ id, method, params }) + "\n");
      return response;
    };
    for (const version of [undefined, BROKER_PROTOCOL_VERSION - 1]) {
      const result = await request(1, "hello", { version, session: "old", headless: true, x11Display: null });
      assert.match(result.error.message, /Browser broker protocol mismatch/);
      const notJoined = await request(2, "release", { lease: 0 });
      assert.match(notJoined.error.message, /Say hello first/);
    }
    assert.equal(await client.request("release", { lease: 0 }), null);
  } finally { peer.destroy(); }
});
