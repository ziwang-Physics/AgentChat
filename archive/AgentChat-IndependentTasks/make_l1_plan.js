#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const { PROVIDER_CHAIN } = require("../lib/providers/chain");

function arg(name) {
  const hit = process.argv.find(a => a.startsWith(`--${name}=`));
  return hit ? path.resolve(hit.slice(name.length + 3)) : null;
}
const planFile = arg("plan");
const reportFile = arg("report");
const outFile = arg("out");
if (!planFile || !reportFile || !outFile) {
  process.stderr.write("usage: node make_l1_plan.js --plan=PLAN --report=REPORT --out=PLAN\n");
  process.exit(64);
}

const plan = JSON.parse(fs.readFileSync(planFile, "utf8"));
const report = JSON.parse(fs.readFileSync(reportFile, "utf8"));
if (!plan.shared || !plan.questionBank) {
  process.stderr.write("[l1-plan] compressed plan with shared + questionBank is required\n");
  process.exit(2);
}

const excluded = new Set(["gemini", "claude", "chatglm", "kimi", ...(plan.exclude || [])].map(x => String(x).toLowerCase()));
const allowed = PROVIDER_CHAIN.map(p => p.key).filter(p => !excluded.has(p));
const avoidByQuestion = report.l1?.avoid_by_question || {};
const failed = new Set((report.subtasks || []).filter(e => e.status !== "PASS").map(e => e.id));
const subtasks = [];

for (const st of plan.subtasks || []) {
  if (!failed.has(st.id)) continue;
  const blocked = new Set((st.questions || []).flatMap(q => avoidByQuestion[q] || []));
  const start = Math.max(0, allowed.indexOf(String(st.primary || "").toLowerCase()) + 1);
  const candidates = [...allowed.slice(start), ...allowed.slice(0, start)];
  const primary = candidates.find(p => !blocked.has(p));
  if (!primary) {
    process.stderr.write(`[l1-plan] no provider remains for ${st.id}; blocked=[${[...blocked].join(",")}]\n`);
    process.exit(2);
  }
  subtasks.push({
    id: st.id,
    primary,
    depends_on: [],
    questions: st.questions,
    ...(st.max_words ? { max_words: st.max_words } : {}),
  });
}

const questionIds = new Set(subtasks.flatMap(st => st.questions));
const questionBank = Object.fromEntries(Object.entries(plan.questionBank).filter(([id]) => questionIds.has(id)));
const output = {
  exclude: plan.exclude || [],
  shared: plan.shared,
  subtasks,
  questionBank,
  l1_source: { plan: planFile, report: reportFile },
};
fs.writeFileSync(outFile, JSON.stringify(output, null, 2) + "\n", "utf8");
process.stderr.write(`[l1-plan] ${subtasks.length} failed subtask(s) → ${outFile}\n`);
