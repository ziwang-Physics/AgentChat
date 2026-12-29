#!/usr/bin/env node
/**
 * validate_answers.js — Plan linter (--lint) & content validation gate.
 * Exit: 0 PASS | 2 FAIL/lint error | 64 usage error
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { isCompressedPlan, expandSharedPlan, lintCompressedInvariants } = require('../lib/plan');
const { PROVIDER_CHAIN } = require('../lib/providers/chain');
const { anchorIdFromLine, findAnchorLine, stripThinkingPreamble, looksLikePromptEchoResponse } = require('../lib/answer_format');

function usage(msg) {
    if (msg) process.stderr.write(`[validate] ${msg}\n`);
    process.stderr.write('usage: node validate_answers.js <plan.json> <raw_stdout.txt|answers_dir> [--out=DIR]\n       node validate_answers.js --lint <plan.json>\n');
    process.exit(64);
}

const positional = [];
let outDir = path.resolve('agentchat_validated'), lintMode = false;
for (const a of process.argv.slice(2)) {
    if (a.startsWith('--out=')) outDir = path.resolve(a.slice(6));
    else if (a === '--lint') lintMode = true;
    else if (a === '--help' || a === '-h') usage();
    else positional.push(a);
}
if (lintMode ? positional.length !== 1 : positional.length !== 2) usage('invalid arg count');

const [planPath, inputPath] = positional;
if (!fs.existsSync(planPath)) usage(`plan not found: ${planPath}`);
if (!lintMode && !fs.existsSync(inputPath)) usage(`input not found: ${inputPath}`);

let plan;
try { plan = JSON.parse(fs.readFileSync(planPath, 'utf8')); } catch (e) { usage(`invalid JSON: ${e.message}`); }
if (!Array.isArray(plan.subtasks) || !plan.subtasks.length) usage('plan.subtasks missing or empty');
for (const st of plan.subtasks) {
    if (!st.id) usage('every subtask needs an id');
    if (!Array.isArray(st.questions) || !st.questions.length) usage(`subtask "${st.id}": questions must be non-empty`);
}

// ── --lint mode ──────────────────────────────────────────────────────────────
if (lintMode) {
    const KNOWN = PROVIDER_CHAIN.map(p => p.key);
    const DEFAULT_EXCLUDE = new Set(['gemini', 'claude', 'chatglm', 'kimi']);
    const errs = [], warns = [];
    let effectivePlan = plan, compressedFailed = false;

    if (isCompressedPlan(plan)) {
        for (const issue of lintCompressedInvariants(plan)) (issue.severity === 'error' ? errs : warns).push(issue.message);
        if (!errs.length) {
            try { effectivePlan = expandSharedPlan(JSON.parse(JSON.stringify(plan))); }
            catch (e) { errs.push(`expandSharedPlan threw: ${e.message}`); }
        } else compressedFailed = true;
    }

    if (!compressedFailed) {
        const subs = effectivePlan.subtasks, idSeen = new Set(), qOwner = Object.create(null);
        const reqExcl = Array.isArray(plan.exclude) ? plan.exclude.map(x => String(x).toLowerCase()) : [];
        const exclude = [...new Set([...DEFAULT_EXCLUDE, ...reqExcl])];

        for (const x of reqExcl) if (!KNOWN.includes(x)) errs.push(`exclude contains unknown provider "${x}"`);
        for (const st of subs) {
            if (idSeen.has(st.id)) errs.push(`duplicate subtask id "${st.id}"`);
            idSeen.add(st.id);
            for (const q of st.questions) {
                if (qOwner[q]) warns.push(`question "${q}" appears in both "${qOwner[q]}" and "${st.id}"`);
                else qOwner[q] = st.id;
                if (!(st.prompt || '').includes(q)) errs.push(`subtask "${st.id}": question ID "${q}" missing from prompt`);
            }
            if (Array.isArray(st.depends_on) && st.depends_on.length) errs.push(`subtask "${st.id}": non-empty depends_on forbidden`);
            const p = st.primary && String(st.primary).toLowerCase();
            if (p && !KNOWN.includes(p)) warns.push(`subtask "${st.id}": unknown primary "${st.primary}"`);
            if (p && DEFAULT_EXCLUDE.has(p)) errs.push(`subtask "${st.id}": primary "${st.primary}" is forbidden`);
            if (p && exclude.includes(p)) errs.push(`subtask "${st.id}": primary "${st.primary}" is in exclude list`);
        }
        const primaries = [...new Set(subs.map(st => String(st.primary || '').toLowerCase()).filter(Boolean))];
        const available = KNOWN.filter(k => !exclude.includes(k));
        if (primaries.length >= available.length && primaries.length > 1) {
            warns.push(`all ${primaries.length}/${available.length} available providers are primaries — zero hot spare`);
        }
    }
    warns.forEach(w => process.stderr.write(`[lint] WARN  ${w}\n`));
    errs.forEach(e => process.stderr.write(`[lint] ERROR ${e}\n`));
    process.stderr.write(`[lint] ${errs.length} error(s), ${warns.length} warning(s)\n`);
    process.exit(errs.length ? 2 : 0);
}

// ── Collect raw answers ──────────────────────────────────────────────────────
const subtasks = plan.subtasks;
const raw = Object.create(null), providerUsed = Object.create(null), globalReceipts = [];
let globalAttempts = {};
const RECEIPT_LINE = /^\s*\[receipt\]\s+AGENTCHAT_RUN\b.*$/;
const ATTEMPTS_LINE = /^\s*ATTEMPTS\s+(\{.*\})\s*$/;

if (fs.statSync(inputPath).isDirectory()) {
    for (const st of subtasks) {
        const f = path.join(inputPath, `${st.id}.txt`);
        raw[st.id] = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null;
    }
} else {
    const headerRe = /^═+\s*(\S+)\s*(?:\([^)]*\))?\s*(?:—|-)\s*(\S+)\s*═+\s*$/;
    let cur = null;
    const buf = Object.create(null);
    for (const line of fs.readFileSync(inputPath, 'utf8').split(/\r?\n/)) {
        if (RECEIPT_LINE.test(line)) { globalReceipts.push(line.trim()); continue; }
        const att = line.match(ATTEMPTS_LINE);
        if (att) { try { globalAttempts = JSON.parse(att[1]); } catch (_) {} continue; }
        const m = line.match(headerRe);
        if (m) { cur = m[1]; buf[cur] = { provider: m[2], lines: [] }; continue; }
        if (cur) buf[cur].lines.push(line);
    }
    for (const st of subtasks) {
        raw[st.id] = Object.prototype.hasOwnProperty.call(buf, st.id) ? buf[st.id].lines.join('\n') : null;
        if (buf[st.id]?.provider) providerUsed[st.id] = buf[st.id].provider;
    }
}

const LEAD_TS_RE = /^\s*(?:\[?\d{1,2}:\d{2}(?::\d{2})?\]?)\s*/;
const BARE_URL_LINE = /^\s*!?\[?[^\]\n]*\]?\(?\s*https?:\/\/\S+\s*\)?\s*$/;
const FABRICATION_RES = [
    /示例值|示意数值|占位(符|数据|数值)?|请替换为|按[^\n]{0,10}趋势构造|虚构(的)?(数值|数据)|编造/,
    /placeholder (value|number|data)s?|illustrative (value|number|figure)s?|hypothetical (value|number|data)s?/i,
    /replace (these|this|with) (your|the )?(own |actual |real )?(value|number|result|data)s?/i,
    /for illustration (purposes )?only|values? (are|were) (invented|fabricated|made up)/i,
];

