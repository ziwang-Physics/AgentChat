#!/usr/bin/env node
/**
 * AgentChat-IndependentTasks — Thin parallel DAG/Wave orchestrator over OneWeb.
 */
'use strict';

const path = require('path');
const fs = require('fs');

let acquireLock, releaseLock, cleanupAllLocks, makeRunId, emitReceipt;
try {
    ({ acquireLock, releaseLock, cleanupAllLocks } = require('../lib/locks'));
    ({ makeRunId, emitReceipt } = require('../lib/receipt'));
} catch (e) {
    if (e.code === 'MODULE_NOT_FOUND') {
        process.stderr.write(`[orch] FATAL: ../lib not found — copy whole skills/ tree so ${path.resolve(__dirname, '..', 'lib')} exists.\n`);
        process.exit(4);
    }
    throw e;
}

process.on('exit', cleanupAllLocks);
process.on('SIGINT', () => { cleanupAllLocks(); process.exit(130); });
process.on('SIGTERM', () => { cleanupAllLocks(); process.exit(143); });

const WEBEXT = path.resolve(__dirname, '..', 'AgentChat-OneWeb', 'index.js');
const { PROVIDER_CHAIN } = require('../lib/providers/chain');
const DEFAULT_EXCLUDE = Object.freeze(['gemini', 'claude', 'chatglm', 'kimi']);
const FALLBACK_CHAIN = PROVIDER_CHAIN.map(p => p.key).filter(k => !DEFAULT_EXCLUDE.includes(k));
const ALIAS_MAP = {
    gpt: 'chatgpt', chatgpt: 'chatgpt', gemini: 'gemini', kimi: 'kimi', qwen: 'qwen',
    claude: 'claude', chatglm: 'chatglm', glm: 'chatglm', minimax: 'minimax',
    doubao: 'doubao', deepseek: 'deepseek', mimo: 'mimo',
};
const STAGGER_MS = 80;
const MAX_INJECT_CHARS_PER_DEP = 12_000;

const { log: _log } = require('../lib/terminal');
const log = (msg) => _log('orch', msg);

const { createExecutor, looksLikeQuestionOnlyResponse: isQuestionOnlyResponse } = require('../lib/execute');
const { hasAnchorLine, stripThinkingPreamble, countUnits, looksLikePromptEchoResponse } = require('../lib/answer_format');
const { DAG_DECOMPOSER_PROMPT } = require('../lib/prompts');
const { expandSharedPlan } = require('../lib/plan');

const _defaultExec = createExecutor({
    webextPath: WEBEXT, logPrefix: 'orch', minCallBudgetMs: 30_000,
    holdLockOnSuccess: true, acceptUsedMarker: true,
});
let callProvider = _defaultExec.callProvider;
let runChain = _defaultExec.runChain;
const { cleanResponse } = _defaultExec;

function buildFallbackChain(primaryKey, skipList = []) {
    const blocked = new Set([...DEFAULT_EXCLUDE, ...skipList]);
    const rest = FALLBACK_CHAIN.filter(k => !blocked.has(k) && k !== primaryKey);
    return blocked.has(primaryKey) ? rest : [primaryKey, ...rest];
}

function executeWithFallback(primaryKey, prompt, budgetMs, skipList = []) {
    return runChain(buildFallbackChain(primaryKey, skipList), prompt, budgetMs, { primarySkipped: skipList.includes(primaryKey) });
}

function normalizeAI(name) {
    const key = ALIAS_MAP[(name || '').toLowerCase().trim()] || (name || '').toLowerCase().trim();
    if (!FALLBACK_CHAIN.includes(key)) {
        log(`WARN: unknown AI "${name}" — coercing to "${FALLBACK_CHAIN[0]}"`);
        return FALLBACK_CHAIN[0];
    }
    return key;
}

