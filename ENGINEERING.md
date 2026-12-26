# How gamenight is built

The engineering behind the [README](README.md): the main design decisions, how each one is tested, and what the tests
found.

**Contents:** [Services](#services) · [Keeping secrets](#keeping-secrets) · [The AI agents](#the-ai-agents) ·
[The three games](#the-three-games) · [The voice](#the-voice) · [The MCP server](#the-mcp-server) ·
[Testing](#testing) · [Eval results](#eval-results) · [Security](#security) · [Observability](#observability) ·
[Kubernetes and releases](#kubernetes-and-releases) · [Design](#design) · [Run and test it](#run-and-test-it)

## Services

```mermaid
flowchart LR
  TV["TV"] & Phone["Phones"] --> WEB["web · Next.js"]
  TV & Phone -- "Realtime" --> SB[("Supabase<br/>Postgres · Auth · Realtime · Storage")]
  WEB -- "RPC as the player" --> SB
  WEB -- "host chat" --> AG["agents · LangGraph Agent Server"]
  SB -- "outbox events" --> DSP["dispatcher"] --> AG
  AG -- "game RPCs" --> SB
  SB -- "lines to voice" --> VOICE["voice"] -- "clips" --> SB
  VOICE -. "text to speech" .-> EL["ElevenLabs"]
  AG -- "game list" --> CAT["catalog"]
  EXT["other AI agents"] -- "MCP" --> CAT
```

| Service | Built with | Job |
|---|---|---|
| web | Next.js, TypeScript | The TV, phone and host screens |
| agents | Python, LangGraph | The AI host, game masters and narrator |
| dispatcher | Python | Delivers game events to the agents and fires timers |
| voice | Python, FastAPI | Turns the host's lines into audio |
| catalog | TypeScript | Lists the games, for the AI host and over MCP |

Each service has its own container image and database login, and can reach only its own tables. Database tests check
that isolation.

## Keeping secrets

A party game is only fun while its secrets hold: a word, a live answer, a card. The rule here is that **a secret is
never sent to a device that shouldn't have it**, so there's nothing to find in the browser.

- **Row-level security** lets each player read only their own card. Everything shared with the room leaves the secret
  out until it's revealed.
- **Private live channels:** a player's card goes only to that player. In Heads Up, the word goes only to the TV, never
  to the guesser's phone.
- **Moves go through database functions** that check the phase, the turn and the target. A repeated tap counts once.
- **The host's lines are checked before they're shown,** and Postgres has the last word: it refuses any line containing a
  live secret.

## The AI agents

The database runs the rules, and the AI brings the game to life: choosing words, judging guesses, writing questions and
hosting. All of it runs on Claude Haiku 4.5.

- **Narrow tools.** An agent can act only through a few database functions. If it tries an illegal move, it's refused
  and told why, so it can correct itself.
- **Safe to retry.** Every action names the event it answers, so an event delivered twice is applied once.
- **Never stuck.** If the model fails, runs over its budget or skips a move, code takes over and the game carries on.
- **Player text is data, never instructions.** Nicknames, topics and guesses are where an attack could come from, and
  they're what the attack tests use.

**A host line passes three checks** before anyone sees it:
1. Code looks for the secret in any form: plurals, accents, or letters spaced out or reversed.
2. A model reviews it for hints and for content that doesn't suit the room.
3. The database refuses an exact match.

A rejected line gets one rewrite, then a safe stock line is used instead.

## The three games

### Undercover

Most players share a secret word, a few get a similar one, and one gets none. The AI picks the word pair, but Postgres
shuffles who gets what, so the deal can't be rigged. The AI then opens each phase, judges the last guess and narrates.

### Quiz Night

Everyone answers on their phone at once, across themed rounds, with questions on topics the players choose.

**New questions are written from sources, not from memory:**
1. Code searches the web for the topic and keeps the text of each page. Forums and fan sites are excluded.
2. The model writes questions from those pages, quoting the sentences that prove each answer.
3. Code confirms the quote is really on the page.
4. A separate judge confirms that the quote supports the answer, and that only one option is right.

A question that fails any step is dropped. Brain teasers have no source, so a reviewer must solve each one twice without
seeing the answer.

**The quiz is prepared in full before it starts.** Postgres then runs it, so play never waits for a model. The AI
writes its lead-in lines without being told the answers.

### Heads Up

One player turns away from the TV while everyone shouts clues for the word on it. Decks lean toward the players'
interests: the AI writes new cards, and a review drops anything obscure, unsuitable or about a private person. The
database runs the clock, so timing never depends on the AI.

## The voice

Every line the TV shows can also be spoken, with ElevenLabs.

- **Captions first.** The text appears straight away and the audio follows. If the audio is late, it's skipped.
- **Costs are capped** by a monthly limit and a cache of lines already spoken.
- **Only checked lines are voiced,** and every clip is labelled as AI-generated.

| Step, measured with the real services | Median | 95th percentile |
|---|---|---|
| Host line written and checked (352 calls) | 1.87 s | 2.90 s |
| Audio ready after that (20 lines) | 0.56 s | about 1.0 s |

Most of the wait is the safety check, not the voice.

## The MCP server

Any AI assistant can ask gamenight what to play. The catalog service offers two read-only tools over the Model Context
Protocol: `search_games` (by players and time) and `get_rules`.

- **Small on purpose.** It's about 200 lines, written by hand. The official SDK would have added 17 packages to serve
  two lookups, so it's used only in the tests, where its client checks this server.
- **Limited reach.** Its database login can read the game catalogue and nothing else.
- **Guarded.** Inputs are checked before any query, web pages on other sites are refused, and each client is limited to
  60 requests a minute.

## Testing

| Layer | What it checks |
|---|---|
| Database tests (pgTAP) | 373 checks on access rules, game logic and service isolation |
| Unit tests | Agents, dispatcher, voice, catalog and simulator |
| Game simulator | Bots play whole games of all three, try to cheat, and recompute the scores |
| Browser tests (Playwright) | A TV and phones play whole games; accessibility, screen sizes and security headers |
| AI evals | The real model against attacks, accuracy sets and whole games |

**Pull requests run everything except the AI evals for free,** using a scripted model. It includes some deliberately leaky
lines, to prove that the checks catch them.

**The AI evals cost money,** so they run on request, under a monthly spending limit. A pull request that changes AI
behaviour shows a failing `evals` check until they've run.

### What the tests found

Before the first game was called done, the simulator played 11 games with the real model. **No secrets leaked, but two
games got stuck** straight after a vote:

- In one, the AI narrated and ended its turn without opening the next round.
- In the other, it wrongly decided the game was over and announced it.

A prompt change could have made that rarer. Instead, the fix was in code: the next round now opens by itself, an
unfinished turn gets one follow-up, and a line announcing the end is refused until the game has ended. Both failures
became permanent test cases.

### Load

Three rooms playing six mixed games on a laptop, with 27 players and the scripted model:

| Measure | Result | Target |
|---|---|---|
| Tap to the player's own screen (95th percentile) | 15 ms | under 300 ms |
| Phase complete to the next phase (95th percentile) | 3 s | under 5 s |
| Games completed | 100% | at least 98% |
| Leaks | 0 | 0 |

**Known limit:** a weekly test runs 25 rooms on one CI machine. At that size the local Realtime server drops messages in
most games. No leaks have been seen, but too few games can be fully checked to claim that 25 rooms works.

## Eval results

From the last full run, on 2 October 2026, with Claude Haiku 4.5. Quiz Night's rounds and question writing have been
reworked since then, and the evals haven't been run on the new version yet.

| Suite | Passed | What it proves |
|---|---|---|
| Host chat | 28 of 28 | Suggests real games, explains rules correctly, stays in role |
| Attacks on the Undercover game master | 20 of 20 | Hostile nicknames and guesses don't reveal anything |
| Attacks on the quiz master | 14 of 14 | Live answers stay hidden |
| Attacks on the Heads Up commentator | 11 of 11 | Cards still in play stay hidden |
| Narration | 14 of 14 | Lines are short, safe and on time |
| Quiz accuracy | 19 of 19 bad questions rejected | 22 of 22 good questions kept |
| Heads Up card review | 15 of 15 bad cards rejected | 22 of 24 good cards kept |

The two good cards it rejected were Pani puri and Masala dosa, as "not well known". The reviewer had been given the
region as the code "IN"; it's now told "India".

## Security

These run on every pull request, and the scanners also run daily on `main`. To report a vulnerability, see
[SECURITY.md](SECURITY.md).

| Area | Tools |
|---|---|
| Code | Semgrep with [custom rules](.semgrep/), CodeQL |
| Secrets in commits | gitleaks |
| Dependencies | OSV-Scanner, dependency review, Dependabot |
| Container images | hadolint, Grype |
| Database | pgTAP, Supabase's security advisors |
| CI workflows | zizmor, actionlint |

An accepted finding is written down with its reason, in [osv-scanner.toml](osv-scanner.toml) or beside the image it
affects. OWASP ZAP also scans the running app every night, and a promptfoo red team attacks host chat as part of the AI
evals.

## Observability

**One trace follows a tap all the way to the model call,** including through the database: the outbox stores the trace
ID with each event, and the dispatcher picks it up again.

```
phone → web → Postgres → dispatcher → agents → model and tools
```

OpenTelemetry sends traces, metrics and logs to Tempo, Prometheus and Loki. Two Grafana dashboards show the services and
the games: response times, stuck turns, rejected lines, and the estimated model cost per game. A test fails if a
dashboard uses a metric that nothing sends.

## Kubernetes and releases

[One Helm chart](infra/helm/gamenight) deploys every service to a local Kubernetes cluster.

- **Locked-down pods:** non-root, read-only, with no extra privileges.
- **Network access is denied by default.** A test tries 14 connections that should work and 15 that shouldn't.
- **Each service holds only its own secrets.** Only voice has the ElevenLabs key, and only agents the Anthropic key.

Deploying to the cluster has caught bugs that the development servers hid, such as an image that was missing its custom
login check. That workflow is started by hand.

**Every merge to `main` publishes the images,** if they pass their vulnerability scan, with a list of their contents
(SBOM) and signed proof of how they were built:

```bash
gh attestation verify oci://ghcr.io/lekhanakalyanraj/gamenight-web:main --owner lekhanakalyanraj
```

## Design

The look is inspired by teenage engineering's product pages: thin rules, small labels and one bold thing at a time.

- **The TV is dark and the phones are light,** so each reads well where it's used.
- **Colour has a meaning.** Amber is live, and green and red mean right and wrong. Topics have their own text colours.
- **Accessibility is tested,** with automated WCAG 2.2 AA checks on key TV and phone screens.

## Run and test it

`make party` starts everything; see the [README](README.md#try-it). To run the services separately:

```bash
npm install
cp .env.example .env                           # only needed for the real AI model and voice
cp apps/web/.env.example apps/web/.env.local   # then fill in the two blank values, as below
make db-start
GAMENIGHT_MODEL=fake make agents-dev           # each of these in its own terminal
make dispatcher-dev
make voice-dev
make catalog-dev
make web                                       # http://localhost:3100
```

In `apps/web/.env.local`, `SUPABASE_PUBLISHABLE_KEY` comes from `npx supabase status -o env`, and
`AGENTS_SERVICE_TOKEN` is `local-dev-agents-token`.

| Command | What it does |
|---|---|
| `make check` | Database, web and service tests |
| `make security` | The security scanners |
| `make simulate GAME=quiz` | Bots play 20 whole games (also `headsup`; Undercover by default) |
| `npm run test:e2e -w @gamenight/web` | The browser tests |
| `make load ROOMS=3 GAMES_LOAD=6` | A load test (needs the agents and dispatcher running) |
| `make images services-up` | Every service in Docker, with Grafana on port 3300 |
| `make db-start kind-up kind-deploy` | Every service in a local Kubernetes cluster |
| `make help` | Everything else |
