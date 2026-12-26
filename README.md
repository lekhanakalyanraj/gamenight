# gamenight

[![ci](https://github.com/lekhanakalyanraj/gamenight/actions/workflows/ci.yml/badge.svg)](https://github.com/lekhanakalyanraj/gamenight/actions/workflows/ci.yml)
[![security](https://github.com/lekhanakalyanraj/gamenight/actions/workflows/security.yml/badge.svg)](https://github.com/lekhanakalyanraj/gamenight/actions/workflows/security.yml)
[![codeql](https://github.com/lekhanakalyanraj/gamenight/actions/workflows/codeql.yml/badge.svg)](https://github.com/lekhanakalyanraj/gamenight/actions/workflows/codeql.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/lekhanakalyanraj/gamenight/badge)](https://scorecard.dev/viewer/?uri=github.com/lekhanakalyanraj/gamenight)

**Party games for a living room, hosted by AI.** The TV runs the room, everyone plays on their phone, and AI agents
run the games and narrate them out loud. Three games: Undercover, Quiz Night and Heads Up.

It's a full system, end to end: web app, realtime database, AI agents, voice, tests and infrastructure.

**[How it works](#how-it-works)** · **[Highlights](#highlights)** · **[Tech stack](#tech-stack)** ·
**[Try it](#try-it)** · **[Engineering write-up](ENGINEERING.md)**

<p align="center">
  <img src=".github/readme/quiz-tv.webp" alt="Quiz Night on the TV" width="72%">
  &nbsp;
  <img src=".github/readme/quiz-phone.webp" alt="The same question on a phone" width="21%">
</p>

<table>
  <tr>
    <td width="33%"><img src=".github/readme/undercover-tv.webp" alt="Undercover on the TV"><br><sub><b>Undercover.</b> Each phone holds a secret word, face down until it's held.</sub></td>
    <td width="33%"><img src=".github/readme/headsup-tv.webp" alt="Heads Up on the TV"><br><sub><b>Heads Up.</b> The card is on the TV only; the guesser's phone never gets it.</sub></td>
    <td width="33%"><img src=".github/readme/lobby-tv.webp" alt="The TV lobby"><br><sub><b>Lobby.</b> Pair the TV by code, join by QR, and pick a quiz topic.</sub></td>
  </tr>
  <tr>
    <td align="center"><img src=".github/readme/undercover-phone.webp" alt="A phone: your turn" width="46%"></td>
    <td align="center"><img src=".github/readme/headsup-phone.webp" alt="The guesser's phone" width="46%"></td>
    <td align="center"><img src=".github/readme/lobby-phone.webp" alt="Picking a quiz topic on a phone" width="46%"></td>
  </tr>
</table>

## How it works

```mermaid
flowchart LR
  TV["TV"] & Phone["Phones"] --> WEB["web · Next.js"]
  TV & Phone -- "Realtime" --> SB[("Supabase<br/>Postgres · Auth · Realtime · Storage")]
  WEB -- "RPC as the player" --> SB
  SB -- "outbox events" --> DSP["dispatcher"] --> AG["agents · LangGraph"]
  AG -- "game RPCs" --> SB
  SB -- "lines" --> VOICE["voice"] -. "text to speech" .-> EL["ElevenLabs"]
```

1. A player taps. Postgres checks the move, updates the game and records an event.
2. The dispatcher hands that event to an AI game master, which moves the game on and writes the host's next line.
3. Every screen updates live, and the voice service speaks the line on the TV.

## Highlights

**The database guards the secrets and the rules, not the AI.** Party games depend on hidden information, so protecting it
isn't left to the screens or a prompt. Players can read only their own card, the agents can act only through checked
database functions, and every line the host says is checked before the TV shows it.

**Bots try to cheat on every pull request.** A simulator plays whole games while its bots try to read other players'
cards and slip in illegal moves. One leak fails the build.

**Quiz questions come with evidence.** Agents research each player's topic on the web. A question is kept only if its
supporting quote is really on the cited page and a separate AI judge agrees with the answer.

**The quiz never waits for a model.** Every question and host line is prepared before the quiz starts, then Postgres
runs it on its own clock.

**AI behaviour is tested like code.** Prompt-injection attacks, answer accuracy, narration and whole games are scored
against the real model. [Latest results](ENGINEERING.md#eval-results).

**Other AI agents can use it.** A read-only [MCP server](#use-it-from-an-ai-agent-mcp) tells any assistant which games
suit a group, and how to play them.

**It's built to run in production.** Five separate services, tracing from a tap to the model call, Grafana dashboards,
Kubernetes charts, and signed container images.

**It works on every screen.** One design system from a 360 px phone to a 4K TV, with automated WCAG 2.2 AA checks.

## Tech stack

| Area | Tools |
|---|---|
| Web | Next.js 16 (App Router), TypeScript, Tailwind CSS 4, Motion |
| Data and realtime | Supabase: Postgres, row-level security, Realtime, Auth, Storage |
| AI | Python, LangGraph Agent Server, LangChain, Claude Haiku 4.5, Tavily web search, LangSmith |
| Voice | ElevenLabs, FastAPI |
| Infra | Docker, Kubernetes (kind), Helm, GitHub Actions, GHCR |
| Observability | OpenTelemetry, Tempo, Prometheus, Loki, Grafana |
| Testing | pgTAP, pytest, Playwright with axe, a game simulator, promptfoo |
| Security | Semgrep, CodeQL, gitleaks, OSV-Scanner, Grype, OWASP ZAP |

## Try it

You need Docker, Node 22+ and [uv](https://docs.astral.sh/uv/). It runs free, with no API keys: a scripted host stands
in for the AI model, and a tone for the voice.

```bash
npm install
make party
```

It starts everything and prints three addresses. Open the TV one on a big screen, sign in on the host one as
`host@gamenight.test` (password in [supabase/seed.sql](supabase/seed.sql)), create a room and connect the TV. Players
on the same Wi-Fi scan the QR code. Ctrl+C stops it.

For the real AI host, put an `ANTHROPIC_API_KEY` in `.env` and run `make party GAMENIGHT_MODEL=anthropic`. Running the
services one by one, and the tests, are covered in the [engineering write-up](ENGINEERING.md#run-and-test-it).

## Use it from an AI agent (MCP)

The catalog service is an MCP server, at `/mcp` on its port, with two read-only tools: `search_games` (by players and
minutes) and `get_rules` (a game's rules, step by step). With `make party` running, add it to Claude Code:

```bash
claude mcp add --transport http gamenight http://localhost:8136/mcp
```

Then ask: "what can 8 of us play in 20 minutes, and how does it work?"

## Repo

| Folder | What's in it |
|---|---|
| [`apps/web`](apps/web) | The Next.js app: TV, phones and host |
| [`services/agents`](services/agents) | LangGraph game masters, the narrator, and their evals |
| [`services/dispatcher`](services/dispatcher) | Delivers game events to the agents; runs the timers |
| [`services/voice`](services/voice) | Turns the host's lines into audio |
| [`services/catalog`](services/catalog) | The game catalogue and MCP server |
| [`supabase`](supabase) | Database schema, access rules, game logic and database tests |
| [`evals/simulator`](evals/simulator) | Bots that play whole games and hunt for leaks |
| [`infra`](infra) | Docker Compose, Helm charts and Grafana dashboards |

## Licence

[MIT](LICENSE), except a few animation components from [React Bits](https://reactbits.dev) in
[apps/web/src/components/react-bits](apps/web/src/components/react-bits), which keep their own licence (MIT + Commons
Clause).