// ── Module 1: Task DAG ───────────────────────────────────────────────────────
function tryParsePreDecomposedPlan(userTask) {
    try {
        const json = JSON.parse(userTask);
        if (!Array.isArray(json.subtasks) || json.subtasks.length < 1) return null;
        const seen = new Set();
        for (const st of json.subtasks) {
            const id = st.id || '';
            if (seen.has(id)) {
                const err = new Error(`plan invalid: duplicate subtask id "${id}"`);
                err.agentchatPlanError = true;
                throw err;
            }
            seen.add(id);
        }
        const reqExcl = Array.isArray(json.exclude)
            ? json.exclude.map(name => {
                const k = ALIAS_MAP[(name || '').toLowerCase().trim()];
                if (!k) log(`WARN: unknown provider "${name}" in exclude — discarded`);
                return k || null;
            }).filter(Boolean)
            : [];
        const exclude = [...new Set([...DEFAULT_EXCLUDE, ...reqExcl])];
        const nodes = json.subtasks.map(st => ({
            id: st.id || st.role || `task_${Math.random().toString(36).slice(2, 6)}`,
            ai: st.primary || 'chatgpt',
            role: st.role || 'worker',
            goal: st.id || 'task',
            depends_on: st.depends_on || [],
            prompt: st.prompt || '',
            questions: st.questions || [],
            max_words: st.max_words || 300,
        }));
        if (nodes.every(n => n.prompt && n.prompt.length > 5)) return { nodes, exclude, pre_decomposed: true };
    } catch (e) {
        if (e?.agentchatPlanError) throw e;
    }
    return null;
}

function validateDAGNodes(nodes) {
    if (!Array.isArray(nodes) || nodes.length < 2) return { valid: false, error: `DAG requires >=2 nodes, got ${nodes?.length || 0}` };
    const seen = new Set();
    for (const n of nodes) {
        if (!n.prompt || String(n.prompt).length <= 5) return { valid: false, error: `node "${n.id || '?'}" has empty prompt` };
        const id = n.id || '';
        if (seen.has(id)) return { valid: false, error: `duplicate node id "${id}"` };
        seen.add(id);
        if (!(n.ai || '').trim()) return { valid: false, error: `node "${id}" has empty ai` };
    }
    return { valid: true, error: null };
}

async function buildDAG(userTask, budgetMs, opts = {}) {
    log('━━━ Module 1: Task DAG ━━━');
    const pre = tryParsePreDecomposedPlan(userTask);
    if (pre) {
        log(`  Pre-decomposed JSON (${pre.nodes.length} subtasks): ${pre.nodes.map(n => `${n.id}→${n.ai}(${n.role})`).join(" | ")}`);
        return pre;
    }
    if (opts.strictPlan) {
        log('FATAL: --plan file is not a valid pre-decomposed JSON plan.');
        process.exit(64);
    }
    const prompt = DAG_DECOMPOSER_PROMPT.replace('<TASK>', userTask);
    const deadline = Date.now() + budgetMs;
    for (const key of FALLBACK_CHAIN) {
        const remaining = deadline - Date.now();
        if (remaining < 20_000) break;
        const result = await callProvider(prompt, key, Math.min(remaining, Math.floor(budgetMs * 0.4)));
        if (!result.ok) continue;
        const m = result.text.match(/\{[\s\S]*"dag"[\s\S]*\}/);
        if (!m) continue;
        try {
            const dag = JSON.parse(m[0]);
            if (validateDAGNodes(dag.dag?.nodes || []).valid) return dag.dag;
        } catch (_) {}
    }
    log('  Decomposer failed — using 4-way parallel fallback DAG');
    return {
        nodes: [
            { id: 'research', ai: 'Qwen', role: 'researcher', goal: '资料收集', depends_on: [], prompt: `请收集关于以下问题的背景资料和关键事实：\n\n${userTask}` },
            { id: 'analyze', ai: 'DeepSeek', role: 'depth_reasoner', goal: '深度分析', depends_on: [], prompt: `请从理论/机制层面深入分析以下问题：\n\n${userTask}` },
            { id: 'create', ai: 'GPT', role: 'creative_builder', goal: '方案与建议', depends_on: [], prompt: `请从应用和实践角度给出可操作方案：\n\n${userTask}` },
            { id: 'verify', ai: 'Qwen', role: 'reviewer_retriever', goal: '事实核查', depends_on: [], prompt: `请独立审查和验证以下问题涉及的关键事实：\n\n${userTask}` },
        ],
        fallback: true,
    };
}

