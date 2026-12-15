import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import type { GameFilters, GameRules } from "../src/games.ts";
import { rateLimiter } from "../src/mcp.ts";
import { createCatalogServer } from "../src/server.ts";

const HEADS_UP: GameRules = {
  slug: "heads-up", name: "Heads Up", min_players: 3, max_players: 16, minutes: 15,
  summary: "Shout clues for the word on the TV.", rules: ["One player guesses.", "Everyone else gives clues."],
};
const seen: GameFilters[] = [];
let failing = false;
const games = {
  async list(filters: GameFilters) {
    if (failing) throw new Error("database down");
    seen.push(filters);
    return [HEADS_UP].filter((g) => !filters.minutes || g.minutes <= filters.minutes).map(({ rules: _, ...g }) => g);
  },
  async rules(slug: string) {
    return slug === "heads-up" ? HEADS_UP : null;
  },
  async close() {},
};

const server = createCatalogServer({ games, serviceToken: "test-token" }, { allowedOrigins: ["https://ok.example"], perMinute: 40 });
let base = "";
before(async () => {
  await new Promise<void>((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

const JSON_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };

async function rpc(message: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(`${base}/mcp`, {
    method: "POST", headers: { ...JSON_HEADERS, ...headers }, body: JSON.stringify(message),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers };
}
const call = (name: string, args: unknown, id = 1) =>
  rpc({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

test("the MCP SDK's own client connects, lists both tools and calls them", async () => {
  const client = new Client({ name: "gamenight-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  assert.equal(client.getServerVersion()?.name, "gamenight");
  assert.match(client.getInstructions() ?? "", /search_games/);

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["get_rules", "search_games"]);
  assert.ok(tools.every((t) => t.annotations?.readOnlyHint === true), "both tools say they're read-only");

  const found = await client.callTool({ name: "search_games", arguments: { players: 8, minutes: 30 } });
  assert.equal(found.isError, undefined);
  assert.equal((found.structuredContent as { games: { slug: string }[] }).games[0].slug, "heads-up");
  assert.match((found.content as { text: string }[])[0].text, /Heads Up \(heads-up\): 3-16 players/);

  const rules = await client.callTool({ name: "get_rules", arguments: { slug: "heads-up" } });
  assert.match((rules.content as { text: string }[])[0].text, /1\. One player guesses\.\n2\. Everyone else gives clues\./);
  await client.close();
});

test("initialize agrees a protocol version, falling back to the newest it knows", async () => {
  const init = (protocolVersion: string) => rpc({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion, capabilities: {}, clientInfo: { name: "t", version: "1" } },
  });
  assert.equal((await init("2025-06-18")).body.result.protocolVersion, "2025-06-18");
  assert.equal((await init("1999-01-01")).body.result.protocolVersion, "2025-11-25");
  assert.deepEqual((await init("2025-11-25")).body.result.capabilities, { tools: { listChanged: false } });
});

test("search_games passes only valid filters to the catalogue", async () => {
  const result = (await call("search_games", { players: 5 })).body.result;
  assert.deepEqual(seen.at(-1), { players: 5 });
  assert.equal(result.structuredContent.games.length, 1);
  assert.equal((await call("search_games", { minutes: 10 })).body.result.content[0].text,
    "No gamenight game fits that. Try more time or a different group size.");

  for (const args of [{ players: 0 }, { players: 17 }, { players: 2.5 }, { players: "8" }, { minutes: 601 }, { genre: "x" }]) {
    const before = seen.length;
    const reply = (await call("search_games", args)).body.result;
    assert.equal(reply.isError, true, JSON.stringify(args));
    assert.equal(seen.length, before, `${JSON.stringify(args)} never reaches the database`);
  }
});

test("get_rules refuses a slug that isn't one, and says when a game doesn't exist", async () => {
  for (const slug of ["Heads-Up", "heads_up", "'; drop table", "a".repeat(41), 7]) {
    assert.equal((await call("get_rules", { slug })).body.result.isError, true, String(slug));
  }
  const missing = (await call("get_rules", { slug: "mafia" })).body.result;
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /no gamenight game called "mafia"/);
});

test("protocol errors use JSON-RPC's codes", async () => {
  assert.equal((await call("delete_games", {})).body.error.code, -32602);
  assert.equal((await rpc({ jsonrpc: "2.0", id: 2, method: "resources/list" })).body.error.code, -32601);
  assert.equal((await rpc([{ jsonrpc: "2.0", id: 3, method: "ping" }])).body.error.code, -32600, "no batches");
  assert.equal((await rpc({ id: 4, method: "ping" })).body.error.code, -32600, "needs jsonrpc 2.0");
  assert.deepEqual((await rpc({ jsonrpc: "2.0", id: "p", method: "ping" })).body.result, {});
  const bad = await fetch(`${base}/mcp`, { method: "POST", headers: JSON_HEADERS, body: "{not json" });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error.code, -32700);
});

test("a notification gets 202 and no body", async () => {
  const reply = await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(reply.status, 202);
  assert.equal(reply.body, null);
});

test("only POST, only JSON, only small messages, only known protocol versions", async () => {
  const get = await fetch(`${base}/mcp`);
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("allow"), "POST");
  assert.equal((await fetch(`${base}/mcp`, { method: "DELETE" })).status, 405);
  const form = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" });
  assert.equal(form.status, 415);
  const huge = await fetch(`${base}/mcp`, {
    method: "POST", headers: JSON_HEADERS,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(20_000) } }),
  });
  assert.equal(huge.status, 413);
  assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { "mcp-protocol-version": "2099-01-01" })).status, 400);
});

test("a browser page on another site is refused; an allowed origin and no origin are not", async () => {
  const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
  assert.equal((await rpc(ping, { origin: "https://evil.example" })).status, 403);
  assert.equal((await rpc(ping, { origin: "https://ok.example" })).status, 200);
  assert.equal((await rpc(ping)).status, 200);
});

test("a database failure is an internal error, not a crash", async () => {
  failing = true;
  try {
    const reply = await call("search_games", {}, 9);
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.body.error, { code: -32603, message: "catalogue unavailable" });
    assert.equal(reply.body.id, 9);
  } finally {
    failing = false;
  }
});

test("the rate limit allows a burst, then 429 with Retry-After, then resets", () => {
  let now = 0;
  const limit = rateLimiter(3, 60_000, () => now);
  assert.deepEqual([1, 2, 3].map(() => limit("a").allowed), [true, true, true]);
  const over = limit("a");
  assert.equal(over.allowed, false);
  assert.equal(over.retryAfter, 60);
  assert.equal(limit("b").allowed, true, "per client");
  now = 60_000;
  assert.equal(limit("a").allowed, true, "a new minute");
});

test("the server answers 429 once a client goes over the limit", async () => {
  const tight = createCatalogServer({ games, serviceToken: "t" }, { perMinute: 2 });
  await new Promise<void>((resolve) => tight.listen(0, resolve));
  try {
    const url = `http://127.0.0.1:${(tight.address() as AddressInfo).port}/mcp`;
    const ping = () => fetch(url, { method: "POST", headers: JSON_HEADERS, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' });
    assert.deepEqual([(await ping()).status, (await ping()).status], [200, 200]);
    const third = await ping();
    assert.equal(third.status, 429);
    assert.ok(Number(third.headers.get("retry-after")) > 0);
  } finally {
    tight.close();
  }
});
