#!/usr/bin/env node
/**
 * AgentChat-OneWeb — Minimal CDP bridge for 10 AI web providers.
 * Supports automatic fallback, concurrent multi-AI fan-out (--all / --fanout),
 * quota cooldown memory (~15 ms skip), and in-process ask()/fanout() exports.
 *
 * Exit codes: 0 ok | 1 no_cdp | 2 auth | 3 safety | 4 error | 5 quota | 9 all_exhausted | 10 timeout
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { resolveCdpUrl, probeCdp, connectCdp, doctorCheck } = require('../lib/cdp');
const { getActiveCooldown, clearCooldown, listActiveCooldowns } = require('../lib/cooldown');
const { PROVIDER_CHAIN, PROVIDER_KEYS, getProvider } = require('../lib/providers');
const { log, makeRunId, emitReceipt, acquireLock, releaseLock, cleanupAllLocks, acquireBrowserSlot, runProvider } = require('../lib/engine');

process.on('exit', cleanupAllLocks);
process.on('SIGINT', () => { cleanupAllLocks(); process.exit(130); });
process.on('SIGTERM', () => { cleanupAllLocks(); process.exit(143); });

const REASON_EXIT = { auth: 2, safety: 3, quota: 5, timeout: 10, cloudflare: 2 };
const CLEAN_RE = [
    /^(?:Gemini|Claude|ChatGPT|Kimi|Qwen)\s*(?:[说說]了?|said|responded)?[：:]\s*/gim,
    /Thought\s*for\s*\d+s?\s*/gi,
    /^You said[：:\s]*.*?\n/gim,
    /^已深度思考（用时\s*\d+(?:\.\d+)?\s*秒）\s*/,
    /\n!\[Xiaomi MiMo Studio[^\]]*\]\(https:\/\/(?:mimo\.mi\.com|aistudio\.xiaomimimo\.com)\/[^\s)]+\)\s*$/g,
    /\n!\[[^\]]*\]\(https:\/\/avatar\.moonshot\.cn\/[^\s)]+\)\s*$/g,
    /\n!\[generated-image[^\]]*\]\(https:\/\/cdn\.hailuoai\.com\/[^\s)]+\)\s*$/g,
];

function cleanResponse(text, providerKey) {
    let s = String(text || '');
    if (providerKey === 'qwen') s = s.replace(/^\s*\d{1,2}:\d{2}(?::\d{2})?\s*/, '');
    for (const re of CLEAN_RE) s = s.replace(re, '');
    return s.trim();
}

function getChromium() {
    for (const p of ['playwright-core', path.resolve(__dirname, '..', '..', 'node_modules', 'playwright-core')]) {
        try { return require(p).chromium; } catch (_) {}
    }
    throw new Error('playwright-core not found — run `npm install` in AgentChat root');
}

function hostMatches(pageUrl, prov) {
    try {
        if (!pageUrl || pageUrl === 'about:blank') return false;
        const h = new URL(pageUrl).hostname.replace(/^www\./, '');
        const allowed = (prov.tabHosts || [new URL(prov.url).hostname]).map(x => x.replace(/^www\./, ''));
        return allowed.some(a => h === a || h.endsWith('.' + a));
    } catch (_) { return false; }
}

async function acquirePage(ctx, prov, ephemeral = false) {
    if (!ephemeral) {
        const hit = ctx.pages().find(p => hostMatches(p.url(), prov));
        if (hit) return { page: hit, created: false };
    }
    return { page: await ctx.newPage(), created: true };
}

