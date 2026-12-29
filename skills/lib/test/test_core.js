/**
 * Core regression suite for ultra-minimal AgentChat (CDP, cooldown memory,
 * 10-provider registry, frontend resilience, DOM-diff, echo/busy guards, locks).
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { JSDOM } = require('jsdom');

const cdp = require('../cdp');
const cd = require('../cooldown');
const prov = require('../providers');
const eng = require('../engine');
const oneweb = require('../../AgentChat-OneWeb/index');
const wsa = require('../../AgentChat-WebSubAgent/index');

let passed = 0, failed = 0;
async function test(name, fn) {
    try { await fn(); console.log(`  PASS ${name}`); passed++; }
    catch (e) { console.error(`  FAIL ${name}: ${e.message}`); failed++; }
}

function makeMockPage(html, rects = {}) {
    const dom = new JSDOM(html, { url: 'https://example.test/' });
    const { window } = dom, { document } = window;
    const origGetRect = window.Element.prototype.getBoundingClientRect;
    window.Element.prototype.getBoundingClientRect = function () {
        for (const [sel, r] of Object.entries(rects)) {
            try { if (this.matches(sel)) return { left: r.left, top: r.top, right: r.left + r.width, bottom: r.top + r.height, width: r.width, height: r.height }; } catch (_) {}
        }
        return origGetRect.call(this);
    };
    Object.defineProperty(window.HTMLElement.prototype, 'offsetParent', { configurable: true, get() { const r = this.getBoundingClientRect(); return (r.width > 0 || r.height > 0) ? document.body : null; } });
    Object.defineProperty(window.HTMLElement.prototype, 'innerText', { configurable: true, get() { return this.textContent || ''; } });
    document.elementFromPoint = (x, y) => {
        const hits = [...document.querySelectorAll('*')].filter(el => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
        });
        return hits[hits.length - 1] || document.body;
    };
    const withGlobals = (fn, arg) => {
        const prev = { window: global.window, document: global.document, getComputedStyle: global.getComputedStyle, NodeFilter: global.NodeFilter, Node: global.Node };
        Object.assign(global, { window, document, getComputedStyle: window.getComputedStyle.bind(window), NodeFilter: window.NodeFilter, Node: window.Node });
        try { return fn(arg); } finally { Object.assign(global, prev); }
    };
    const makeLoc = (sel, idx = null) => {
        const resolve = () => { const all = [...document.querySelectorAll(sel)]; return idx === 'last' ? all[all.length - 1] : (idx === null ? all[0] : all[idx]); };
        const loc = {
            first: () => makeLoc(sel, 0),
            last: () => makeLoc(sel, 'last'),
            nth: (i) => makeLoc(sel, i),
            count: async () => document.querySelectorAll(sel).length,
            isVisible: async () => { const el = resolve(); if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; },
            evaluate: async (fn, arg) => withGlobals(() => fn(resolve(), arg)),
            click: async () => { resolve()?.click(); },
            locator: (sub) => makeLoc(`${sel} ${sub}`),
        };
        return loc;
    };
    return {
        window, document,
        url: () => 'https://example.test/',
        evaluate: async (fn, arg) => withGlobals(fn, arg),
        locator: (sel) => makeLoc(sel),
        waitForTimeout: async (ms) => new Promise(r => setTimeout(r, Math.min(ms, 20))),
        keyboard: { press: async () => {} },
    };
}

(async () => {
    console.log('── AgentChat Minimal Core Tests ──');

    // 1. Registry & cleaners
    await test('registry: 10 providers in priority order with updated ChatGLM/MiMo URLs', async () => {
        assert.strictEqual(prov.PROVIDER_KEYS.length, 10);
        assert.strictEqual(prov.getProvider('chatglm').url, 'https://chatglm.cn/');
        assert.strictEqual(prov.getProvider('mimo').url, 'https://mimo.mi.com/studio/#/c');
        assert.deepStrictEqual(prov.getProvider('mimo').tabHosts, ['mimo.mi.com', 'aistudio.xiaomimimo.com']);
        assert.deepStrictEqual(oneweb.selectChain({ only: ['qwen', 'qwen', 'deepseek'], exclude: ['deepseek'] }).map(p => p.key), ['qwen']);
        assert.deepStrictEqual(wsa.STEP_CHAINS.review, ['chatgpt', 'claude', 'qwen']);
    });

    await test('cleanResponse: strips UI prefixes and MiMo new/old studio badges', async () => {
        assert.strictEqual(oneweb.cleanResponse('ChatGPT: Hello', 'chatgpt'), 'Hello');
        assert.strictEqual(oneweb.cleanResponse('12:34 Answer', 'qwen'), 'Answer');
        assert.strictEqual(oneweb.cleanResponse('Hi\n![Xiaomi MiMo Studio](https://mimo.mi.com/studio/a.png)', 'mimo'), 'Hi');
        assert.strictEqual(oneweb.cleanResponse('Hi\n![Xiaomi MiMo Studio](https://aistudio.xiaomimimo.com/a.png)', 'mimo'), 'Hi');
    });

    // 2. Cooldown memory
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-cd-'));
    process.env.AGENTCHAT_COOLDOWN_FILE = path.join(tmpDir, 'cooldowns.json');

    await test('cooldown: parses EN/CN/relative/ISO times and tiered defaults', async () => {
        const now = new Date(2026, 11, 29, 23, 0, 0).getTime();
        const r1 = cd.parseResetTime('out of free messages until tomorrow at 4:20 AM', now);
        assert.strictEqual(r1.source, 'parsed');
        assert.strictEqual(new Date(r1.resetAtMs).getHours(), 4);
        assert.strictEqual(new Date(r1.resetAtMs).getMinutes(), 20);
        assert.strictEqual(cd.parseResetTime('请 30 分钟后重试', now).resetAtMs, now + 30 * 60_000);
        assert.strictEqual(cd.parseResetTime('当前暂无可用套餐，请升级', now).source, 'default_plan');
        assert.strictEqual(cd.parseResetTime('聊天的人太多了，进入优先队列', now).source, 'default_congestion');
        assert.strictEqual(cd.parseResetTime('quota reached', now).source, 'default_quota');
    });

    await test('cooldown: atomic persist, expiry prune, clear, and OneWeb 0-CDP skip', async () => {
        cd.clearCooldown('all');
        const now = Date.now();
        cd.recordQuotaCooldown('claude', 'out of free messages in 2 hours', now);
        assert.ok(cd.getActiveCooldown('claude', now));
        assert.strictEqual(cd.getActiveCooldown('claude', now + 3 * 3600_000), null);
        cd.recordQuotaCooldown('claude', 'out of free messages in 2 hours', now);
        const t0 = Date.now();
        const res = await oneweb.ask('hi', { only: ['claude'], single: true });
        assert.strictEqual(res.ok, false);
        assert.strictEqual(res.exitCode, 5);
        assert.strictEqual(res.errors.claude.stage, 'cooldown_guard');
        assert.ok(Date.now() - t0 < 500, 'should skip in <500ms without CDP');
        assert.strictEqual(cd.clearCooldown('claude'), true);
        assert.strictEqual(cd.getActiveCooldown('claude'), null);
    });

    // 3. CDP probing
    await test('cdp: probeCdp returns true on live /json/version and false on closed port', async () => {
        const srv = http.createServer((req, res) => { res.writeHead(req.url === '/json/version' ? 200 : 404); res.end('{}'); });
        await new Promise(r => srv.listen(0, '127.0.0.1', r));
        const port = srv.address().port;
        try {
            assert.strictEqual(await cdp.probeCdp(`http://127.0.0.1:${port}`, 1000), true);
            assert.strictEqual(await cdp.probeCdp('http://127.0.0.1:1', 400), false);
        } finally { srv.close(); }
    });

    // 4. Overlays & Shadow-DOM challenges
    await test('overlays: ignores sidebar & non-blocking popover, blocks centered quota modal', async () => {
        const p1 = makeMockPage(
            '<div class="left-overlay">Sidebar nav items</div><textarea id="ed"></textarea>',
            { '.left-overlay': { left: 0, top: 0, width: 260, height: 760 }, '#ed': { left: 360, top: 680, width: 500, height: 50 } }
        );
        assert.strictEqual((await eng.checkOverlays(p1, { editorSelectors: ['#ed'] })).block, null);

        const p2 = makeMockPage(
            '<div role="dialog" id="q">You have reached your usage limit</div><textarea id="ed"></textarea>',
            { '#q': { left: 400, top: 250, width: 480, height: 220 }, '#ed': { left: 360, top: 680, width: 500, height: 50 } }
        );
        assert.strictEqual((await eng.checkOverlays(p2, { editorSelectors: ['#ed'], quotaPatterns: [/usage limit/i] })).block, 'quota');
    });

    await test('challenge: detects password wall inside open Shadow DOM & slider captcha', async () => {
        const p1 = makeMockPage('<div id="host"></div>');
        const sr = p1.document.getElementById('host').attachShadow({ mode: 'open' });
        sr.innerHTML = '<input type="password" />';
        assert.strictEqual((await eng.detectChallenge(p1)).kind, 'login_wall');

        const p2 = makeMockPage('<title>滑动验证页面</title><body>请按住滑块，拖动到最右边</body>');
        assert.strictEqual((await eng.detectChallenge(p2)).kind, 'captcha');
    });

    // 5. Busy detection, Echo guard, KaTeX math & DOM-diff self-healer
    await test('extractResponse: rejects markdown-stripped echo & short busy text, preserves KaTeX', async () => {
        const prompt = '## 问题\n- 请严格对比 **Au(111)+HCl** 的周期性 FN-DMC 与 RPA+SOSEX 能垒误差来源';
        const pEcho = makeMockPage('<div id="r">问题 请严格对比 Au(111)+HCl 的周期性 FN-DMC 与 RPA+SOSEX 能垒误差来源</div>');
        assert.strictEqual(await eng.extractResponse(pEcho, pEcho.locator('#r'), { minResponseLength: 5 }, prompt), null);

        const pBusy = makeMockPage('<div id="r">正在工作 · 4 分 39 秒\n思考中...</div>');
        assert.strictEqual(await eng.extractResponse(pBusy, pBusy.locator('#r'), { minResponseLength: 5 }, prompt), null);

        const pCited = makeMockPage('<div id="r">吉布斯自由能公式：ΔG = ΔH - TΔS。\n11篇来源</div>');
        const citedOut = await eng.extractResponse(pCited, pCited.locator('#r'), { minResponseLength: 5 }, prompt);
        assert.ok(citedOut && citedOut.includes('ΔG = ΔH - TΔS'), `real answer with citation pill must not be wiped: ${citedOut}`);

        const pMath = makeMockPage('<div id="r">Barrier is <span class="katex"><annotation encoding="application/x-tex">\\Delta E = 1.48\\text{ eV}</annotation></span>.</div>');
        const out = await eng.extractResponse(pMath, pMath.locator('#r'), { minResponseLength: 5 }, prompt);
        assert.ok(out.includes('$\\Delta E = 1.48\\text{ eV}$'), `got: ${out}`);
    });

    await test('DOM-diff: rescues unknown response container while ignoring nav/footer/user bubble', async () => {
        const prompt = 'Explain the non-empirical periodic RPA+SOSEX protocol for Au(111)+HCl.';
        const page = makeMockPage(
            '<nav class="side">History items here</nav><main><div class="user-bubble" data-testid="send_message">' + prompt + '</div></main><footer>Gemini is AI</footer>',
            { '.side': { left: 0, top: 0, width: 220, height: 700 }, '.user-bubble': { left: 300, top: 100, width: 600, height: 60 }, 'footer': { left: 300, top: 750, width: 600, height: 40 } }
        );
        await eng.capturePreSendSnapshot(page, {});
        const ans = page.document.createElement('div');
        ans.className = 'brand-new-xyz-999';
        ans.textContent = 'Periodic RPA+SOSEX cancels self-correlation error in the Cl-Au transition state.';
        page.document.querySelector('main').appendChild(ans);
        // Add realistic noise elements (sidebar div, top bar, bottom disclaimer) that must be ignored
        const sidebar = page.document.createElement('div');
        sidebar.className = 'left-panel';
        sidebar.textContent = 'UltraSpeed New MiMo Chat 新对话 历史记录1 历史记录2 历史记录3';
        sidebar.getBoundingClientRect = () => ({ left: 8, top: 8, right: 328, bottom: 713, width: 320, height: 705 });
        const disc = page.document.createElement('div');
        disc.className = 'tip';
        disc.textContent = '内容由AI生成, 仅供参考和借鉴';
        disc.getBoundingClientRect = () => ({ left: 200, top: 750, right: 900, bottom: 774, width: 700, height: 24 });
        page.document.body.appendChild(sidebar);
        page.document.body.appendChild(disc);
        // Give new element visible rect
        ans.getBoundingClientRect = () => ({ left: 350, top: 200, right: 950, bottom: 280, width: 600, height: 80 });
        const el = await eng.heuristicFindResponse(page, prompt, { minResponseLength: 10 });
        assert.ok(el, 'should locate unknown response container');
        const txt = await el.evaluate(e => e.textContent);
        assert.ok(txt.includes('Periodic RPA+SOSEX'), `got wrong container: ${txt}`);
    });

    await test('clickSend: falls back to DOM el.click() when Playwright click() times out on background tab', async () => {
        let domClicked = false;
        const page = makeMockPage('<textarea id="ed"></textarea><button aria-label="傳送訊息">Go</button>', {
            '#ed': { left: 200, top: 600, width: 400, height: 40 },
            'button': { left: 620, top: 600, width: 40, height: 40 },
        });
        page.document.querySelector('button').addEventListener('click', () => { domClicked = true; });
        const origLoc = page.locator.bind(page);
        page.locator = (sel) => {
            const loc = origLoc(sel);
            const origFirst = loc.first.bind(loc);
            loc.first = () => { const f = origFirst(); f.click = async () => { throw new Error('Timeout 2000ms exceeded'); }; return f; };
            return loc;
        };
        await eng.clickSend(page, origLoc('#ed'), ['button[aria-label*="傳送"]'], 'ControlOrMeta+Enter');
        assert.strictEqual(domClicked, true, 'should fall back to DOM el.click()');
    });

    await test('spatial send rescue: skips upload & stop buttons and picks rightmost SVG composer button', async () => {
        const page = makeMockPage(
            '<div class="composer"><textarea id="ed"></textarea><button aria-label="上传附件"><svg></svg></button><button class="go"><svg></svg></button><button aria-label="停止生成"><svg></svg></button></div>',
            { '#ed': { left: 200, top: 650, width: 500, height: 50 }, 'button[aria-label="上传附件"]': { left: 210, top: 710, width: 32, height: 32 }, '.go': { left: 620, top: 710, width: 36, height: 36 }, 'button[aria-label="停止生成"]': { left: 680, top: 710, width: 36, height: 36 } }
        );
        const btn = await eng.heuristicFindSendButton(page, page.locator('#ed'));
        assert.ok(btn, 'should find send button');
        assert.strictEqual(await btn.evaluate(el => el.className), 'go');
    });

    await test('locks: acquire/contend/release and slot cap', async () => {
        const k = `test-lock-${process.pid}`;
        assert.strictEqual(eng.acquireLock(k), true);
        assert.strictEqual(eng.acquireLock(k), false);
        eng.releaseLock(k);
        assert.strictEqual(eng.acquireLock(k), true);
        eng.releaseLock(k);
    });

    fs.rmSync(tmpDir, { recursive: true, force: true });
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
})();