// ── Module 2: Wave Dispatch + Quality Gate ───────────────────────────────────
function repairSingleQuestionAnchor(result, expectedQuestions = []) {
    if (!result?.response || expectedQuestions.length !== 1) return false;
    const qid = expectedQuestions[0], body = String(result.response).trim();
    if (!body || body.length < 30 || hasAnchorLine(body, qid) || /\[\s*ANSWER\b/i.test(body)) return false;
    result.response = `[ANSWER ${qid}]\n${body}`;
    return true;
}

function cleanIndependentWorkerResponse(result, expectedQuestions = []) {
    if (!result?.response) return false;
    const text = String(result.response).trim();
    if (String(result.provider_used || '').toLowerCase() === 'qwen') {
        const final = text.match(/(?:Final\s+Polish|Final\s+Answer|最终答案|最终回答)\s*:\s*([\s\S]*?)(?=(?:Check\s+Constraints|Self-Correction|Output\s+Generation|Draft)\s*:)/i);
        if (final && final[1].trim()) { result.response = final[1].trim(); return true; }
    }
    const cleaned = stripThinkingPreamble(text, expectedQuestions);
    if (cleaned.text === text) return false;
    result.response = cleaned.text;
    return true;
}

function qualityGate(result, expectedQuestions = [], prompt = '', maxWords = 300) {
    const issues = [];
    if (!result.response || result.response.length < 10) issues.push('EMPTY_OR_TOO_SHORT');
    if (result.degradation) issues.push(`DEGRADED: ${result.degradation.reason}`);
    if (isQuestionOnlyResponse(prompt, result.response)) issues.push('QUESTION_ONLY_RESPONSE');
    if (looksLikePromptEchoResponse(prompt, result.response)) issues.push('PROMPT_ECHO_RESPONSE');
    const units = countUnits(result.response);
    if (units > maxWords) issues.push(`TOO_LONG:${units}>${maxWords}`);
    if (expectedQuestions.length && result.response) {
        for (const qid of expectedQuestions) if (!hasAnchorLine(result.response, qid)) issues.push(`MISSING_ANCHOR:${qid}`);
    }
    const passed = !issues.some(i => !i.startsWith('DEGRADED') && !i.startsWith('TOO_LONG'));
    return {
        passed, issues,
        quality_score: passed ? (result.degradation ? 0.6 : issues.some(i => i.startsWith('TOO_LONG:')) ? 0.8 : 1.0) : 0.0,
    };
}

async function runOneWorker(node, budgetMs, skipList = [], prompt = node.prompt) {
    const primaryKey = normalizeAI(node.ai);
    const questions = node.questions || [];
    const failedProviders = new Set();
    const maxAttempts = questions.length > 0 ? 2 : 1;

    const rankOf = (qr) => {
        const has = p => qr.issues.some(i => i === p || i.startsWith(p));
        if (has('EMPTY_OR_TOO_SHORT') || has('QUESTION_ONLY_RESPONSE') || has('PROMPT_ECHO_RESPONSE') || has('MISSING_ANCHOR:')) return 0;
        return has('TOO_LONG:') ? 1 : 2;
    };

    let best = null;
    const runtimeAttempts = [];
    const considerBest = (result, qr, attempt) => {
        const rank = rankOf(qr), units = result?.response ? countUnits(result.response) : Infinity;
        if (!best || rank > best.rank || (rank === best.rank && rank === 1 && units < best.units)) {
            best = { result, qr, rank, units, attempt };
        }
    };

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        try {
            const result = await executeWithFallback(primaryKey, prompt, budgetMs, [...new Set([...skipList, ...failedProviders])]);
            for (const att of (result?.degradation?.attempted || [])) if (att?.provider) failedProviders.add(att.provider);
            cleanIndependentWorkerResponse(result, questions);
            repairSingleQuestionAnchor(result, questions);
            const qr = qualityGate(result, questions, prompt, node.max_words || 300);
            runtimeAttempts.push({
                attempt: attempt + 1, provider: result.provider_used || null,
                elapsed_ms: Number.isFinite(result.elapsed_ms) ? result.elapsed_ms : null,
                quality_score: qr.quality_score, issues: qr.issues,
                fallback_attempts: result.degradation?.attempted || [],
            });
            const retryIssues = qr.issues.filter(i => i.startsWith('MISSING_ANCHOR:') || i === 'QUESTION_ONLY_RESPONSE' || i === 'PROMPT_ECHO_RESPONSE' || i.startsWith('TOO_LONG:'));
            if (retryIssues.length && result.provider_used) failedProviders.add(result.provider_used);
            considerBest(result, qr, attempt);

            if (!retryIssues.length || attempt >= maxAttempts - 1) {
                best.result.runtime_attempts = runtimeAttempts;
                log(`  [${node.id}] ${best.result.degradation ? '⚠' : '✓'} ${best.result.provider_used} score=${best.qr.quality_score}${best.qr.issues.length ? ' issues:' + best.qr.issues.join(',') : ''}`);
                return { nodeId: node.id, output: best.result, quality: best.qr, node };
            }

            const anchorLines = questions.map(q => `[ANSWER ${q}]`).join('\n');
            const correction = retryIssues.includes('QUESTION_ONLY_RESPONSE')
                ? 'Your previous response only asked follow-up questions. Answer directly.'
                : retryIssues.includes('PROMPT_ECHO_RESPONSE')
                    ? 'Do not repeat instructions or background; provide only the direct answer.'
                    : retryIssues.some(i => i.startsWith('TOO_LONG:'))
                        ? `Stay within the ${node.max_words || 300}-word limit.`
                        : 'Your previous response omitted required anchor lines.';
            prompt = `CRITICAL FORMAT CORRECTION — ${correction} Output these exact lines FIRST:\n${anchorLines}\n\nThen provide the direct answer.\n\n${node.prompt}`;
        } catch (e) {
            log(`  [${node.id}] ✗ exception: ${String(e).slice(0, 60)}`);
            if (best) return { nodeId: node.id, output: best.result, quality: best.qr, node };
            return {
                nodeId: node.id,
                output: { provider_used: null, primary_intended: primaryKey, response: null, error: String(e), degradation: { reason: 'EXCEPTION', confidence_adjustment: -1.0 } },
                quality: { passed: false, issues: ['EXCEPTION'], quality_score: 0 },
                node,
            };
        }
    }
}

