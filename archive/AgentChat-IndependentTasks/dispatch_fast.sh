#!/usr/bin/env bash
# Adaptive launcher for independent one-question workers.
# The orchestrator and provider implementation remain the single execution path.
set -euo pipefail

# Resolve the physical directory so ../lib works when the installed skill is a
# symlink (the normal ~/.config/opencode layout).
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)"

if [[ $# -lt 1 ]]; then
  printf 'Usage: %s PLAN.json [index.js options]\n' "$0" >&2
  exit 64
fi

PLAN_FILE="$1"
shift

if [[ ! -f "$PLAN_FILE" ]]; then
  printf '[fast-dispatch] plan not found: %s\n' "$PLAN_FILE" >&2
  exit 64
fi

# Keep this launcher data-driven from the shared provider chain. It only reads
# the plan; all AI calls still go through IndependentTasks/index.js.
CONFIG="$({
  node - "$PLAN_FILE" "$SCRIPT_DIR" <<'NODE'
const fs = require('fs');
const path = require('path');
const planPath = path.resolve(process.argv[2]);
const skillDir = path.resolve(process.argv[3]);
const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
const chain = require(path.resolve(skillDir, '../lib/providers/chain')).PROVIDER_CHAIN;
const excluded = new Set(['gemini', 'claude', 'chatglm', 'kimi']);
const availableChain = chain.map(p => p.key).filter(key => !excluded.has(key));
const subtasks = Array.isArray(plan.subtasks) ? plan.subtasks : [];
const primaries = new Set(
  subtasks.map(st => String(st.primary || '').toLowerCase().trim())
    .filter(key => key && availableChain.includes(key))
);
const taskCount = Math.max(1, subtasks.length);
const providerCount = Math.max(1, availableChain.length);
const telemetryPath = path.resolve(skillDir, '../AgentChat-OneWeb/data/fallback-telemetry.jsonl');
let history = [];
try {
  history = fs.readFileSync(telemetryPath, 'utf8').split(/\r?\n/).filter(Boolean)
    .slice(-60).map(line => JSON.parse(line)).filter(row => Number.isFinite(Number(row.total_ms)));
} catch (_) {
  // Missing telemetry is a normal first-run state; use the safe uncapped baseline.
}
const times = history.map(row => Number(row.total_ms)).sort((a, b) => a - b);
const percentile = (values, p) => values.length ? values[Math.min(values.length - 1, Math.floor(values.length * p))] : 0;
const p95 = percentile(times, 0.95);
const successRate = history.length
  ? history.filter(row => Number(row.exit_code) === 0).length / history.length
  : 1;
let pageSlots = Math.min(16, Math.max(3, taskCount));
let loadMode = 'baseline';
// Recent OneWeb telemetry is a lightweight feedback controller. NOTE: p95
// latency is the NORMAL per-call speed of browser AIs (60-100s per answer),
// NOT a congestion signal — throttling the slot pool on it silently breaks
// the "N questions → N concurrent tabs" contract on every run (the old
// p95>60s guarded tier was the steady state, capping 10 workers at 8).
// Only a severely degraded success rate (provider rate-limiting / auth
// storms) throttles the wave; healthy history keeps full fan-out.
if (history.length >= 8) {
  if (successRate < 0.75) {
    pageSlots = Math.min(pageSlots, 6);
    loadMode = 'throttled';
  } else {
    loadMode = 'full';
  }
}
let tabSlots = Math.min(4, Math.max(1, Math.ceil(taskCount / Math.max(1, primaries.size))));
// A full primary deployment has no cross-provider fallback because the
// orchestrator intentionally filters other primaries from each worker.
// Reserve a second same-provider lane for its retry path.
if (primaries.size >= providerCount && taskCount > 1) tabSlots = Math.max(2, tabSlots);
process.stderr.write(`[fast-dispatch] history=${history.length} success=${Math.round(successRate * 100)}% p95=${p95 || 0}ms mode=${loadMode}\n`);
process.stdout.write(`${taskCount} ${pageSlots} ${tabSlots}\n`);
NODE
})"
read -r TASKS PAGE_SLOTS TAB_SLOTS <<< "$CONFIG"

printf '[fast-dispatch] workers=%s browser-slots=%s tabs/provider=%s\n' \
  "$TASKS" "$PAGE_SLOTS" "$TAB_SLOTS" >&2

exec env \
  AGENTCHAT_MAX_CONCURRENT_PAGES="$PAGE_SLOTS" \
  AGENTCHAT_MAX_TABS_PER_PROVIDER="$TAB_SLOTS" \
  node "$SCRIPT_DIR/index.js" --plan="$PLAN_FILE" "$@"
