/**
 * gamenight's public MCP server: two read-only tools over the game catalogue, so any AI agent can ask "what can 8 of
 * us play in 30 minutes?" or "how do you play Heads Up?". It speaks MCP's Streamable HTTP transport, stateless, with
 * plain JSON responses (no sessions, no server-sent events): each POST is one JSON-RPC message.
 *
 * Written here rather than with the MCP SDK, which brings 17 packages (Express, Hono, a JWT library) to serve two
 * read-only tools; the SDK's own client checks this server in the tests. It reads only catalog.games, as catalog_svc,
 * and never touches rooms, games in play or players.
 */
import type { GameStore } from "./games.ts";

/** Newest first: what we answer when a client asks for a version we don't know. */
export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];

const SERVER_INFO = { name: "gamenight", title: "gamenight game catalogue", version: "1.0.0" };

const INSTRUCTIONS =
  "gamenight is a set of AI-hosted party games played on a TV and phones. Use search_games to find games for a " +
  "group size and time, and get_rules to explain how one is played. Both are read-only.";

const GAME_SCHEMA = {
  type: "object",
  properties: {
    slug: { type: "string" },
    name: { type: "string" },
    min_players: { type: "integer" },
    max_players: { type: "integer" },
    minutes: { type: "integer", description: "About how long a game takes" },
    summary: { type: "string" },
  },
  required: ["slug", "name", "min_players", "max_players", "minutes", "summary"],
};