async function saveResponseImages(page, text, destDir) {
    const urls = [...String(text || '').matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)].map(m => m[1]);
    if (!urls.length) return [];
    fs.mkdirSync(destDir, { recursive: true });
    const saved = [];
    for (let i = 0; i < urls.length; i++) {
        const u = urls[i];
        try {
            let buf = null, ext = 'png';
            if (u.startsWith('data:image/')) {
                const m = u.match(/^data:image\/([a-z0-9+.-]+);base64,(.+)$/i);
                if (m) { ext = m[1].replace('jpeg', 'jpg'); buf = Buffer.from(m[2], 'base64'); }
            } else if (/^(?:https?|blob):/i.test(u)) {
                const r = await page.evaluate(async (url) => {
                    const res = await fetch(url, { credentials: 'include' });
                    if (!res.ok) return null;
                    const ct = res.headers.get('content-type') || '';
                    const ab = await res.arrayBuffer();
                    let bin = ''; const u8 = new Uint8Array(ab);
                    for (let j = 0; j < u8.length; j += 8192) bin += String.fromCharCode(...u8.subarray(j, j + 8192));
                    return { ct, b64: btoa(bin) };
                }, u).catch(() => null);
                if (r?.b64) {
                    buf = Buffer.from(r.b64, 'base64');
                    if (/jpeg|jpg/i.test(r.ct)) ext = 'jpg';
                    else if (/webp/i.test(r.ct)) ext = 'webp';
                }
            }
            if (buf && buf.length > 512) {
                const out = path.join(destDir, `img-${Date.now()}-${i + 1}.${ext}`);
                fs.writeFileSync(out, buf);
                saved.push(out);
            }
        } catch (_) {}
    }
    return saved;
}

function selectChain({ only, exclude, single } = {}) {
    const ex = new Set((exclude || []).map(k => k.toLowerCase()));
    let list = only?.length ? [...new Set(only.map(k => k.toLowerCase()))].map(getProvider).filter(Boolean) : PROVIDER_CHAIN.slice();
    list = list.filter(p => !ex.has(p.key));
    return single ? list.slice(0, 1) : list;
}

async function runOne(ctx, prov, prompt, opts = {}) {
    const cd = getActiveCooldown(prov.key);
    if (cd) {
        const mins = Math.max(1, Math.ceil((cd.resetAtMs - Date.now()) / 60_000));
        log('oneweb', `⏭ ${prov.name}: cooldown (${cd.source}, ~${mins}m left until ${cd.resetAt})`);
        return { success: false, reason: 'quota', stage: 'cooldown_guard', provider: prov.key, detail: `Cooldown until ${cd.resetAt} (${cd.source})` };
    }
    if (!opts.skipLock && !acquireLock(prov.key)) {
        return { success: false, reason: 'locked', stage: 'lock', provider: prov.key, detail: 'Provider busy in another process' };
    }
    let slot = null, page = null, created = false;
    try {
        slot = await acquireBrowserSlot(opts.maxConcurrent);
        if (!slot) return { success: false, reason: 'busy', stage: 'slot', provider: prov.key, detail: 'Browser concurrency slots busy' };
        ({ page, created } = await acquirePage(ctx, prov, !!opts.ephemeralTab));
        const res = await runProvider(prov, page, prompt, opts.timeoutMs || 180_000, { files: opts.files, saveImages: !!opts.saveImagesDir });
        if (res.success) {
            clearCooldown(prov.key);
            res.response = cleanResponse(res.response, prov.key);
            if (opts.saveImagesDir) res.saved_images = await saveResponseImages(page, res.response, opts.saveImagesDir);
            log('oneweb', `✓ ${prov.name} (${res.response.length} chars, ${(res.elapsed_ms / 1000).toFixed(1)}s)`);
        } else {
            log('oneweb', `✗ ${prov.name}: ${res.reason}@${res.stage} — ${res.detail}`);
        }
        return res;
    } finally {
        if (created && opts.ephemeralTab && page) await page.close().catch(() => {});
        if (slot) releaseLock(slot);
        if (!opts.skipLock) releaseLock(prov.key);
    }
}