function topoWaves(nodes) {
    const ids = new Set(nodes.map(n => n.id)), done = new Set(), waves = [];
    let rest = [...nodes];
    while (rest.length) {
        const wave = rest.filter(n => (n.depends_on || []).every(d => done.has(d) || !ids.has(d)));
        if (!wave.length) { waves.push(rest); break; }
        waves.push(wave);
        wave.forEach(n => done.add(n.id));
        rest = rest.filter(n => !done.has(n.id));
    }
    return waves;
}

function injectUpstream(node, results) {
    const deps = node.depends_on || [];
    if (!deps.length) return node.prompt;
    let prompt = node.prompt;
    const appendix = [];
    for (const dep of deps) {
        let out = results[dep]?.output?.response || null;
        if (out && out.length > MAX_INJECT_CHARS_PER_DEP) out = out.slice(0, MAX_INJECT_CHARS_PER_DEP) + '\n…（上游输出过长，已截断）';
        const marker = `{{${dep}}}`, role = results[dep]?.node?.role || '';
        const text = out || `（上游 ${dep} 未产出结果 — 请独立完成并注明缺失）`;
        if (prompt.includes(marker)) prompt = prompt.split(marker).join(text);
        else appendix.push(`【上游 ${dep}${role ? ` / ${role}` : ''}】\n${text}`);
    }
    return appendix.length ? `${prompt}\n\n═══════ 上游任务输出 ═══════\n\n${appendix.join('\n\n')}` : prompt;
}

