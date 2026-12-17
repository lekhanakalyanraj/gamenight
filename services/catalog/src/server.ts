import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import type { GameFilters, GameStore } from "./games.ts";
import { handleMessage, PROTOCOL_VERSIONS, rateLimiter, rpcError } from "./mcp.ts";
import { withRequestSpan } from "./telemetry.ts";

/** The biggest MCP message we read: a tool call is a few hundred bytes. */
const MAX_BODY = 16 * 1024;

export type McpOptions = {
  /** Browser origins allowed to call /mcp. Requests without an Origin (agents, CLIs) are always allowed. */
  allowedOrigins?: string[];
  /** Requests per client address per minute. */
  perMinute?: number;
};

/** The request body as text, or null once it passes the limit (the rest is not read). */
async function readBody(request: IncomingMessage, limit: number): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > limit) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function json(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

/** Constant-time comparison, so response timing can't reveal how much of a token was right. */
function tokenMatches(header: string | undefined, token: string): boolean {
  const given = Buffer.from(header?.replace(/^Bearer /, "") ?? "");
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** A positive whole number up to max, or undefined when absent; null when present but invalid. */
function count(value: string | null, max: number): number | undefined | null {
  if (value === null || value === "") return undefined;
  return /^\d{1,3}$/.test(value) && Number(value) >= 1 && Number(value) <= max ? Number(value) : null;
}

/**
 * The catalog's HTTP server. /healthz is open; /v1/games needs the internal service token (the agents call it to
 * suggest games); /mcp is the public, read-only MCP server for outside agents (mcp.ts), limited per client address.
 */
export function createCatalogServer(deps?: { games: GameStore; serviceToken: string }, mcp: McpOptions = {}): Server {
  const allowedOrigins = new Set(mcp.allowedOrigins ?? []);
  const limit = rateLimiter(mcp.perMinute ?? 60, 60_000);
  return createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://catalog");
    if (request.method === "GET" && url.pathname === "/healthz") {
      return json(response, 200, { status: "ok", service: "catalog" });
    }
    if (url.pathname === "/mcp" && deps) {
      return withRequestSpan(request, "/mcp", async (span) => {
        // Stateless and JSON-only: no server-sent event stream to GET and no session to DELETE.
        if (request.method !== "POST") {
          response.setHeader("Allow", "POST");
          return json(response, 405, rpcError(null, -32000, "POST one JSON-RPC message"));
        }
        // A web page on another site must not reach this through someone's browser (DNS rebinding).
        const origin = request.headers.origin;
        if (origin && !allowedOrigins.has(origin)) return json(response, 403, rpcError(null, -32000, "origin not allowed"));
        // The socket's own address: a forwarded-for header is the client's to forge.
        const verdict = limit(request.socket.remoteAddress ?? "unknown");
        if (!verdict.allowed) {
          response.setHeader("Retry-After", String(verdict.retryAfter));
          return json(response, 429, rpcError(null, -32000, "too many requests, slow down"));
        }
        const version = request.headers["mcp-protocol-version"];
        if (typeof version === "string" && !PROTOCOL_VERSIONS.includes(version)) {
          return json(response, 400, rpcError(null, -32000, `unsupported MCP protocol version: ${version}`));
        }
        if (!/^application\/json\b/i.test(request.headers["content-type"] ?? "")) {
          return json(response, 415, rpcError(null, -32000, "send application/json"));
        }
        const body = await readBody(request, MAX_BODY);
        if (body === null) return json(response, 413, rpcError(null, -32000, "message too large"));
        let message: unknown;
        try {
          message = JSON.parse(body);
        } catch {
          return json(response, 400, rpcError(null, -32700, "not valid JSON"));
        }
        const params = (message as { params?: { name?: unknown } } | null)?.params;
        if (typeof params?.name === "string") span.setAttribute("gamenight.mcp.tool", params.name.slice(0, 40));
        try {
          const reply = await handleMessage(message, deps.games);
          if (!reply) {
            response.writeHead(202);
            return response.end();
          }
          return json(response, 200, reply);
        } catch (error) {
          console.error("catalog: MCP request failed", error);
          const id = (message as { id?: unknown }).id;
          return json(response, 200, rpcError(typeof id === "string" || typeof id === "number" ? id : null, -32603, "catalogue unavailable"));
        }
      });
    }
    if (request.method === "GET" && url.pathname === "/v1/games" && deps) {
      return withRequestSpan(request, "/v1/games", async (span) => {
        if (!tokenMatches(request.headers.authorization, deps.serviceToken)) {
          return json(response, 401, { error: "unauthorized" });
        }
        const filters: GameFilters = {};
        const players = count(url.searchParams.get("players"), 16);
        const minutes = count(url.searchParams.get("minutes"), 600);
        if (players === null || minutes === null) {
          return json(response, 400, { error: "players must be 1-16 and minutes 1-600" });
        }
        if (players) filters.players = players;
        if (minutes) filters.minutes = minutes;
        try {
          const games = await deps.games.list(filters);
          span.setAttribute("gamenight.games", games.length);
          return json(response, 200, { games });
        } catch (error) {
          console.error("catalog: listing games failed", error);
          return json(response, 503, { error: "catalogue unavailable" });
        }
      });
    }
    return json(response, 404, { error: "not found" });
  });
}
