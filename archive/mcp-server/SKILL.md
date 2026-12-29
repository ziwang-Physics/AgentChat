---
name: mcp-server
description: AgentChat MCP Server — expose all 10 AI providers as MCP tools for MCP-compatible clients (Claude Desktop, Cursor, Continue.dev). Configuration/reference skill, not executable.
---

# AgentChat MCP Server

将 `AgentChat-OneWeb` 的全部 **10 个 Provider**（`Gemini → ChatGPT → Claude → Qwen → Kimi → MiniMax → ChatGLM → Doubao → MiMo → DeepSeek`，自动读取 `lib/providers/chain.js`）以 stdio MCP 工具暴露给任意 MCP 客户端，永不关闭用户 Chrome。

## 工具清单

| 工具 | 用途 | 参数 |
|------|------|------|
| `gemini_think` | Gemini（默认 Gemini 4 高思考）深度推理 | `prompt` (必填), `timeout_ms` (可选) |
| `gemini_chat` | Gemini 单轮对话（复用 tab，每次新会话） | `prompt` (必填) |
| `web_ask` | 10 Provider 降级链提问 | `prompt` (必填), `provider` (可选), `timeout_ms` (可选) |
| `web_smoke` | 并行探测全部 10 个 Provider 可达性 | 无 |

## 客户端配置

```json
{
  "mcpServers": {
    "agentchat": {
      "command": "node",
      "args": ["path/to/AgentChat/skills/mcp-server/index.mjs"]
    }
  }
}
```

前提：Node.js ≥18、Chrome CDP 9222 可达且至少登录一个 Provider、已安装 `@modelcontextprotocol/sdk` 与 `AgentChat-OneWeb` 依赖。