async function ask(prompt, opts = {}) {
    const start = Date.now(), chain = selectChain(opts);
    if (!chain.length) return { ok: false, exitCode: 4, error: 'No matching providers', tried: [], errors: {} };
    // Fast-path: if every target provider is in cooldown, return immediately (~15 ms, 0 CDP calls)
    const active = chain.filter(p => !getActiveCooldown(p.key));
    if (!active.length) {
        const errors = Object.fromEntries(chain.map(p => [p.key, { reason: 'quota', stage: 'cooldown_guard', detail: `Cooldown until ${getActiveCooldown(p.key).resetAt}` }]));
        return { ok: false, exitCode: 5, provider_used: null, response: '', elapsed_ms: Date.now() - start, tried: chain.map(p => p.key), errors };
    }

    let browser = opts.browser;
    if (!browser) {
        const cdpUrl = opts.cdpUrl || await resolveCdpUrl();
        if (!(await probeCdp(cdpUrl, 2000))) return { ok: false, exitCode: 1, error: `Chrome CDP unreachable (${cdpUrl})`, tried: [], errors: {} };
        ({ browser } = await connectCdp(getChromium(), cdpUrl, 3, m => log('oneweb', m)));
    }
    const ctx = browser.contexts()[0];
    const tried = [], errors = {};
    for (const prov of chain) {
        tried.push(prov.key);
        const res = await runOne(ctx, prov, prompt, opts);
        if (res.success) {
            return { ok: true, exitCode: 0, provider_used: prov.name, provider_key: prov.key, response: res.response, saved_images: res.saved_images || [], elapsed_ms: Date.now() - start, tried, errors };
        }
        errors[prov.key] = { reason: res.reason, stage: res.stage, detail: res.detail };
    }
    const vals = Object.values(errors);
    const exitCode = vals.length === 1 ? (REASON_EXIT[vals[0].reason] || 4)
        : vals.every(e => e.reason === 'quota') ? 5
        : vals.every(e => e.reason === 'auth' || e.reason === 'cloudflare') ? 2 : 9;
    return { ok: false, exitCode, provider_used: null, response: '', elapsed_ms: Date.now() - start, tried, errors };
}

async function fanout(prompt, opts = {}) {
    const start = Date.now(), chain = selectChain({ ...opts, single: false });
    if (!chain.length) return { ok: false, exitCode: 4, results: [], elapsed_ms: 0 };
    const active = chain.filter(p => !getActiveCooldown(p.key));
    let ctx = null;
    if (active.length) {
        let browser = opts.browser;
        if (!browser) {
            const cdpUrl = opts.cdpUrl || await resolveCdpUrl();
            if (!(await probeCdp(cdpUrl, 2000))) return { ok: false, exitCode: 1, error: `Chrome CDP unreachable (${cdpUrl})`, results: [], elapsed_ms: Date.now() - start };
            ({ browser } = await connectCdp(getChromium(), cdpUrl, 3, m => log('oneweb', m)));
        }
        ctx = browser.contexts()[0];
    }
    const maxConc = Math.max(chain.length, parseInt(process.env.AGENTCHAT_MAX_CONCURRENT_PAGES || '10', 10) || 10);
    const results = await Promise.all(chain.map(async (prov, idx) => {
        if (idx > 0 && !getActiveCooldown(prov.key)) await new Promise(r => setTimeout(r, idx * 300));
        const res = ctx ? await runOne(ctx, prov, prompt, { ...opts, maxConcurrent: maxConc }) : await runOne(null, prov, prompt, opts);
        if (opts.outDir && res.success) {
            fs.mkdirSync(opts.outDir, { recursive: true });
            fs.writeFileSync(path.join(opts.outDir, `${prov.key}.md`), res.response + '\n', 'utf8');
        }
        return { key: prov.key, name: prov.name, ok: !!res.success, chars: res.response?.length || 0, elapsed_ms: res.elapsed_ms || 0, reason: res.reason || null, stage: res.stage || null, detail: res.detail || null, response: res.success ? res.response : '' };
    }));
    if (opts.outDir) {
        fs.mkdirSync(opts.outDir, { recursive: true });
        fs.writeFileSync(path.join(opts.outDir, 'summary.json'), JSON.stringify(results.map(({ response, ...meta }) => meta), null, 2) + '\n', 'utf8');
    }
    const okCount = results.filter(r => r.ok).length;
    return { ok: okCount > 0, exitCode: okCount > 0 ? 0 : (results.every(r => r.reason === 'quota') ? 5 : 9), ok_count: okCount, total: results.length, elapsed_ms: Date.now() - start, results };
}

async function smokeTest(only) {
    const cdpUrl = await resolveCdpUrl();
    if (!(await probeCdp(cdpUrl, 2000))) { log('smoke', `CDP unreachable: ${cdpUrl}`); process.exit(1); }
    const { browser } = await connectCdp(getChromium(), cdpUrl, 2);
    const ctx = browser.contexts()[0], chain = selectChain({ only });
    log('smoke', `Testing ${chain.length} providers via ${cdpUrl} (4-way parallel)...`);
    const out = [];
    for (let i = 0; i < chain.length; i += 4) {
        const batch = await Promise.all(chain.slice(i, i + 4).map(async (p) => {
            const r = await runOne(ctx, p, 'Reply with exactly: OK', { timeoutMs: 45_000, ephemeralTab: true });
            return { key: p.key, ok: !!r.success, reason: r.reason || 'ok', detail: r.detail || '' };
        }));
        out.push(...batch);
    }
    for (const x of out) log('smoke', `  ${x.ok ? '✓' : '✗'} ${x.key.padEnd(10)} ${x.reason}${x.ok ? '' : ' — ' + x.detail.slice(0, 80)}`);
    process.exit(out.some(x => x.ok) ? 0 : 2);
}

