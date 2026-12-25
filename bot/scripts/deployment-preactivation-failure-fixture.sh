#!/usr/bin/env bash
set -euo pipefail

source "$(dirname "${BASH_SOURCE[0]}")/deploy.sh"

trace=$(mktemp)
trap 'rm -f "$trace"' EXIT
candidate=1111111111111111111111111111111111111111
healthy=2222222222222222222222222222222222222222
BUN_BIN=mock_bun
RELEASE_MANAGER_SCRIPT=release-manager
DEPLOY_STATE_SCRIPT=deploy-state
DEPLOY_RUN_ID=fixture-run
SERVICE=fixture-service
FAILED_COMMAND_EVIDENCE_DIR=""

mock_bun() {
  printf '%s\n' "bun:$3" >> "$trace"
  case "$3" in
    current)
      if [ "$mode" = matching ] || [ "$mode" = matching_stopped ]; then
        printf '{"artifact_path":"/release/healthy","git_commit":"%s"}\n' "$healthy"
      else
        printf '{"artifact_path":"/release/candidate","git_commit":"%s"}\n' "$candidate"
      fi ;;
    lkg|restore-lkg)
      printf '{"artifact_path":"/release/healthy","git_commit":"%s"}\n' "$healthy" ;;
    repair-begin)
      printf '{"incident_id":"fixture-incident","unit_name":"fixture-repair.service"}\n' ;;
    *) return 1 ;;
  esac
}
stop_release_owner() { printf '%s\n' stop >> "$trace"; RELEASE_OWNER_HEALTH_PENDING=1; }
start_unit() { printf '%s\n' start >> "$trace"; }
restart_unit() { printf '%s\n' restart >> "$trace"; }
probe_service() {
  printf '%s\n' probe >> "$trace"
  [ "$DEPLOYED_COMMIT" = "$healthy" ] && [ "${force_failed_probe:-0}" = 0 ]
}
release_deployment_gate() { printf '%s\n' release_gate >> "$trace"; }
recover_abandoned_gates() { printf '%s\n' recover_gates >> "$trace"; }
copy_failed_command_output_into_incident() { :; }
record_deployment_failure() { printf '%s\n' terminalize_run >> "$trace"; }
install_systemd_unit() {
  printf '%s\n' "install_unit:$*" >> "$trace"
  [ "${fail_repair_install:-0}" != 1 ]
}
systemctl() {
  printf '%s\n' "systemctl:$*" >> "$trace"
  if [ "$1" = is-active ]; then
    if [ "$mode" = matching_stopped ]; then printf '%s\n' inactive; else printf '%s\n' active; fi
    return 0
  fi
  if [ "$1" = start ] && [ "${fail_repair_start:-0}" = 1 ]; then return 1; fi
  if [ "$1" = daemon-reload ] && [ "${fail_repair_daemon:-0}" = 1 ]; then return 1; fi
}

reset_case() {
  : > "$trace"
  CURRENT_DEPLOY_STAGE=candidate-activation
  RELEASE_OWNER_HEALTH_PENDING=0
  DEPLOYED_COMMIT="$candidate"
  FAILED_CANDIDATE_COMMIT=""
  DEPLOY_RUN_TERMINAL=0
  REPAIR_LAUNCH_PENDING=0
  DEPLOY_FAILURE_REASON='candidate preparation refused'
  LAST_FAILED_COMMAND=prepare
  force_failed_probe=0
  fail_repair_start=0
  fail_repair_install=0
  fail_repair_daemon=0
}

reset_case
mode=matching
handoff_failed_deployment_to_repair 1 candidate-preparation
grep -Eq '^probe$' "$trace"
grep -Eq '^release_gate$' "$trace"
grep -Eq '^systemctl:start fixture-repair.service$' "$trace"
if grep -Eq '^(stop|start|restart|bun:restore-lkg)$' "$trace"; then
  echo 'A failed preactivation check interrupted a healthy serving release.' >&2
  exit 1
fi

reset_case
mode=different
handoff_failed_deployment_to_repair 1 candidate-activation
sequence=$(grep -E '^(stop|bun:restore-lkg|start|probe)$' "$trace" | paste -sd ' ' -)
if [ "$sequence" != 'stop bun:restore-lkg start probe' ]; then
  echo "Recovery did not start the restored owner before probing it: $sequence" >&2
  exit 1
