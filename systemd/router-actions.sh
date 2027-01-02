#!/usr/bin/env bash
# Router action helpers. Router agent calls these to post/react/capture todos.
# Usage:
#   Routed post/resume/upload require --source-channel <input-channel> --source-ts <input-ts>.
#   Add --defer or --after <turn-id>,<channel-id>,<root-ts> only for explicit waiting.
#   router-actions.sh post <channel-name> <source-flags> -- <text>
#   router-actions.sh post <channel-name> --file <path> [--file <path> ...] -- <text>
#   router-actions.sh resume <channel> <thread-ts> [--file <path> ...] -- <text>
#   router-actions.sh upload <channel> <thread-ts> --file <path> [...] [-- <text>]
#   router-actions.sh audit <channel> <trigger-message-ts> -- <text>
#   router-actions.sh thread-of <channel> <message-ts>
#   router-actions.sh resolve-upload <channel> [--thread <ts>] --file-id <id> [...]
#   router-actions.sh permalink <channel> <message-ts>
#   router-actions.sh trigger <turn-id>
#   router-actions.sh threads search [<channel>] --before-ts <message-ts> [--exclude-channel <channel> --exclude-root-ts <root>] [--limit <1..10>] -- <concept...>
#   router-actions.sh threads context <channel> <root-ts> --before-ts <message-ts> [--limit <1..20>]
#   router-actions.sh threads stats
#   router-actions.sh sessions <search|context|ask|reply|get|handoff|obligations> <args>
#   router-actions.sh wait --pid <pid> [--pid <pid> ...] [--timeout <30s|5m|2h>]
#   router-actions.sh react <channel-id> <message-ts> <emoji-name>
#   router-actions.sh todo-add <channel-name> <source-channel-id> <source-message-ts> -- <item-text>
#   router-actions.sh test-capture --path <path> --source-input <id> --source-run <id> [--reply-to <concierge:N>] -- <text>
#   router-actions.sh report --source-input <id> --source-run <id> --action-id <stable id> --title <issue> -- <observation>
#   router-actions.sh messages [--with <number, address or chat name>] [--q <words>] [--days <n>] [--limit <n>]   # Mac only; codes withheld
#   router-actions.sh channel-id <channel-name>          # prints channel_id
#   router-actions.sh channels-list                       # prints active channels
#
# Posting verbs return JSON with the exact message ts and Slack permalink.
# React returns JSON identifying the exact message and both reaction outcomes.
# All posting verbs shell into the SAME router-post.ts script under
# the installed release's control/bot/scripts/, so all message-visible text
# goes through the same `toMrkdwn` converter the bot itself uses. Text that
# Slack would split is uploaded once as the exact `routed-request.txt` body,
# with a converted short comment. Any format regression (** headers, [x](y)
# links, etc.) is corrected in one place.
set -euo pipefail
export PATH="$HOME/.bun/bin:$HOME/.local/bin:/root/.bun/bin:/root/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"

# Concierge's own records: the Mac keeps them where its launchd job does, the server under /root.
# Sessions Concierge starts set CONCIERGE_STATE_DIR; a plain terminal does not, so the default must
# be this machine's (the capability-map check found `project status` failing in a Mac terminal).
if [ "$(uname -s)" = Darwin ]; then DEFAULT_STATE_DIR="$HOME/Library/Application Support/concierge"; else DEFAULT_STATE_DIR=/root/.local/state/concierge; fi
STATE_DB=${CONCIERGE_STATE_DB:-${CONCIERGE_STATE_DIR:-$DEFAULT_STATE_DIR}/state.db}
export CONCIERGE_STATE_DB="$STATE_DB"
if [ "$(uname -s)" = Darwin ]; then
  BOT_DIR=${CONCIERGE_ROUTER_BOT_DIR:-$HOME/workspace/slack-concierge/bot}
else
  BOT_DIR=${CONCIERGE_ROUTER_BOT_DIR:-/var/lib/slack-concierge-deployment/current/control/bot}