async function main() {
    const opts = { only: null, exclude: [], files: [], timeoutMs: 180_000, single: false, fanout: false, ephemeralTab: false, outDir: null, saveImagesDir: null };
    let doctor = false, smoke = false, showCooldowns = false, clearCd = null;
    const pos = [];
    for (const a of process.argv.slice(2)) {
        if (a === '--doctor') doctor = true;
        else if (a === '--smoke') smoke = true;
        else if (a === '--cooldowns') showCooldowns = true;
        else if (a.startsWith('--clear-cooldown=')) clearCd = a.slice(17);
        else if (a === '--all' || a === '--fanout') opts.fanout = true;
        else if (a === '--single') opts.single = true;
        else if (a === '--ephemeral-tab') opts.ephemeralTab = true;
        else if (a.startsWith('--only=')) opts.only = a.slice(7).split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
        else if (a.startsWith('--exclude=')) opts.exclude.push(...a.slice(10).split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
        else if (a.startsWith('--files=') || a.startsWith('--images=')) opts.files.push(...a.slice(a.indexOf('=') + 1).split(',').map(s => s.trim()).filter(Boolean));
        else if (a.startsWith('--out-dir=')) opts.outDir = a.slice(10);
        else if (a.startsWith('--save-images=')) opts.saveImagesDir = a.slice(14);
        else if (a.startsWith('--timeout=')) { const v = parseInt(a.slice(10), 10); if (v > 0) opts.timeoutMs = v < 10_000 ? v * 1000 : v; }
        else if (!a.startsWith('--')) pos.push(a);
    }

    if (showCooldowns) {
        const list = listActiveCooldowns();
        if (!list.length) console.log('No active quota cooldowns.');
        else for (const c of list) console.log(`${c.provider}\tuntil ${c.resetAt}\t(${c.source})\t${c.snippet}`);
        process.exit(0);
    }
    if (clearCd) { console.log(clearCooldown(clearCd) ? `Cleared cooldown: ${clearCd}` : `No active cooldown for: ${clearCd}`); process.exit(0); }
    if (doctor) { await doctorCheck(true); process.exit(0); }
    if (smoke) { await smokeTest(opts.only); return; }

    let prompt = pos.join(' ').trim();
    if (!prompt && !process.stdin.isTTY) { try { prompt = fs.readFileSync(0, 'utf8').trim(); } catch (_) {} }
    if (!prompt) { log('oneweb', 'Usage: node index.js [--only=a,b] [--all|--fanout] [--out-dir=DIR] [--timeout=SEC] <prompt>'); process.exit(4); }

    const runId = makeRunId();
    if (opts.fanout) {
        const res = await fanout(prompt, opts);
        emitReceipt({ skillDir: __dirname, skill: 'AgentChat-OneWeb', runId, fields: { mode: 'fanout', exit: res.exitCode, ok_count: res.ok_count || 0, total: res.total || 0, providers_ok: (res.results || []).filter(r => r.ok).map(r => r.key), total_ms: res.elapsed_ms } });
        console.log(JSON.stringify(res, null, 2));
        process.exit(res.exitCode);
    }
    const res = await ask(prompt, opts);
    emitReceipt({ skillDir: __dirname, skill: 'AgentChat-OneWeb', runId, fields: { exit: res.exitCode, provider_used: res.provider_used || null, providers_tried: res.tried || [], total_ms: res.elapsed_ms || 0 } });
    if (res.ok) { process.stdout.write(res.response + '\n'); process.exit(0); }
    log('oneweb', `AGENTCHAT_ERR ${JSON.stringify({ exit: res.exitCode, error: res.error || null, errors: res.errors })}`);
    process.exit(res.exitCode);
}

if (require.main === module) main().catch(e => { log('oneweb', `FATAL: ${e.message}`); process.exit(4); });

module.exports = { ask, fanout, cleanResponse, selectChain, PROVIDER_CHAIN, PROVIDER_KEYS };