export const TOOLS = [
  {
    name: "search_games",
    title: "Search games",
    description:
      "Find gamenight's party games that suit a group: how many players, and at most how many minutes. Both are " +
      "optional; with neither, it lists every game.",
    inputSchema: {
      type: "object",
      properties: {
        players: { type: "integer", minimum: 1, maximum: 16, description: "How many people will play" },
        minutes: { type: "integer", minimum: 1, maximum: 600, description: "The most time the game should take" },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: { games: { type: "array", items: GAME_SCHEMA } },
      required: ["games"],
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "get_rules",
    title: "Get a game's rules",
    description: "How to play one of gamenight's games, step by step. slug comes from search_games, e.g. \"heads-up\".",
    inputSchema: {
      type: "object",
      properties: { slug: { type: "string", pattern: "^[a-z][a-z-]{1,39}$", description: "The game's slug" } },
      required: ["slug"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: { ...GAME_SCHEMA.properties, rules: { type: "array", items: { type: "string" } } },
      required: [...GAME_SCHEMA.required, "rules"],
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
];

type Id = string | number;
export type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: Id | null; result: unknown }
  | { jsonrpc: "2.0"; id: Id | null; error: { code: number; message: string } };

const ok = (id: Id, result: unknown): JsonRpcResponse => ({ jsonrpc: "2.0", id, result });
export const rpcError = (id: Id | null, code: number, message: string): JsonRpcResponse =>
  ({ jsonrpc: "2.0", id, error: { code, message } });

/** A tool's own failure (bad input, unknown game): the model reads it and can try again. */
const toolError = (text: string) => ({ content: [{ type: "text", text }], isError: true });

type Args = Record<string, unknown>;

/** A whole number in range, or undefined when absent; a string message when present but wrong. */
function wholeNumber(args: Args, key: string, max: number): number | undefined | string {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= max
    ? (value as number)
    : `${key} must be a whole number from 1 to ${max}`;
}

function unexpected(args: Args, allowed: string[]): string | null {
  const extra = Object.keys(args).filter((k) => !allowed.includes(k));
  return extra.length ? `unexpected argument${extra.length > 1 ? "s" : ""}: ${extra.join(", ")}` : null;
}

async function callTool(name: string, args: Args, store: GameStore) {
  if (name === "search_games") {
    const problem = unexpected(args, ["players", "minutes"]);
    const players = wholeNumber(args, "players", 16);
    const minutes = wholeNumber(args, "minutes", 600);
    for (const p of [problem, players, minutes]) if (typeof p === "string") return toolError(p);
    const games = await store.list({
      ...(players ? { players: players as number } : {}),
      ...(minutes ? { minutes: minutes as number } : {}),
    });
    const text = games.length
      ? games.map((g) => `${g.name} (${g.slug}): ${g.min_players}-${g.max_players} players, about ${g.minutes} minutes. ${g.summary}`).join("\n")
      : "No gamenight game fits that. Try more time or a different group size.";
    return { content: [{ type: "text", text }], structuredContent: { games } };
  }
  if (name === "get_rules") {
    const problem = unexpected(args, ["slug"]);
    if (problem) return toolError(problem);
    const slug = args.slug;
    if (typeof slug !== "string" || !/^[a-z][a-z-]{1,39}$/.test(slug)) {
      return toolError('slug must be a game\'s slug from search_games, e.g. "heads-up"');
    }
    const game = await store.rules(slug);
    if (!game) return toolError(`There's no gamenight game called "${slug}". search_games lists them.`);
    const text = `${game.name}: ${game.min_players}-${game.max_players} players, about ${game.minutes} minutes.\n` +
      game.rules.map((rule, i) => `${i + 1}. ${rule}`).join("\n");
    return { content: [{ type: "text", text }], structuredContent: game };
  }
  return null;
}

/**
 * One JSON-RPC message in, its response out; null for a notification or a response, which get no reply. A tool that
 * fails on the database throws, and the HTTP layer answers with an internal error.
 */
export async function handleMessage(message: unknown, store: GameStore): Promise<JsonRpcResponse | null> {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return rpcError(null, -32600, "send one JSON-RPC message (batches are not supported)");
  }
  const { jsonrpc, id, method, params } = message as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
  const validId = typeof id === "string" || (typeof id === "number" && Number.isInteger(id));
  if (jsonrpc !== "2.0") return rpcError(validId ? (id as Id) : null, -32600, "not a JSON-RPC 2.0 message");
  if (typeof method !== "string") {
    // A response from the client (we never send requests to it), or nonsense.
    return id !== undefined && ("result" in message || "error" in message) ? null : rpcError(null, -32600, "missing method");
  }
  if (id === undefined) return null; // a notification, such as notifications/initialized
  if (!validId) return rpcError(null, -32600, "id must be a string or a whole number");
  const p = (params && typeof params === "object" ? params : {}) as Args;

  switch (method) {
    case "initialize": {
      const asked = typeof p.protocolVersion === "string" ? p.protocolVersion : "";
      return ok(id as Id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return ok(id as Id, {});
    case "tools/list":
      return ok(id as Id, { tools: TOOLS });
    case "tools/call": {
      const name = p.name;
      const args = p.arguments ?? {};
      if (typeof name !== "string") return rpcError(id as Id, -32602, "tools/call needs a tool name");
      if (!args || typeof args !== "object" || Array.isArray(args)) return rpcError(id as Id, -32602, "arguments must be an object");
      const result = await callTool(name, args as Args, store);
      return result ? ok(id as Id, result) : rpcError(id as Id, -32602, `unknown tool: ${name}`);
    }
    default:
      return rpcError(id as Id, -32601, `method not found: ${method}`);
  }
}

/** A fixed-window limit per client address: enough for an agent, not for a flood. */
export function rateLimiter(limit: number, windowMs: number, now = () => Date.now()) {
  const windows = new Map<string, { start: number; count: number }>();
  return (key: string): { allowed: boolean; retryAfter: number } => {
    const t = now();
    if (windows.size > 10_000) {
      for (const [k, w] of windows) if (t - w.start >= windowMs) windows.delete(k);
    }
    const w = windows.get(key);
    if (!w || t - w.start >= windowMs) {
      windows.set(key, { start: t, count: 1 });
      return { allowed: true, retryAfter: 0 };
    }
    w.count += 1;
    return { allowed: w.count <= limit, retryAfter: Math.ceil((w.start + windowMs - t) / 1000) };
  };
}
