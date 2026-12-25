#!/usr/bin/env bash
# Concierge deploy — the only supported path to update the service peer.

set -euo pipefail

export HOME=${HOME:-/root}
export GIT_TERMINAL_PROMPT=0

REPO=${CONCIERGE_REPO:-/var/lib/slack-concierge-deployment/source}
DEPLOY_ORIGIN=${CONCIERGE_DEPLOY_ORIGIN:-https://github.com/tejasdc/slack-concierge.git}
SERVICE=${CONCIERGE_SERVICE:-concierge-bot}
STATE_DIR=${CONCIERGE_STATE_DIR:-/root/.local/state/concierge}
CAPTURE_SERVICE=${CONCIERGE_CAPTURE_SERVICE:-agent-inbox.service}
CAPTURE_STATE_DIR=${CONCIERGE_CAPTURE_STATE_DIR:-/var/lib/concierge-capture}
CAPTURE_AUDIO_DIR=${CONCIERGE_CAPTURE_AUDIO_DIR:-/var/agent-inbox}
CAPTURE_USER=${CONCIERGE_CAPTURE_USER:-concierge-capture}
CAPTURE_RUNTIME_DIR=${CONCIERGE_CAPTURE_RUNTIME_DIR:-/usr/local/lib/slack-concierge}
CAPTURE_RUNNING_FINGERPRINT="$CAPTURE_RUNTIME_DIR/capture-running.sha256"
CAPTURE_CONFIG_DEST=${CONCIERGE_CAPTURE_CONFIG_DEST:-/etc/concierge/capture-routes.toml}
SYSUSERS_DIR=${CONCIERGE_SYSUSERS_DIR:-/etc/sysusers.d}
BUN_BIN=${CONCIERGE_BUN_BIN:-/root/.bun/bin/bun}
DRAIN_INTERVAL_SECONDS=${CONCIERGE_DRAIN_INTERVAL_SECONDS:-2}
DEPLOY_IDLE_RECHECK_SECONDS=${CONCIERGE_DEPLOY_IDLE_RECHECK_SECONDS:-300}
SYSTEMD_DIR=${CONCIERGE_SYSTEMD_DIR:-/etc/systemd/system}
ROUTER_ACTIONS_DEST=${CONCIERGE_ROUTER_ACTIONS_DEST:-/root/.local/bin/router-actions.sh}
IPTABLES_BIN=${CONCIERGE_IPTABLES_BIN:-/usr/sbin/iptables}
SS_BIN=${CONCIERGE_SS_BIN:-/usr/bin/ss}
CONTROL_DIR=${CONCIERGE_DEPLOYMENT_CONTROL_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}
# Older installed launchers pass the mutable control pointer. Pin it before a
# last-known-good restore can replace it during this same deployment.
CONTROL_DIR=$(readlink -f "$CONTROL_DIR")
CONTROL_SYSTEMD_DIR="$CONTROL_DIR/systemd"
CONTROL_CONFIG_DIR="$CONTROL_DIR/config"
if [ -f "$CONTROL_DIR/deploy-state.js" ]; then
  DEPLOY_STATE_SCRIPT="$CONTROL_DIR/deploy-state.js"
  RELEASE_MANAGER_SCRIPT="$CONTROL_DIR/release-manager.js"
  MIGRATION_SCRIPT="$CONTROL_DIR/migrate-deployment-repair.js"
  DRAIN_STATUS_SCRIPT="$CONTROL_DIR/drain-status.js"
  RELOCATE_LEDGER_SCRIPT="$CONTROL_DIR/relocate-ledger.js"
  CAPTURE_DRAIN_STATUS_SCRIPT="$CONTROL_DIR/capture-drain-status.js"
  HEALTHCHECK_SCRIPT="$CONTROL_DIR/healthcheck.js"
  CAPTURE_HEALTHCHECK_SCRIPT="$CONTROL_DIR/capture-healthcheck.js"
  CAPTURE_INSTALL_SCRIPT="$CONTROL_DIR/install-capture-ingress.js"
else
  CONTROL_SYSTEMD_DIR="$REPO/systemd"
  CONTROL_CONFIG_DIR="$REPO/config"
  DEPLOY_STATE_SCRIPT="$CONTROL_DIR/deploy-state.ts"
  RELEASE_MANAGER_SCRIPT="$CONTROL_DIR/release-manager.ts"
  MIGRATION_SCRIPT="$CONTROL_DIR/migrate-deployment-repair.ts"
  DRAIN_STATUS_SCRIPT="$CONTROL_DIR/drain-status.ts"
  RELOCATE_LEDGER_SCRIPT="$CONTROL_DIR/relocate-ledger.ts"
  CAPTURE_DRAIN_STATUS_SCRIPT="$CONTROL_DIR/capture-drain-status.ts"
  HEALTHCHECK_SCRIPT="$CONTROL_DIR/healthcheck.ts"
  CAPTURE_HEALTHCHECK_SCRIPT="$CONTROL_DIR/capture-healthcheck.ts"
  CAPTURE_INSTALL_SCRIPT="$CONTROL_DIR/install-capture-ingress.ts"
fi
DEPLOY_CONTROL_COMMAND=${CONCIERGE_DEPLOY_COMMAND:-/usr/local/lib/slack-concierge-deployment/control}
DEPLOY_COMMAND=("$CONTROL_DIR/deploy.sh")
if [ -x "$DEPLOY_CONTROL_COMMAND" ]; then DEPLOY_COMMAND=("$DEPLOY_CONTROL_COMMAND" deploy); fi
DEPLOY_OWNER_PID=$BASHPID
DEPLOY_RUN_ID=${CONCIERGE_DEPLOY_RUN_ID:-}
DEPLOY_RUN_TERMINAL=0
DEPLOYED_COMMIT=""
DEPLOY_DESIRED_COMMIT=""
FAILED_CANDIDATE_COMMIT=""
PREFLIGHT_REFUSED=0
DEPLOYED_INVOCATION_ID=""
DEPLOYED_RUNTIME_SHA=""
CANDIDATE_ARTIFACT_PATH=""
CANDIDATE_ARTIFACT_DIGEST=""
CANDIDATE_SUPERSEDED=0
DRAIN_TOKEN=""
DEPLOY_DRAIN_WAKE=0
DEPLOY_WAIT_PID=""
CAPTURE_DRAIN_TOKEN=""
CAPTURE_DRAIN_HELD=0
CAPTURE_ADMISSION_BLOCKED=0
CAPTURE_RESTARTED=0
CAPTURE_PROBE_RESULT="unchanged; not restarted or probed"
PRESERVE_GATES_ON_FAILURE=${CONCIERGE_PRESERVE_GATES_ON_FAILURE:-0}
RELEASE_OWNER_HEALTH_PENDING=0
CAPTURE_BLOCK_COMMENT=concierge-capture-bootstrap-drain
GIT_ORIGIN_VERIFIED=0
MIGRATION_DONE=0
MIGRATION_BACKUP_PATH=""
CURRENT_DEPLOY_STAGE=starting
LAST_FAILED_COMMAND=unknown
LAST_FAILURE_LINE=0
DEPLOY_FAILURE_REASON="The deployment runner stopped before the current operation reported a result."
INTERRUPTED_RECOVERY_HANDLED=0
DEPLOYMENT_RELEASE_ROOT=${CONCIERGE_DEPLOYMENT_RELEASE_ROOT:-/var/lib/slack-concierge-deployment}
FAILED_COMMAND_EVIDENCE_DIR=""
FAILED_COMMAND_SUMMARY=""
CAPTURED_OUTPUT=""

# The ledger lives on its own filesystem (an ext4 image on a loop device that remote-box mounts at
# LEDGER_HOME), so its writes never wait on the root filesystem's journal behind agents' writes.
# relocate-ledger moves it once, here, while the drained coordinator is stopped, holding SQLite's
# writer lock across the copy, the checks and the swap; it does nothing until remote-box has
# mounted that filesystem, and nothing once the move is done (docs/architecture/LEDGER-DURABILITY.md).
LEDGER_HOME=${CONCIERGE_LEDGER_HOME:-/var/lib/concierge-ledger}
relocate_ledger_to_own_filesystem() {
  "$BUN_BIN" run "$RELOCATE_LEDGER_SCRIPT" "$STATE_DIR" "$LEDGER_HOME"
}

run_optional_history_cache() {
  local history_root="$STATE_DIR/history-cache-maintenance" history_status=0 rollback_artifact="" output=""
  [ -f "$history_root/pending.json" ] || [ -f "$history_root/attempt.json" ] || return 0
  # A failed optional attempt is visible, but it is not a failed release. Only
  # the independent reader-compatibility fence can refuse activation/rollback.
  if output=$(CONCIERGE_RELEASE_OFFLINE=1 CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$RELEASE_MANAGER_SCRIPT" lkg); then
    rollback_artifact=$(printf '%s' "$output" | jq -er '.artifact_path') || history_status=$?
  else history_status=$?; fi
  if [ "$history_status" -eq 0 ]; then
    CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$CANDIDATE_ARTIFACT_PATH/control/history-cache.js" \
      check-readers "$CANDIDATE_ARTIFACT_PATH" "$rollback_artifact" || history_status=$?
  fi
  if [ "$history_status" -eq 0 ]; then
    CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$CANDIDATE_ARTIFACT_PATH/control/history-cache.js" apply-pending || history_status=$?
  fi
  if [ "$history_status" -ne 0 ]; then
    output=$(jq -cn --arg run "${DEPLOY_RUN_ID:-operator}" --argjson code "$history_status" \
      '{event:"history_cache_optional_deferred",run:$run,exitCode:$code}')
    printf '%s\n' "$output" >&2
    printf '%s\n' "$output" >> "$history_root/deployment-attempts.jsonl" || true
  fi
  return 0
}

# A start this runner asks for is not a crash. The units' StartLimitBurst (5 in 10 minutes)
# exists to stop a crash loop, but systemd counts every start; six pushes deployed within ten
# minutes on 2026-10-08 and the sixth deliberate restart was refused, leaving Concierge and
# capture ingress stopped. Clearing the counter first keeps the limit for crashes only.
restart_unit() {
  systemctl reset-failed "$1" 2>/dev/null || true
  if [ "$1" = "$SERVICE" ] && [ "$(systemctl show "$1" --property=RefuseManualStop --value)" = yes ]; then
    stop_unit "$1"
    start_unit "$1"
  else
    systemctl restart "$1" || return $?
    if [ "$1" = "$SERVICE" ]; then export CONCIERGE_RELEASE_OFFLINE=0; fi
  fi
}

start_unit() {
  systemctl reset-failed "$1" 2>/dev/null || true
  systemctl start "$1" || return $?
  if [ "$1" = "$SERVICE" ]; then export CONCIERGE_RELEASE_OFFLINE=0; fi
}

stop_unit() {
  local unit=$1 stop_name systemd_unit
  if [ "$unit" = "$SERVICE" ] && [ "$(systemctl show "$unit" --property=RefuseManualStop --value)" = yes ]; then
    # RefuseManualStop blocks an agent's direct restart. A claimed deployment stops the
    # service indirectly through a named, journaled conflict transaction instead.
    systemd_unit="$unit"
    [[ "$systemd_unit" = *.service ]] || systemd_unit="$systemd_unit.service"
    stop_name="concierge-deployment-stop-$(date +%s%N)"
    systemd-run --wait --collect --unit="$stop_name" \
      --description="Concierge deployment ${DEPLOY_RUN_ID:-operator} stop at ${CURRENT_DEPLOY_STAGE:-unknown}" \
      --property="Conflicts=$systemd_unit" --property="After=$systemd_unit" \
      --service-type=oneshot /usr/bin/true
  else
    systemctl stop "$unit"
  fi
}

# Offline is a supervised service state, not a mode inherited across a restart.
# Keep the existing admission drains held while the stopped publication happens.
stop_release_owner() {
  RELEASE_OWNER_HEALTH_PENDING=1
  stop_unit "$SERVICE" || return $?
  CONCIERGE_SERVICE="$SERVICE" CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$RELEASE_MANAGER_SCRIPT" require-stopped || return $?
  export CONCIERGE_RELEASE_OFFLINE=1
}

select_release_publication() {
  local mode
  if [ "${CONCIERGE_RELEASE_OFFLINE:-0}" = 1 ]; then
    stop_release_owner
    return $?
  fi
  mode=$(CONCIERGE_RELEASE_OFFLINE=0 CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$RELEASE_MANAGER_SCRIPT" publication-mode) || return $?
  mode=$(printf '%s\n' "$mode" | jq -er '.mode') || return $?
  case "$mode" in
    serialized) return 0 ;;
    stopped) stop_release_owner ;;
    *) echo "Unproven serving application publication capability." >&2; return 1 ;;
  esac
}

