/**
 * Unified, frontend-resilient browser automation engine for AgentChat.
 * Consolidates page health, challenge/overlay guards, shadow-piercing editor &
 * send discovery, race-free input, DOM-diff response self-healing, fast completion,
 * still-working detection, 3-point quota cooldown, locks, and audit receipts.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { recordQuotaCooldown } = require('./cooldown');

// ── 1. Logging, Errors, Receipts & Locks ─────────────────────────────────────
const log = (prefix, msg) => process.stderr.write(`[${prefix}] ${msg}\n`);
const STAGES = {
    NAVIGATE: 'navigate', AUTH_CHECK: 'auth_check', CHALLENGE_CHECK: 'challenge_check',
    OVERLAY_CHECK: 'overlay_check', QUOTA_CHECK: 'quota_check', PRE_EDITOR: 'pre_editor',
    EDITOR_FIND: 'editor_find', INPUT: 'input', SEND: 'send', WAIT_RESPONSE: 'wait_response', EXTRACT: 'extract',
};
const ERR_REASON = { ERR_AUTH_REQUIRED: 'auth', ERR_SAFETY_REJECTED: 'safety', ERR_QUOTA_EXCEEDED: 'quota', ERR_MODEL_DEGRADED: 'model_degraded', ERR_TIMEOUT: 'timeout' };
const CHALLENGE_REASON = { cloudflare: 'cloudflare', captcha: 'auth', login_wall: 'auth' };

function classifyError(err, stage, provider, forceReason = null) {
    const msg = String(err?.message || err || 'unknown error');
    let reason = forceReason || ERR_REASON[err?.code] || null;
    if (!reason) {
        if (/timeout|timed out|exceeded/i.test(msg)) reason = 'timeout';
        else if (/login|sign.?in|auth|captcha|登录/i.test(msg)) reason = 'auth';
        else if (/quota|rate.?limit|上限|限额/i.test(msg)) reason = 'quota';
        else if (/safety|policy|refused/i.test(msg)) reason = 'safety';
        else reason = 'error';
    }
    return { success: false, reason, detail: msg.slice(0, 240), stage, provider };
}

const makeRunId = () => `ac-${Math.floor(Date.now() / 1000).toString(16)}-${crypto.randomBytes(6).toString('hex')}`;

function emitReceipt({ skillDir, skill, runId, fields = {}, stream = 'stderr' }) {
    const rec = { run_id: runId || makeRunId(), skill, timestamp: new Date().toISOString(), ...fields };
    try {
        const dir = path.join(skillDir, 'data');
        fs.mkdirSync(dir, { recursive: true });
        fs.appendFileSync(path.join(dir, 'receipts.jsonl'), JSON.stringify(rec) + '\n', 'utf8');
    } catch (_) {}
    (stream === 'stdout' ? process.stdout : process.stderr).write(`[receipt] AGENTCHAT_RUN ${JSON.stringify(rec)}\n`);
    return rec;
}

const LOCK_DIR = path.join(os.tmpdir(), 'agentchat-locks');
const heldLocks = new Set();
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

function acquireLock(key) {
    try { fs.mkdirSync(LOCK_DIR, { recursive: true }); } catch (_) {}
    const file = path.join(LOCK_DIR, `${key}.lock`);
    const payload = JSON.stringify({ pid: process.pid, ts: Date.now() });
    for (let attempt = 0; attempt < 2; attempt++) {
        try { fs.writeFileSync(file, payload, { flag: 'wx' }); heldLocks.add(key); return true; } catch (e) {
            if (e.code !== 'EEXIST') return false;
            try {
                const d = JSON.parse(fs.readFileSync(file, 'utf8'));
                if ((d.pid && !pidAlive(d.pid)) || Date.now() - (d.ts || 0) > 600_000) { fs.unlinkSync(file); continue; }
            } catch (_) { try { fs.unlinkSync(file); continue; } catch (_) {} }
            return false;
        }
    }
    return false;
}

function releaseLock(key) {
    if (!key) return;
    heldLocks.delete(key);
    try {
        const file = path.join(LOCK_DIR, `${key}.lock`);
        const d = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (d.pid === process.pid) fs.unlinkSync(file);
    } catch (_) {}
}

function cleanupAllLocks() { for (const k of [...heldLocks]) releaseLock(k); }

async function acquireBrowserSlot(max = Math.max(1, Math.min(10, parseInt(process.env.AGENTCHAT_MAX_CONCURRENT_PAGES || '4', 10) || 4)), waitMs = 15_000) {
    const deadline = Date.now() + waitMs;
    while (true) {
        for (let i = 0; i < max; i++) { const k = `slot-${i}`; if (acquireLock(k)) return k; }
        if (Date.now() >= deadline) return null;
        await new Promise(r => setTimeout(r, 300));
    }
}

// ── 2. Math-Preserving Text Extraction & Still-Working Detector ──────────────
const IN_PAGE_TEXT_WITH_MATH = (el) => {
    if (!el || typeof el.cloneNode !== 'function') return String(el?.innerText || el?.textContent || '');
    const hasMath = el.querySelector && el.querySelector('.katex, mjx-container, math, script[type^="math/tex"]');
    if (!hasMath) return el.innerText || el.textContent || '';
    const clone = el.cloneNode(true);
    const wrap = (tex, disp) => disp ? `\n$$\n${tex.trim()}\n$$\n` : `$${tex.trim()}$`;
    clone.querySelectorAll('.katex-display').forEach(n => {
        const a = n.querySelector('annotation[encoding="application/x-tex"]');
        if (a?.textContent) n.replaceWith(document.createTextNode(wrap(a.textContent, true)));
    });
    clone.querySelectorAll('.katex').forEach(n => {
        const a = n.querySelector('annotation[encoding="application/x-tex"]');
        if (a?.textContent) n.replaceWith(document.createTextNode(wrap(a.textContent, false)));
    });
    clone.querySelectorAll('mjx-container').forEach(n => {
        const a = n.querySelector('annotation[encoding="application/x-tex"]') || n.querySelector('script[type^="math/tex"]');
        if (a?.textContent) n.replaceWith(document.createTextNode(wrap(a.textContent, n.hasAttribute('display'))));
    });
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;left:-99999px;top:0;visibility:hidden;pointer-events:none;white-space:pre-wrap';
    host.appendChild(clone);
    document.body.appendChild(host);
    try { return host.innerText || clone.textContent || ''; } finally { host.remove(); }
};

const CN_VERBS = '搜索|检索|查询|获取|抓取|读取|阅读|浏览|访问|打开|解析|分析|整理|归纳|总结|思考|推理|撰写|生成|调用|执行|等待|加载|联网|工作';
const BUSY_PATTERNS = [
    new RegExp(`^(?:正在|开始|继续|准备)(?:${CN_VERBS})`),
    new RegExp(`^[\\u4e00-\\u9fa5]{0,4}(?:${CN_VERBS})中(?:[.。…]{0,3})?$`),
    new RegExp(`^(?:已|共)?(?:(?:${CN_VERBS})(?:了|到|网页|资料|来源|链接|结果)?)?\\s*\\d+\\s*[个条篇]\\s*(?:网页|结果|来源|链接|页面|资料|文件)`),
    /^让我(?:再|先|继续)/, /^还需(?:要|更)/, /^\d+\s*(?:results?|sources?|pages?)\s*$/i,
    /^(?:Searching|Browsing|Reading|Fetching|Crawling|Visiting|Opening|Gathering|Analyzing|Thinking|Reasoning|Planning|Generating|Running|Working)\b/i,
];

const isBusyLine = (line) => {
    const s = String(line || '').trim();
    return !s || /^正在工作/.test(s) || (s.length <= 48 && BUSY_PATTERNS.some(p => p.test(s)));
};

function textLooksBusy(text) {
    if (!text) return false;
    return String(text).split('\n').map(s => s.trim()).filter(Boolean).slice(-6)
        .some(line => line.length <= 48 && BUSY_PATTERNS.some(p => p.test(line)));
}

function isOnlyBusyText(text, minLen = 5) {
    if (!text) return true;
    const substantive = String(text).split('\n').map(s => s.trim()).filter(l => l && !isBusyLine(l)).join('\n');
    return substantive.length < minLen;
}

function makeStillWorkingCheck({ responseSelectors = [] } = {}) {
    return async (page, info) => {
        if (typeof info?.text === 'string' && textLooksBusy(info.text)) return true;
        const probe = await page.evaluate((sels) => {
            const vis = (el) => { try { return !!el && el.offsetParent !== null; } catch (_) { return false; } };
            const roots = [document];
            try { const w = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_ELEMENT); for (let n; (n = w.nextNode());) if (n.shadowRoot) roots.push(n.shadowRoot); } catch (_) {}
            let host = null;
            for (const sel of sels) {
                for (const r of roots) try { const l = r.querySelectorAll(sel); if (l.length) host = l[l.length - 1]; } catch (_) {}
                if (host) break;
            }
            const STOP_CLS = /(?:^|[\s_-])(?:stop|pause)[-_]?(?:btn|button|icon|generat|answer|respon)|(?:^|[\s_-])generating(?:$|[\s_-])/i;
            const STOP_ARIA = /停止|中止|暂停|stop\s*(?:generat|respon|answer)|abort|cancel\s*generat/i;
            let uiBusy = false, scanned = 0;
            for (const r of roots) {
                if (uiBusy || scanned > 100) break;
                let list = [];
                try { list = r.querySelectorAll('[class*="stop" i], [class*="pause" i], [class*="generat" i], [aria-label*="stop" i], [aria-label*="停止"], [aria-label*="暂停"], [data-testid*="stop" i]'); } catch (_) { continue; }
                for (const el of list) {
                    if (++scanned > 100) break;
                    if ((STOP_ARIA.test(el.getAttribute?.('aria-label') || '') || STOP_CLS.test(String(el.className || '')) || /stop/i.test(el.getAttribute?.('data-testid') || '')) && vis(el)) { uiBusy = true; break; }
                }
            }
            if (!uiBusy && host) {
                const SPIN = /(?:^|[^a-z])(?:loading|spinner|dot(?:ting)?[-_]?(?:flashing|typing|pulse)?|animate-spin|typing(?:[-_]?indicator)?|shimmer|skeleton|blinking?|cursor[-_]?blink)/i;
                let n = 0;
                for (const el of host.querySelectorAll('[class]')) {
                    if (++n > 200) break;
                    if (SPIN.test(String(el.className || '')) && vis(el)) { uiBusy = true; break; }
                }
            }
            return { uiBusy, tail: String(host?.textContent || '').slice(-1500) };
        }, responseSelectors).catch(() => null);
        return !!(probe && (probe.uiBusy || (probe.tail !== info?.text && textLooksBusy(probe.tail))));
    };
}

// ── 3. Page Ready, Challenge & Geometric Overlay Guard ───────────────────────
const isAuthUrl = (url, C) => (C.authDomains || []).some(d => String(url || '').toLowerCase().includes(d.toLowerCase()));

async function waitForPageReady(page, C) {
    const budget = C.navPostDelay ?? 3000;
    if (budget <= 0) return;
    const deadline = Date.now() + budget;
    const primarySel = (C.editorSelectors || [])[0] || '';
    const wantsRich = /contenteditable|ProseMirror|ql-editor|tiptap|textbox/i.test(primarySel);
    let fallbackSeenAt = 0;
    while (Date.now() < deadline) {
        if (isAuthUrl(page.url(), C)) return;
        const st = await page.evaluate(({ sels, primary }) => {
            const roots = [document];
            try { const w = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_ELEMENT); for (let n; (n = w.nextNode());) if (n.shadowRoot) roots.push(n.shadowRoot); } catch (_) {}
            const isVis = (el) => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return r.width > 40 && r.height > 14 && s.display !== 'none' && s.visibility !== 'hidden'; };
            let any = false, rich = false;
            for (const r of roots) {
                if (primary) try { for (const el of r.querySelectorAll(primary)) if (isVis(el)) return { any: true, rich: true }; } catch (_) {}
                for (const el of r.querySelectorAll('[contenteditable="true"], [role="textbox"]')) if (isVis(el)) { any = true; rich = true; }
                if (!any) for (const sel of sels) try { for (const el of r.querySelectorAll(sel)) if (isVis(el)) any = true; } catch (_) {}
                if (!any) for (const el of r.querySelectorAll('textarea')) if (isVis(el)) any = true;
            }
            return { any, rich };
        }, { sels: C.editorSelectors || [], primary: primarySel }).catch(() => ({ any: false, rich: false }));
        if (st.rich || (st.any && !wantsRich)) { await page.waitForTimeout(250); return; }
        if (st.any) {
            if (!fallbackSeenAt) fallbackSeenAt = Date.now();
            if (Date.now() - fallbackSeenAt >= 1500) return;
        }
        await page.waitForTimeout(200);
    }
}

async function detectChallenge(page) {
    return page.evaluate(() => {
        const title = String(document.title || ''), body = String(document.body?.innerText || '').slice(0, 2000);
        if (/just a moment|attention required|checking your browser|安全验证|正在验证您是否是真人/i.test(title) ||
            /verify you are human|checking if the site connection is secure|cloudflare.*ray id/i.test(body))
            return { kind: 'cloudflare', detail: title.slice(0, 80) || 'cloudflare challenge' };
        const roots = [document];
        try { const w = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_ELEMENT); for (let n; (n = w.nextNode());) if (n.shadowRoot) roots.push(n.shadowRoot); } catch (_) {}
        for (const r of roots) {
            if (r.querySelector('iframe[src*="challenges.cloudflare.com"], iframe[src*="hcaptcha.com"], iframe[src*="recaptcha"], #cf-turnstile, .cf-turnstile, [class*="captcha-content"]'))
                return { kind: 'captcha', detail: 'captcha widget present' };
            if (r.querySelector('input[type="password"]')) {
                const hasChat = [...roots].some(rt => [...rt.querySelectorAll('textarea, [contenteditable="true"]')].some(e => e.getBoundingClientRect().width > 120));
                if (!hasChat) return { kind: 'login_wall', detail: 'password input present' };
            }
        }
        if (/滑动验证|请按住滑块|拖动滑块/i.test(title + ' ' + body)) return { kind: 'captcha', detail: 'slider captcha' };
        return { kind: null, detail: '' };
    }).catch(() => ({ kind: null, detail: '' }));
}

const OVERLAY_SEL = ['[role="dialog"]', '[role="alertdialog"]', '.modal', '[class*="modal"]', '[class*="dialog"]', '[class*="overlay"]', '[class*="popup"]'];
const CLOSE_UNION = '[aria-label*="close" i], [aria-label*="关闭"], [aria-label*="Dismiss" i], button:has-text("×"), button:has-text("Close"), button:has-text("关闭"), button:has-text("Got it"), button:has-text("Accept"), button:has-text("同意"), button:has-text("知道了"), button:has-text("继续"), [class*="close" i]';

async function checkOverlays(page, C) {
    const hits = await page.evaluate(({ sels, edSels }) => {
        const vw = window.innerWidth || 1280, vh = window.innerHeight || 800;
        let edRect = null, edClick = false;
        for (const es of edSels) {
            try {
                const ed = document.querySelector(es), r = ed?.getBoundingClientRect();
                if (!r || r.width < 40 || r.height < 14) continue;
                edRect = r;
                const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                edClick = !!(top && (ed === top || ed.contains(top) || top.contains(ed)));
                break;
            } catch (_) {}
        }
        const seen = new Set(), found = [];
        let idx = 0;
        document.querySelectorAll('[data-ac-ov]').forEach(n => n.removeAttribute('data-ac-ov'));
        for (const sel of sels) {
            const kw = (sel.match(/^\[class\*="(\w+)"\]$/) || [])[1];
            let list = [];
            try { list = document.querySelectorAll(sel); } catch (_) { continue; }
            for (const el of list) {
                if (seen.has(el) || el.closest('nav, aside, header, footer')) continue;
                seen.add(el);
                const s = getComputedStyle(el), r = el.getBoundingClientRect();
                if (s.display === 'none' || s.visibility === 'hidden' || s.pointerEvents === 'none' || parseFloat(s.opacity) === 0 || r.width < 40 || r.height < 30) continue;
                if (kw && !String(el.className || '').split(/\s+/).some(t => !t.includes('[') && t.toLowerCase().includes(kw))) continue;
                if ((r.left <= 12 || r.right >= vw - 12) && r.width < vw * 0.38 && r.height > vh * 0.5) continue;
                const overlaps = edRect ? !(r.right < edRect.left || r.left > edRect.right || r.bottom < edRect.top || r.top > edRect.bottom) : false;
                const center = r.left < vw * 0.55 && r.right > vw * 0.45 && r.top < vh * 0.6 && r.bottom > vh * 0.35;
                const isDlg = el.getAttribute('role') === 'dialog' || el.getAttribute('role') === 'alertdialog';
                if (!isDlg && !overlaps && !((s.position === 'fixed' || s.position === 'absolute') && center)) continue;
                const text = (el.innerText || el.textContent || '').trim();
                if (text.length < 5) continue;
                el.setAttribute('data-ac-ov', String(++idx));
                found.push({ id: String(idx), text: text.slice(0, 800), blocking: overlaps || center || !edClick });
            }
        }
        return { found, edClick };
    }, { sels: OVERLAY_SEL, edSels: C.editorSelectors || [] }).catch(() => ({ found: [], edClick: true }));

    for (const ov of (hits.found || [])) {
        if ((C.skipOverlayPatterns || []).some(p => p.test(ov.text))) continue;
        for (const pat of (C.quotaPatterns || [])) if (pat.test(ov.text)) return { block: 'quota', detail: ov.text.slice(0, 140) };
        if (/(?:\blog\s*in\b|\bsign\s*in\b|(?<!退出|已|免)登\s*录|请先登录|Continue with Google)/i.test(ov.text))
            return { block: 'auth', detail: ov.text.slice(0, 140) };
        if (!ov.blocking && hits.edClick) continue;
        const el = page.locator(`[data-ac-ov="${ov.id}"]`).first();
        if (!(await el.isVisible().catch(() => false))) continue;
        const closeBtn = el.locator(CLOSE_UNION).first();
        if (await closeBtn.isVisible().catch(() => false)) { await closeBtn.click({ timeout: 1500 }).catch(() => {}); await page.waitForTimeout(250); }
        if (await el.isVisible().catch(() => false)) { await page.keyboard.press('Escape').catch(() => {}); await page.waitForTimeout(250); }
        if (await el.isVisible().catch(() => false) && !hits.edClick) return { block: 'error', detail: `overlay stuck: ${ov.text.slice(0, 120)}` };
    }
    return { block: null };
}

// ── 4. Editor Discovery, Race-Free Input, 2-Tier Upload & Spatial Send ───────
const readEditorText = (el) => el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' ? (el.value || '') : (el.innerText || el.textContent || '');

async function findEditableElement(page, selectors, validateFn) {
    // Tier 1: parallel CSS
    const css = await Promise.all((selectors || []).map(async (sel) => {
        try {
            const loc = page.locator(sel).first();
            if (!(await loc.isVisible({ timeout: 1200 }).catch(() => false))) return null;
            if (validateFn && !(await validateFn(loc).catch(() => false))) return null;
            loc._tier = 'css'; return loc;
        } catch (_) { return null; }
    })).then(r => r.find(Boolean));
    if (css) return css;

    // Tier 2: ARIA textbox
    try {
        const tb = page.getByRole('textbox');
        for (let i = Math.min(await tb.count().catch(() => 0), 8) - 1; i >= 0; i--) {
            const loc = tb.nth(i);
            if (!(await loc.isVisible({ timeout: 400 }).catch(() => false))) continue;
            const ok = await loc.evaluate(el => !el.closest('nav, aside, header, [role="search"]') && el.getBoundingClientRect().width >= 100).catch(() => false);
            if (ok && (!validateFn || await validateFn(loc).catch(() => false))) { loc._tier = 'aria'; return loc; }
        }
    } catch (_) {}

    // Tier 3: shadow-piercing spatial heuristic
    const found = await page.evaluate(() => {
        const roots = [document];
        try { const w = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_ELEMENT); for (let n; (n = w.nextNode());) if (n.shadowRoot) roots.push(n.shadowRoot); } catch (_) {}
        roots.forEach(r => r.querySelectorAll('[data-ac-ed]').forEach(e => e.removeAttribute('data-ac-ed')));
        const vh = window.innerHeight || 800, cands = [];
        for (const r of roots) {
            for (const el of r.querySelectorAll('textarea, [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"]')) {
                const s = getComputedStyle(el), b = el.getBoundingClientRect();
                if (s.display === 'none' || s.visibility === 'hidden' || b.width < 100 || b.height < 18 || el.hasAttribute('readonly') || el.hasAttribute('disabled')) continue;
                if (el.closest?.('nav, aside, header, [role="search"]')) continue;
                const hint = `${el.getAttribute('placeholder') || ''} ${el.getAttribute('aria-label') || ''}`;
                if (/search|搜索对话|搜索历史/i.test(hint) && b.top < vh * 0.35) continue;
                const score = (b.top > vh * 0.35 ? 4 : 1) + (b.width > 300 ? 2 : 0) + (/ask|message|prompt|问|输入|消息|对话/i.test(hint) ? 3 : 0);
                cands.push({ el, score });
            }
        }
        cands.sort((a, b) => b.score - a.score);
        if (!cands.length) return false;
        cands[0].el.setAttribute('data-ac-ed', '1');
        return true;
    }).catch(() => false);
    if (!found) return null;
    const loc = page.locator('[data-ac-ed="1"]').first();
    if (validateFn && !(await validateFn(loc).catch(() => false))) return null;
    loc._tier = 'heuristic';
    return loc;
}

async function waitEdLen(page, editor, minLen, maxMs = 1200) {
    const end = Date.now() + maxMs;
    while (Date.now() < end) {
        if ((await editor.evaluate(readEditorText, undefined, { timeout: 1500 }).then(s => s.length).catch(() => 0)) >= minLen) return true;
        await page.waitForTimeout(80);
    }
    return false;
}

const INPUT_STRATEGIES = {
    native: async (page, ed, text) => {
        const ok = await ed.evaluate((el, t) => {
            if (el.tagName !== 'TEXTAREA' && el.tagName !== 'INPUT') return false;
            const d = Object.getOwnPropertyDescriptor(el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value');
            if (!d?.set) return false;
            el.focus(); d.set.call(el, t);
            el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
            el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
            return true;
        }, text, { timeout: 2500 }).catch(() => false);
        return ok && waitEdLen(page, ed, Math.floor(text.length * 0.8), 600);
    },
    execCommand: async (page, ed, text) => {
        await ed.evaluate((el, t) => {
            el.focus();
            if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') el.select();
            else window.getSelection().selectAllChildren(el);
            document.execCommand('insertText', false, t);
        }, text, { timeout: 2500 }).catch(() => {});
        return waitEdLen(page, ed, Math.floor(text.length * 0.8), 1000);
    },
    paste: async (page, ed, text) => {
        await ed.evaluate((el, t) => {
            el.focus();
            if ((el.innerText || '').trim()) {
                if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') el.select();
                else window.getSelection().selectAllChildren(el);
            }
            const dt = new DataTransfer(); dt.setData('text/plain', t);
            el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
        }, text, { timeout: 2500 }).catch(() => {});
        return waitEdLen(page, ed, Math.floor(text.length * 0.8), 1000);
    },
    insertText: async (page, ed, text) => {
        await ed.focus({ timeout: 2000 }).catch(() => {});
        for (let i = 0; i < text.length; i += 400) {
            await page.keyboard.insertText(text.slice(i, i + 400));
            if (i + 400 < text.length) await page.waitForTimeout(15);
        }
        return waitEdLen(page, ed, Math.floor(text.length * 0.8), 800);
    },
};

async function smartInput(page, editor, prompt, inputOrder) {
    const order = inputOrder || ['native', 'execCommand', 'paste', 'insertText'];
    for (const name of order) if (INPUT_STRATEGIES[name] && await INPUT_STRATEGIES[name](page, editor, prompt)) return true;
    return false;
}

const MIME_MAP = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json' };
async function waitUploadSettle(page, maxMs = 10_000) {
    await page.waitForTimeout(1500);
    const end = Date.now() + maxMs;
    while (Date.now() < end) {
        const busy = await page.evaluate(() => {
            const vis = (e) => e.offsetParent !== null && e.getBoundingClientRect().width > 0;
            return [...document.querySelectorAll('[role="progressbar"], [class*="upload"][class*="loading"], [class*="spinner"], [aria-label*="Uploading" i], [aria-label*="上传中"]')].some(vis);
        }).catch(() => false);
        if (!busy) return;
        await page.waitForTimeout(400);
    }
}

async function attachFiles(page, editor, files, C) {
    const paths = files.map(f => path.resolve(f));
    if (C.openFileChooser) {
        try {
            const [ch] = await Promise.all([page.waitForEvent('filechooser', { timeout: 6000 }), C.openFileChooser(page)]);
            await ch.setFiles(paths); await waitUploadSettle(page); return true;
        } catch (_) {}
    }
    const fi = page.locator('input[type="file"]').first();
    if (await fi.count().catch(() => 0) > 0) {
        try { await fi.setInputFiles(paths); await waitUploadSettle(page); return true; } catch (_) {}
    }
    const payload = paths.map(p => ({ name: path.basename(p), mime: MIME_MAP[path.extname(p).slice(1).toLowerCase()] || 'application/octet-stream', b64: fs.readFileSync(p).toString('base64') }));
    await editor.evaluate((el, items) => {
        const dt = new DataTransfer();
        for (const it of items) {
            const bin = atob(it.b64), arr = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
            dt.items.add(new File([arr], it.name, { type: it.mime }));
        }
        el.focus();
        el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
        el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    }, payload).catch(() => {});
    await waitUploadSettle(page);
    return true;
}

async function heuristicFindSendButton(page, editor) {
    const ok = await editor.evaluate((el) => {
        document.querySelectorAll('[data-ac-send]').forEach(n => n.removeAttribute('data-ac-send'));
        const er = el.getBoundingClientRect();
        let cur = el, best = null;
        for (let d = 0; d < 6 && cur; d++) {
            cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
            if (!cur) break;
            const btns = [...cur.querySelectorAll('button:not([disabled]), [role="button"]:not([aria-disabled="true"])')].filter(b => {
                const r = b.getBoundingClientRect(), s = getComputedStyle(b);
                if (s.display === 'none' || s.visibility === 'hidden' || r.width < 16 || r.height < 16) return false;
                if (/upload|attach|file|image|voice|mic|stop|pause|abort|cancel|上传|附件|图片|语音|麦克风|新建|close|关闭|停止|暂停|终止/i.test(`${b.getAttribute('aria-label') || ''} ${b.getAttribute('data-testid') || ''} ${b.innerText || ''}`)) return false;
                return Math.abs(r.top - er.top) < 160 || Math.abs(r.bottom - er.bottom) < 120;
            });
            if (btns.length) {
                btns.sort((a, b) => {
                    const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
                    const sa = (a.type === 'submit' ? 4 : 0) + (a.querySelector('svg') ? 2 : 0) + ra.right / 1000;
                    const sb = (b.type === 'submit' ? 4 : 0) + (b.querySelector('svg') ? 2 : 0) + rb.right / 1000;
                    return sb - sa;
                });
                best = btns[0]; break;
            }
        }
        if (!best) return false;
        best.setAttribute('data-ac-send', '1');
        return true;
    }).catch(() => false);
    return ok ? page.locator('[data-ac-send="1"]').first() : null;
}

async function clickSend(page, editor, sendSelectors, fallbackKey = 'Enter') {
    const hit = await Promise.all((sendSelectors || []).map(async (sel) => {
        try {
            const loc = page.locator(sel).first();
            if (!(await loc.isVisible({ timeout: 900 }).catch(() => false))) return null;
            const dis = await loc.evaluate(el => el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true').catch(() => false);
            return dis ? null : loc;
        } catch (_) { return null; }
    })).then(r => r.find(Boolean));
    if (hit) {
        try { await hit.click({ timeout: 2000 }); return; }
        catch (_) { if (await hit.evaluate(el => { el.click(); return true; }).catch(() => false)) return; }
    }
    const rescued = await heuristicFindSendButton(page, editor);
    if (rescued) {
        try { await rescued.click({ timeout: 2000 }); return; }
        catch (_) { if (await rescued.evaluate(el => { el.click(); return true; }).catch(() => false)) return; }
    }
    await editor.focus().catch(() => {});
    await page.keyboard.press(fallbackKey);
}

// ── 5. Pre-Send Snapshot, DOM-Diff Self-Healer, Completion & Extract ─────────
async function capturePreSendSnapshot(page, C) {
    const anchors = Array.isArray(C.completionAnchor) ? C.completionAnchor : (C.completionAnchor ? [C.completionAnchor] : []);
    return page.evaluate((aList) => {
        const ws = new WeakSet(), preTexts = new Set(), roots = [document];
        try { const w = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_ELEMENT); for (let n; (n = w.nextNode());) if (n.shadowRoot) roots.push(n.shadowRoot); } catch (_) {}
        let n = 0;
        for (const r of roots) for (const el of r.querySelectorAll('article, [role="article"], message-content, [class], section, main div')) {
            if (++n > 4000) break;
            ws.add(el);
            const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
            if (t.length >= 20) preTexts.add(t.slice(0, 80));
        }
        window.__acPreSend = ws; window.__acPreTexts = preTexts;
        let anchorCount = 0;
        for (const sel of aList) try { anchorCount = Math.max(anchorCount, document.querySelectorAll(sel).length); } catch (_) {}
        return { anchorCount };
    }, anchors).catch(() => ({ anchorCount: 0 }));
}

const stripMd = (s) => String(s || '').replace(/(^|\s)(?:#{1,6}|[\*\-\+])\s+/g, '$1').replace(/[*_`#>~]/g, '').replace(/\s+/g, '');

async function heuristicFindResponse(page, prompt, C) {
    const normPrompt = String(prompt || '').replace(/\s+/g, ' ').trim();
    const needle = normPrompt.slice(0, 60).toLowerCase(), plainNeedle = stripMd(normPrompt).slice(0, 60).toLowerCase();
    const ok = await page.evaluate(({ n1, n2, pLen, minLen }) => {
        const roots = [document];
        try { const w = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_ELEMENT); for (let n; (n = w.nextNode());) if (n.shadowRoot) roots.push(n.shadowRoot); } catch (_) {}
        roots.forEach(r => r.querySelectorAll('[data-ac-resp]').forEach(e => e.removeAttribute('data-ac-resp')));
        const pre = window.__acPreSend instanceof WeakSet ? window.__acPreSend : null;
        const preT = window.__acPreTexts instanceof Set ? window.__acPreTexts : null;
        const SKIP = 'nav, aside, header, footer, form, [role="dialog"], [role="alertdialog"], [contenteditable], textarea, input, [class*="composer"], [class*="sidebar" i], [class*="sider" i], [class*="history" i], [class*="disclaimer" i]';
        const USER = 'user-query, [data-testid="send_message"], [data-message-author-role="user"], [data-content-search-unit-key$=":user"], [class*="query-text"]';
        const SEM = /markdown|prose|assistant|model.?response|message.?content|answer|response|reply|bot|agent/i;
        const DISCLAIMER_RE = /^[\s\S]{0,12}(?:内容由\s*AI\s*生成|AI\s*生成可能有误|仅供参考|请仔细甄别)/;
        const vw = window.innerWidth || 1280, vh = window.innerHeight || 800;
        const hasHead = (tl) => (n1.length >= 16 && tl.includes(n1)) || (n2.length >= 16 && tl.replace(/(^|\s)(?:#{1,6}|[\*\-\+])\s+/g, '$1').replace(/[*_`#>~]/g, '').replace(/\s+/g, '').includes(n2));
        let pNode = null;
        if (n1.length >= 16 || n2.length >= 16) {
            for (const r of roots) for (const el of r.querySelectorAll('div, p, span, article, section, user-query')) {
                if (el.closest(SKIP)) continue;
                const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
                if (hasHead(t) && t.length <= Math.max(pLen * 1.5, 800)) pNode = el;
            }
        }
        const cands = [], seen = new Set();
        let scanned = 0;
        for (const r of roots) for (const el of r.querySelectorAll('article, [role="article"], message-content, [class], section, main div')) {
            if (++scanned > 5000) break;
            if (seen.has(el) || el.closest?.(SKIP) || el.closest?.(USER) || el.querySelector?.('textarea, [contenteditable="true"]')) continue;
            if (pNode && (el === pNode || pNode.contains(el))) continue;
            seen.add(el);
            const b = el.getBoundingClientRect();
            if (b.width < 80 || b.height < 16) continue;
            if ((b.left <= 24 || b.right >= vw - 24) && b.width < vw * 0.35 && b.height > vh * 0.45) continue;
            if ((b.top < 56 && b.height < 64) || (b.bottom > vh - 70 && b.height < 52)) continue;
            const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
            if (t.length < minLen || preT?.has(t.slice(0, 80)) || (t.length < 60 && DISCLAIMER_RE.test(t))) continue;
            if (hasHead(t.toLowerCase()) && t.length <= Math.max(pLen * 1.25, n1.length * 2)) continue;
            const isNew = pre ? !pre.has(el) : true;
            const after = pNode ? !!(pNode.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) : false;
            if (!isNew && !after) continue;
            const cls = `${el.tagName} ${String(el.className || '')} ${el.getAttribute('data-testid') || ''}`;
            cands.push({ el, score: (isNew ? 3 : 0) + (after ? 4 : 0) + (SEM.test(cls) ? 3 : 0), len: t.length });
        }
        if (!cands.length) return false;
        cands.sort((a, b) => a.len - b.len);
        const kept = [];
        for (const c of cands) if (!kept.some(k => c.el.contains(k.el) && k.len >= c.len * 0.9)) kept.push(c);
        kept.sort((a, b) => b.score - a.score || b.len - a.len);
        if (kept[0].score < 3) return false;
        kept[0].el.setAttribute('data-ac-resp', '1');
        return true;
    }, { n1: needle, n2: plainNeedle, pLen: normPrompt.length, minLen: C.minResponseLength || 10 }).catch(() => false);
    return ok ? page.locator('[data-ac-resp="1"]').last() : null;
}

const UNIVERSAL_STOPS = ['button[aria-label*="Stop" i]', 'button[aria-label*="停止"]', 'button[aria-label*="暂停"]', '[data-testid="stop-button"]'];
async function waitForCompletion(page, C, startTime, timeoutMs) {
    const deadline = startTime + timeoutMs;
    const sels = C.responseSelectors || [], base = C.baselineCounts || {};
    const anchors = Array.isArray(C.completionAnchor) ? C.completionAnchor : (C.completionAnchor ? [C.completionAnchor] : []);
    const stops = C.stopSelectors?.length ? C.stopSelectors : UNIVERSAL_STOPS;
    const stabWin = C.stabilityWindow ?? 10_000, pollMs = C.pollInterval ?? 1000;

    // Phase 1: wait for response container (parallel selector race + delayed DOM-diff fallback)
    let matchedSel = null, responseEl = null, sawStop = false;
    const p1Start = Date.now(), heurDelay = C.heuristicDelayMs ?? 15_000;
    const p1Budget = C.enableHeuristicResponse === false ? Math.max(C.responseSelectorTimeout ?? 60_000, Math.floor(timeoutMs * 0.85)) : (C.responseSelectorTimeout ?? 45_000);
    const p1End = Math.min(deadline, p1Start + p1Budget);
    while (Date.now() < p1End && !responseEl) {
        if (C.abortCheck && await C.abortCheck()) return null;
        const hits = await Promise.all(sels.map(async (sel) => {
            try { const cnt = await page.locator(sel).count(); return cnt > (base[sel] || 0) ? { sel, cnt } : null; }
            catch (_) { return null; }
        }));
        const hit = hits.find(Boolean);
        if (hit) { matchedSel = hit.sel; responseEl = page.locator(hit.sel).nth(Math.max(0, base[hit.sel] || 0)); break; }
        if (C.enableHeuristicResponse !== false && Date.now() - p1Start >= heurDelay) {
            const rescued = await heuristicFindResponse(page, C.promptForEcho, C);
            if (rescued) { responseEl = rescued; break; }
        }
        await page.waitForTimeout(350);
    }
    if (!responseEl) return null;

    // Phase 2: stability + fast-completion (stop gone or new completion anchor) + stillWorking hold
    let lastText = '', stableSince = Date.now(), holdStart = null, lastAnchor = C.baselineAnchorCount || 0;
    while (Date.now() < deadline) {
        const curEl = matchedSel ? page.locator(matchedSel).last() : responseEl;
        const text = (await curEl.evaluate(IN_PAGE_TEXT_WITH_MATH, undefined, { timeout: 5000 }).catch(() => '')).trim();
        const sig = await page.evaluate(({ sList, aList }) => {
            const vis = (e) => !!e && (e.offsetParent !== null || (e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().height > 0));
            const stopVis = sList.some(s => { try { return [...document.querySelectorAll(s)].some(vis); } catch (_) { return false; } });
            let aCnt = 0;
            for (const s of aList) try { aCnt = Math.max(aCnt, [...document.querySelectorAll(s)].filter(vis).length); } catch (_) {}
            return { stopVis, aCnt };
        }, { sList: stops, aList: anchors }).catch(() => ({ stopVis: false, aCnt: 0 }));

        if (sig.stopVis) sawStop = true;
        if (text !== lastText) { lastText = text; stableSince = Date.now(); holdStart = null; }
        const stableMs = Date.now() - stableSince;
        const fastDone = !sig.stopVis && text.length >= (C.minResponseLength || 5) && ((sawStop && stableMs >= 2000) || (anchors.length && sig.aCnt > lastAnchor && stableMs >= 1500));
        if (fastDone || (text.length >= (C.minResponseLength || 5) && stableMs >= stabWin)) {
            const busy = sig.stopVis || (C.stillGeneratingCheck ? await C.stillGeneratingCheck(page, { text }).catch(() => false) : false);
            if (!busy) return curEl;
            if (!holdStart) holdStart = Date.now();
            if (Date.now() - holdStart >= (C.stillGeneratingMaxHoldMs ?? 120_000)) return curEl;
        }
        await page.waitForTimeout(pollMs);
    }
    return matchedSel ? page.locator(matchedSel).last() : responseEl;
}

async function extractResponse(page, responseEl, C, prompt) {
    let text = (await responseEl.evaluate(IN_PAGE_TEXT_WITH_MATH, undefined, { timeout: 5000 })).trim();
    const minLen = C.minResponseLength ?? 5;
    if (text && typeof prompt === 'string') {
        const norm = (s) => s.replace(/\s+/g, ' ').trim(), np = norm(prompt), nt = norm(text);
        if (np.length >= 20) {
            const r = nt.length / np.length;
            if (nt === np || (r >= 0.9 && r <= 1.15 && (nt.includes(np) || np.includes(nt)))) return null;
            const pp = stripMd(prompt), pt = stripMd(text), pr = pp.length ? pt.length / pp.length : 0;
            if (pp.length >= 20 && (pt === pp || (pr >= 0.85 && pr <= 1.2 && (pt.includes(pp) || pp.includes(pt) || (pp.length >= 60 && pt.includes(pp.slice(0, 60)) && pt.includes(pp.slice(-40))))))) return null;
        }
    }
    if (text && C.postResponseHook) text = await C.postResponseHook(page, text, C);
    if (text && text.length < 300 && isOnlyBusyText(text, minLen)) text = '';

    let imgs = [];
    if (C.captureImages) {
        imgs = await responseEl.evaluate((el, { scope, minPx }) => {
            const root = (scope && el.closest(scope)) || el;
            const seen = new Set(), out = [];
            for (const im of root.querySelectorAll('img')) {
                const src = im.currentSrc || im.src || '';
                const r = im.getBoundingClientRect();
                if (!src || seen.has(src) || Math.max(im.naturalWidth || 0, r.width) < minPx || Math.max(im.naturalHeight || 0, r.height) < minPx) continue;
                seen.add(src); out.push({ src, alt: (im.alt || '').trim(), w: Math.round(im.naturalWidth || r.width), h: Math.round(im.naturalHeight || r.height) });
            }
            return out;
        }, { scope: C.imageScopeSelector || null, minPx: C.imageMinPx || 120 }).catch(() => []);
    }
    const okText = text && text.length >= minLen;
    if (!okText && !imgs.length) return null;
    const imgMd = imgs.filter(im => !text.includes(im.src)).map((im, i) => `![${(im.alt || `image-${i + 1}`).replace(/[\[\]()\n\r]/g, ' ')} ${im.w}x${im.h}](${im.src})`).join('\n');
    return okText && imgMd ? `${text}\n\n${imgMd}` : (okText ? text : imgMd);
}

// ── 6. End-to-End Provider Runner ────────────────────────────────────────────
let _focusChain = Promise.resolve();
function withFocusLock(fn, maxHoldMs = 15_000) {
    const run = async () => {
        let timer;
        const cap = new Promise(r => { timer = setTimeout(() => r(classifyError(new Error('Focus lock step timed out'), STAGES.INPUT, 'focus', 'timeout')), maxHoldMs); });
        try { return await Promise.race([fn(), cap]); } finally { clearTimeout(timer); }
    };
    const next = _focusChain.then(run, run);
    _focusChain = next.catch(() => {});
    return next;
}

async function runProvider(cfg, page, prompt, timeoutMs = 180_000, opts = {}) {
    let timer;
    const hardMs = Math.max(20_000, timeoutMs + 15_000);
    const guard = new Promise(resolve => {
        timer = setTimeout(() => resolve(classifyError(new Error(`Hard timeout after ${Math.round(hardMs / 1000)}s`), STAGES.WAIT_RESPONSE, cfg.key, 'timeout')), hardMs);
    });
    try { return await Promise.race([_runProviderCore(cfg, page, prompt, timeoutMs, opts), guard]); }
    finally { clearTimeout(timer); }
}

async function _runProviderCore(cfg, page, prompt, timeoutMs = 180_000, opts = {}) {
    const C = { sendFallback: 'Enter', minResponseLength: 5, ...cfg, captureImages: !!opts.saveImages };
    const start = Date.now(), files = opts.files || [];
    const onDialog = (d) => d.accept().catch(() => {});
    if (typeof page.on === 'function') page.on('dialog', onDialog);
    try {
    return await _runProviderBody(C, page, prompt, timeoutMs, start, files);
    } finally { if (typeof page.off === 'function') page.off('dialog', onDialog); }
}

async function _runProviderBody(C, page, prompt, timeoutMs, start, files) {

    const allowedHosts = (C.tabHosts || [new URL(C.url).hostname]).map(x => x.replace(/^www\./, ''));
    const prePages = new Set();
    const PAYWALL_URL_RE = /(?:membership\/pricing|paywall_reason=|credit_(\d+)h_limit)/i;
    const checkPaywall = async () => {
        const pages = [page];
        try { for (const p of page.context().pages()) if (!prePages.has(p) && p !== page) pages.push(p); } catch (_) {}
        for (const p of pages) {
            const u = p.url?.() || '';
            const m = PAYWALL_URL_RE.exec(u);
            if (!m) continue;
            try { const h = new URL(u).hostname.replace(/^www\./, ''); if (!allowedHosts.some(a => h === a || h.endsWith('.' + a))) continue; } catch (_) { continue; }
            const hm = u.match(/credit_(\d+)h_limit/i);
            const snippet = hm ? `in ${hm[1]} hours (${u.slice(0, 140)})` : `upgrade plan paywall (${u.slice(0, 140)})`;
            recordQuotaCooldown(C.key, snippet);
            if (p !== page) await p.close().catch(() => {});
            return classifyError(new Error(`Paywall/quota redirect: ${snippet}`), STAGES.QUOTA_CHECK, C.key, 'quota');
        }
        return null;
    };
    const checkQuota = async () => {
        const pw = await checkPaywall();
        if (pw) return pw;
        if (!C.quotaPatterns?.length) return null;
        const body = await page.evaluate(() => document.body?.innerText || '').catch(() => '');
        for (const pat of C.quotaPatterns) {
            const m = pat.exec(body);
            if (m) {
                const snippet = body.slice(Math.max(0, m.index - 40), m.index + 120).replace(/\s+/g, ' ').trim();
                recordQuotaCooldown(C.key, snippet);
                return classifyError(new Error(`Quota hit: ${snippet}`), STAGES.QUOTA_CHECK, C.key, 'quota');
            }
        }
        return null;
    };

    try { await page.goto(C.url, { waitUntil: 'domcontentloaded', timeout: 30_000 }); await waitForPageReady(page, C); }
    catch (e) { return classifyError(e, STAGES.NAVIGATE, C.key); }

    if (isAuthUrl(page.url(), C)) return classifyError(new Error(`Login required (${page.url().slice(0, 100)})`), STAGES.AUTH_CHECK, C.key, 'auth');
    if (C.signedOutSelectors?.length && await page.locator(C.signedOutSelectors.join(', ')).first().isVisible().catch(() => false))
        return classifyError(new Error('Signed-out UI present'), STAGES.AUTH_CHECK, C.key, 'auth');

    const ch = await detectChallenge(page);
    if (ch.kind) return classifyError(new Error(`${ch.kind} wall — ${ch.detail}`), STAGES.CHALLENGE_CHECK, C.key, CHALLENGE_REASON[ch.kind]);

    const ov = await checkOverlays(page, C);
    if (ov.block) {
        if (ov.block === 'quota') recordQuotaCooldown(C.key, ov.detail);
        return classifyError(new Error(ov.detail), STAGES.OVERLAY_CHECK, C.key, ov.block);
    }
    const qPre = await checkQuota();
    if (qPre) return qPre;

    if (C.preInputHook) { try { await C.preInputHook(page, C); } catch (e) { return classifyError(e, STAGES.PRE_EDITOR, C.key); } }

    let editor = await findEditableElement(page, C.editorSelectors, C.validateEditor);
    if (!editor) {
        const ch2 = await detectChallenge(page);
        if (ch2.kind) return classifyError(new Error(`${ch2.kind} wall — ${ch2.detail}`), STAGES.CHALLENGE_CHECK, C.key, CHALLENGE_REASON[ch2.kind]);
        return classifyError(new Error('No editable input found'), STAGES.EDITOR_FIND, C.key, 'error');
    }

    // Focus-serialized input + send (~0.5s/tab) prevents background-tab ProseMirror/focus drops during --all fanout
    const baselineCounts = {};
    let snap = { anchorCount: 0 }, pwAfterSend = null;
    const sendStageErr = await withFocusLock(async () => {
        await page.bringToFront().catch(() => {});
        // Re-bind editor if React/ProseMirror hydration replaced an SSR fallback element
        if (!(await editor.isVisible().catch(() => false))) {
            editor = await findEditableElement(page, C.editorSelectors, C.validateEditor);
            if (!editor) return classifyError(new Error('Editor vanished after hydration'), STAGES.EDITOR_FIND, C.key, 'error');
        }
        if (files.length && !(await attachFiles(page, editor, files, C)))
            return classifyError(new Error('Failed to attach files'), STAGES.INPUT, C.key, 'error');
        try {
            await editor.click({ timeout: 2000 }).catch(() => editor.evaluate(el => el.focus(), undefined, { timeout: 2000 }).catch(() => {}));
            const cur = await editor.evaluate(readEditorText, undefined, { timeout: 2000 }).catch(() => '');
            if (cur.trim()) { await page.keyboard.press('ControlOrMeta+a'); await page.keyboard.press('Backspace'); }
            if (!(await smartInput(page, editor, prompt, C.inputOrder)))
                return classifyError(new Error('Failed to input text'), STAGES.INPUT, C.key, 'error');
            if (C.afterInputHook) await C.afterInputHook(page, editor, C);
        } catch (e) { return classifyError(e, STAGES.INPUT, C.key); }

        [snap] = await Promise.all([
            capturePreSendSnapshot(page, C),
            ...(C.responseSelectors || []).map(sel => page.locator(sel).count().then(n => { baselineCounts[sel] = n; }).catch(() => {})),
        ]);
        const preSendUrl = page.url();
        try { for (const p of page.context().pages()) prePages.add(p); } catch (_) {}
        try { await clickSend(page, editor, C.sendSelectors, C.sendFallback); }
        catch (e) { return classifyError(e, STAGES.SEND, C.key); }

        await page.waitForTimeout(800);
        pwAfterSend = await checkPaywall();
        if (pwAfterSend) return null;
        const urlChanged = page.url() !== preSendUrl;
        const stopNow = await page.evaluate((sList) => sList.some(s => { try { return [...document.querySelectorAll(s)].some(e => e.offsetParent !== null); } catch (_) { return false; } }), C.stopSelectors?.length ? C.stopSelectors : UNIVERSAL_STOPS).catch(() => false);
        const stillHas = !urlChanged && !stopNow && await editor.evaluate(readEditorText, undefined, { timeout: 2000 }).then(s => s.trim().length >= Math.min(prompt.trim().length * 0.7, 30)).catch(() => false);
        if (stillHas) {
            const rescued = await heuristicFindSendButton(page, editor);
            if (rescued) await rescued.click({ timeout: 2000 }).catch(() => rescued.evaluate(el => el.click(), undefined, { timeout: 1500 }).catch(() => {}));
            else { await editor.focus({ timeout: 1500 }).catch(() => {}); await page.keyboard.press(C.sendFallback === 'Enter' ? 'ControlOrMeta+Enter' : 'Enter'); }
        }
        return null;
    });
    if (sendStageErr) return sendStageErr;
    if (pwAfterSend) return pwAfterSend;

    let paywallErr = null;
    const respEl = await waitForCompletion(page, {
        ...C, baselineCounts, baselineAnchorCount: snap.anchorCount || 0, promptForEcho: prompt,
        abortCheck: async () => !!(paywallErr = await checkPaywall()),
    }, start, timeoutMs);
    if (paywallErr) return paywallErr;
    if (!respEl) {
        const ch3 = await detectChallenge(page);
        if (ch3.kind) return classifyError(new Error(`${ch3.kind} wall — ${ch3.detail}`), STAGES.CHALLENGE_CHECK, C.key, CHALLENGE_REASON[ch3.kind]);
        return (await checkQuota()) || classifyError(new Error('No response element appeared'), STAGES.WAIT_RESPONSE, C.key, 'timeout');
    }

    let response;
    try { response = await extractResponse(page, respEl, C, prompt); }
    catch (e) { return (await checkQuota()) || classifyError(e, STAGES.EXTRACT, C.key); }
    if (!response || response.length < 120) { const qPost = await checkQuota(); if (qPost) return qPost; }
    if (!response) return classifyError(new Error('Response too short or empty'), STAGES.EXTRACT, C.key, 'error');

    return { success: true, response, elapsed_ms: Date.now() - start };
}

module.exports = {
    log, STAGES, classifyError, makeRunId, emitReceipt,
    acquireLock, releaseLock, cleanupAllLocks, acquireBrowserSlot,
    IN_PAGE_TEXT_WITH_MATH, textLooksBusy, makeStillWorkingCheck,
    waitForPageReady, detectChallenge, checkOverlays, findEditableElement,
    smartInput, heuristicFindSendButton, clickSend, capturePreSendSnapshot,
    heuristicFindResponse, waitForCompletion, extractResponse, runProvider,
};
