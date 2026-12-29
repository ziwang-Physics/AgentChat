/**
 * Quota cooldown memory — parses AI web reset times, persists active cooldowns
 * atomically, skips cooled-down providers in ~15 ms, and auto-releases on expiry.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_FILE = path.resolve(__dirname, '..', 'AgentChat-OneWeb', 'data', 'quota-cooldowns.json');
const MIN_MS = 60_000, MAX_MS = 7 * 86_400_000;
const PLAN_RE = /当前暂无可用套餐|购买积分或升级订阅|no\s*active\s*plan|upgrade\s*(?:to|your)\s*(?:plus|pro|plan)|升级.*(?:套餐|会员)/i;
const CONGESTION_RE = /聊(?:天)?的人太多|优先队列|too\s*many\s*requests|try\s*again\s*later|高峰.*算力|请稍后/i;

const getStorePath = () => process.env.AGENTCHAT_COOLDOWN_FILE || DEFAULT_FILE;
const normKey = (k) => String(k || '').trim().toLowerCase();
const clamp = (ts, now) => Math.min(now + MAX_MS, Math.max(now + MIN_MS, ts));

function to24h(h, mer) {
    if (!Number.isInteger(h) || h < 0 || h > 23) return null;
    if (!mer) return h;
    const m = String(mer).toLowerCase();
    if (/^(?:am|凌晨|早上|上午)$/.test(m)) return h === 12 ? 0 : h;
    if (m === '中午') return h < 11 ? h + 12 : h;
    if (/^(?:pm|下午|晚上|傍晚|晚间)$/.test(m)) return h < 12 ? h + 12 : h;
    return h;
}

function buildLocalTs(nowMs, { year, month, day, dayOffset = 0, hour, minute = 0 }) {
    if (hour === null || hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
    const d = new Date(nowMs);
    if (year || month) {
        const t = new Date(year || d.getFullYear(), month - 1, day, hour, minute, 0, 0);
        if (isNaN(t.getTime())) return null;
        if (!year && t.getTime() <= nowMs) t.setFullYear(t.getFullYear() + 1);
        return t.getTime() > nowMs ? t.getTime() : null;
    }
    const t = new Date(d.getFullYear(), d.getMonth(), d.getDate() + dayOffset, hour, minute, 0, 0);
    if (!dayOffset && t.getTime() <= nowMs) t.setDate(t.getDate() + 1);
    return t.getTime();
}

function parseResetTime(text, nowMs = Date.now()) {
    const s = String(text || '');
    const accept = (ts) => (ts && ts > nowMs ? { resetAtMs: clamp(ts, nowMs), source: 'parsed' } : null);
    let m, r;
    if ((m = s.match(/(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})[T\s]+(\d{1,2}):(\d{2})/)))
        if ((r = accept(buildLocalTs(nowMs, { year: +m[1], month: +m[2], day: +m[3], hour: +m[4], minute: +m[5] })))) return r;
    if ((m = s.match(/(?:(20\d{2})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]\s*(凌晨|早上|上午|中午|下午|晚上|傍晚|晚间)?\s*(\d{1,2})(?::(\d{2})|点(?:(\d{1,2})分?)?)/)))
        if ((r = accept(buildLocalTs(nowMs, { year: m[1] ? +m[1] : 0, month: +m[2], day: +m[3], hour: to24h(+m[5], m[4]), minute: +(m[6] || m[7] || 0) })))) return r;
    if ((m = s.match(/(?:in|after|wait)\s+(?:(\d+)\s*(?:hours?|hrs?|h)(?:\s*(?:and\s*)?(\d+)\s*(?:minutes?|mins?|m))?|(\d+)\s*(?:minutes?|mins?|m))\b/i))) {
        const ms = ((+(m[1] || 0)) * 60 + (+(m[2] || m[3] || 0))) * 60_000;
        if (ms > 0 && (r = accept(nowMs + ms))) return r;
    }
    if ((m = s.match(/(?:(\d+)\s*(?:个?小时|时)(?:\s*(\d+)\s*分钟?)?|(\d+)\s*分钟?)\s*(?:之?后|再试|重试|恢复|重置)/))) {
        const ms = ((+(m[1] || 0)) * 60 + (+(m[2] || m[3] || 0))) * 60_000;
        if (ms > 0 && (r = accept(nowMs + ms))) return r;
    }
    if ((m = s.match(/(?:(tomorrow)\s+(?:at\s+)?|(?:until|resets?(?:\s+at)?|after|at)\s+(?:(tomorrow)\s+(?:at\s+)?)?)(\d{1,2})(?::(\d{2})\s*(am|pm)?|\s*(am|pm))\b/i)))
        if ((r = accept(buildLocalTs(nowMs, { dayOffset: (m[1] || m[2]) ? 1 : 0, hour: to24h(+m[3], m[5] || m[6]), minute: +(m[4] || 0) })))) return r;
    if ((m = s.match(/(?:(明天|明日|次日|今天|今日)\s*|(将于|于|到|至|在)\s*(?:(明天|明日|次日|今天|今日)\s*)?)?(凌晨|早上|上午|中午|下午|晚上|傍晚|晚间)?\s*(\d{1,2})(?::(\d{2})|点(?:(\d{1,2})分?)?)\s*(?:(?:之?后|起)?(重置|恢复|重试|再试|可用|刷新))?/))) {
        const dayWord = m[1] || m[3] || '';
        if (dayWord || m[2] || m[4] || m[8])
            if ((r = accept(buildLocalTs(nowMs, { dayOffset: /^(?:明天|明日|次日)$/.test(dayWord) ? 1 : 0, hour: to24h(+m[5], m[4]), minute: +(m[6] || m[7] || 0) })))) return r;
    }
    if (PLAN_RE.test(s)) return { resetAtMs: nowMs + 6 * 3600_000, source: 'default_plan' };
    if (CONGESTION_RE.test(s)) return { resetAtMs: nowMs + 15 * 60_000, source: 'default_congestion' };
    return { resetAtMs: nowMs + 2 * 3600_000, source: 'default_quota' };
}

function readRaw() {
    try { const d = JSON.parse(fs.readFileSync(getStorePath(), 'utf8')); return d && typeof d === 'object' && !Array.isArray(d) ? d : {}; }
    catch (_) { return {}; }
}

function writeAtomic(data) {
    const file = getStorePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
    try { fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8'); fs.renameSync(tmp, file); }
    catch (e) { try { fs.unlinkSync(tmp); } catch (_) {} throw e; }
}

function pruneStore(nowMs) {
    const data = readRaw();
    let changed = false;
    for (const [k, v] of Object.entries(data)) if (!v || !Number.isFinite(v.resetAtMs) || v.resetAtMs <= nowMs) { delete data[k]; changed = true; }
    if (changed) try { writeAtomic(data); } catch (_) {}
    return data;
}

function getActiveCooldown(providerKey, nowMs = Date.now()) {
    if (process.env.AGENTCHAT_IGNORE_COOLDOWN === '1') return null;
    const key = normKey(providerKey);
    return key ? (pruneStore(nowMs)[key] || null) : null;
}

function recordQuotaCooldown(providerKey, snippet = '', nowMs = Date.now()) {
    const key = normKey(providerKey);
    if (!key) return null;
    const { resetAtMs, source } = parseResetTime(snippet, nowMs);
    const data = pruneStore(nowMs);
    if (data[key] && data[key].resetAtMs >= resetAtMs) return data[key];
    const entry = {
        provider: key, resetAt: new Date(resetAtMs).toISOString(), resetAtMs, source,
        snippet: String(snippet || '').replace(/\s+/g, ' ').trim().slice(0, 200), recordedAt: new Date(nowMs).toISOString(),
    };
    data[key] = entry;
    try { writeAtomic(data); } catch (_) {}
    return entry;
}

function clearCooldown(providerKey) {
    const key = normKey(providerKey);
    if (!key) return false;
    if (key === 'all') { try { writeAtomic({}); } catch (_) {} return true; }
    const data = readRaw();
    if (!(key in data)) return false;
    delete data[key];
    try { writeAtomic(data); } catch (_) {}
    return true;
}

const listActiveCooldowns = (nowMs = Date.now()) => Object.values(pruneStore(nowMs)).sort((a, b) => a.resetAtMs - b.resetAtMs);

module.exports = { parseResetTime, getActiveCooldown, recordQuotaCooldown, clearCooldown, listActiveCooldowns, getStorePath };