verify_git_origin() {
  [ "$GIT_ORIGIN_VERIFIED" = "0" ] || return 0
  if git ls-remote --exit-code origin HEAD >/dev/null 2>&1; then
    GIT_ORIGIN_VERIFIED=1
    return 0
  fi
  echo "DEPLOY FAILED: Git origin is not readable non-interactively (HOME=$HOME). Configure the existing credential helper for this service account before retrying." >&2
  return 1
}

ensure_deployment_source() {
  if [ ! -d "$REPO/.git" ]; then
    [ ! -e "$REPO" ] || { echo "DEPLOY FAILED: deployment source path exists without its own Git repository: $REPO" >&2; return 1; }
    install -d -m 0755 "$(dirname "$REPO")"
    git clone --no-checkout "$DEPLOY_ORIGIN" "$REPO"
  fi
  [ "$(git -C "$REPO" remote get-url origin)" = "$DEPLOY_ORIGIN" ] || {
    echo "DEPLOY FAILED: deployment source has an unexpected origin." >&2; return 1;
  }
}

checkout_deployment_commit() {
  local target
  git -C "$REPO" fetch origin main
  if [ -n "$DEPLOY_RUN_ID" ]; then
    local recorded status=0
    run_retaining_output desired-commit env CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$DEPLOY_STATE_SCRIPT" desired \
      --run-id "$DEPLOY_RUN_ID" || status=$?
    if [ "$status" -ne 0 ]; then
      DEPLOY_FAILURE_REASON="$DEPLOY_FAILURE_REASON $FAILED_COMMAND_SUMMARY"
      return "$status"
    fi
    recorded=$(printf '%s\n' "$CAPTURED_OUTPUT" | jq -r '.desired_commit // empty')
    [ -z "$recorded" ] || DEPLOY_DESIRED_COMMIT=$recorded
  fi
  target=${DEPLOY_DESIRED_COMMIT:-$(git -C "$REPO" rev-parse origin/main)}
  [[ "$target" =~ ^[0-9a-f]{40}$ ]] || { echo "DEPLOY FAILED: desired commit is invalid." >&2; return 1; }
  git -C "$REPO" merge-base --is-ancestor "$target" origin/main || {
    echo "DEPLOY FAILED: desired commit is not on pushed main." >&2; return 1;
  }
  git -C "$REPO" checkout --detach --force "$target"
  [ "$(git -C "$REPO" rev-parse HEAD)" = "$target" ] || return 1
  DEPLOYED_COMMIT=$target
}

candidate_advanced() {
  local reading latest
  [ -n "$DEPLOY_RUN_ID" ] || return 1
  reading=$(CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$DEPLOY_STATE_SCRIPT" desired \
    --run-id "$DEPLOY_RUN_ID") || return 1
  [ "$(printf '%s' "$reading" | jq -r '.activated')" = false ] || return 1
  latest=$(printf '%s' "$reading" | jq -r '.desired_commit // empty')
  [ -n "$latest" ] || return 1
  [ "$latest" != "$DEPLOYED_COMMIT" ] || return 1
  CANDIDATE_SUPERSEDED=1
  return 0
}

install_candidate_dependencies() {
  if (cd "$REPO/bot" && "$BUN_BIN" install --backend=copyfile --frozen-lockfile --production); then
    return 0
  fi
  candidate_advanced
}

validate_bootstrap_handoff() {
  local token_file expected_token expected_commit stored_token stored_commit current_commit
  token_file="$STATE_DIR/bootstrap-deploy.token"
  expected_token=${CONCIERGE_BOOTSTRAP_TOKEN:-}
  expected_commit=${CONCIERGE_BOOTSTRAP_UPDATED_COMMIT:-}
  if systemctl is-active --quiet "$SERVICE"; then
    echo "DEPLOY FAILED: bootstrap bypass refused because $SERVICE is still active." >&2
    return 1
  fi
  stored_token=$([ -f "$token_file" ] && sed -n '1p' "$token_file")
  stored_commit=$([ -f "$token_file" ] && sed -n '2p' "$token_file")
  current_commit=$(git rev-parse HEAD 2>/dev/null || true)
  if [ -z "$expected_token" ] || [ -z "$expected_commit" ] || \
    [ "$stored_token" != "$expected_token" ] || [ "$stored_commit" != "$expected_commit" ] || \
    [ "$current_commit" != "$expected_commit" ]; then
    echo "DEPLOY FAILED: bootstrap bypass requires the one-time token and pulled commit proof created after stopping $SERVICE." >&2
    return 1
  fi
  unlink "$token_file"
}

inside_concierge_service() {
  grep -q "${SERVICE}\.service" /proc/self/cgroup 2>/dev/null
}

handoff_from_concierge_service() {
  local unit="concierge-deploy-$(date +%s)-$$"
  echo "Deploy requested from inside $SERVICE; handing it to transient unit $unit."
  systemd-run \
    --unit "$unit" \
    --collect \
    --no-block \
    --property=Type=exec \
    --property=Restart=on-failure \
    --property=RestartSec=10 \
    --setenv=HOME="${HOME:-/root}" \
    --setenv=CONCIERGE_DRAIN_INTERVAL_SECONDS="$DRAIN_INTERVAL_SECONDS" \
    --setenv=CONCIERGE_DEPLOY_DETACHED=1 \
    "${DEPLOY_COMMAND[@]}"
  echo "Deployment is queued outside the bot cgroup. Follow it with: journalctl -fu $unit"
}

claim_deployment_run() {
  local claim_output claim_status status=0
  [ -n "$DEPLOY_RUN_ID" ] || return 0
  run_retaining_output deployment-claim env CONCIERGE_RELEASE_OFFLINE="${CONCIERGE_RELEASE_OFFLINE:-${CONCIERGE_BOOTSTRAP_STOPPED:-0}}" CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$DEPLOY_STATE_SCRIPT" claim \
    --run-id "$DEPLOY_RUN_ID" --owner-pid "$DEPLOY_OWNER_PID" || status=$?
  if [ "$status" -ne 0 ]; then
    DEPLOY_FAILURE_REASON="$DEPLOY_FAILURE_REASON $FAILED_COMMAND_SUMMARY"
    return "$status"
  fi
  claim_output=$CAPTURED_OUTPUT
  printf '%s\n' "$claim_output"
  claim_status=$(printf '%s\n' "$claim_output" | jq -er '.status')
  DEPLOY_DESIRED_COMMIT=$(printf '%s\n' "$claim_output" | jq -r '.desired_commit // empty')
  if [ "$claim_status" = "terminal" ] || [ "$claim_status" = "repair_owned" ]; then
    # This runner is finished; a repair-owned durable run remains nonterminal under its supervisor.
    DEPLOY_RUN_TERMINAL=1
    INTERRUPTED_RECOVERY_HANDLED=1
    return 0
  fi
  [ "$claim_status" = "draining" ] || {
    echo "DEPLOY FAILED: durable run claim returned unexpected status $claim_status." >&2
    return 1
  }
}

record_deployment_phase() {
  local phase=$1 detail
  detail=${2:-}
  [ -n "$detail" ] || detail='{}'
  [ -n "$DEPLOY_RUN_ID" ] || return 0
  CONCIERGE_RELEASE_OFFLINE="${CONCIERGE_RELEASE_OFFLINE:-${CONCIERGE_BOOTSTRAP_STOPPED:-0}}" CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$DEPLOY_STATE_SCRIPT" phase \
    --run-id "$DEPLOY_RUN_ID" --phase "$phase" --detail "$detail"
}

deployment_stage_label() {
  case "$1" in
    starting) printf 'Deployment startup' ;;
    run-claim) printf 'Durable run claim' ;;
    origin-verification) printf 'Git origin verification' ;;
    state-migration) printf 'Deployment state migration' ;;
    admission-drain) printf 'Active-work drain' ;;
    git-update) printf 'Git update' ;;
    dependency-install) printf 'Production dependency installation' ;;
    runtime-install) printf 'Runtime installation' ;;
    candidate-activation) printf 'Candidate release activation' ;;
    capture-runtime-install) printf 'Capture ingress installation' ;;
    capture-restart-and-health) printf 'Capture ingress restart and health verification' ;;
    candidate-restart-and-health) printf 'Candidate restart and health verification' ;;
    repair-cutover) printf 'Trusted-root repair cutover' ;;
    interrupted-*) printf 'Interrupted candidate recovery' ;;
    *) printf 'Deployment stage %s' "$1" ;;
  esac
}

record_deployment_failure() {
  local deploy_status=$1 error stage_label
  [ -n "$DEPLOY_RUN_ID" ] || return 0
  [ "$DEPLOY_RUN_TERMINAL" = "0" ] || return 0
  stage_label=$(deployment_stage_label "$CURRENT_DEPLOY_STAGE")
  error="$stage_label failed: $DEPLOY_FAILURE_REASON"
  set +e
  CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$DEPLOY_STATE_SCRIPT" fail \
    --run-id "$DEPLOY_RUN_ID" \
    --error "$error" \
    --stage "$CURRENT_DEPLOY_STAGE" \
    --failed-command "$LAST_FAILED_COMMAND" \
    --failure-line "$LAST_FAILURE_LINE" \
    --exit-status "$deploy_status"
  set -e
  DEPLOY_RUN_TERMINAL=1
}

record_deployment_success() {
  [ -n "$DEPLOY_RUN_ID" ] || return 0
  local evidence
  evidence=$(jq -cn \
    --arg capture "$CAPTURE_PROBE_RESULT" \
    --arg service "functional health passed" \
    --arg runtime_sha "$DEPLOYED_RUNTIME_SHA" \
    --arg release_digest "$CANDIDATE_ARTIFACT_DIGEST" \
    '{capture_probe:$capture,service_probe:$service,runtime_sha:$runtime_sha,release_digest:$release_digest,admission_gates:"released"}')
  CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$DEPLOY_STATE_SCRIPT" succeed \
    --run-id "$DEPLOY_RUN_ID" \
    --repo "$REPO" \
    --deployed-commit "$DEPLOYED_COMMIT" \
    --service-invocation-id "$DEPLOYED_INVOCATION_ID" \
    --evidence "$evidence"
  DEPLOY_RUN_TERMINAL=1
}

