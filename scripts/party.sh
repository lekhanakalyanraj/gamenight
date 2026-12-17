#!/usr/bin/env bash
# make party: everything a game night needs, in one terminal. Starts Docker if it's closed, the local database, the
# agents, dispatcher, voice and catalog, and the web app on the Wi-Fi, waits until each answers, then prints where
# the TV and phones go. Ctrl+C stops it all (the database keeps running: make db-stop).
#
#   make party                              free: scripted host, a tone for the voice
#   make party GAMENIGHT_MODEL=anthropic    the real AI host (ANTHROPIC_API_KEY in .env)
#   make party GAMENIGHT_VOICE=elevenlabs   the real voice (ELEVENLABS_API_KEY in .env)
#
# Written for macOS's bash 3.2: no associative arrays, no wait -n.
set -uo pipefail
cd "$(dirname "$0")/.."

MODEL="${GAMENIGHT_MODEL:-fake}"
VOICE="${GAMENIGHT_VOICE:-fake}"
LOGS="${TMPDIR:-/tmp}/gamenight-party"
SERVICES="agents dispatcher voice catalog web"
PIDS=""

say()  { printf '\033[1m%s\033[0m\n' "$*"; }
fail() { printf '\033[31m%s\033[0m\n' "$*" >&2; exit 1; }

port_of()   { case $1 in agents) echo 2024;; dispatcher) echo 8134;; voice) echo 8135;; catalog) echo 8136;; web) echo 3100;; esac; }
health_of() { case $1 in agents) echo /ok;; web) echo /tv;; *) echo /healthz;; esac; }
target_of() { case $1 in agents) echo agents-dev;; dispatcher) echo dispatcher-dev;; voice) echo voice-dev;; catalog) echo catalog-dev;; web) echo lan;; esac; }

# 1. Docker, which runs the database.
if ! docker info >/dev/null 2>&1; then
  [ "$(uname)" = Darwin ] || fail "Docker isn't running. Start it, then run make party again."
  say "Starting Docker Desktop..."
  open -a Docker || fail "Couldn't open Docker Desktop. Is it installed?"
  for _ in $(seq 1 60); do docker info >/dev/null 2>&1 && break; sleep 3; done
  docker info >/dev/null 2>&1 || fail "Docker didn't start within 3 minutes. Open it yourself, then run make party again."
fi

# 2. Nothing else may hold our ports (an earlier make party, or a dev server left running).
busy=""
for s in $SERVICES; do
  p=$(port_of "$s")
  lsof -nP -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1 && busy="$busy $s(:$p)"
done
[ -z "$busy" ] || fail "Already in use:$busy. Close whatever runs there (another make party?), then try again."

# 3. The keys the real host and voice need, only when asked for, and only those two lines of .env.
if [ "$MODEL" != fake ] || [ "$VOICE" != fake ]; then
  for key in ANTHROPIC_API_KEY ELEVENLABS_API_KEY; do
    line=$(grep -E "^$key=." .env 2>/dev/null | tail -n 1)
    [ -n "$line" ] && export "${line?}"
  done
  [ "$MODEL" = fake ] || [ -n "${ANTHROPIC_API_KEY:-}" ] || fail "GAMENIGHT_MODEL=$MODEL needs ANTHROPIC_API_KEY in .env."
  [ "$VOICE" = fake ] || [ -n "${ELEVENLABS_API_KEY:-}" ] || fail "GAMENIGHT_VOICE=$VOICE needs ELEVENLABS_API_KEY in .env."
fi

# 4. The database. Its output names local keys, so it goes to a log, not the screen.
mkdir -p "$LOGS"
say "Starting the database..."
npx supabase start >"$LOGS/database.log" 2>&1 || npx supabase status >/dev/null 2>&1 \
  || fail "The database didn't start. See $LOGS/database.log"
