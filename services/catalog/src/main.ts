import { postgresGames } from "./games.ts";
import { createCatalogServer } from "./server.ts";
import { setupTracing } from "./telemetry.ts";

await setupTracing();

const port = Number(process.env.PORT ?? 8080);
const databaseUrl = process.env.CATALOG_DATABASE_URL;
const serviceToken = process.env.CATALOG_SERVICE_TOKEN;
const deps = databaseUrl && serviceToken ? { games: postgresGames(databaseUrl), serviceToken } : undefined;

// Browser origins allowed to use the MCP server (comma-separated); agents and CLIs send none and are always allowed.
const allowedOrigins = (process.env.MCP_ALLOWED_ORIGINS ?? "").split(",").map((o) => o.trim()).filter(Boolean);
const perMinute = Number(process.env.MCP_REQUESTS_PER_MINUTE ?? 60);

const server = createCatalogServer(deps, { allowedOrigins, perMinute }).listen(port, () => {
  console.log(`catalog on :${port}${deps ? " (games API and MCP server at /mcp)" : " (health only: set CATALOG_DATABASE_URL and CATALOG_SERVICE_TOKEN)"}`);
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