record_deployment_ambiguity() {
  local error=$1 notice_reason=${2:-$1} exit_status=${3:-}
  local failed_command=${4:-$LAST_FAILED_COMMAND} failure_line=${5:-$LAST_FAILURE_LINE}
  [ -n "$DEPLOY_RUN_ID" ] || return 0
  [ "$DEPLOY_RUN_TERMINAL" = "0" ] || return 0
  local arguments=( \
    --run-id "$DEPLOY_RUN_ID" \
    --outcome ambiguous \
    --error "$error" \
    --notice-reason "$notice_reason" \
    --stage "$CURRENT_DEPLOY_STAGE" \
  )
  if [ -n "$failed_command" ] && [ "$failed_command" != "unknown" ]; then
    arguments+=(--failed-command "$failed_command")
  fi
  if [ "$failure_line" -gt 0 ] 2>/dev/null; then arguments+=(--failure-line "$failure_line"); fi
  if [ -n "$exit_status" ]; then arguments+=(--exit-status "$exit_status"); fi
  CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$DEPLOY_STATE_SCRIPT" fail "${arguments[@]}"
  DEPLOY_RUN_TERMINAL=1
}

prepare_capture_identity() {
  install -d -m 0755 "$SYSUSERS_DIR"
  install -m 0644 "$CONTROL_SYSTEMD_DIR/concierge-capture.conf" "$SYSUSERS_DIR/concierge-capture.conf"
  systemd-sysusers "$SYSUSERS_DIR/concierge-capture.conf"
  install -d -o "$CAPTURE_USER" -g "$CAPTURE_USER" -m 0700 "$CAPTURE_STATE_DIR" "$CAPTURE_AUDIO_DIR"
}

wait_for_drain_recheck() {
  local wait_status=0
  sleep "$DRAIN_INTERVAL_SECONDS" || wait_status=$?
  if [ "$wait_status" -eq 0 ] || [ "$wait_status" -ge 128 ]; then
    return 0
  fi
  return "$wait_status"
}

wake_deployment_waiter() {
  DEPLOY_DRAIN_WAKE=1
  if [ -n "$DEPLOY_WAIT_PID" ]; then
    kill "$DEPLOY_WAIT_PID" 2>/dev/null || true
  fi
}

wait_for_deployment_activity() {
  if [ "$DEPLOY_DRAIN_WAKE" = "1" ]; then
    DEPLOY_DRAIN_WAKE=0
    return 0
  fi
  sleep "$DEPLOY_IDLE_RECHECK_SECONDS" &
  DEPLOY_WAIT_PID=$!
  if [ "$DEPLOY_DRAIN_WAKE" = "1" ]; then
    kill "$DEPLOY_WAIT_PID" 2>/dev/null || true
  fi
  wait "$DEPLOY_WAIT_PID" 2>/dev/null || true
  DEPLOY_WAIT_PID=""
  DEPLOY_DRAIN_WAKE=0
}

claim_capture_gate() {
  local output status
  [ -z "$CAPTURE_DRAIN_TOKEN" ] || return 0
  while true; do
    set +e
    output=$(CONCIERGE_CAPTURE_STATE_DIR="$CAPTURE_STATE_DIR" "$BUN_BIN" run "$CAPTURE_DRAIN_STATUS_SCRIPT" claim --owner-pid "$DEPLOY_OWNER_PID" --adopt-held)
    status=$?
    set -e
    echo "$output"
    case "$status" in
      0)
        CAPTURE_DRAIN_TOKEN=$(printf '%s\n' "$output" | jq -er '.token') || {
          echo "DEPLOY FAILED: capture drain claim succeeded without a readable token." >&2
          return 1
        }
        echo "Capture delivery gate claimed. New webhooks will queue until deploy finishes."
        return 0
        ;;
      10)
        echo "A capture is being delivered; deployment will check again in $DRAIN_INTERVAL_SECONDS seconds."
        wait_for_drain_recheck
        ;;
      *)
        echo "DEPLOY FAILED: capture delivery ownership could not be determined safely (exit $status)." >&2
        return 1
        ;;
    esac
  done
}

hold_capture_gate() {
  [ -n "$CAPTURE_DRAIN_TOKEN" ] || {
    echo "DEPLOY FAILED: cannot hold an unclaimed capture gate." >&2
    return 1
  }
  CONCIERGE_CAPTURE_STATE_DIR="$CAPTURE_STATE_DIR" "$BUN_BIN" run \
    "$CAPTURE_DRAIN_STATUS_SCRIPT" hold "$CAPTURE_DRAIN_TOKEN"
  CAPTURE_DRAIN_HELD=1
  echo "Capture delivery gate is durably held until Concierge passes functional health."
}

release_capture_gate() {
  local force=${1:-} status
  [ -n "$CAPTURE_DRAIN_TOKEN" ] || return 0
  if [ "$CAPTURE_DRAIN_HELD" = "1" ] && [ "$force" != "force" ]; then
    echo "Capture delivery remains durably held because Concierge did not pass functional health." >&2
    return 0
  fi
  set +e
  CONCIERGE_CAPTURE_STATE_DIR="$CAPTURE_STATE_DIR" "$BUN_BIN" run \
    "$CAPTURE_DRAIN_STATUS_SCRIPT" \
    "$([ "$force" = "force" ] && printf release || printf release-live)" \
    "$CAPTURE_DRAIN_TOKEN"
  status=$?
  set -e
  if [ "$status" -ne 0 ]; then
    echo "WARNING: failed to release capture gate $CAPTURE_DRAIN_TOKEN; the service will reclaim it after this process exits." >&2
    return "$status"
  fi
  CAPTURE_DRAIN_TOKEN=""
  CAPTURE_DRAIN_HELD=0
}

claim_deployment_gate() {
  local output status claim_status
  [ -z "$DRAIN_TOKEN" ] || return 0
  while true; do
    set +e
    output=$(CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$DRAIN_STATUS_SCRIPT" claim --owner-pid "$DEPLOY_OWNER_PID")
    status=$?
    set -e
    echo "$output"
    if [ "$status" -ne 0 ]; then
      echo "DEPLOY FAILED: provider admission could not be tested safely (drain-status exit $status)." >&2
      return 1
    fi
    DRAIN_TOKEN=$(printf '%s\n' "$output" | jq -er '.token') || {
      echo "DEPLOY FAILED: drain claim succeeded without a readable token." >&2
      return 1
    }
    claim_status=$(printf '%s\n' "$output" | jq -er '.status') || {
      echo "DEPLOY FAILED: drain claim succeeded without a readable status." >&2
      release_turn_gate || true
      return 1
    }
    case "$claim_status" in
      claimed_drained|claimed_stale)
        echo "Deployment gate claimed at an idle boundary."
        if ! claim_capture_gate; then
          release_turn_gate || true
          return 1
        fi
        return 0
        ;;
      claimed_draining)
        echo "Provider work is active; deployment yields and Concierge remains open."
        release_turn_gate || return 1
        wait_for_deployment_activity
        ;;
      *)
        echo "DEPLOY FAILED: unrecognized drain claim status: $claim_status" >&2
        release_turn_gate || true
        return 1
        ;;
    esac
  done
}

release_turn_gate() {
  local status=0
  if [ -n "$DRAIN_TOKEN" ]; then
    set +e
    CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$DRAIN_STATUS_SCRIPT" release "$DRAIN_TOKEN"
    status=$?
    set -e
    if [ "$status" -ne 0 ]; then
      echo "WARNING: failed to release deployment gate token $DRAIN_TOKEN; startup recovery will clear it once this process exits." >&2
    else
      DRAIN_TOKEN=""
    fi
  fi
  return "$status"
}

release_deployment_gate() {
  local status=0
  release_turn_gate || status=$?
  release_capture_gate force || status=$?
  return "$status"
}

recover_abandoned_gates() {
  CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$DRAIN_STATUS_SCRIPT" recover
  CONCIERGE_CAPTURE_STATE_DIR="$CAPTURE_STATE_DIR" "$BUN_BIN" run "$CAPTURE_DRAIN_STATUS_SCRIPT" recover
}

cleanup_failed_deployment() {
  local deploy_status=$?
  if [ "$deploy_status" = 75 ] && [ "$PREFLIGHT_REFUSED" = 1 ] && [ "$RELEASE_OWNER_HEALTH_PENDING" = 0 ] &&
    [ "$PRESERVE_GATES_ON_FAILURE" != 1 ]; then
    # Keep the existing run reclaimable by the supervisor. There is no failed
    # activation to repair and no reason to keep either admission gate closed.
    release_deployment_gate || true
    return "$deploy_status"
  fi
  if [ "$PRESERVE_GATES_ON_FAILURE" = "1" ]; then
    record_deployment_failure "$deploy_status" || true
    echo "DEPLOY FAILED during the project-scaffold cutover. Admission gates remain held and $SERVICE must stay stopped until the documented recovery is completed." >&2
    echo "Turn gate token: $DRAIN_TOKEN" >&2
    echo "Capture gate token: $CAPTURE_DRAIN_TOKEN" >&2
    return "$deploy_status"
  fi
  if [ -n "$DEPLOY_RUN_ID" ] && [ "$DEPLOY_RUN_TERMINAL" = "0" ] && [ "$PREFLIGHT_REFUSED" != "1" ] && \
    handoff_failed_deployment_to_repair "$deploy_status"; then
    if [ "${REPAIR_LAUNCH_PENDING:-0}" = 1 ]; then
      echo "Deployment repair incident is durable; the deployment worker will retry its refused service launch." >&2
    else
      echo "Deployment failure was handed to autonomous trusted-root repair." >&2
    fi
    trap - EXIT ERR INT TERM
    exit 0
  fi
  record_deployment_failure "$deploy_status" || true
  if [ "$RELEASE_OWNER_HEALTH_PENDING" = 1 ]; then
    echo "DEPLOY FAILED: release publication has no restored healthy owner proof; admission gates remain held for recovery." >&2
    return "$deploy_status"
  fi
  unblock_capture_admission || true
  release_turn_gate || true
  release_capture_gate || true
  return "$deploy_status"
}

