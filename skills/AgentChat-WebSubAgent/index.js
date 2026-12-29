#!/usr/bin/env node
/**
 * AgentChat-WebSubAgent — Sequential AI Pipeline (in-process over AgentChat-OneWeb).
 * Steps: --search (Kimi→Qwen) | --reason (Gemini→ChatGPT→Claude) | --review (ChatGPT→Claude→Qwen)
 */
'use strict';

const fs = require('fs');
const { doctorCheck } = require('../lib/cdp');
const { log, makeRunId, emitReceipt } = require('../lib/engine');
const { ask, PROVIDER_KEYS } = require('../AgentChat-OneWeb/index');

const STEP_CHAINS = {
    search: ['kimi', 'qwen'],
    reason: ['gemini', 'chatgpt', 'claude'],
    review: ['chatgpt', 'claude', 'qwen'],
};

async function main() {
    let mode = null, customProvider = null, timeoutMs = 180_000, doctor = false, smoke = false;
    const pos = [];
    for (const a of process.argv.slice(2)) {
        if (a === '--search' || a === '--reason' || a === '--review') mode = a.slice(2);
        else if (a === '--doctor') doctor = true;
        else if (a === '--smoke') smoke = true;
        else if (a.startsWith('--provider=')) customProvider = a.slice(11).toLowerCase();
        else if (a.startsWith('--timeout=')) { const v = parseInt(a.slice(10), 10); if (v > 0) timeoutMs = v < 10_000 ? v * 1000 : v; }
        else if (!a.startsWith('--')) pos.push(a);
    }

    if (doctor) { await doctorCheck(true); process.exit(0); }
    if (smoke) {
        const keys = [...new Set(Object.values(STEP_CHAINS).flat())];
        const results = await Promise.all(keys.map(k => ask('Reply with exactly: OK', { only: [k], single: true, timeoutMs: 45_000, ephemeralTab: true })));
        keys.forEach((k, i) => log('workflow', `  ${k}: ${results[i].ok ? '✓' : '✗ ' + (results[i].errors?.[k]?.reason || results[i].exitCode)}`));
        process.exit(results.some(r => r.ok) ? 0 : 2);
    }

    let prompt = pos.join(' ').trim();
    if (!prompt && !process.stdin.isTTY) { try { prompt = fs.readFileSync(0, 'utf8').trim(); } catch (_) {} }
    if (!prompt) { log('workflow', 'Usage: node index.js [--search|--reason|--review] [--provider=KEY] [--timeout=SEC] <prompt>'); process.exit(1); }

    let chain;
    if (customProvider) {
        if (!PROVIDER_KEYS.includes(customProvider)) { log('workflow', `ERROR: Unknown provider "${customProvider}". Valid: ${PROVIDER_KEYS.join(', ')}`); process.exit(1); }
        chain = [customProvider];
    } else {
        if (!mode) { log('workflow', 'WARN: No mode specified, defaulting to --search.'); mode = 'search'; }
        chain = STEP_CHAINS[mode];
    }

    log('workflow', `Mode: ${mode || 'custom'} | Chain: ${chain.join(' → ')} | Budget: ${Math.round(timeoutMs / 1000)}s`);
    const res = await ask(prompt, { only: chain, timeoutMs });
    const receipt = emitReceipt({
        skillDir: __dirname, skill: 'AgentChat-WebSubAgent', runId: makeRunId(),
        fields: { mode: mode || 'custom', exit: res.ok ? 0 : 2, provider_used: res.provider_used || null, elapsed_ms: res.elapsed_ms || 0 },
        stream: 'stderr',
    });
    console.log(JSON.stringify({
        mode: mode || 'custom', chain_used: chain, timestamp: new Date().toISOString(), receipt,
        success: res.ok, provider_used: res.provider_used || null, response: res.response || '', elapsed_ms: res.elapsed_ms || 0, errors: res.errors || {},
    }, null, 2));
    process.exit(res.ok ? 0 : 2);
}

if (require.main === module) main().catch(e => { log('workflow', `CRITICAL: ${e.message}`); process.exit(4); });

module.exports = { STEP_CHAINS };
