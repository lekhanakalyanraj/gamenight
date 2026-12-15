import assert from "node:assert/strict";
import { test } from "node:test";

import { postgresGames } from "../src/games.ts";

// Against the local Supabase database as catalog_svc (skipped when it isn't running).
const url = process.env.CATALOG_DATABASE_URL ?? "postgresql://catalog_svc:local-dev-catalog@127.0.0.1:55422/postgres";

test("the catalogue reads real games as catalog_svc", async (t) => {
  const games = postgresGames(url);
  t.after(() => games.close());
  let all;
  try {
    all = await games.list({});
  } catch {
    t.skip("local Supabase database not running");
    return;
  }
  assert.deepEqual(all.map((g) => g.slug).sort(), ["heads-up", "quiz-night", "undercover"]);
  const short = await games.list({ players: 4, minutes: 20 });
  assert.ok(!short.some((g) => g.slug === "quiz-night"), "Quiz Night takes 25 minutes");
});

test("every game in the catalogue has its rules, and an unknown slug has none", async (t) => {
  const games = postgresGames(url);
  t.after(() => games.close());
  let all;
  try {
    all = await games.list({});
  } catch {
    t.skip("local Supabase database not running");
    return;
  }
  for (const game of all) {
    const rules = await games.rules(game.slug);
    assert.ok(rules && rules.rules.length >= 3, `${game.slug} has its rules`);
  }
  assert.equal(await games.rules("mafia"), null);
});