function stripNoise(text) {
    const stripped = [], receiptLines = [];
    let t = text.split(/\r?\n/).filter(l => (RECEIPT_LINE.test(l) ? (receiptLines.push(l.trim()), false) : true)).join('\n').replace(/^\s+/, '');
    if (receiptLines.length) stripped.push(`${receiptLines.length} [receipt] line(s)`);
    const m = t.match(LEAD_TS_RE);
    if (m && m[0].trim()) { stripped.push(`leading timestamp "${m[0].trim()}"`); t = t.slice(m[0].length); }
    const lines = t.split(/\r?\n/);
    let removed = 0;
    while (lines.length) {
        const last = lines[lines.length - 1];
        if (!last.trim()) { lines.pop(); continue; }
        if (BARE_URL_LINE.test(last)) { lines.pop(); removed++; continue; }
        break;
    }
    if (removed) stripped.push(`${removed} trailing URL/image line(s)`);
    return { text: lines.join('\n').trim(), stripped, receiptLines };
}

const allIds = new Set(subtasks.flatMap(st => st.questions));
const report = { generated: new Date().toISOString(), plan: path.resolve(planPath), receipts: globalReceipts, attempts: globalAttempts, subtasks: [] };
let anyFail = false;
fs.mkdirSync(path.join(outDir, 'clean'), { recursive: true });

