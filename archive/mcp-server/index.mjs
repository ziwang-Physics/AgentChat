#!/usr/bin/env node
/**
 * AgentChat MCP Server — exposes all providers in lib/providers/chain.js as MCP tools.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { spawn } from "child_process";
import { createRequire } from "module";
import { fileURLToPath } from "url";
import path from "path";
import { z } from "zod";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_DIR = path.resolve(__dirname, "../..");
const WEBEXT_INDEX = path.join(PROJECT_DIR, "skills/AgentChat-OneWeb/index.js");
const require = createRequire(import.meta.url);
const { PROVIDER_CHAIN } = require("../lib/providers/chain.js");
const PROVIDER_KEYS = PROVIDER_CHAIN.map((p) => p.key);
const DEFAULT_TIMEOUT = 600_000;
const DEFAULT_PROV_TIMEOUT = 180_000;

function callWebext(prompt, opts = {}) {
    return new Promise((resolve, reject) => {
        const args = [
            WEBEXT_INDEX,
            `--timeout=${opts.timeout || DEFAULT_TIMEOUT}`,
            `--timeout-per-provider=${opts.provTimeout || DEFAULT_PROV_TIMEOUT}`,
            ...(opts.from ? [`--from=${opts.from}`] : []),
            ...(opts.single ? ["--single"] : []),
            ...(opts.keepTabs ? ["--keep-tabs"] : []),
        ];
        const child = spawn(process.execPath, args, { cwd: PROJECT_DIR, stdio: ["pipe", "pipe", "pipe"] });
        let stdout = "", stderr = "";
        child.stdout.on("data", (d) => { stdout += d.toString(); });
        child.stderr.on("data", (d) => { stderr += d.toString(); });
        child.stdin.on("error", () => {});
        child.on("close", (code) => {
            if (code === 0 && stdout.trim()) resolve(stdout.trim());
            else reject(new Error(`AgentChat exited ${code}: ${stderr.split("\n").filter(Boolean).slice(-3).join(" | ") || "unknown error"}`));
        });
        child.on("error", reject);
        if (prompt) { child.stdin.write(prompt); child.stdin.end(); }
    });
}

function callSmoke() {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [WEBEXT_INDEX, "--smoke"], { cwd: PROJECT_DIR, stdio: ["ignore", "pipe", "pipe"] });
        let stderr = "";
        child.stderr.on("data", (d) => { stderr += d.toString(); });
        child.on("close", (code) => {
            if (code !== 0) return resolve(`Smoke test exit ${code}: Chrome CDP may not be running.`);
            const lines = stderr.split("\n").filter((l) => /REACHABLE|UNREACHABLE|needs login/.test(l));
            resolve(lines.join("\n") || "OK — smoke test passed");
        });
        child.on("error", reject);
    });
}

const okText = (text) => ({ content: [{ type: "text", text }] });
const errText = (prefix, e) => ({ content: [{ type: "text", text: `${prefix}: ${e.message}` }], isError: true });

const server = new McpServer({ name: "agentchat", version: "2.0.0" });

server.tool(
    "gemini_think",
    "通过 Gemini（默认 Gemini 4 高思考）做深度推理，适合多步逻辑、数学与科研分析。",
    { prompt: z.string().describe("推理问题"), timeout_ms: z.number().optional().describe("超时 ms，默认 600000") },
    async ({ prompt, timeout_ms }) => {
        const t = Number(timeout_ms) || DEFAULT_TIMEOUT;
        try { return okText(await callWebext(prompt, { from: "gemini", single: true, timeout: t, provTimeout: Math.min(t, Math.floor(t / 2)) })); }
        catch (e) { return errText("Gemini 推理失败", e); }
    }
);

server.tool(
    "gemini_chat",
    "向 Gemini 发送单轮消息（复用 tab，每次开启新对话，不保留跨调用上下文；如需上下文请拼进 prompt）。",
    { prompt: z.string().describe("对话内容") },
    async ({ prompt }) => {
        try { return okText(await callWebext(prompt, { from: "gemini", single: true, keepTabs: true })); }
        catch (e) { return errText("Gemini 对话失败", e); }
    }
);

server.tool(
    "web_ask",
    `通过 ${PROVIDER_KEYS.length} 个 AI Provider 降级链提问（${PROVIDER_CHAIN.map((p) => p.name).join(" → ")}）。`,
    {
        prompt: z.string().describe("问题文本"),
        provider: z.enum(PROVIDER_KEYS).optional().describe("起始 Provider，默认 gemini"),
        timeout_ms: z.number().optional().describe("超时 ms，默认 600000"),
    },
    async ({ prompt, provider, timeout_ms }) => {
        const t = Number(timeout_ms) || DEFAULT_TIMEOUT;
        const from = PROVIDER_KEYS.includes(provider) ? provider : "gemini";
        try { return okText(await callWebext(prompt, { from, timeout: t, provTimeout: Math.min(t, Math.floor(t / 2)) })); }
        catch (e) { return errText(`${from} 调用失败`, e); }
    }
);

server.tool(
    "web_smoke",
    `检查全部 ${PROVIDER_KEYS.length} 个 AI Provider 的可达性。`,
    {},
    async () => {
        try { return okText((await callSmoke()) || "Smoke test completed."); }
        catch (e) { return errText("Smoke test 失败", e); }
    }
);

(async () => {
    await server.connect(new StdioServerTransport());
    console.error(`[agentchat-mcp] started (${PROVIDER_KEYS.length} providers: ${PROVIDER_KEYS.join(", ")})`);
})().catch((e) => { console.error("[agentchat-mcp] FATAL:", e.message); process.exit(1); });