handoff_failed_deployment_to_repair() {
  local deploy_status=$1 lkg_output current_output failed_commit restored_commit failure_error fingerprint
  local current_commit current_artifact lkg_commit lkg_artifact release_outcome='restored and started'
  local incident_output incident_id unit_name repair_status restored_health=0
  failed_commit=${FAILED_CANDIDATE_COMMIT:-${DEPLOYED_COMMIT:-$(git -C "$REPO" rev-parse HEAD 2>/dev/null || true)}}
  FAILED_CANDIDATE_COMMIT="$failed_commit"
  [[ "$failed_commit" =~ ^[0-9a-f]{40}$ ]] || return 1

  # Preparation can fail before activation. In that case the verified last-known-good
  # owner is still serving; stopping it to restore the same pointer creates an outage.
  if [ "$CURRENT_DEPLOY_STAGE" = candidate-activation ] && [ "$RELEASE_OWNER_HEALTH_PENDING" = 0 ] && \
    current_output=$(CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$RELEASE_MANAGER_SCRIPT" current) && \
    lkg_output=$(CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$RELEASE_MANAGER_SCRIPT" lkg); then
    current_commit=$(printf '%s\n' "$current_output" | jq -er '.git_commit' 2>/dev/null || true)
    current_artifact=$(printf '%s\n' "$current_output" | jq -er '.artifact_path' 2>/dev/null || true)
    lkg_commit=$(printf '%s\n' "$lkg_output" | jq -er '.git_commit' 2>/dev/null || true)
    lkg_artifact=$(printf '%s\n' "$lkg_output" | jq -er '.artifact_path' 2>/dev/null || true)
    if [ -n "$current_commit" ] && [ -n "$current_artifact" ] && \
      [ "$current_commit" = "$lkg_commit" ] && [ "$current_artifact" = "$lkg_artifact" ]; then
      DEPLOYED_COMMIT="$current_commit"
      if [ "$(systemctl is-active "$SERVICE" 2>/dev/null || true)" = active ] && probe_service; then
        restored_commit="$current_commit"
        restored_health=1
        release_outcome='kept serving'
        echo "Candidate failed before activation; the verified last-known-good owner remains serving."
      fi
    fi
  fi
  if [ "$restored_health" != 1 ]; then
    stop_release_owner || return 1
    lkg_output=$(CONCIERGE_RELEASE_OFFLINE=1 CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$RELEASE_MANAGER_SCRIPT" restore-lkg --keep-control 2>/dev/null) || return 1
    restored_commit=$(printf '%s\n' "$lkg_output" | jq -er '.git_commit') || return 1
    DEPLOYED_COMMIT="$restored_commit"
    start_unit "$SERVICE" || return 1
    if probe_service; then
      restored_health=1
    else
      restart_unit "$SERVICE" || true
      if probe_service; then restored_health=1; fi
    fi
  fi
  failure_error="Deployment stage $CURRENT_DEPLOY_STAGE exited $deploy_status for candidate $failed_commit. $DEPLOY_FAILURE_REASON The last-known-good release $restored_commit was $release_outcome."
  fingerprint=$(printf '%s' "$CURRENT_DEPLOY_STAGE|$deploy_status|$LAST_FAILED_COMMAND" \
    | sha256sum | awk '{print $1}')

  if [ "$restored_health" = "1" ]; then
    release_deployment_gate || return 1
    recover_abandoned_gates || return 1
  else
    failure_error="$failure_error Last-known-good health could not yet be re-proven, so admission remains closed for repair."
  fi

  set +e
  incident_output=$(CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$DEPLOY_STATE_SCRIPT" repair-begin \
    --run-id "$DEPLOY_RUN_ID" \
    --failed-commit "$failed_commit" \
    --restored-commit "$restored_commit" \
    --failure-fingerprint "$fingerprint" \
    --error "$failure_error")
  repair_status=$?
  set -e
  echo "$incident_output"
  if [ "$repair_status" -eq 2 ]; then
    DEPLOY_RUN_TERMINAL=1
    return 0
  fi
  [ "$repair_status" -eq 0 ] || return "$repair_status"
  # From this point the durable repair incident owns the run. A launcher failure
  # must leave it eligible for the deployment worker, not let cleanup mark it failed.
  DEPLOY_RUN_TERMINAL=1
  incident_id=$(printf '%s\n' "$incident_output" | jq -er '.incident_id')
  unit_name=$(printf '%s\n' "$incident_output" | jq -er '.unit_name')
  copy_failed_command_output_into_incident "$incident_id"
  if ! install_systemd_unit concierge-deployment-repair@.service || \
    ! systemctl daemon-reload || ! systemctl start "$unit_name"; then
    # The incident is durable and remains runnable while the deployment run is releasing.
    # Mark this shell's handoff complete so cleanup cannot terminalize that run; the
    # deployment worker retries the exact incident's service launch.
    REPAIR_LAUNCH_PENDING=1
    echo "Repair service launch was refused; incident $incident_id remains available for the deployment worker to retry." >&2
    return 0
  fi
  echo "Autonomous trusted-root repair started as $unit_name (incident $incident_id)."
}

block_new_capture_connections() {
  if ! "$IPTABLES_BIN" -w -C OUTPUT -p tcp -d 127.0.0.1 --dport 8080 \
    -m conntrack --ctstate NEW -m comment --comment "$CAPTURE_BLOCK_COMMENT" -j REJECT 2>/dev/null; then
    "$IPTABLES_BIN" -w -I OUTPUT -p tcp -d 127.0.0.1 --dport 8080 \
      -m conntrack --ctstate NEW -m comment --comment "$CAPTURE_BLOCK_COMMENT" -j REJECT
  fi
  CAPTURE_ADMISSION_BLOCKED=1
  echo "New capture connections are blocked while the legacy receiver drains."
}

wait_for_capture_connections() {
  while "$SS_BIN" -Htn state established '( sport = :8080 or dport = :8080 )' | grep -q .; do
    echo "An existing capture upload is still active; checking again in $DRAIN_INTERVAL_SECONDS seconds."
    wait_for_drain_recheck
  done
}

unblock_capture_admission() {
  [ "$CAPTURE_ADMISSION_BLOCKED" = "1" ] || return 0
  "$IPTABLES_BIN" -w -D OUTPUT -p tcp -d 127.0.0.1 --dport 8080 \
    -m conntrack --ctstate NEW -m comment --comment "$CAPTURE_BLOCK_COMMENT" -j REJECT
  CAPTURE_ADMISSION_BLOCKED=0
  echo "Capture admission restored."
}

install_systemd_unit() {
    local unit=$1 src dest
    src="$CONTROL_SYSTEMD_DIR/$unit"
    dest="$SYSTEMD_DIR/$unit"
    if [ -L "$dest" ] && [ "$(readlink "$dest")" = /dev/null ]; then
      if [ "$unit" != concierge-deployment-repair@.service ] || [ "${CONCIERGE_REPLACE_OWNED_REPAIR_MASK:-0}" != 1 ]; then
        return 0
      fi
    fi
    if [ ! -f "$src" ]; then
      echo "DEPLOY FAILED: required systemd source is missing: $src" >&2
      return 1
    fi
    # A unit that requires one this machine does not have would never start again (the ledger's
    # mount unit comes from remote-box, which must be deployed first).
    local required
    for required in $(sed -n 's/^Requires=//p' "$src"); do
      if ! systemctl cat "$required" >/dev/null 2>&1; then
        echo "DEPLOY FAILED: $unit requires $required, which is not installed; deploy remote-box first." >&2
        return 1
      fi
    done
    # A credential file the unit loads but this machine lacks would stop it from starting at all
    # (thnkr.ing's owner token comes from remote-box's deploy).
    local credential
    for credential in $(sed -n 's/^LoadCredential=[^:]*://p' "$src"); do
      if [ ! -f "$credential" ]; then
        echo "DEPLOY FAILED: $unit loads $credential, which does not exist; deploy remote-box first." >&2
        return 1
      fi
    done
    if ! cmp -s "$src" "$dest" 2>/dev/null; then
      install -m 0644 "$src" "$dest"
      echo "  installed $unit"
    fi
}

install_systemd_units() {
  local unit
  for unit in concierge-bot.service agent-inbox.service concierge-deployment-repair@.service concierge-service-failure@.service; do
    # The running control release may predate the failure-notice unit. The
    # candidate carries it and is installed again before its service restart.
    if [ "$unit" = concierge-service-failure@.service ] && [ ! -f "$CONTROL_SYSTEMD_DIR/$unit" ]; then continue; fi
    install_systemd_unit "$unit"
  done
  systemctl daemon-reload
}

install_deployment_runtime() {
  CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$RELEASE_MANAGER_SCRIPT" install-runtime
}

require_last_known_good_release() {
  local was_offline=${CONCIERGE_RELEASE_OFFLINE:-0} restored
  select_release_publication || return $?
  if ! restored=$(CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$RELEASE_MANAGER_SCRIPT" restore-lkg --keep-control); then
    echo "DEPLOY FAILED: no verified immutable last-known-good release exists. Run the documented one-time trusted-root repair cutover before deploying a candidate." >&2
    return 1
  fi
  if [ "${CONCIERGE_RELEASE_OFFLINE:-0}" = 1 ] && [ "$was_offline" != 1 ]; then
    local DEPLOYED_COMMIT
    DEPLOYED_COMMIT=$(printf '%s\n' "$restored" | jq -er '.git_commit') || return $?
    start_unit "$SERVICE" || return $?
    probe_service || return $?
  fi
}

# Runs a controller command whose stdout this script reads, and keeps both of its streams.
# A failing `output=$(command)` under set -e ended the script before the output was printed, so
# the release manager's JSON error never reached the journal or the incident (incident dba27ddf,
# 2026-11-04). Stdout lands in CAPTURED_OUTPUT for the caller; stderr still reaches the journal.
# On failure both streams are kept under command-failures/ (FAILED_COMMAND_EVIDENCE_DIR), which
# the repair handoff copies into the incident, and FAILED_COMMAND_SUMMARY carries their tails for
# the caller's DEPLOY_FAILURE_REASON, the text the incident records.
run_retaining_output() {
  local label=$1 status stderr_file
  shift
  FAILED_COMMAND_EVIDENCE_DIR=""
  FAILED_COMMAND_SUMMARY=""
  stderr_file=$(mktemp)
  set +e
  # stderr streams to the journal as it is written (an owner wait can last 90 s) and to the file;
  # the substitution waits for tee so the file is complete before it is read. The shell opens tee
  # itself (exec) so $! names it: a redirection on an external command sets up the substitution
  # in the forked child, leaving $! unset, and set -u then ended the substitution with status 1.
  CAPTURED_OUTPUT=$(
    exec 3> >(tee "$stderr_file" >&2)
    tee_pid=$!
    "$@" 2>&3
    command_status=$?
    exec 3>&-
    wait "$tee_pid"
    exit "$command_status"
  )
  status=$?
  set -e
  if [ "$status" -ne 0 ]; then
    # Printed here too, because a caller that stops on the failure never prints it.
    if [ -n "$CAPTURED_OUTPUT" ]; then printf '%s\n' "$CAPTURED_OUTPUT"; fi
    retain_failed_command_output "$label" "$status" "$stderr_file" "$*" || true
  fi
  rm -f "$stderr_file"
  return "$status"
}

retain_failed_command_output() {
  local label=$1 status=$2 stderr_file=$3 command_line=$4 root directory
  root="$DEPLOYMENT_RELEASE_ROOT/command-failures"
  directory="$root/${DEPLOY_RUN_ID:-manual}-$label-$(date -u +%Y%m%dT%H%M%SZ)"
  install -d -m 0700 "$root" "$directory"
  # Each stream keeps its last MiB; the failing line is at the end of a controller command.
  printf '%s\n' "$CAPTURED_OUTPUT" | tail -c 1048576 >"$directory/stdout.log"
  tail -c 1048576 "$stderr_file" >"$directory/stderr.log"
  printf '{"label":"%s","exit_status":%s,"command":%s}\n' "$label" "$status" \
    "$(printf '%s' "$command_line" | jq -Rs .)" >"$directory/status.json"
  chmod 0600 "$directory"/*
  # The newest 20 failures are kept, like candidate-check evidence.
  ls -1dt "$root"/*/ 2>/dev/null | tail -n +21 | xargs -r rm -rf --
  FAILED_COMMAND_EVIDENCE_DIR="$directory"
  FAILED_COMMAND_SUMMARY="The $label command exited $status. stdout: $(tail -c 2000 "$directory/stdout.log") stderr: $(tail -c 2000 "$directory/stderr.log") complete output: $directory (a repair incident keeps its own copy in its failed-command folder)"
}

# A failure the update recovered from (a newer commit superseded the candidate) is not evidence
# for whatever fails later.
forget_failed_command_output() {
  FAILED_COMMAND_EVIDENCE_DIR=""
  FAILED_COMMAND_SUMMARY=""
}

# The incident keeps the failing command's own streams beside the repair agent's log, so neither
# the repair agent nor an operator has to reproduce a refusal it already printed.
copy_failed_command_output_into_incident() {
  local target
  [ -n "$FAILED_COMMAND_EVIDENCE_DIR" ] && [ -d "$FAILED_COMMAND_EVIDENCE_DIR" ] || return 0
  target="$DEPLOYMENT_RELEASE_ROOT/incidents/$1/failed-command"
  install -d -m 0700 "$target" && cp -p "$FAILED_COMMAND_EVIDENCE_DIR"/* "$target/" \
    || echo "The failed command's output could not be copied into incident $1; it stays in $FAILED_COMMAND_EVIDENCE_DIR." >&2
}

prepare_candidate_release() {
  local output status detail
  [ -n "$DEPLOY_RUN_ID" ] || return 0
  status=0
  run_retaining_output candidate-prepare env CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$RELEASE_MANAGER_SCRIPT" prepare \
    --run-id "$DEPLOY_RUN_ID" --commit "$DEPLOYED_COMMIT" || status=$?
  output=$CAPTURED_OUTPUT
  if [ "$status" -ne 0 ]; then
    if candidate_advanced; then forget_failed_command_output; return 0; fi
    detail=$(printf '%s\n' "$output" | jq -c '{status,error}' 2>/dev/null || printf '%s' "$output")
    # The release manager bounds each stream; retain both tails in the durable
    # failure reason as well as its full JSON line in the deploy journal.
    detail=${detail:0:8000}
    DEPLOY_FAILURE_REASON="The immutable candidate release could not be prepared. Candidate preparation reported: $detail $FAILED_COMMAND_SUMMARY"
    return "$status"
  fi
  printf '%s\n' "$output"
  CANDIDATE_ARTIFACT_PATH=$(printf '%s\n' "$output" | jq -er '.artifact_path')
  CANDIDATE_ARTIFACT_DIGEST=$(printf '%s\n' "$output" | jq -er '.artifact_digest')
  # The candidate will replace a coordinator whose agents may still be running in execution hosts.
  # It must be able to take back every host protocol they speak; otherwise nothing is activated or
  # restarted (design 2026-10-07 §3.1 step 2, docs/architecture/EXECUTION-HOST.md).
  # It is compared with the release actually running and the one a failure would restore.
  # Either one unknown refuses the activation and leaves the service alone.
  local running_artifact="" rollback_artifact=""
  if run_retaining_output current-release env CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$RELEASE_MANAGER_SCRIPT" current; then
    running_artifact=$(printf '%s\n' "$CAPTURED_OUTPUT" | jq -er '.artifact_path' 2>/dev/null || true)
    if run_retaining_output last-known-good-release env CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$RELEASE_MANAGER_SCRIPT" lkg; then
      rollback_artifact=$(printf '%s\n' "$CAPTURED_OUTPUT" | jq -er '.artifact_path' 2>/dev/null || true)
    fi
  fi
  if [ -z "$running_artifact" ] || [ -z "$rollback_artifact" ]; then
    if candidate_advanced; then forget_failed_command_output; return 0; fi
    DEPLOY_FAILURE_REASON="The installed and last-known-good releases could not be identified, so the candidate's compatibility with agents already running could not be proven. $FAILED_COMMAND_SUMMARY"
    PREFLIGHT_REFUSED=1
    return 1
  fi
  status=0
  run_retaining_output adoptable-check env CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$CANDIDATE_ARTIFACT_PATH/control/drain-status.js" adoptable-check \
    --running "$running_artifact" --rollback "$rollback_artifact" || status=$?
  output=$CAPTURED_OUTPUT
  if [ "$status" -ne 0 ]; then
    if candidate_advanced; then forget_failed_command_output; return 0; fi
    DEPLOY_FAILURE_REASON="The candidate release cannot take back agents that are still running in execution hosts: ${output:0:2400} $FAILED_COMMAND_SUMMARY"
    # Nothing was activated: the running release stays exactly as it is (no restore, no restart).
    PREFLIGHT_REFUSED=1
    return "$status"
  fi
  printf '%s\n' "$output"
  if candidate_advanced; then return 0; fi
  PREFLIGHT_REFUSED=1
  acquire_migration_snapshot_lock || return $?
  PREFLIGHT_REFUSED=0
  if [ "$running_artifact" != "$rollback_artifact" ]; then
    require_last_known_good_release || return $?
  fi
  # In an operator-controlled offline rollout, the serving owner is not needed
  # for activation. A stuck old owner can retain the ledger writer and make the
  # activated candidate impossible to record, so stop it before the pointer moves.
  select_release_publication || return $?
  # In stopped publication we already crossed the activation boundary. A
  # later push is a following release, so never replan against a stopped owner.
  local supersede_args=()
  if [ "${CONCIERGE_RELEASE_OFFLINE:-0}" != 1 ]; then supersede_args=(--allow-supersede); fi
  status=0
  run_retaining_output candidate-activate env CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$RELEASE_MANAGER_SCRIPT" activate \
    --run-id "$DEPLOY_RUN_ID" --artifact "$CANDIDATE_ARTIFACT_PATH" "${supersede_args[@]}" || status=$?
  output=$CAPTURED_OUTPUT
  if [ "$status" -ne 0 ]; then
    DEPLOY_FAILURE_REASON="The immutable candidate release could not be activated. $FAILED_COMMAND_SUMMARY"
    return "$status"
  fi
  printf '%s\n' "$output"
  if [ "$(printf '%s\n' "$output" | jq -er '.status')" = superseded ]; then
    release_migration_snapshot_lock
    CANDIDATE_SUPERSEDED=1
  fi
}

promote_candidate_release() {
  [ -n "$CANDIDATE_ARTIFACT_DIGEST" ] || return 0
  select_release_publication || return $?
  CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$RELEASE_MANAGER_SCRIPT" promote \
    --run-id "$DEPLOY_RUN_ID" --artifact-digest "$CANDIDATE_ARTIFACT_DIGEST" \
    --artifact "$CANDIDATE_ARTIFACT_PATH" || return $?
  if [ "${CONCIERGE_RELEASE_OFFLINE:-0}" = 1 ]; then
    start_unit "$SERVICE" || return $?
    probe_service || return $?
  fi
  DEPLOY_FAILURE_REASON="The Google account identity hook could not be installed."
  "$CANDIDATE_ARTIFACT_PATH/control/install-antigravity-account-hook.sh" \
    "$CANDIDATE_ARTIFACT_PATH/control/antigravity-account-statusline.sh"
}

# Runs after success is recorded and outside the failure traps, at low priority, so a slow or
# failed prune never fails an update; the next update tries again. The promoted release's own
# manager does it, reading the ledger's references through the serving owner. Control recovery
# does not prune: its ledger reads are offline.
prune_old_releases() {
  [ -n "$CANDIDATE_ARTIFACT_PATH" ] || return 0
  ionice -c3 nice -n19 env CONCIERGE_STATE_DIR="$STATE_DIR" \
    "$BUN_BIN" run "$CANDIDATE_ARTIFACT_PATH/control/release-manager.js" prune \
    || echo "Old release pruning failed; the next update retries it." >&2
  # A healthy update was just promoted, so earlier pre-repair copies have done their job; those the
  # nightly off-box backup has captured, and incident database copies past their window, are retired.
  ionice -c3 nice -n19 env CONCIERGE_STATE_DIR="$STATE_DIR" \
    "$BUN_BIN" run "$CANDIDATE_ARTIFACT_PATH/control/migrate-deployment-repair.js" --retire-captured \
    || echo "Retiring captured ledger copies failed; the next update retries it." >&2
}

install_router_actions() {
  local source="$CONTROL_SYSTEMD_DIR/router-actions.sh"
  if [ ! -f "$source" ]; then
    echo "DEPLOY FAILED: router action source is missing: $source" >&2
    return 1
  fi
  install -d -m 0755 "$(dirname "$ROUTER_ACTIONS_DEST")"
  install -m 0755 "$source" "$ROUTER_ACTIONS_DEST"
}

install_capture_runtime() {
  local bundle_tmp bun_tmp
  "$BUN_BIN" run "$REPO/bot/scripts/retry-architecture-lint.ts"
  install -d -m 0755 "$CAPTURE_RUNTIME_DIR" "$(dirname "$CAPTURE_CONFIG_DEST")"
  bundle_tmp="$CAPTURE_RUNTIME_DIR/.capture-ingress.$$.js"
  bun_tmp="$CAPTURE_RUNTIME_DIR/.bun.$$"
  "$BUN_BIN" build "$REPO/bot/src/capture-ingress.ts" --target bun --outfile "$bundle_tmp"
  install -m 0755 "$(realpath "$BUN_BIN")" "$bun_tmp"
  mv "$bundle_tmp" "$CAPTURE_RUNTIME_DIR/capture-ingress.js"
  mv "$bun_tmp" "$CAPTURE_RUNTIME_DIR/bun"
  chmod 0755 "$CAPTURE_RUNTIME_DIR/capture-ingress.js" "$CAPTURE_RUNTIME_DIR/bun"
  install -m 0644 "$CONTROL_CONFIG_DIR/capture-routes.toml" "$CAPTURE_CONFIG_DEST"
}

capture_runtime_fingerprint() {
  # This records the bytes a successfully started ingress loaded, not merely the
  # files a candidate installed. A failed update cannot make an old process look current.
  sha256sum \
    "$CAPTURE_RUNTIME_DIR/capture-ingress.js" "$CAPTURE_RUNTIME_DIR/bun" \
    "$CAPTURE_CONFIG_DEST" "$SYSTEMD_DIR/agent-inbox.service" \
    /etc/agent-inbox.token /etc/concierge/pebble-index.token \
    /etc/concierge/thinkering.token /etc/concierge/capture-queue.token \
    | sha256sum | awk '{print $1}'
}

retire_capture_credentials() {
  local retired_path
  for retired_path in /etc/concierge/home-assistant.token; do
    [ ! -e "$retired_path" ] || unlink "$retired_path"
  done
}

record_capture_running_fingerprint() {
  local fingerprint temporary
  fingerprint=$(capture_runtime_fingerprint)
  temporary="$CAPTURE_RUNNING_FINGERPRINT.$$"
  printf '%s\n' "$fingerprint" > "$temporary"
  chmod 0600 "$temporary"
  mv "$temporary" "$CAPTURE_RUNNING_FINGERPRINT"
}

capture_runtime_needs_restart() {
  local installed current
  [ -f "$CAPTURE_RUNNING_FINGERPRINT" ] || return 0
  installed=$(capture_runtime_fingerprint)
  current=$(cat "$CAPTURE_RUNNING_FINGERPRINT")
  [ "$installed" != "$current" ]
}

probe_capture_ingress() {
  local attempt state main_pid
  for attempt in $(seq 1 10); do
    state=$(systemctl is-active agent-inbox.service 2>/dev/null || true)
    main_pid=$(systemctl show agent-inbox.service --property=MainPID --value 2>/dev/null || true)
    if [ "$state" = "active" ] && [ "${main_pid:-0}" -gt 0 ] 2>/dev/null; then
      if "$BUN_BIN" run "$CAPTURE_HEALTHCHECK_SCRIPT"; then
        echo "Capture ingress probe passed (state=$state, MainPID=$main_pid, local health=ok)."
        return 0
      fi
    fi
    [ "$attempt" -eq 10 ] || sleep 1
  done
  echo "CAPTURE INGRESS FAILED FUNCTIONAL PROBE. Recent logs:" >&2
  journalctl -u agent-inbox.service --since "2 min ago" --no-pager | tail -50 >&2
  return 1
}

probe_service() {
  local deadline state main_pid invocation_id online runtime_sha unit_environment codex_runner
  # Probe the Codex path the installed unit actually uses; the detached deploy shell does not
  # inherit the service's Environment= lines.
  unit_environment=$(systemctl show "$SERVICE" --property=Environment --value 2>/dev/null || true)
  codex_runner=$(printf ' %s\n' "$unit_environment" | sed -n 's/.*[[:space:]]CONCIERGE_CODEX_RUNNER=\([^[:space:]]*\).*/\1/p')
  # Socket Mode can remain alive in its connection handshake through a transient
  # Slack delay. Give startup a real readiness deadline instead of interpreting
  # ten polling attempts (only 27 seconds) as an application failure.
  deadline=$((SECONDS + 90))
  while [ "$SECONDS" -le "$deadline" ]; do
    state=$(systemctl is-active "$SERVICE" 2>/dev/null || true)
    main_pid=$(systemctl show "$SERVICE" --property=MainPID --value 2>/dev/null || true)
    invocation_id=$(systemctl show "$SERVICE" --property=InvocationID --value 2>/dev/null || true)
    online=""
    if [ -n "$invocation_id" ]; then
      online=$(journalctl "_SYSTEMD_INVOCATION_ID=$invocation_id" --no-pager 2>/dev/null | grep -m1 "concierge_bot_online" || true)
    fi
    runtime_sha=$(printf '%s\n' "$online" | sed -n 's/.*"git_sha":"\([0-9a-f]\{40\}\)".*/\1/p')
    if [ "$state" = "active" ] && [ "${main_pid:-0}" -gt 0 ] 2>/dev/null; then
      if [ -n "$online" ] && CONCIERGE_CODEX_RUNNER="$codex_runner" "$BUN_BIN" run "$HEALTHCHECK_SCRIPT"; then
        if [ -n "$DEPLOY_RUN_ID" ] && [ "$runtime_sha" != "$DEPLOYED_COMMIT" ]; then
          echo "SERVICE PROVENANCE PROBE FAILED: runtime reported ${runtime_sha:-no SHA}, expected $DEPLOYED_COMMIT." >&2
          return 1
        fi
        DEPLOYED_INVOCATION_ID=$invocation_id
        DEPLOYED_RUNTIME_SHA=$runtime_sha
        RELEASE_OWNER_HEALTH_PENDING=0
        echo "Service probe passed (state=$state, MainPID=$main_pid, InvocationID=$invocation_id, runtime SHA=${runtime_sha:-unreported}, Slack and Codex App Server probes=ok)."
        return 0
      fi
    fi
    [ "$SECONDS" -gt "$deadline" ] || sleep 3
  done

  echo "SERVICE FAILED FUNCTIONAL PROBE. Recent logs:" >&2
  journalctl -u "$SERVICE" --since "2 min ago" --no-pager | tail -50 >&2
  return 1
}

restore_last_known_good_and_start_repair() {
  local failure_error=$1 failure_class=$2 failed_commit=$DEPLOYED_COMMIT
  local restore_output incident_output incident_id unit_name fingerprint restore_status restore_line
  FAILED_CANDIDATE_COMMIT="$failed_commit"
  echo "Candidate deployment failed; restoring the immutable last-known-good release." >&2
  stop_release_owner || return $?
  restore_line=$((LINENO + 1))
  restore_output=$(CONCIERGE_RELEASE_OFFLINE=1 CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$RELEASE_MANAGER_SCRIPT" restore-lkg --keep-control) || {
    restore_status=$?
    record_deployment_ambiguity \
      "Candidate failed and no last-known-good release could be restored. $failure_error" \
      "The failed candidate could not be rolled back to the last-known-good release, so the live outcome could not be proven." \
      "$restore_status" \
      "$RELEASE_MANAGER_SCRIPT restore-lkg --keep-control" \
      "$restore_line"
    return 1
  }
  echo "$restore_output"
  local restored_commit
  restored_commit=$(printf '%s\n' "$restore_output" | jq -er '.git_commit')
  DEPLOYED_COMMIT="$restored_commit"
  restart_unit "$SERVICE"
  probe_service
  record_deployment_phase releasing "$(jq -cn \
    --arg failed_commit "$failed_commit" \
    --arg restored_commit "$DEPLOYED_COMMIT" \
    '{candidate_failed:$failed_commit,restored_commit:$restored_commit}')"
  release_deployment_gate
  fingerprint=$(printf '%s' "candidate-restart-or-functional-health-proof|$failure_class" \
    | sha256sum | awk '{print $1}')
  set +e
  incident_output=$(CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$DEPLOY_STATE_SCRIPT" repair-begin \
    --run-id "$DEPLOY_RUN_ID" \
    --failed-commit "$failed_commit" \
    --restored-commit "$DEPLOYED_COMMIT" \
    --failure-fingerprint "$fingerprint" \
    --error "$failure_error")
  local repair_status=$?
  set -e
  echo "$incident_output"
  if [ "$repair_status" -eq 2 ]; then
    DEPLOY_RUN_TERMINAL=1
    return 0
  fi
  [ "$repair_status" -eq 0 ] || return "$repair_status"
  incident_id=$(printf '%s\n' "$incident_output" | jq -er '.incident_id')
  unit_name=$(printf '%s\n' "$incident_output" | jq -er '.unit_name')
  copy_failed_command_output_into_incident "$incident_id"
  systemctl start "$unit_name"
  DEPLOY_RUN_TERMINAL=1
  echo "Last-known-good runtime is healthy. Autonomous trusted-root repair started as $unit_name (incident $incident_id)."
}

recover_interrupted_candidate_if_needed() {
  local run activation_state candidate_commit prior_status status=0
  run_retaining_output deployment-show env CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$DEPLOY_STATE_SCRIPT" show --run-id "$DEPLOY_RUN_ID" \
    || status=$?
  if [ "$status" -ne 0 ]; then
    DEPLOY_FAILURE_REASON="$DEPLOY_FAILURE_REASON $FAILED_COMMAND_SUMMARY"
    return "$status"
  fi
  run=$CAPTURED_OUTPUT
  activation_state=$(printf '%s\n' "$run" | jq -r '.activation_state // empty')
  [ "$activation_state" = "intended" ] || [ "$activation_state" = "active" ] || return 0
  candidate_commit=$(printf '%s\n' "$run" | jq -er '.candidate_commit')
  prior_status=$(printf '%s\n' "$run" | jq -r '.status')
  FAILED_CANDIDATE_COMMIT="$candidate_commit"
  DEPLOYED_COMMIT="$candidate_commit"
  CURRENT_DEPLOY_STAGE="interrupted-$prior_status-$activation_state"
  LAST_FAILED_COMMAND=deployment-runner-interrupted
  LAST_FAILURE_LINE=0
  handoff_failed_deployment_to_repair 137
  INTERRUPTED_RECOVERY_HANDLED=1
}

confirm_service_proof_is_current() {
  local proven_invocation_id=$DEPLOYED_INVOCATION_ID
  local proven_runtime_sha=$DEPLOYED_RUNTIME_SHA
  local proof_status proof_line comparison_line
  proof_line=$((LINENO + 1))
  if probe_service; then
    :
  else
    proof_status=$?
    record_deployment_ambiguity \
      "The service could not be re-proven healthy immediately before deployment success." \
      "The service could not be re-proven healthy immediately before deployment success." \
      "$proof_status" \
      "probe_service" \
      "$proof_line"
    return 1
  fi
  comparison_line=$((LINENO + 1))
  if [ "$DEPLOYED_INVOCATION_ID" != "$proven_invocation_id" ] || \
    [ "$DEPLOYED_RUNTIME_SHA" != "$proven_runtime_sha" ]; then
    record_deployment_ambiguity \
      "The service invocation or runtime commit changed after the deployment health gate; the deployed outcome is ambiguous." \
      "The service invocation or runtime commit changed after the deployment health gate; the deployed outcome is ambiguous." \
      "" \
      "service-proof-identity-comparison" \
      "$comparison_line"
    return 1
  fi
}

claim_run_and_enable_recovery() {
  [ -n "$DEPLOY_RUN_ID" ] || return 0
  CURRENT_DEPLOY_STAGE=run-claim
  DEPLOY_FAILURE_REASON="The durable deployment run could not be claimed by this runner."
  claim_deployment_run
  [ "$INTERRUPTED_RECOVERY_HANDLED" = "0" ] || return 0
  trap cleanup_failed_deployment EXIT
  trap 'LAST_FAILED_COMMAND=${BASH_COMMAND%% *}; LAST_FAILURE_LINE=$LINENO' ERR
  trap 'exit 130' INT
  trap 'exit 143' TERM
  DEPLOY_FAILURE_REASON="An interrupted candidate deployment could not be recovered safely."
  recover_interrupted_candidate_if_needed
}

acquire_migration_snapshot_lock() {
  # This is admission, before a durable claim, any failure trap, pointer publication
  # or service stop. A busy nightly reader must not enter the repair protocol.
  local status=0
  [ -z "${migration_snapshot_lock:-}" ] || return 0
  exec {migration_snapshot_lock}>"$STATE_DIR/.migration-snapshot.lock" || return $?
  /usr/bin/flock -n -E 75 "$migration_snapshot_lock" || status=$?
  [ "$status" -ne 0 ] || return 0
  exec {migration_snapshot_lock}>&-
  if [ "$status" = 75 ]; then
    echo "Deployment deferred while the nightly migration snapshot is copying the ledger." >&2
  fi
  return "$status"
}

release_migration_snapshot_lock() {
  if [ -n "${migration_snapshot_lock:-}" ]; then
    exec {migration_snapshot_lock}>&-
    migration_snapshot_lock=""
  fi
}

plan_candidate_migration() {
  MIGRATION_BACKUP_PATH=""
  CURRENT_DEPLOY_STAGE=state-migration
  DEPLOY_FAILURE_REASON="The deployment database backup failed."
  local candidate_migration="$REPO/bot/scripts/migrate-deployment-repair.ts" migration_status=0
  # The exact candidate decides whether it requires a copy, including on supersession.
  if grep -q -- '--backup-if-needed' "$candidate_migration" 2>/dev/null; then
    run_retaining_output migration-backup /usr/bin/flock -n -E 75 "$STATE_DIR/.migration-snapshot.lock" \
      env -C "$REPO/bot" CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$candidate_migration" --backup-if-needed \
      || migration_status=$?
  else
    run_retaining_output migration-backup /usr/bin/flock -n -E 75 "$STATE_DIR/.migration-snapshot.lock" \
      env CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$MIGRATION_SCRIPT" --backup-only \
      || migration_status=$?
  fi
  if [ "$migration_status" -ne 0 ]; then
    if candidate_advanced; then forget_failed_command_output; return 0; fi
    DEPLOY_FAILURE_REASON="$DEPLOY_FAILURE_REASON $FAILED_COMMAND_SUMMARY"
    PREFLIGHT_REFUSED=1
    # Older sealed planners returned 1 for these two transient conditions.
    case "$FAILED_COMMAND_SUMMARY" in
      *"Not enough disk for the pre-migration ledger copy:"*|*"An earlier ledger copy is still running ("*)
        migration_status=75 ;;
    esac
    if [ "$migration_status" = 75 ]; then echo "Deployment deferred while migration recovery space, the audit snapshot lock, or the preceding publisher is unavailable." >&2; fi
    return "$migration_status"
  fi
  echo "$CAPTURED_OUTPUT"
  if ! MIGRATION_BACKUP_PATH=$(printf '%s\n' "$CAPTURED_OUTPUT" | jq -er '
    if .backup_path == null then "" elif (.backup_path | type) == "string" then .backup_path else error("Invalid backup path") end'); then
    PREFLIGHT_REFUSED=1
    DEPLOY_FAILURE_REASON="The candidate did not return a readable migration backup plan."
    return 1
  fi
}

activate_planned_candidate() {
  CURRENT_DEPLOY_STAGE=candidate-activation
  DEPLOY_FAILURE_REASON="The immutable candidate release could not be prepared or activated."
  if [ "$CANDIDATE_SUPERSEDED" != "1" ]; then prepare_candidate_release || return $?; fi
  while [ "$CANDIDATE_SUPERSEDED" = "1" ]; do
    echo "=== newer pushed main arrived before activation; rebuild candidate ==="
    CANDIDATE_SUPERSEDED=0
    MIGRATION_BACKUP_PATH=""
    CURRENT_DEPLOY_STAGE=git-update
    DEPLOY_FAILURE_REASON="The newer pushed commit could not be fetched and selected."
    checkout_deployment_commit || return $?
    CURRENT_DEPLOY_STAGE=dependency-install
    DEPLOY_FAILURE_REASON="The newer commit's frozen dependencies could not be installed."
    install_candidate_dependencies || return $?
    if [ "$CANDIDATE_SUPERSEDED" != "1" ]; then plan_candidate_migration || return $?; fi
    CURRENT_DEPLOY_STAGE=candidate-activation
    DEPLOY_FAILURE_REASON="The newer immutable candidate could not be prepared or activated."
    if [ "$CANDIDATE_SUPERSEDED" != "1" ]; then prepare_candidate_release || return $?; fi
  done
}

deploy() {
  local migration_snapshot_lock
  acquire_migration_snapshot_lock || return $?
  trap wake_deployment_waiter USR1
  if [ -n "$DEPLOY_RUN_ID" ]; then
    claim_run_and_enable_recovery
    if [ "$INTERRUPTED_RECOVERY_HANDLED" = "1" ]; then
      trap - EXIT ERR INT TERM
      return 0
    fi
  fi
  release_migration_snapshot_lock
  CURRENT_DEPLOY_STAGE=origin-verification
  DEPLOY_FAILURE_REASON="The deployment-owned Git source could not be created or verified."
  ensure_deployment_source
  cd "$REPO"
  if [ "${CONCIERGE_BOOTSTRAP_STOPPED:-0}" = "1" ]; then
    DEPLOY_FAILURE_REASON="The one-time bootstrap handoff could not be validated."
    validate_bootstrap_handoff
  else
    DEPLOY_FAILURE_REASON="Git origin could not be read non-interactively with the service account's configured credentials."
    verify_git_origin
  fi
  if [ -z "$DEPLOY_RUN_ID" ] && [ "${CONCIERGE_BOOTSTRAP_STOPPED:-0}" != "1" ]; then
    echo "=== create durable operator deployment run ==="
    local operator_request
    DEPLOY_FAILURE_REASON="The durable operator deployment run could not be created."
    operator_request=$(CONCIERGE_STATE_DIR="$STATE_DIR" "$BUN_BIN" run "$DEPLOY_STATE_SCRIPT" operator-request)
    echo "$operator_request"
    DEPLOY_FAILURE_REASON="The durable operator deployment response was invalid."
    DEPLOY_RUN_ID=$(printf '%s\n' "$operator_request" | jq -er '.run_id')
    PREFLIGHT_REFUSED=1
    acquire_migration_snapshot_lock || return $?
    PREFLIGHT_REFUSED=0
    claim_run_and_enable_recovery
    release_migration_snapshot_lock
  fi
  DEPLOY_FAILURE_REASON="The capture service identity or its state directories could not be prepared."
  prepare_capture_identity

  if [ "${CONCIERGE_BOOTSTRAP_STOPPED:-0}" = "1" ]; then
    DEPLOY_FAILURE_REASON="The capture admission gate could not be claimed for bootstrap."
    claim_capture_gate
    DEPLOY_FAILURE_REASON="The capture admission gate could not be held for bootstrap."
    hold_capture_gate
    trap cleanup_failed_deployment EXIT
    trap 'LAST_FAILED_COMMAND=${BASH_COMMAND%% *}; LAST_FAILURE_LINE=$LINENO' ERR
    trap 'exit 130' INT
    trap 'exit 143' TERM
    echo "=== first-rollout bootstrap: service already stopped; admission is closed ==="
  else
    echo "=== atomically drain active provider turns ==="
    CURRENT_DEPLOY_STAGE=admission-drain
    DEPLOY_FAILURE_REASON="Active provider or capture ownership could not be drained safely."
    PREFLIGHT_REFUSED=1
    claim_deployment_gate || return $?
    PREFLIGHT_REFUSED=0
    [ -n "$DEPLOY_RUN_ID" ] || trap cleanup_failed_deployment EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM

    DEPLOY_FAILURE_REASON="The durable updating checkpoint could not be recorded after admission closed."
    record_deployment_phase updating "{\"gate\":\"claimed\"}"
    echo "=== fetch exact pushed commit into deployment-owned source ==="
    CURRENT_DEPLOY_STAGE=git-update
    DEPLOY_FAILURE_REASON="The exact pushed commit could not be fetched and selected in the deployment-owned source."
    checkout_deployment_commit
  fi

  echo "=== install frozen production dependencies ==="
  CURRENT_DEPLOY_STAGE=dependency-install
  DEPLOY_FAILURE_REASON="The frozen production dependency graph could not be installed."
  install_candidate_dependencies

  if [ -n "$DEPLOY_RUN_ID" ]; then
    echo "=== back up deployment state if this release changes its schema ==="
    if [ "$CANDIDATE_SUPERSEDED" != "1" ]; then plan_candidate_migration || return $?; fi
  fi

  DEPLOY_FAILURE_REASON="Capture state ownership could not be assigned to the capture service account."
  chown -R "$CAPTURE_USER:$CAPTURE_USER" "$CAPTURE_STATE_DIR"

  echo "=== install/refresh systemd units ==="
  CURRENT_DEPLOY_STAGE=runtime-install
  DEPLOY_FAILURE_REASON="The trusted deployment runtime could not be installed."
  install_deployment_runtime
  DEPLOY_FAILURE_REASON="The required systemd units could not be installed or activated."
  install_systemd_units

  if [ -n "$DEPLOY_RUN_ID" ]; then
    echo "=== prepare and activate immutable candidate release ==="
    activate_planned_candidate || return $?
    DEPLOY_FAILURE_REASON="The candidate release's service units could not be installed."
    CONTROL_SYSTEMD_DIR="$CANDIDATE_ARTIFACT_PATH/control/systemd"
    install_systemd_units
    # Capture configuration and credentials must come from the same candidate as its unit.
    # The running control release may not know a credential introduced by this release.
    CONTROL_CONFIG_DIR="$CANDIDATE_ARTIFACT_PATH/control/config"
    CAPTURE_INSTALL_SCRIPT="$CANDIDATE_ARTIFACT_PATH/control/install-capture-ingress.js"
    DEPLOY_FAILURE_REASON="The installed release hooks could not be enabled."
    /usr/bin/bash "$CANDIDATE_ARTIFACT_PATH/control/install-codex-stop-hook.sh" \
      --bun "$BUN_BIN" --release "${CONCIERGE_DEPLOYMENT_RELEASE_ROOT:-/var/lib/slack-concierge-deployment}/current" --state "$STATE_DIR"
  fi

  echo "=== install router action helper ==="
  DEPLOY_FAILURE_REASON="The router action helper could not be installed."
  install_router_actions

  echo "=== install capture ingress runtime and route config ==="
  CURRENT_DEPLOY_STAGE=capture-runtime-install
  DEPLOY_FAILURE_REASON="The capture ingress runtime or route configuration could not be installed."
  install_capture_runtime

  echo "=== install/verify capture ingress secrets ==="
  DEPLOY_FAILURE_REASON="The capture ingress credential files could not be installed or verified."
  "$BUN_BIN" run "$CAPTURE_INSTALL_SCRIPT"

  echo "=== install/verify local audio transcriber ==="
  if [ -x "$CONTROL_DIR/install-transcriber.sh" ]; then
    DEPLOY_FAILURE_REASON="The local audio transcriber could not be installed or verified."
    "$CONTROL_DIR/install-transcriber.sh"
  fi

  echo "=== install/verify session search engine ==="
  if [ -x "$CONTROL_DIR/install-meaning-engine.sh" ]; then
    DEPLOY_FAILURE_REASON="The session search engine could not be installed or verified."
    "$CONTROL_DIR/install-meaning-engine.sh"
  fi

  DEPLOY_FAILURE_REASON="The durable restarting checkpoint could not be recorded."
  record_deployment_phase restarting "{\"deployed_commit\":\"$DEPLOYED_COMMIT\",\"artifact_digest\":\"$CANDIDATE_ARTIFACT_DIGEST\"}"
  echo "=== verify whether $CAPTURE_SERVICE changed ==="
  CURRENT_DEPLOY_STAGE=capture-restart-and-health
  DEPLOY_FAILURE_REASON="The capture ingress service could not be enabled."
  systemctl enable "$CAPTURE_SERVICE" >/dev/null
  if capture_runtime_needs_restart && [ "${CONCIERGE_BOOTSTRAP_STOPPED:-0}" = "1" ]; then
    DEPLOY_FAILURE_REASON="New capture connections could not be blocked before replacing capture ingress."
    block_new_capture_connections
    DEPLOY_FAILURE_REASON="Existing capture connections did not drain safely."
    wait_for_capture_connections
    DEPLOY_FAILURE_REASON="The prior capture ingress process could not be stopped."
    systemctl stop "$CAPTURE_SERVICE"
    DEPLOY_FAILURE_REASON="The replacement capture ingress process could not be started."
    start_unit "$CAPTURE_SERVICE"
    DEPLOY_FAILURE_REASON="Capture admission could not be restored after replacing capture ingress."
    unblock_capture_admission
    CAPTURE_RESTARTED=1
  elif capture_runtime_needs_restart || ! systemctl is-active --quiet "$CAPTURE_SERVICE"; then
    # Also revive an ingress that is not running (a start limit hit earlier), whatever changed.
    DEPLOY_FAILURE_REASON="The capture ingress service could not be restarted."
    restart_unit "$CAPTURE_SERVICE"
    CAPTURE_RESTARTED=1
  fi
  if [ "$CAPTURE_RESTARTED" = "1" ]; then
    DEPLOY_FAILURE_REASON="Capture ingress did not pass its authenticated functional health check."
    probe_capture_ingress
    record_capture_running_fingerprint
    CAPTURE_PROBE_RESULT="functional health passed after restart"
  else
    echo "Capture ingress runtime and configuration match its last healthy start; no restart or health gate."
  fi

  if [ "$CAPTURE_DRAIN_HELD" != "1" ]; then
    DEPLOY_FAILURE_REASON="The capture delivery gate could not be held until Concierge passed functional health."
    hold_capture_gate
  fi

  echo "=== stop coordinator, migrate state, then adopt surviving agents ==="
  PREFLIGHT_REFUSED=1
  acquire_migration_snapshot_lock || return $?
  PREFLIGHT_REFUSED=0
  CURRENT_DEPLOY_STAGE=candidate-restart-and-health
  DEPLOY_FAILURE_REASON="The durable verification checkpoint could not be recorded."
  record_deployment_phase verifying "{\"deployed_commit\":\"$DEPLOYED_COMMIT\"}"
  DEPLOY_FAILURE_REASON="The drained coordinator could not be stopped before schema migration."
  stop_unit "$SERVICE"
  if ! run_optional_history_cache; then
    echo 'Optional history cache maintenance could not report its attempt; release continues under the independent reader compatibility fence.' >&2
  fi
  DEPLOY_FAILURE_REASON="The ledger could not be moved onto its own filesystem."
  relocate_ledger_to_own_filesystem
  if [ -n "$DEPLOY_RUN_ID" ] && [ "$MIGRATION_DONE" != "1" ]; then
    DEPLOY_FAILURE_REASON="Offline additive schema migration failed."
    # No path means no copy was needed: the schema step re-checks with the coordinator stopped and
    # copies then if the release would change the schema after all.
    CONCIERGE_STATE_DIR="$STATE_DIR" CONCIERGE_SERVICE="$SERVICE" CONCIERGE_MIGRATION_RELEASE="$DEPLOYED_COMMIT" "$BUN_BIN" run \
      "$CANDIDATE_ARTIFACT_PATH/control/migrate-deployment-repair.js" --schema-only \
      ${MIGRATION_BACKUP_PATH:+--backup-path "$MIGRATION_BACKUP_PATH"}
    MIGRATION_DONE=1
  fi
  release_migration_snapshot_lock
  DEPLOY_FAILURE_REASON="The migrated coordinator could not start or adopt surviving agents."
  local candidate_failure="" candidate_failure_class=""
  if ! start_unit "$SERVICE"; then
    candidate_failure="Candidate systemd restart failed for commit $DEPLOYED_COMMIT."
    candidate_failure_class=systemd-restart
  elif ! probe_service; then
    candidate_failure="Candidate functional health or exact runtime proof failed for commit $DEPLOYED_COMMIT."
    candidate_failure_class=functional-or-runtime-proof
  fi
  if [ -n "$candidate_failure" ]; then
    restore_last_known_good_and_start_repair "$candidate_failure" "$candidate_failure_class"
    trap - EXIT ERR INT TERM
    return 0
  fi

  if [ -n "$DEPLOY_RUN_ID" ]; then
    DEPLOY_FAILURE_REASON="The final service invocation and runtime commit could not be re-proven unchanged."
    confirm_service_proof_is_current
    DEPLOY_FAILURE_REASON="The verified candidate release could not be promoted to last-known-good."
    promote_candidate_release
    CONTROL_DIR="$CANDIDATE_ARTIFACT_PATH/control"
    CONTROL_SYSTEMD_DIR="$CONTROL_DIR/systemd"
    DEPLOY_FAILURE_REASON="The promoted release's systemd units could not be installed."
    install_systemd_units
    DEPLOY_FAILURE_REASON="The promoted release's retired capture credentials could not be removed."
    retire_capture_credentials
    DEPLOY_FAILURE_REASON="The promoted release's router action helper could not be installed."
    install_router_actions
  fi
  if [ -n "$DRAIN_TOKEN" ] || [ -n "$CAPTURE_DRAIN_TOKEN" ]; then
    DEPLOY_FAILURE_REASON="The durable admission-release checkpoint could not be recorded."
    record_deployment_phase releasing "{\"service_invocation_id\":\"$DEPLOYED_INVOCATION_ID\"}"
    DEPLOY_FAILURE_REASON="Provider or capture admission could not be reopened after health verification."
    release_deployment_gate
  fi
  if [ -n "$DEPLOY_RUN_ID" ]; then
    confirm_service_proof_is_current
    DEPLOY_FAILURE_REASON="Verified deployment success could not be committed to durable state."
    record_deployment_success
  fi
  trap - EXIT ERR INT TERM
  [ -z "$DEPLOY_RUN_ID" ] || prune_old_releases

  echo "=== deploy complete ==="
  git log -1 --oneline
}

control_recovery_app_server_identity() {
  local pid
  pid=$(pgrep -f '(^|/)codex (.* )?app-server .*--listen unix://$')
  [[ "$pid" =~ ^[0-9]+$ ]] || { echo "Expected one managed App Server." >&2; return 1; }
  printf '%s:%s:%s\n' "$pid" "$(awk '{print $22}' "/proc/$pid/stat")" "$(readlink "/proc/$pid/exe")"
}

control_recovery_failed() {
  local code=$? recovery_error
  trap - EXIT ERR INT TERM
  set +e
  if [ "$code" = 75 ] && [ "$CONTROL_RECOVERY_ACTIVATED" = 0 ]; then
    release_deployment_gate
    exit "$code"
  fi
  recovery_error="Controller recovery stopped at $CURRENT_DEPLOY_STAGE (exit $code)."
  if [ "$CONTROL_RECOVERY_ACTIVATED" = 1 ]; then
    if stop_release_owner && "$BUN_BIN" run "$RELEASE_MANAGER_SCRIPT" restore-lkg --keep-control && restart_unit "$SERVICE" && probe_service; then
      release_deployment_gate
    else
      recovery_error="$recovery_error Healthy release restoration requires explicit recovery."
    fi
  else
    release_deployment_gate
  fi
  "$BUN_BIN" run "$RELEASE_MANAGER_SCRIPT" recovery-failed --run-id "$DEPLOY_RUN_ID" --error "$recovery_error"
  exit "${code:-1}"
}

recover_control() {
  local migration_snapshot_lock
  acquire_migration_snapshot_lock || return $?
  export CONCIERGE_RELEASE_OFFLINE=1
  local receipt prior_activation app_server_before
  DEPLOY_RUN_ID="$CONCIERGE_CONTROL_RECOVERY_RUN_ID"
  cd "$REPO"
  verify_git_origin
  local migration_backup
  migration_backup=$("$BUN_BIN" run "$MIGRATION_SCRIPT" --backup-only)
  MIGRATION_BACKUP_PATH=$(printf '%s\n' "$migration_backup" | jq -er '.backup_path')
  receipt=$("$BUN_BIN" run "$RELEASE_MANAGER_SCRIPT" recovery-claim --run-id "$DEPLOY_RUN_ID" --owner-pid "$DEPLOY_OWNER_PID")
  if [ "$(printf '%s' "$receipt" | jq -r '.status // empty')" = succeeded ]; then return 0; fi
  DEPLOYED_COMMIT=$(printf '%s' "$receipt" | jq -er '.healthyCommit')
  CANDIDATE_ARTIFACT_PATH=$(printf '%s' "$receipt" | jq -er '.artifactPath')
  CANDIDATE_ARTIFACT_DIGEST=$(printf '%s' "$receipt" | jq -er '.artifactDigest')
  CONCIERGE_REPLACE_OWNED_REPAIR_MASK=$(printf '%s' "$receipt" | jq -er 'if .mask_owned then "1" else "0" end')
  prior_activation=$(printf '%s' "$receipt" | jq -r '.run.activation_state // empty')
  CONTROL_RECOVERY_ACTIVATED=0
  trap control_recovery_failed EXIT
  trap 'LAST_FAILED_COMMAND=${BASH_COMMAND%% *}; LAST_FAILURE_LINE=$LINENO' ERR
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap wake_deployment_waiter USR1
  app_server_before=$(control_recovery_app_server_identity)
  recover_abandoned_gates
  release_migration_snapshot_lock
  CURRENT_DEPLOY_STAGE=control-recovery-drain
  claim_deployment_gate
  claim_capture_gate
  hold_capture_gate
  acquire_migration_snapshot_lock || return $?
  if [ -n "$prior_activation" ]; then
    CONTROL_RECOVERY_ACTIVATED=1
    stop_release_owner
    "$BUN_BIN" run "$RELEASE_MANAGER_SCRIPT" restore-lkg --keep-control
    restart_unit "$SERVICE"
    probe_service
  fi
  record_deployment_phase updating
  install_deployment_runtime
  CURRENT_DEPLOY_STAGE=control-recovery-activate
  CONTROL_RECOVERY_ACTIVATED=1
  stop_release_owner
  CONCIERGE_RELEASE_OFFLINE=1 "$BUN_BIN" run "$RELEASE_MANAGER_SCRIPT" activate --run-id "$DEPLOY_RUN_ID" --artifact "$CANDIDATE_ARTIFACT_PATH"
  record_deployment_phase restarting
  # The owner was positively stopped before offline pointer publication.
  CONCIERGE_STATE_DIR="$STATE_DIR" CONCIERGE_SERVICE="$SERVICE" CONCIERGE_MIGRATION_RELEASE="$DEPLOYED_COMMIT" "$BUN_BIN" run \
    "$CANDIDATE_ARTIFACT_PATH/control/migrate-deployment-repair.js" --schema-only --backup-path "$MIGRATION_BACKUP_PATH"
  release_migration_snapshot_lock
  start_unit "$SERVICE"
  record_deployment_phase verifying
  CURRENT_DEPLOY_STAGE=control-recovery-health
  probe_service
  [ "$(control_recovery_app_server_identity)" = "$app_server_before" ] || {
    echo "The shared App Server identity changed during control recovery." >&2; return 1;
  }
  confirm_service_proof_is_current
  promote_candidate_release
  CONTROL_SYSTEMD_DIR="$CANDIDATE_ARTIFACT_PATH/control/systemd"
  CURRENT_DEPLOY_STAGE=control-recovery-install
  install_systemd_units
  install_router_actions
  "$BUN_BIN" run "$RELEASE_MANAGER_SCRIPT" recovery-unmask --run-id "$DEPLOY_RUN_ID"
  record_deployment_phase releasing
  release_deployment_gate
  confirm_service_proof_is_current
  record_deployment_success
  trap - EXIT ERR INT TERM USR1
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  if [ -n "${CONCIERGE_CONTROL_RECOVERY_RUN_ID:-}" ]; then
    recover_control
    exit 0
  fi
  if [ "${CONCIERGE_DEPLOY_DETACHED:-0}" != "1" ] && inside_concierge_service; then
    handoff_from_concierge_service
    exit 0
  fi
  deploy
fi