async function dispatchWaves(dag, budgetMs) {
    const waves = topoWaves(dag.nodes);
    log(`━━━ Module 2: Wave Dispatch (${dag.nodes.length} workers / ${waves.length} wave(s)) ━━━`);
    const deadline = Date.now() + Math.max(60_000, budgetMs);
    const results = {};

    for (let w = 0; w < waves.length; w++) {
        const wave = waves[w], remaining = deadline - Date.now();
        if (remaining < 30_000) {
            for (const node of waves.slice(w).flat()) {
                results[node.id] = {
                    output: { provider_used: null, primary_intended: normalizeAI(node.ai), response: null, error: 'budget_exhausted_before_dispatch', degradation: { reason: 'BUDGET_EXHAUSTED', confidence_adjustment: -1.0 } },
                    quality: { passed: false, issues: ['BUDGET_EXHAUSTED'], quality_score: 0 }, node,
                };
            }
            break;
        }
        const waveBudget = Math.min(remaining, Math.max(60_000, Math.floor(remaining / (waves.length - w))));
        const planExclude = [...new Set([...DEFAULT_EXCLUDE, ...(Array.isArray(dag.exclude) ? dag.exclude : [])])];
        const primaries = [...new Set(wave.map(n => normalizeAI(n.ai)))];
        const available = FALLBACK_CHAIN.filter(k => !planExclude.includes(k));
        const fullPrimaryWave = primaries.length >= available.length && primaries.length > 1;
        if (fullPrimaryWave && parseInt(process.env.AGENTCHAT_MAX_TABS_PER_PROVIDER || '1', 10) < 2) {
            process.env.AGENTCHAT_MAX_TABS_PER_PROVIDER = '2';
        }

        const tasks = wave.map((node, i) => {
            const delay = i * STAGGER_MS;
            const myPrimary = normalizeAI(node.ai);
            const skipList = [...(fullPrimaryWave ? [] : primaries.filter(p => p !== myPrimary)), ...planExclude];
            return new Promise(resolve => setTimeout(async () => {
                resolve(await runOneWorker(node, Math.max(30_000, waveBudget - delay), skipList, injectUpstream(node, results)));
            }, delay));
        });

        for (const s of await Promise.allSettled(tasks)) {
            if (s.status === 'fulfilled' && s.value) results[s.value.nodeId] = { output: s.value.output, quality: s.value.quality, node: s.value.node };
        }
        cleanupAllLocks();
    }
    return results;
}

// ── Module 3: Evidence Arbitration & Output ──────────────────────────────────
const sentences = t => (t || '').split(/(?<=[。！？!?\n])\s*/).filter(s => s.trim().length > 8);
function keyPhrases(text) {
    const found = new Set();
    for (const m of text.matchAll(/([\d.]+)\s*(eV|Å|kcal\/mol|kJ\/mol|nm|pm|kcal|kJ|％|%|degree|K\b)/gi)) found.add(m[0].toLowerCase());
    for (const m of text.matchAll(/\b(?:[A-Z][a-z]?(?:\d+)?(?:\([^)]*\))?){1,4}\b/g)) {
        const t = m[0].trim();
        if (t.length >= 2 && (/[a-z]/.test(t) || /[\d()]/.test(t)) && !/^(The|This|In|On|We|It|Is|No|To|He|She|They|For|And|But|Or|A|An)$/i.test(t)) found.add(t.toLowerCase());
    }
    return [...found];
}