fi

reset_case
mode=matching_stopped
handoff_failed_deployment_to_repair 1 candidate-preparation
sequence=$(grep -E '^(stop|bun:restore-lkg|start|probe)$' "$trace" | paste -sd ' ' -)
if [ "$sequence" != 'stop bun:restore-lkg start probe' ]; then
  echo "A stopped owner waited in a health probe before restoration: $sequence" >&2
  exit 1
fi

reset_case
mode=matching
force_failed_probe=1
handoff_failed_deployment_to_repair 1 candidate-preparation
sequence=$(grep -E '^(stop|bun:restore-lkg|start|probe)$' "$trace" | head -5 | paste -sd ' ' -)
if [ "$sequence" != 'probe stop bun:restore-lkg start probe' ]; then
  echo "Unhealthy serving owner was not restored and started before probing: $sequence" >&2
  exit 1
fi

reset_case
mode=matching
fail_repair_start=1
if ! handoff_failed_deployment_to_repair 1 candidate-preparation; then
  echo 'A durable repair incident was discarded after its service refused to start.' >&2
  exit 1
fi
if [ "$REPAIR_LAUNCH_PENDING" != 1 ] || [ "$DEPLOY_RUN_TERMINAL" != 1 ]; then
  echo 'A failed repair-service start did not retain its runnable incident for the deployment worker.' >&2
  exit 1
fi

reset_case
mode=matching
fail_repair_start=1
PRESERVE_GATES_ON_FAILURE=0
PREFLIGHT_REFUSED=0
(cleanup_failed_deployment)
if grep -Eq '^terminalize_run$' "$trace"; then
  echo 'Outer cleanup terminalized a run with a durable, runnable repair incident.' >&2
  exit 1
fi

for blocked_step in install daemon; do
  reset_case
  mode=matching
  if [ "$blocked_step" = install ]; then fail_repair_install=1; else fail_repair_daemon=1; fi
  (cleanup_failed_deployment)
  if grep -Eq '^terminalize_run$' "$trace"; then
    echo "Outer cleanup terminalized the durable incident after $blocked_step refusal." >&2
    exit 1
  fi
done
echo 'deployment preactivation failure: serving owner retained; restored owner started before probe'

scratch=$(mktemp -d)
trap 'rm -f "$trace" "$scratch/.migration-snapshot.lock"; rmdir "$scratch"' EXIT
for placement in serialized stopped control-recovery; do
  : > "$trace"
  status=0
  (
    STATE_DIR=$scratch
    exec 9>"$STATE_DIR/.migration-snapshot.lock"
    /usr/bin/flock -n 9
    claim_run_and_enable_recovery() { echo claim >> "$trace"; }
    ensure_deployment_source() { echo source >> "$trace"; exit 97; }
    verify_git_origin() { echo origin >> "$trace"; exit 97; }
    select_release_publication() { echo publication >> "$trace"; }
    handoff_failed_deployment_to_repair() { echo repair >> "$trace"; }
    if [ "$placement" = control-recovery ]; then
      CONCIERGE_CONTROL_RECOVERY_RUN_ID=fixture recover_control
    else
      if [ "$placement" = stopped ]; then export CONCIERGE_RELEASE_OFFLINE=1; fi
      deploy
    fi
  ) || status=$?
  [ "$status" = 75 ] && [ ! -s "$trace" ] || { cat "$trace" >&2; exit 1; }
done
echo 'snapshot contention: both publication modes and control recovery defer before any claim, stop, pointer or repair activity'

for direction in copy-to-none none-to-copy; do
  : > "$trace"
  (
    DEPLOYED_COMMIT=first
    CANDIDATE_SUPERSEDED=0
    run_retaining_output() {
      local planned=""
      if [ "$direction:$DEPLOYED_COMMIT" = copy-to-none:first ]; then planned=old-copy; fi
      if [ "$direction:$DEPLOYED_COMMIT" = none-to-copy:second ]; then planned=new-copy; fi
      echo "plan:$DEPLOYED_COMMIT:$planned" >> "$trace"
      CAPTURED_OUTPUT=$(jq -cn --arg path "$planned" '{backup_path:$path}')
    }
    prepare_candidate_release() {
      echo "activate:$DEPLOYED_COMMIT:$MIGRATION_BACKUP_PATH" >> "$trace"
      if [ "$DEPLOYED_COMMIT" = first ]; then CANDIDATE_SUPERSEDED=1; fi
    }
    checkout_deployment_commit() { DEPLOYED_COMMIT=second; }
    install_candidate_dependencies() { :; }
    plan_candidate_migration
    activate_planned_candidate
  )
  case "$direction" in
    copy-to-none) expected=$'plan:first:old-copy\nactivate:first:old-copy\nplan:second:\nactivate:second:' ;;
    none-to-copy) expected=$'plan:first:\nactivate:first:\nplan:second:new-copy\nactivate:second:new-copy' ;;
  esac
  [ "$(cat "$trace")" = "$expected" ] || { cat "$trace" >&2; exit 1; }