# The web app's two local values, so a blank apps/web/.env.local doesn't matter (the environment wins over it).
SUPABASE_PUBLISHABLE_KEY=$(npx supabase status -o env 2>/dev/null | sed -n 's/^PUBLISHABLE_KEY="\(.*\)"$/\1/p')
[ -n "$SUPABASE_PUBLISHABLE_KEY" ] || fail "Couldn't read the database's publishable key. See $LOGS/database.log"
export SUPABASE_PUBLISHABLE_KEY AGENTS_SERVICE_TOKEN="${AGENTS_SERVICE_TOKEN:-local-dev-agents-token}"
export GAMENIGHT_MODEL="$MODEL" GAMENIGHT_VOICE="$VOICE"

# 5. The services, each in its own process group so Ctrl+C stops their children too.
stop() {
  trap - INT TERM EXIT
  echo
  say "Stopping..."
  for pid in $PIDS; do kill -TERM -- "-$pid" 2>/dev/null; done
  sleep 2
  for pid in $PIDS; do kill -KILL -- "-$pid" 2>/dev/null; done
  say "Stopped. The database is still running: make db-stop stops it."
  exit "${1:-0}"
}
trap 'stop 0' INT TERM
trap 'stop 1' EXIT
set -m
for s in $SERVICES; do
  make --no-print-directory "$(target_of "$s")" >"$LOGS/$s.log" 2>&1 &
  PIDS="$PIDS $!"
done
set +m

# 6. Wait until every service answers (the first run of the agents takes longest).
say "Starting the AI host, dispatcher, voice, catalog and web app..."
for s in $SERVICES; do
  url="http://127.0.0.1:$(port_of "$s")$(health_of "$s")"
  up=""
  for _ in $(seq 1 120); do
    curl -fs -o /dev/null --max-time 5 "$url" && { up=1; break; }
    alive=""
    for pid in $PIDS; do kill -0 "$pid" 2>/dev/null && alive=1; done
    [ -n "$alive" ] || break
    sleep 2
  done
  if [ -z "$up" ]; then
    printf '\033[31m%s did not start. The end of its log (%s):\033[0m\n' "$s" "$LOGS/$s.log" >&2
    tail -n 15 "$LOGS/$s.log" >&2
    stop 1
  fi
  printf '  \033[32m✓\033[0m %s\n' "$s"
done

wifi_ip() { ipconfig getifaddr en0 2>/dev/null || hostname -I 2>/dev/null | awk '{print $1}'; }
ip=$(wifi_ip)
echo
say "Game night is ready."
echo "  TV:      http://$ip:3100/tv"
echo "  Host:    http://$ip:3100/host  (sign in as host@gamenight.test; the password is in supabase/seed.sql)"
echo "  Players: scan the QR code on the TV, or open http://$ip:3100/join"
echo
echo "  Host: $([ "$MODEL" = fake ] && echo "scripted (free)" || echo "$MODEL")   Voice: $([ "$VOICE" = fake ] && echo "a tone (free)" || echo "$VOICE")"
echo "  Phones must be on the same Wi-Fi as this laptop. Logs: $LOGS"
echo "  Press Ctrl+C to stop."

# 7. Stay up until Ctrl+C; if a service falls over mid-game, say which and stop the rest. The phones' addresses
# (the QR code, the database) were fixed at the start, so a new Wi-Fi address needs a restart.
while :; do
  sleep 5
  now=$(wifi_ip)
  if [ -n "$now" ] && [ "$now" != "$ip" ] && [ "$now" != "${warned:-}" ]; then
    printf '\033[33mThe Wi-Fi address changed (%s, now %s), so phones can no longer reach the game. Press Ctrl+C and run make party again.\033[0m\n' "$ip" "$now" >&2
    warned=$now
  fi
  set -- $PIDS
  for s in $SERVICES; do
    if ! kill -0 "$1" 2>/dev/null; then
      printf '\033[31m%s stopped. The end of its log (%s):\033[0m\n' "$s" "$LOGS/$s.log" >&2
      tail -n 15 "$LOGS/$s.log" >&2
      stop 1
    fi
    shift
  done
done