fi
ROUTER_SUFFIX=js
if [ ! -f "$BOT_DIR/scripts/router-sessions.js" ]; then ROUTER_SUFFIX=ts; fi

case "${1:-}" in
  wait)
    shift
    pids=()
    timeout_seconds=0
    while (($#)); do
      case "$1" in
        --pid)
          [[ ${2:-} =~ ^[1-9][0-9]*$ ]] || { echo "wait: --pid requires a positive process ID" >&2; exit 2; }
          pids+=("$2")
          shift 2
          ;;
        --timeout)
          [[ ${2:-} =~ ^([1-9][0-9]*)([smh]?)$ ]] || { echo "wait: --timeout requires a duration such as 30s, 5m, or 2h" >&2; exit 2; }
          timeout_seconds=${BASH_REMATCH[1]}
          case "${BASH_REMATCH[2]}" in m) timeout_seconds=$((timeout_seconds * 60));; h) timeout_seconds=$((timeout_seconds * 3600));; esac
          shift 2
          ;;
        *) echo "wait: unknown option $1" >&2; exit 2 ;;
      esac
    done
    ((${#pids[@]})) || { echo "wait: at least one --pid is required" >&2; exit 2; }
    deadline=$((SECONDS + timeout_seconds))
    while :; do
      alive=()
      for pid in "${pids[@]}"; do
        if kill -0 "$pid" 2>/dev/null; then
          state=$(ps -o stat= -p "$pid" 2>/dev/null || true)
          [[ "$state" == Z* ]] || alive+=("$pid")
        fi
      done
      ((${#alive[@]})) || { echo "exited: ${pids[*]}"; exit 0; }
      if ((timeout_seconds > 0 && SECONDS >= deadline)); then
        echo "timed out; still running: ${alive[*]}" >&2
        exit 124
      fi
      sleep 1
    done
    ;;
  sessions|external|projects|work|reports|requirements|test-capture)
    command=$1
    shift
    # Native Codex helpers share their parent's Concierge source identity but have a distinct
    # thread identity. They may investigate, yet cannot settle or withdraw the parent's work.
    # A read-only audit helper closed its parent's repair request on 2026-11-04.
    if [[ "$command" == sessions && -n "${CODEX_THREAD_ID:-}" && -n "${CODEX_SESSION_ID:-}" && "$CODEX_THREAD_ID" != "$CODEX_SESSION_ID" ]]; then
      if [[ "${1:-}" == reply || "${1:-}" == outcome || "${1:-}" == cancel || ( "${1:-}" == topics && ( "${2:-}" == close || ( "${2:-}" == request && "${3:-}" == close ) ) ) ]]; then
        echo 'A native helper cannot close or cancel its parent Concierge task; return the result to the parent agent.' >&2
        exit 2
      fi
    fi
    case "$command" in
      sessions) script=router-sessions ;;
      external) script=router-external ;;
      projects) script=router-projects ;;
      work) script=router-request-client ;;
      reports) script=router-reports ;;
      requirements) script=router-requirements ;;
      test-capture) script=agent-test-capture ;;
    esac
    # Commands that talk to the owner always use the installed release's client on the server.
    # A running agent's pinned copy can outlive an update and reject an option the owner now
    # accepts or requires (a reply flag on 2026-10-12, project new's --owner on 2026-10-21).
    if [ "$(uname -s)" != Darwin ]; then
      CURRENT_BOT_DIR=/var/lib/slack-concierge-deployment/current/control/bot
      if [ -f "$CURRENT_BOT_DIR/scripts/$script.js" ]; then
        exec bun run "$CURRENT_BOT_DIR/scripts/$script.js" "$@"
      fi
    fi
    exec bun run "$BOT_DIR/scripts/$script.$ROUTER_SUFFIX" "$@"
    ;;
  threads)
    shift
    exec bun run "$BOT_DIR/scripts/router-threads.$ROUTER_SUFFIX" "$@"
    ;;
  channel-id)
    sqlite3 "$STATE_DB" "SELECT slack_channel_id FROM channels WHERE slack_channel_name='${2//\'/}'"
    ;;
  channels-list)
    sqlite3 -header "$STATE_DB" "SELECT slack_channel_name, slack_channel_id FROM channels WHERE slack_channel_id IS NOT NULL AND mode != 'silent' ORDER BY slack_channel_name"
    ;;
  post|resume|upload|audit|thread-of|resolve-upload|permalink|trigger)
    # Shell out to bun so text runs through toMrkdwn.
    exec bun run "$BOT_DIR/scripts/router-post.$ROUTER_SUFFIX" --action "$@"
    ;;
  help|--help)
    exec bun run "$BOT_DIR/scripts/router-post.$ROUTER_SUFFIX" --help
    ;;
  react)
    # Project both non-atomic writes and report their exact outcomes in one receipt.
    exec bun run "$BOT_DIR/scripts/router-react.$ROUTER_SUFFIX" "${2:-}" "${3:-}" "${4:-}"
    ;;
  todo-add)
    shift
    exec bun run "$BOT_DIR/scripts/router-todo.$ROUTER_SUFFIX" "$@"
    ;;
  report)
    shift
    exec bun run "$BOT_DIR/scripts/router-agent-report.$ROUTER_SUFFIX" "$@"
    ;;
  messages-carrier-counts)
    shift
    if (( $# != 0 )); then
      printf '%s\n' '{"error":"MESSAGES_CARRIER_COUNTS_TAKES_NO_ARGUMENTS"}' >&2
      exit 2
    fi
    message_reader="$BOT_DIR/scripts/messages-read.$ROUTER_SUFFIX"
    # A pinned older reader could interpret an unknown option as a transcript read.
    if ! message_help=$(bun run "$message_reader" --help 2>/dev/null) ||
      [[ "$message_help" != *'messages-carrier-counts (no arguments)'* ]]; then
      printf '%s\n' '{"error":"MESSAGES_CARRIER_COUNTS_UNAVAILABLE"}' >&2
      exit 2
    fi
    exec bun run "$message_reader" --carrier-counts
    ;;
  messages|messages-tapbacks)
    # His texts on the Mac, with login codes, reset texts and sign-in links withheld; agents may
    # not open the Messages database themselves.
    message_action=$1
    shift
    message_reader="$BOT_DIR/scripts/messages-read.$ROUTER_SUFFIX"
    if [ "$message_action" = messages-tapbacks ]; then set -- --tapbacks "$@"; fi
    for message_arg in "$@"; do
      [ "$message_arg" = --tapbacks ] || continue
      # A run can retain an older helper even when the dispatcher has been updated.
      # Never forward this flag to a reader that would ignore it and return a transcript.
      if ! message_help=$(bun run "$message_reader" --help 2>/dev/null) ||
        [[ "$message_help" != *'--tapbacks --chat-guid'* ]]; then
        printf '%s\n' '{"error":"MESSAGES_TAPBACKS_UNAVAILABLE"}' >&2
        exit 2
      fi
      break
    done
    exec bun run "$message_reader" "$@"
    ;;
  accounts)
    # Provider/account status, verdict, and scoped cache control. Single source of truth
    # for every operator intervention the 2026-11-19 incident needed by hand.
    #   accounts status [--provider P] [--account A] [--json]
    #   accounts verdict <provider> <account> <model>
    #   accounts usage-clear <provider> [--account A] [--model M] [--all]
    #   accounts refusals <provider> <account>
    shift
    exec bun run "$BOT_DIR/scripts/router-accounts.$ROUTER_SUFFIX" "$@"
    ;;
  list-add)
    echo "list-add is retired: use todo-add so notes/TODOS.md remains authoritative" >&2
    exit 2
    ;;
  *)
    echo "usage: $0 {wait|post|resume|upload|audit|thread-of|resolve-upload|permalink|trigger|threads|sessions|external|projects|requirements|react|todo-add|test-capture|report|messages|messages-tapbacks|messages-carrier-counts|accounts|channel-id|channels-list|help} <args>" >&2
    exit 2
    ;;
esac