done
echo 'candidate supersession: replans in both directions and activates with the exact selected backup path'

for publication in 0 1; do
  for refusal in admission initial superseded legacy-capacity permanent; do
    : > "$trace"
    status=0
    (
      STATE_DIR=$scratch
      REPO=$scratch
      CONCIERGE_RELEASE_OFFLINE=$publication
      DEPLOY_RUN_ID=fixture
      DEPLOYED_COMMIT=""
      claim_run_and_enable_recovery() { trap cleanup_failed_deployment EXIT; }
      ensure_deployment_source() { :; }
      verify_git_origin() { :; }
      prepare_capture_identity() { :; }
      claim_deployment_gate() {
        if /usr/bin/flock -n "$STATE_DIR/.migration-snapshot.lock" true; then
          echo idle-drain-without-snapshot-lock >> "$trace"
        else
          echo idle-drain-blocked-snapshot >> "$trace"
        fi
        [ "$refusal" != admission ]
      }
      record_deployment_phase() { :; }
      checkout_deployment_commit() {
        if [ -z "$DEPLOYED_COMMIT" ]; then DEPLOYED_COMMIT=first; else DEPLOYED_COMMIT=second; fi
      }
      install_candidate_dependencies() { :; }
      run_retaining_output() {
        echo "plan:$DEPLOYED_COMMIT" >> "$trace"
        if [ "$refusal" = superseded ] && [ "$DEPLOYED_COMMIT" = first ]; then
          CAPTURED_OUTPUT='{"backup_path":null}'
        elif [ "$refusal" = permanent ]; then return 1
        elif [ "$refusal" = legacy-capacity ]; then
          FAILED_COMMAND_SUMMARY="Not enough disk for the pre-migration ledger copy: simulated capacity refusal"
          return 1
        else return 75
        fi
      }
      candidate_advanced() { return 1; }
      require_last_known_good_release() { echo restore >> "$trace"; }
      install_deployment_runtime() { :; }
      install_systemd_units() { :; }
      chown() { :; }
      prepare_candidate_release() {
        [ "$refusal:$DEPLOYED_COMMIT" = superseded:first ] || exit 97
        echo "superseded:$DEPLOYED_COMMIT" >> "$trace"
        CANDIDATE_SUPERSEDED=1
      }
      handoff_failed_deployment_to_repair() { echo repair >> "$trace"; return 1; }
      record_deployment_failure() { echo terminal >> "$trace"; }
      unblock_capture_admission() { :; }
      release_turn_gate() { echo release-turns >> "$trace"; }
      release_capture_gate() { echo release-capture >> "$trace"; }
      release_deployment_gate() { release_turn_gate; release_capture_gate force; }
      deploy
    ) || status=$?
    if [ "$refusal" = permanent ] || [ "$refusal" = admission ]; then
      [ "$status" = 1 ]
      grep -qx terminal "$trace"
    else
      [ "$status" = 75 ]
      if grep -qx terminal "$trace"; then cat "$trace" >&2; exit 1; fi
    fi
    grep -qx idle-drain-without-snapshot-lock "$trace" || { cat "$trace" >&2; exit 1; }
    grep -qx release-turns "$trace"
    grep -qx release-capture "$trace"
    if grep -Eq '^(stop|start|restart|restore|repair)$' "$trace"; then cat "$trace" >&2; exit 1; fi
    if [ "$refusal" = superseded ]; then
      grep -qx plan:first "$trace"
      grep -qx superseded:first "$trace"
      grep -qx plan:second "$trace"
    fi
  done
done
echo 'migration planning: initial and superseding capacity deferrals and permanent refusal leave both publication modes serving'
