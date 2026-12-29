/**
 * Minimal CDP helper — loads .env, auto-detects host Chrome (127.0.0.1 → 10.0.2.2
 * inside slirp4netns/agy-tun), probes reachability, and connects with retry.
 */
'use strict';

const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');

function loadDotEnv() {
    const cands = [
        process.env.AGENTCHAT_ENV_FILE,
        path.resolve(__dirname, '..', '..', '.env'),
        path.resolve(process.cwd(), '.env'),
    ].filter(Boolean);
    for (const f of cands) {
        let text;
        try { text = fs.readFileSync(f, 'utf8'); } catch (_) { continue; }
        for (const raw of text.split(/\r?\n/)) {
            const m = raw.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
            if (!m) continue;
            let val = m[2].trim();
            if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
            if (!(m[1] in process.env)) process.env[m[1]] = val;
        }
        return f;
    }
    return null;
}
const LOADED_ENV_FILE = loadDotEnv();

const CDP_PORT = process.env.CDP_PORT || '9222';
const CDP_URL = `http://${process.env.CDP_HOST || '127.0.0.1'}:${CDP_PORT}`;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function hasSlirpNetns() {
    try {
        for (const [name, list] of Object.entries(os.networkInterfaces())) {
            if (/^tap/i.test(name) && (list || []).some(a => a.family === 'IPv4' && a.address.startsWith('10.0.2.'))) return true;
        }
    } catch (_) {}
    return false;
}

function probeCdp(cdpUrl, timeoutMs = 1500) {
    return new Promise((resolve) => {
        const req = http.get((cdpUrl || CDP_URL) + '/json/version', (res) => { res.resume(); resolve(res.statusCode === 200); });
        req.on('error', () => resolve(false));
        req.setTimeout(timeoutMs, () => { req.destroy(); resolve(false); });
    });
}

async function resolveCdpUrl(timeoutMs = 1500) {
    const port = process.env.CDP_PORT || CDP_PORT;
    if (process.env.CDP_HOST) return `http://${process.env.CDP_HOST}:${port}`;
    const local = `http://127.0.0.1:${port}`;
    if (await probeCdp(local, timeoutMs)) return local;
    if (hasSlirpNetns()) {
        const slirp = `http://10.0.2.2:${port}`;
        if (await probeCdp(slirp, timeoutMs)) return slirp;
    }
    return local;
}

async function connectCdp(chromium, cdpUrl, retries = 3, onLog = () => {}) {
    const url = cdpUrl || await resolveCdpUrl();
    for (let i = 1; i <= retries; i++) {
        try {
            const browser = await chromium.connectOverCDP(url);
            browser.on('disconnected', () => onLog('CRITICAL: CDP disconnected.'));
            return { browser, cdpUrl: url };
        } catch (err) {
            if (i === retries) throw err;
            await sleep(700);
        }
    }
}

async function doctorCheck(exitOnFail = true, onLog = console.error) {
    const url = await resolveCdpUrl(2500);
    if (await probeCdp(url, 2500)) { onLog(`Chrome CDP reachable: ${url}`); return { ok: true, cdpUrl: url }; }
    onLog(`Chrome CDP NOT reachable on ${url}\nStart debug Chrome first (e.g. bash ~/start-chrome-debug.sh or set CDP_HOST).`);
    if (exitOnFail) process.exit(1);
    return { ok: false, cdpUrl: url };
}

module.exports = { CDP_URL, LOADED_ENV_FILE, hasSlirpNetns, probeCdp, resolveCdpUrl, connectCdp, doctorCheck };