function arbitrateResults(dag, results) {
    const trust = {}, roleText = {};
    for (const node of dag.nodes) {
        const r = results[node.id];
        if (!r?.output?.response) trust[node.id] = { tier: 'MISSING', provider: r?.output?.provider_used || null, reason: r?.output?.error || 'no response' };
        else if (r.output.degradation) trust[node.id] = { tier: 'DEGRADED', provider: r.output.provider_used, intended: r.output.primary_intended, reason: r.output.degradation.reason };
        else trust[node.id] = { tier: r.output.response.length < 50 ? 'DEGRADED' : 'FULL', provider: r.output.provider_used, reason: r.output.response.length < 50 ? 'response too short' : null };
        if (r?.output?.response) roleText[node.role] = (roleText[node.role] ? roleText[node.role] + '\n---\n' : '') + r.output.response;
    }

    const revText = roleText.reviewer_retriever || roleText.reviewer || '';
    const resText = roleText.researcher || '', reaText = roleText.depth_reasoner || '', bldText = roleText.creative_builder || '';
    const NEG_RE = /(?:错误|不一致|应为|并非|contradiction|不准确|遗漏|忽略|missing|wrong|incorrect|disagree|不符合|有误|忽视了|没有考虑)/i;
    const alerts = [], gaps = [];

    if (revText && (resText || reaText)) {
        for (const sent of sentences(revText)) {
            if (!NEG_RE.test(sent)) continue;
            const phrases = keyPhrases(sent);
            const inRes = phrases.filter(p => resText.toLowerCase().includes(p));
            const inRea = phrases.filter(p => reaText.toLowerCase().includes(p));
            const targets = [...(inRes.length ? ['researcher'] : []), ...(inRea.length ? ['reasoner'] : [])];
            if (targets.length) alerts.push({ targets, sentence: sent.trim().slice(0, 200), on_entities: [...new Set([...inRes, ...inRea])] });
        }
    }
    if (bldText && resText) {
        const ents = keyPhrases(resText);
        const hit = ents.filter(e => bldText.toLowerCase().includes(e));
        if (ents.length > 2 && hit.length / ents.length < 0.4) gaps.push({ from: 'researcher', type: 'entity_coverage', detail: `覆盖率 ${hit.length}/${ents.length}` });
    }
    return { trust, alerts, gaps };
}

function collectAttemptRecords(results) {
    return Object.fromEntries(
        Object.entries(results).map(([id, r]) => [id, r?.output?.runtime_attempts || r?.output?.degradation?.attempted || []]).filter(([, a]) => a.length > 0)
    );
}

function printStructuredOutput(dag, results, arb, totalMs) {
    const lines = ['═'.repeat(60), 'SYNTHESIS BRIEF', '═'.repeat(60), '\nTRUST:'];
    for (const node of dag.nodes) {
        const t = arb.trust[node.id], mark = { FULL: '✓', DEGRADED: '⚠', MISSING: '✗' }[t.tier] || '?';
        lines.push(`  ${mark} ${node.id} [${node.role}]: ${t.tier} → ${t.provider || 'NONE'}`);
    }
    lines.push(arb.alerts.length ? '\nREVIEWER ALERTS:\n' + arb.alerts.map(a => `  ⚡ ${a.targets.join('+')} | ${a.sentence}`).join('\n') : '\nREVIEWER ALERTS: (none)');
    lines.push(arb.gaps.length ? '\nSYNTHESIS GAPS:\n' + arb.gaps.map(g => `  ◇ [${g.from}] ${g.type}: ${g.detail}`).join('\n') : '\nSYNTHESIS GAPS: (none)');
    console.log(`\n${lines.join('\n')}\n\nTotal time: ${(totalMs / 1000).toFixed(1)}s\n`);
    for (const node of dag.nodes) {
        const r = results[node.id];
        if (r?.output?.response) console.log(`\n══════ ${node.id} (${node.role}) — ${r.output.provider_used} ══════\n${r.output.response}`);
    }
}