for (const st of subtasks) {
    const actualProvider = providerUsed[st.id] || null;
    const entry = {
        id: st.id, provider: actualProvider || st.primary || null, provider_used: actualProvider,
        primary_intended: st.primary || null, attempts: globalAttempts[st.id] || [],
        status: 'PASS', questions: {}, foreignAnchors: [], noiseStripped: [],
    };
    if (!raw[st.id] || !raw[st.id].trim()) {
        entry.status = 'MISSING'; entry.reason = 'no response block found'; anyFail = true;
        report.subtasks.push(entry); continue;
    }

    let { text, stripped, receiptLines } = stripNoise(raw[st.id]);
    const draft = stripThinkingPreamble(text, st.questions);
    text = draft.text;
    entry.noiseStripped = stripped.concat(draft.stripped);
    if (receiptLines.length) entry.receipt = receiptLines;

    const fab = FABRICATION_RES.map(re => text.match(re)?.[0]).filter(Boolean);
    if (fab.length) { entry.fabricationMarkers = fab; entry.status = 'FAIL'; entry.reason = `fabricated: ${fab.join(', ')}`; anyFail = true; }
    if (looksLikePromptEchoResponse('', text)) { entry.promptEcho = true; entry.status = 'FAIL'; entry.reason ||= 'prompt echo'; anyFail = true; }

    const lines = text.split(/\r?\n/), found = new Set(), expected = new Set(st.questions);
    lines.forEach(l => { const id = anchorIdFromLine(l); if (id) found.add(id); });

    for (const qid of st.questions) {
        const anchor = findAnchorLine(text, qid);
        let body = '';
        if (anchor) {
            const al = lines[anchor.lineIndex], mk = al.match(/\[\s*ANSWER\s*[:：]?\s*[^\]\s]+\s*\]/i);
            const parts = [mk ? al.slice(mk.index + mk[0].length) : ''];
            for (let i = anchor.lineIndex + 1; i < lines.length && !anchorIdFromLine(lines[i]); i++) parts.push(lines[i]);
            body = parts.join('\n').trim();
        }
        const firstLine = body.split('\n')[0] || '';
        const restatement = anchor ? (firstLine.split(/(?<=[。.!?？！])\s*/)[0] || firstLine).slice(0, 200) : null;
        entry.questions[qid] = { anchorFound: !!anchor, bodyLength: body.length, restatement, matchType: anchor ? anchor.matchType : 'none' };
        if (!anchor || body.length < 30) { if (anchor) entry.questions[qid].warn = 'body under 30 chars'; entry.status = 'FAIL'; anyFail = true; }
    }
    for (const id of found) {
        if (expected.has(id)) continue;
        if (allIds.has(id)) { entry.foreignAnchors.push(id); entry.status = 'FAIL'; anyFail = true; }
        else (entry.unknownAnchors ||= []).push(id);
    }

    fs.writeFileSync(path.join(outDir, 'clean', `${st.id}.txt`), text + '\n', 'utf8');
    report.subtasks.push(entry);
}

const avoidByQuestion = {};
for (const e of report.subtasks) {
    if (e.status === 'PASS') continue;
    const provs = [...new Set([e.provider_used, ...(e.attempts || []).map(a => a.provider)].filter(Boolean))];
    for (const qid of Object.keys(e.questions || {})) avoidByQuestion[qid] = [...new Set([...(avoidByQuestion[qid] || []), ...provs])];
}
report.l1 = { avoid_by_question: avoidByQuestion, avoid: [...new Set(Object.values(avoidByQuestion).flat())] };
report.validation = report.subtasks.reduce((acc, e) => {
    acc.total++; acc[e.status === 'PASS' ? 'pass' : e.status === 'MISSING' ? 'missing' : 'fail']++; return acc;
}, { status: anyFail ? 'FAIL' : 'PASS', total: 0, pass: 0, fail: 0, missing: 0 });

fs.writeFileSync(path.join(outDir, 'validation_report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');

const allClean = subtasks.map(st => {
    const cf = path.join(outDir, 'clean', `${st.id}.txt`);
    return `=== ${st.id} ===\n${fs.existsSync(cf) ? fs.readFileSync(cf, 'utf8').trim() : `⚠ Answer for "${st.id}" is missing.`}`;
}).join('\n\n') + '\n';
fs.writeFileSync(path.join(outDir, 'clean', 'all_clean.txt'), allClean, 'utf8');

const semantic = [];
for (const e of report.subtasks) {
    for (const [qid, v] of Object.entries(e.questions || {})) {
        if (v.anchorFound) semantic.push({ subtask: e.id, question: qid, restatement: v.restatement || '', verdict: 'PENDING', note: '' });
    }
}
fs.writeFileSync(path.join(outDir, 'semantic_check.json'), JSON.stringify(semantic, null, 2) + '\n', 'utf8');

for (const e of report.subtasks) {
    const qs = Object.entries(e.questions).map(([q, v]) => `${q}:${v.matchType === 'strict' ? '✓' : v.matchType === 'lenient' ? '~' : '✗'}`).join(' ');
    process.stderr.write(`[validate] ${e.status.padEnd(7)} ${e.id}  ${qs}  ${e.reason || ''}\n`);
}
process.exit(anyFail ? 2 : 0);
