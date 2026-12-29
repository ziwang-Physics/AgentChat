/**
 * Single-source registry of all 10 AI web providers (priority order, URLs,
 * battle-tested selectors, quota patterns, and lightweight site hooks).
 */
'use strict';

const { IN_PAGE_TEXT_WITH_MATH, makeStillWorkingCheck, log } = require('./engine');

const CN_QUOTA = [
    /已达到?.*(?:上限|限额|限制)/i, /今[日天].*(?:次数|额度).*用完/i,
    /对话次数.*用完/i, /请求过于频繁/i, /请稍后再试/i, /服务器繁忙/i,
];
const DISMISS = [/新功能|体验新版|立即体验|what'?s new|try now/i, /cookie|隐私政策|privacy/i, /下载.*app|download.*app/i];
const STOP_CN = ['button[aria-label*="停止"]', 'button[aria-label*="Stop" i]', '[data-testid="stop-button"]'];

// ── Gemini model + dual-draft helpers ────────────────────────────────────────
const GEM_MODELS = { gemini4: /Argon|Neon|^\s*4\b|\bGemini\s*4\b/i, pro: /\bPro\b/i, flash: /\bFlash\b(?!-Lite)/i };
const GEM_NAV = 'nav, aside, [role="navigation"], mat-sidenav';
const GEM_ITEM = 'gem-menu-item, [role="menuitem"], [role="menuitemradio"], [role="option"]';
const GEM_STOP = [...STOP_CN, '[class*="stop-generat"]', '[class*="pause-generat"]'];
const GEM_PREGEN = [
    /^搜索网页\s*$/im, /^\d+\s*个结果\s*$/im, /^Searching\w*\s*$/im,
    /^(?:Thought|Thinking|Analyzing|Reasoning)\s*(?:for\s*\d+s?)?\.{0,3}\s*$/im,
    /^(?:思考中|分析中|搜索中|正在搜索)\.{0,3}\s*$/im, /^Running\s+\w+\s*\.{0,3}\s*$/im,
];
let _gemPreGenStreak = 0;

async function ensureGeminiModel(page, model = 'gemini4', high = true) {
    const want = GEM_MODELS[model];
    const highRe = /高點|高点|詳盡|详尽|\bHigh\b|(?:^|[\s「（(])高(?:$|[\s」）)])/i;
    const readLbl = (b) => b.evaluate(el => `${el.getAttribute('aria-label') || ''} ${el.innerText || ''}`.trim()).catch(() => '');
    const clickItem = async (re) => {
        const items = page.locator(GEM_ITEM).filter({ hasText: re });
        for (let i = 0, n = await items.count().catch(() => 0); i < n; i++) {
            if (await items.nth(i).isVisible().catch(() => false)) { await items.nth(i).click({ timeout: 3000 }); return true; }
        }
        return false;
    };
    const findBtn = async (timeout = 12_000) => {
        const exact = page.locator('[data-test-id="bard-mode-menu-button"], [data-testid="bard-mode-menu-button"]');
        const union = page.locator('button[aria-label*="model" i], button[aria-label*="模型"], button[aria-label*="模式"]');
        const dl = Date.now() + timeout;
        while (Date.now() < dl) {
            if (await exact.first().isVisible().catch(() => false)) return exact.first();
            for (let i = 0, n = Math.min(await union.count().catch(() => 0), 10); i < n; i++) {
                const loc = union.nth(i);
                if (await loc.isVisible().catch(() => false) && !(await loc.evaluate((el, nav) => !!el.closest(nav), GEM_NAV).catch(() => false))) return loc;
            }
            const hit = await page.evaluate((nav) => {
                const re = /\b(?:Argon|Neon|Gemini\s*\d|Pro|Flash)\b/i;
                for (const b of document.querySelectorAll('button, [role="button"]')) {
                    if (b.offsetParent === null || b.closest(nav)) continue;
                    const l = `${b.getAttribute('aria-label') || ''} ${b.innerText || ''}`.trim();
                    if (l.length <= 40 && re.test(l)) { b.setAttribute('data-ac-model-btn', '1'); return true; }
                }
                return false;
            }, GEM_NAV).catch(() => false);
            if (hit) return page.locator('[data-ac-model-btn="1"]').first();
            await page.waitForTimeout(200);
        }
        return null;
    };
    try {
        const btn = await findBtn();
        if (!btn) return false;
        const before = await readLbl(btn);
        if (!(want.test(before) && (!high || highRe.test(before)))) {
            await page.keyboard.press('Escape').catch(() => {});
            await btn.click({ timeout: 5000 });
            await page.locator(GEM_ITEM).filter({ hasText: /Argon|Neon|Pro|Flash|Thinking|思考/i }).first().waitFor({ state: 'visible', timeout: 4000 });
            if (!(await clickItem(want))) return false;
            await page.waitForTimeout(400);
            if (high && !highRe.test(await readLbl(btn))) {
                await btn.click({ timeout: 5000 });
                if (await clickItem(/思考程度|思考等级|思考レベル|Thinking/i)) { await page.waitForTimeout(300); await clickItem(highRe); }
                await page.waitForTimeout(300);
            }
            await page.keyboard.press('Escape').catch(() => {});
        }
        const label = await readLbl(btn);
        if (want.test(label)) { log('gemini', `model active — ${label}`); return true; }
    } catch (e) { log('gemini', `model switch warn: ${e.message}`); await page.keyboard.press('Escape').catch(() => {}); }
    return false;
}

// ── Kimi pre-input helper (dismiss mask, new chat, fast mode, deep-think off) ─
const KIMI_FAST_RE = /(?:^|\s)快速(?:\s|$)|快速模式|极速模式|快速对话|Fast\s*(?:mode|response|reply|answer)?/i;
const KIMI_SLOW_RE = /深入思考|深度推理|Deep\s*(?:think|reason)|长思考|Pro\s*(?:mode)?|k2/i;
const KIMI_DT_RE = /深度思考|深入思考|长思考|深度推理|Deep\s*Think(?:ing)?|Long\s*Think/i;

async function kimiPreInput(page) {
    await page.evaluate(() => { const m = document.querySelector('.mask'); if (m && m.offsetParent !== null) { m.click(); m.style.display = 'none'; } }).catch(() => {});
    const newChat = await page.evaluate(() => {
        const btn = document.querySelector('.new-chat-btn') || [...document.querySelectorAll('a, button, div[class*="new-chat"], div[class*="sidebar-new"]')].find(el => (el.textContent || '').includes('新建会话'));
        if (btn) { btn.click(); return true; }
        return false;
    }).catch(() => false);
    if (newChat) await page.waitForTimeout(700);
    // Fast mode
    const hasText = (re) => page.evaluate(({ s, f }) => {
        const r = new RegExp(s, f), w = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
        for (let n; (n = w.nextNode());) { const t = (n.textContent || '').trim(); if (n.parentElement?.offsetParent !== null && t.length > 1 && t.length < 30 && r.test(t)) return true; }
        return false;
    }, { s: re.source, f: re.flags }).catch(() => false);
    if (!(await hasText(KIMI_FAST_RE))) {
        for (const sel of ['[data-testid="model-select-trigger"]', '.current-model', '[class*="model-select" i]', '[class*="mode-switch" i]']) {
            const loc = page.locator(sel).first();
            if (!(await loc.isVisible().catch(() => false))) continue;
            const txt = await loc.evaluate(el => (el.textContent || '').trim().slice(0, 40)).catch(() => '');
            if (!txt || /发送|上传|附件|麦克风|语音/.test(txt)) continue;
            if (await loc.click({ timeout: 2000 }).then(() => true).catch(() => false)) {
                await page.waitForTimeout(350);
                await page.evaluate(({ fs, ff, ss, sf }) => {
                    const fr = new RegExp(fs, ff), sr = new RegExp(ss, sf);
                    for (const el of document.querySelectorAll('[role="menuitemradio"], [role="menuitem"], [role="option"], [class*="dropdown"] [class*="item"], [class*="menu"] [class*="item"], li[class*="item"]')) {
                        const t = (el.textContent || '').trim();
                        if (el.offsetParent !== null && t && t.length <= 60 && fr.test(t) && !sr.test(t)) { el.click(); return true; }
                    }
                    return false;
                }, { fs: KIMI_FAST_RE.source, ff: KIMI_FAST_RE.flags, ss: KIMI_SLOW_RE.source, sf: KIMI_SLOW_RE.flags }).catch(() => {});
                await page.waitForTimeout(300);
                await page.keyboard.press('Escape').catch(() => {});
                break;
            }
        }
    }
    // Deep-think off unless opted out
    if (process.env.AGENTCHAT_KIMI_KEEP_DEEPTHINK !== '1') {
        const off = await page.evaluate(({ s, f }) => {
            const re = new RegExp(s, f), act = /(?:^|[\s_-])(?:active|checked|selected|enabled|on)(?:$|[\s_-])/i;
            const isOn = (el) => el?.getAttribute && (act.test(String(el.className || '')) || el.getAttribute('aria-pressed') === 'true' || el.getAttribute('aria-checked') === 'true' || el.dataset?.state === 'checked' || el.dataset?.state === 'on' || el.dataset?.active === 'true');
            for (const el of document.querySelectorAll('button, [role="switch"], [role="button"], [class*="switch"], [class*="toggle"], [class*="chip"]')) {
                const t = `${el.textContent || ''} ${el.getAttribute('aria-label') || ''}`.trim();
                if (el.offsetParent === null || !t || t.length > 40 || !re.test(t)) continue;
                for (let d = 0, p = el; d < 4 && p; d++, p = p.parentElement) if (isOn(p)) { el.click(); return true; }
            }
            return false;
        }, { s: KIMI_DT_RE.source, f: KIMI_DT_RE.flags }).catch(() => false);
        if (off) { await page.waitForTimeout(300); log('kimi', '深度思考已关闭'); }
    }
}

// ── Provider Definitions (priority order) ────────────────────────────────────
const GEM_RESP = ['.model-response-text, message-content', '.markdown.markdown-main-panel', '[class*="model-response"]'];
const QWEN_RESP = ['.qk-markdown', '[class*="answer-common-card"]', '[class*="message-select-wrapper-answer"]', '[class*="chat-answers-card-wrap"]', '[class*="message-select-content-inner"]', '[class*="message-select-content"]', '.chat-round.last-message-item'];
const KIMI_RESP = ['[class*="chat-content-item-assistant"]', '[class*="segment-content"]', '[class*="chat-content-list"] [class*="assistant"]', '[class*="assistant"]', '[class*="markdown"]'];
const MINIMAX_RESP = ['[class*="message-content"]', '[class*="matrix-markdown"]', '.markdown-body', '[class*="answer"]', '[class*="response"]'];
const GLM_RESP = ['.part-bubble .markdown-body', '.assistant-message-item .markdown-body', '.markdown-body', '[class*="message-content"]', '[class*="response-content"]'];
const DOUBAO_RESP = ['[data-testid="receive_message"] [data-testid="message_text_content"]', '[data-testid="receive_message"]', '[class*="markdown"]'];
const MIMO_RESP = ['.markdown-blocks', '.markdown-prose', '.Markdown_markdown__', '[class*="markdown"]'];
const DS_RESP = ['.ds-markdown', '.ds-assistant-message-main-content', '[class*="ds-markdown"]', '[class*="markdown"]'];

const PROVIDER_CHAIN = [
    {
        key: 'gemini', name: 'Gemini', url: 'https://gemini.google.com/u/0/app',
        authDomains: ['accounts.google.com'],
        recoveryHint: 'bash ~/connect-gemini.sh  # 重连恢复 Gemini 登录态',
        signedOutSelectors: ['a[href*="accounts.google.com/ServiceLogin"]', 'a[href*="accounts.google.com/signin"]', 'a[href*="accounts.google.com/AccountChooser"]'],
        quotaPatterns: [/reached your (?:daily )?limit/i, /limit\s+(?:resets|refreshes)/i, /you'?ve\s+hit\s+your\s+.*limit/i, /已达到.*(?:上限|限额|限制)/i, /已達到.*(?:上限|限額|限制)/i],
        preInputHook: async (page) => {
            _gemPreGenStreak = 0;
            const first = String(process.env.AGENTCHAT_GEMINI_MODEL || 'gemini4').trim().toLowerCase();
            for (const m of [...new Set([first, 'gemini4', 'pro', 'flash'])]) if (await ensureGeminiModel(page, m, m !== 'flash')) return;
        },
        editorSelectors: ['.ql-editor', '[contenteditable="true"][role="textbox"]', 'rich-textarea', '[contenteditable="true"]'],
        inputOrder: ['execCommand', 'paste'],
        afterInputHook: async (_p, ed) => ed.evaluate(n => n.dispatchEvent(new Event('input', { bubbles: true, composed: true }))).catch(() => {}),
        sendSelectors: ['button[aria-label*="傳送"]', 'button[aria-label*="发送"]', 'button[aria-label*="Send" i]'],
        sendFallback: 'ControlOrMeta+Enter',
        stopSelectors: GEM_STOP,
        completionAnchor: ['message-actions button', 'button[aria-label*="复制"]', 'button[aria-label*="複製"]', 'button[aria-label*="Copy" i]', 'button[aria-label*="Good response" i]'],
        responseSelectors: GEM_RESP, enableHeuristicResponse: false, responseSelectorTimeout: 60_000,
        stabilityWindow: 10_000, minResponseLength: 10, stillGeneratingMaxHoldMs: 300_000, imageSettleMs: 5_000, imageMinPx: 200,
        stillGeneratingCheck: async (page, info) => {
            if (await page.locator(GEM_STOP.join(', ')).first().isVisible().catch(() => false)) return true;
            const t = (typeof info?.text === 'string' ? info.text : await page.locator(GEM_RESP[0]).last().evaluate(IN_PAGE_TEXT_WITH_MATH).catch(() => '')).trim();
            if (!t || (t.length <= 300 && (GEM_PREGEN.some(p => p.test(t)) || (t.length < 150 && !/[。！？\.!\?;；，\n]/.test(t))))) return ++_gemPreGenStreak <= 8;
            _gemPreGenStreak = 0;
            return false;
        },
        openFileChooser: async (page) => {
            await page.locator('button[aria-label*="上傳"], button[aria-label*="上传"], button[aria-label*="Upload" i], button[aria-label*="Add files" i]').first().click({ timeout: 5000 });
            await page.locator('[role="menuitem"], button, gem-menu-item').filter({ hasText: /上傳檔案|上传文件|Upload files?/i }).first().click({ timeout: 5000 });
        },
        postResponseHook: async (page, text) => {
            try {
                const panels = page.locator('.dual-response-panel, dual-response-panel');
                if (await panels.count() > 0) {
                    const drafts = panels.last().locator('message-content');
                    const tail = await drafts.last().evaluate(IN_PAGE_TEXT_WITH_MATH).then(s => s.trim()).catch(() => null);
                    if (tail && tail === text.trim()) { const a = await drafts.first().evaluate(IN_PAGE_TEXT_WITH_MATH).then(s => s.trim()).catch(() => ''); if (a) text = a; }
                }
            } catch (_) {}
            const t = text.trim();
            if (t.length < 600 && /(?:I\s+can'?t\s+help|I'?m\s+(?:sorry.{0,40})?unable\s+to|against\s+(?:my\s+|our\s+)?polic|I\s+cannot\s+fulfill|我(?:无法|不能)(?:帮助|协助|提供))/i.test(t.slice(0, 200)))
                throw Object.assign(new Error('Gemini safety filter rejected prompt'), { code: 'ERR_SAFETY_REJECTED' });
            if (t.length < 10 || (t.length < 120 && /^Gemini\s*(?:是|is)\s*(?:an\s*)?AI/i.test(t)) || (/^(?:Thought|Thinking|思考中|分析中)\s*for\s*\d+s?\s*$/im.test(t) && t.length < 60)) return '';
            return t;
        },
    },
    {
        key: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/',
        authDomains: ['auth.openai.com', 'chat.openai.com/auth'], navPostDelay: 4000,
        quotaPatterns: [/reached.*(?:limit|quota|cap)/i, /upgrade\s*(?:to|your)\s*plus/i, /free\s*(?:plan|tier)\s*limit/i, /usage\s*(?:limit|cap|exceeded)/i, /you'?ve\s*(?:reached|hit).*(?:limit|cap)/i, /请.*升级/i, /额度.*(?:用|已).*尽/i],
        dismissPatterns: [...DISMISS, /welcome\s*back/i],
        editorSelectors: ['[contenteditable="true"][role="textbox"]', 'div.ProseMirror[contenteditable="true"]', '#prompt-textarea', 'div[contenteditable="true"]:not(.ProseMirror-hide)', 'textarea:not(.wcDTda_fallbackTextarea)'],
        validateEditor: async (loc) => loc.evaluate(el => !(el.tagName === 'TEXTAREA' && el.classList.contains('wcDTda_fallbackTextarea')) && el.getAttribute('contenteditable') !== 'false' && !el.hasAttribute('readonly') && !el.hasAttribute('disabled'), undefined, { timeout: 2000 }),
        inputOrder: ['paste', 'execCommand', 'insertText'],
        afterInputHook: async (page, ed) => {
            const btn = page.locator('button[data-testid="send-button"]').first();
            const on = (await btn.isVisible().catch(() => false))
                && await btn.evaluate(el => !el.hasAttribute('disabled') && el.getAttribute('aria-disabled') !== 'true', undefined, { timeout: 1000 }).catch(() => false);
            if (!on) { await ed.evaluate(n => n.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: ' ' })), undefined, { timeout: 1500 }).catch(() => {}); await page.waitForTimeout(200); }
        },
        sendSelectors: ['button[data-testid="send-button"]', 'button[aria-label="发送提示"]', 'button[aria-label="Send prompt"]', 'button[aria-label="Send"]'],
        stopSelectors: ['button[data-testid="stop-button"]', 'button[aria-label*="Stop" i]', 'button[aria-label*="停止"]'],
        completionAnchor: ['button[data-testid="copy-turn-action-button"]', 'button[aria-label*="Copy" i]', 'button[aria-label*="复制"]'],
        responseSelectors: ['[data-dil-response]', '[data-content-search-unit-key$=":assistant"]', '[data-chatgpt-search-unit-key$=":assistant"]', '.markdown', '[data-message-author-role="assistant"]', '.agent-turn'],
        imageScopeSelector: '[data-dil-response], [data-message-author-role="assistant"]',
    },
    {
        key: 'claude', name: 'Claude', url: 'https://claude.ai/',
        authDomains: ['claude.ai/login', 'auth.anthropic.com'],
        quotaPatterns: [/rate\s*limit\s*(?:exceeded|reached)/i, /out\s*of\s*(?:free\s*)?messages/i, /messages?\s*remaining[:\s]*0/i, /usage\s*limit/i, /please\s*wait\s*(?:\d+|a few|until|before\s+sending)/i],
        dismissPatterns: [...DISMISS, /announcement/i],
        editorSelectors: ['.ProseMirror', 'div[role="textbox"]', '[contenteditable="true"]'],
        sendSelectors: ['button[aria-label="Send message"]', 'button[aria-label="Send Message"]', 'button[aria-label="Send"]'],
        stopSelectors: ['button[aria-label*="Stop" i]', '[data-testid="stop-button"]'],
        completionAnchor: ['[data-testid="assistant-message"] button[data-testid="action-bar-copy"]', '[data-testid="assistant-message"] button[aria-label*="Copy" i]'],
        responseSelectors: ['[data-testid="assistant-message"] .standard-markdown', '[data-testid="assistant-message"] .prose', '[class*="font-claude-message"]', '[class*="msg-assistant"]'],
        stillGeneratingCheck: async (page) => page.evaluate(() => !!document.querySelector('[data-is-streaming="true"]')).catch(() => false),
        stillGeneratingMaxHoldMs: 180_000,
        postResponseHook: async (_p, text) => {
            let c = text.replace(/^(Thinking|Analyzing|Reasoning|思考中|分析中)\.{0,3}\s*/gim, '').trim();
            const si = c.search(/\n\d+\s+results?\s*\n/i);
            if (si > -1) { const a = c.slice(si).search(/\n\s*\n\S/); if (a > -1 && c.slice(si + a + 1).trim().length > 20) c = c.slice(si + a + 1).trim(); }
            return /^(?:Thinking|Analyzing|Reasoning|思考中|分析中)\.{0,3}\s*$/i.test(c.replace(/\s+/g, ' ')) ? '' : c;
        },
    },
    {
        key: 'qwen', name: 'Qwen', url: 'https://www.qianwen.com/?source=tongyigw',
        authDomains: ['qianwen.com/login', 'login.aliyun.com', 'signin.aliyun.com'], navPostDelay: 3000,
        quotaPatterns: [...CN_QUOTA], dismissPatterns: [...DISMISS, /提示/i],
        editorSelectors: ['[contenteditable="true"][role="textbox"]', '[contenteditable="true"]', 'textarea', '[role="textbox"]'],
        inputOrder: ['insertText', 'execCommand', 'paste'],
        afterInputHook: async (page, ed) => { await ed.evaluate(n => n.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: ' ' }))).catch(() => {}); await page.waitForTimeout(200); },
        sendSelectors: [], stopWaitMode: 'detached', stopSelectors: ['[class*="stop"]', '[class*="pause-generat"]', 'button[aria-label*="停止"]'],
        responseSelectors: QWEN_RESP, responseSelectorTimeout: 60_000, stabilityWindow: 8_000,
        stillGeneratingCheck: makeStillWorkingCheck({ responseSelectors: QWEN_RESP }), stillGeneratingMaxHoldMs: 120_000,
        postResponseHook: async (_p, text) => text.replace(/^Qwen[\d.]+-(?:Max|Plus|Turbo|Flash)\s*\n?\s*/i, '').trim(),
    },
    {
        key: 'kimi', name: 'Kimi', url: 'https://www.kimi.com/', tabHosts: ['kimi.moonshot.cn', 'kimi.com'],
        authDomains: ['kimi.moonshot.cn/login', 'kimi.com/login', 'moonshot.cn/login'], navPostDelay: 4000,
        quotaPatterns: [/高峰.*算力.*不足/i, /Kimi.*(?:累了|休息)/i, /聊(?:天)?的人太多了|进入优先队列/i, /(?:额度|次数|用完|用尽|不够|上限).{0,30}前往升级/i, /额度.*(?:已|用).*(?:完|尽|满)/i],
        dismissPatterns: [...DISMISS, /版本.*更新/i],
        preInputHook: kimiPreInput,
        editorSelectors: ['.chat-input-editor', '[contenteditable="true"][role="textbox"]', '[contenteditable="true"]', '[role="textbox"]'],
        inputOrder: ['execCommand', 'insertText', 'paste'],
        sendSelectors: ['.send-button-container', 'button[aria-label*="发送"]', '[class*="send-btn"]', '[class*="send-button"]'],
        responseSelectors: KIMI_RESP, responseSelectorTimeout: 60_000, stabilityWindow: 8_000, pollInterval: 3_000, minResponseLength: 10,
        stillGeneratingCheck: makeStillWorkingCheck({ responseSelectors: KIMI_RESP }), stillGeneratingMaxHoldMs: 90_000,
        postResponseHook: async (_p, text) => (text.length < 80 && /^(我来|让我|我将|我会|下面|以下|首先)/.test(text)) ? '' : text,
    },
    {
        key: 'minimax', name: 'MiniMax', url: 'https://agent.minimaxi.com/', tabHosts: ['agent.minimaxi.com', 'agent.minimax.cn'],
        authDomains: ['agent.minimaxi.com/login', 'agent.minimax.cn/login', 'minimax.com/login'], navPostDelay: 4000,
        quotaPatterns: [...CN_QUOTA, /当前暂无可用套餐|购买积分或升级订阅|已达到用量上限/i], dismissPatterns: [...DISMISS],
        editorSelectors: ['[data-testid="message-textarea"]', '.chat-input-editor', '[class*="ProseMirror"]', '[class*="tiptap"]', 'textarea', '[contenteditable="true"]', '[role="textbox"]'],
        inputOrder: ['paste', 'execCommand', 'insertText'],
        sendSelectors: ['[aria-label="发送消息"]', '[class*="send"]', '[class*="submit"]'],
        responseSelectors: MINIMAX_RESP, stillGeneratingCheck: makeStillWorkingCheck({ responseSelectors: MINIMAX_RESP }), stillGeneratingMaxHoldMs: 150_000,
    },
    {
        key: 'chatglm', name: 'ChatGLM', url: 'https://chatglm.cn/',
        authDomains: ['chatglm.cn/login', 'chatglm.cn/sign', 'account.chatglm.cn'], navPostDelay: 4000,
        quotaPatterns: [...CN_QUOTA, /(?:次数|额度|用).*(?:完|用尽|上限|满)/i, /升级.*会员/i], dismissPatterns: [...DISMISS],
        editorSelectors: ['[contenteditable="true"][role="textbox"]', '[contenteditable="true"]', 'textarea', '[role="textbox"]'],
        sendSelectors: ['button[aria-label*="发送"]', '[class*="send-btn"]', '[class*="send-button"]', '[class*="send"]'],
        stopSelectors: STOP_CN, responseSelectors: GLM_RESP,
        stillGeneratingCheck: makeStillWorkingCheck({ responseSelectors: GLM_RESP }), stillGeneratingMaxHoldMs: 120_000,
        postResponseHook: async (_p, text) => text.replace(/^(?:思考结束\s*)+/, '').trim(),
    },
    {
        key: 'doubao', name: 'Doubao', url: 'https://www.doubao.com/chat/',
        authDomains: ['doubao.com/login', 'www.doubao.com/login', 'passport.doubao.com'], navPostDelay: 4000,
        signedOutSelectors: ['[data-testid="to_login_button"]'],
        quotaPatterns: [...CN_QUOTA, /(?:额度|次数).*(?:已|用).*(?:完|尽)/i, /升级.*会员/i, /免费.*额度.*(?:已|用).*(?:完|尽)/i], dismissPatterns: [...DISMISS],
        editorSelectors: ['[contenteditable="true"][class*="ProseMirror"]', '[contenteditable="true"]', 'textarea[placeholder*="输入"]', 'textarea[placeholder*="消息"]', 'textarea', '[role="textbox"]'],
        inputOrder: ['paste', 'execCommand', 'insertText'],
        sendSelectors: ['button[aria-label*="发送"]', '[data-testid="chat_input_send_button"]', '[class*="send-btn"]', '[class*="send"]'],
        stopSelectors: STOP_CN, responseSelectors: DOUBAO_RESP,
        stillGeneratingCheck: makeStillWorkingCheck({ responseSelectors: DOUBAO_RESP }), stillGeneratingMaxHoldMs: 120_000,
    },
    {
        key: 'mimo', name: 'MiMo', url: 'https://mimo.mi.com/studio/#/c', tabHosts: ['mimo.mi.com', 'aistudio.xiaomimimo.com'],
        authDomains: ['mimo.mi.com/login', 'account.xiaomi.com', 'aistudio.xiaomimimo.com/login', 'auth0.com'], navPostDelay: 4000,
        quotaPatterns: [...CN_QUOTA, /(?:额度|次数|用完|用尽|已达|上限).{0,30}免费版.*升级/i], dismissPatterns: [...DISMISS],
        skipOverlayPatterns: [/本网站为面向开发者的模型能力演示平台/i],
        preInputHook: async (page) => {
            if (await page.locator('textarea, [contenteditable="true"]').first().isVisible().catch(() => false)) return;
            const clicked = await page.evaluate(() => {
                const chat = [...document.querySelectorAll('[class*="group/header"]')].find(h => /MiMo\s*Chat/i.test(h.innerText || ''));
                const btn = chat?.querySelector('button[aria-label="新对话"], button') || chat || document.querySelector('button[aria-label="新对话"]');
                if (btn) { btn.click(); return true; }
                return false;
            }).catch(() => false);
            if (clicked) await page.locator('textarea, [contenteditable="true"]').first().waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});
        },
        editorSelectors: ['textarea[placeholder*="有问题"]', 'textarea[placeholder*="Shift + Enter"]', 'textarea', '[contenteditable="true"]', '[role="textbox"]'],
        sendSelectors: ['button[aria-label*="发送"]', 'button[aria-label*="Send" i]', 'button[type="submit"]'],
        responseSelectors: MIMO_RESP, stabilityWindow: 15_000,
        stillGeneratingCheck: makeStillWorkingCheck({ responseSelectors: MIMO_RESP }), stillGeneratingMaxHoldMs: 120_000,
    },
    {
        key: 'deepseek', name: 'DeepSeek', url: 'https://chat.deepseek.com/',
        authDomains: ['chat.deepseek.com/login', 'deepseek.com/login'], navPostDelay: 3000,
        quotaPatterns: [...CN_QUOTA, /rate\s*limit/i], dismissPatterns: [...DISMISS],
        editorSelectors: ['textarea[placeholder*="DeepSeek" i]', 'textarea[placeholder*="Message" i]', '#chat-input', 'textarea', '[contenteditable="true"]'],
        sendSelectors: ['.ds-button--primary.ds-button--filled.ds-button--circle', 'button[aria-label*="发送"]', 'button[aria-label*="Send" i]'],
        responseSelectors: DS_RESP, responseSelectorTimeout: 60_000, stabilityWindow: 12_000,
        stillGeneratingCheck: makeStillWorkingCheck({ responseSelectors: DS_RESP }), stillGeneratingMaxHoldMs: 150_000,
    },
];

const PROVIDERS = Object.fromEntries(PROVIDER_CHAIN.map(p => [p.key, p]));
const PROVIDER_KEYS = PROVIDER_CHAIN.map(p => p.key);
const getProvider = (k) => PROVIDERS[String(k || '').toLowerCase()] || null;

module.exports = { PROVIDER_CHAIN, PROVIDERS, PROVIDER_KEYS, getProvider, ensureGeminiModel };