// ── CLI Main ─────────────────────────────────────────────────────────────────
async function main() {
    const args = process.argv.slice(2);
    let timeout = 600_000, perCallCapMs = null, prompt = '', smoke = false, doctor = false;
    let planFile = null, summaryOnly = false, rawOutFile = null;

    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a.startsWith('--timeout=')) timeout = parseInt(a.slice(10), 10);
        else if (a === '--timeout' && args[i + 1]) timeout = parseInt(args[++i], 10);
        else if (a.startsWith('--per-call=')) perCallCapMs = parseInt(a.slice(11), 10);
        else if (a === '--per-call' && args[i + 1]) perCallCapMs = parseInt(args[++i], 10);
        else if (a === '--smoke') smoke = true;
        else if (a === '--doctor') doctor = true;
        else if (a.startsWith('--plan=')) planFile = a.slice(7);
        else if (a === '--plan' && args[i + 1]) planFile = args[++i];
        else if (a === '--keep-tabs') {}
        else if (a === '--summary-only') summaryOnly = true;
        else if (a.startsWith('--raw-out=')) rawOutFile = a.slice(10);
        else if (a === '--raw-out' && args[i + 1]) rawOutFile = args[++i];
        else prompt += a + ' ';
    }
    prompt = prompt.trim();

    if (planFile) {
        if (prompt) log(`WARN: both --plan and an argv prompt given — argv prompt ignored, using ${planFile}`);
        try {
            prompt = fs.readFileSync(planFile, 'utf8').trim();
            try { prompt = JSON.stringify(expandSharedPlan(JSON.parse(prompt))); }
            catch (e) { if (e.message?.includes('not found in plan.questionBank')) { log(`ERROR: ${e.message}`); process.exit(64); } }
            log(`Plan loaded from ${planFile} (${prompt.length} chars)`);
        } catch (e) {
            log(`ERROR: cannot read --plan file "${planFile}": ${e.message}`);
            process.exit(64);
        }
    }
    if (!prompt && !smoke && !doctor && !process.stdin.isTTY) {
        const chunks = [];
        for await (const c of process.stdin) chunks.push(c);
        prompt = Buffer.concat(chunks).toString().trim();
    }

    if (doctor) {
        const ok = fs.existsSync(WEBEXT);
        log(ok ? `✓ OneWeb found: ${WEBEXT}` : `✗ OneWeb NOT found: ${WEBEXT}`);
        process.exit(ok ? 0 : 1);
    }
    if (!prompt && !smoke) { log('Usage: node index.js [--timeout=MS] [--plan=FILE] [--smoke] [--doctor] <prompt>'); process.exit(1); }
    if (!Number.isFinite(timeout) || timeout <= 0) timeout = 600_000;
    if (timeout < 10_000) timeout *= 1000;

    if (perCallCapMs !== null && Number.isFinite(perCallCapMs) && perCallCapMs > 0) {
        if (perCallCapMs < 10_000) perCallCapMs *= 1000;
        const exec = createExecutor({ webextPath: WEBEXT, logPrefix: 'orch', minCallBudgetMs: 30_000, holdLockOnSuccess: true, acceptUsedMarker: true, perCallCapMs });
        callProvider = exec.callProvider; runChain = exec.runChain;
    }
    if (!fs.existsSync(WEBEXT)) { log(`FATAL: OneWeb not found: ${WEBEXT}`); process.exit(1); }

    const T0 = Date.now(), RUN_ID = makeRunId();
    if (smoke) {
        log('Smoke test (parallel)...');
        await Promise.all(FALLBACK_CHAIN.map(async (key) => {
            if (!acquireLock(key)) { log(`  ${key}: ⏭ locked`); return; }
            const r = await callProvider('Respond with exactly: Hello World', key, 120_000);
            log(`  ${key}: ${r.ok ? `✓ (${r.text.length} chars)` : `✗ ${r.reason}`}`);
            releaseLock(key);
        }));
        process.exit(0);
    }

    const dag = await buildDAG(prompt, Math.floor(timeout * 0.3), { strictPlan: !!planFile });
    log(`  DAG nodes: ${dag.nodes.map(n => `${n.id}(${n.ai}/${n.role})`).join(" | ")}`);

    const m2Budget = Math.max(60_000, Math.floor((timeout - (Date.now() - T0)) * 0.85));
    const results = await dispatchWaves(dag, m2Budget);
    const arbitration = arbitrateResults(dag, results);
    const totalMs = Date.now() - T0;
    const failCount = Object.values(results).filter(r => !r?.output?.response || r?.quality?.passed === false).length;
    const exitCode = failCount > 0 ? 2 : 0;
    const attemptRecords = collectAttemptRecords(results);
    const providersUsed = Object.fromEntries(Object.entries(results).map(([id, r]) => [id, r?.output?.provider_used || null]));

    let rawOutBytes = 0;
    if (rawOutFile) {
        try {
            const rawLines = ['═'.repeat(60), 'SYNTHESIS BRIEF', '═'.repeat(60)];
            for (const node of dag.nodes) {
                const t = arbitration.trust[node.id], mark = { FULL: '✓', DEGRADED: '⚠', MISSING: '✗' }[t.tier] || '?';
                rawLines.push(`  ${mark} ${node.id} [${node.role}]: ${t.tier} → ${t.provider || 'NONE'}`);
            }
            if (Object.keys(attemptRecords).length) rawLines.push(`\nATTEMPTS ${JSON.stringify(attemptRecords)}`);
            for (const node of dag.nodes) {
                const r = results[node.id];
                if (r?.output?.response) rawLines.push(`\n══════ ${node.id} (${node.role}) — ${r.output.provider_used} ══════`, r.output.response);
            }
            rawLines.push(`\n[receipt] AGENTCHAT_RUN ${JSON.stringify({ run_id: RUN_ID, skill: 'AgentChat-IndependentTasks', timestamp: new Date().toISOString(), exit: exitCode, nodes: dag.nodes.length, failed: failCount, attempts: attemptRecords, providers_used: providersUsed, total_ms: totalMs })}`);
            const out = rawLines.join('\n') + '\n';
            fs.writeFileSync(rawOutFile, out, 'utf8');
            rawOutBytes = Buffer.byteLength(out, 'utf8');
        } catch (e) { console.error(`[raw-out] FAILED: ${e.message}`); process.exitCode = 1; }
    }

    if (summaryOnly) {
        console.log(JSON.stringify({ exit: exitCode, nodes: dag.nodes.length, failed: failCount, attempts: attemptRecords, providers_used: providersUsed, total_ms: totalMs, run_id: RUN_ID }));
    } else {
        try { printStructuredOutput(dag, results, arbitration, totalMs); }
        catch (e) { console.error(`[output] crashed: ${e.message}`); process.exitCode = 1; }
    }

    emitReceipt({
        skillDir: __dirname, skill: 'AgentChat-IndependentTasks', runId: RUN_ID,
        fields: { exit: exitCode, nodes: dag.nodes.length, failed: failCount, attempts: attemptRecords, providers_used: providersUsed, total_ms: totalMs, raw_out: rawOutFile ? { path: rawOutFile, bytes: rawOutBytes } : null },
        stream: summaryOnly ? 'stderr' : 'stdout',
    });
    process.exitCode = process.exitCode || exitCode;
}

if (require.main === module) main().catch(e => { log(`CRITICAL: ${e.message}`); process.exit(4); });

module.exports = {
    FALLBACK_CHAIN, buildFallbackChain, normalizeAI, cleanResponse, topoWaves, injectUpstream,
    tryParsePreDecomposedPlan, validateDAGNodes, repairSingleQuestionAnchor,
    cleanIndependentWorkerResponse, looksLikeQuestionOnlyResponse: isQuestionOnlyResponse, qualityGate,
};
