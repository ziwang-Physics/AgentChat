---
name: AgentChat-WebSubAgent
description: >-
  Sequential 6-step AI pipeline (plan -> --search -> optional --reason -> synthesize -> --review -> fix)
  running in-process over AgentChat-OneWeb. MANDATORY EXECUTION: run `node index.js` for --search and --review
  and report each step's receipt.run_id.
---

# AgentChat-WebSubAgent

面向复杂研究/工程任务的 6 步串行流水线，进程内直接复用 `AgentChat-OneWeb`（共享 CDP 与冷却记忆，零子进程开销）：

1. **Plan**：拆解目标与待验证问题。
2. **Search（必跑）**：`node index.js --search`（链：`Kimi → Qwen`）联网查资料。
3. **Reason（复杂任务按需）**：`node index.js --reason`（链：`Gemini → ChatGPT → Claude`）深度推理。
4. **Synthesize**：本地整合实现方案。
5. **Review（必跑）**：`node index.js --review`（链：`ChatGPT → Claude → Qwen`）审校方案/代码。
6. **Fix**：修复 Review 指出的缺陷。

## 强制规则与用法
- 网页 AI 读不到本地文件，须先把关键上下文写进 prompt（长文用 `<<'EOF'`）。
- 最终汇报必须列出 `--search`、`--review`（及若执行 `--reason`）返回 JSON 中的 `receipt.run_id`；严禁跳过或口述流程。

```bash
node index.js --search  --timeout=180 <<'EOF'
联网调研主题与关键问题
EOF
node index.js --reason  --timeout=240 <<'EOF'
深度推理问题（已附必要上下文）
EOF
node index.js --review  --timeout=180 <<'EOF'
请严格审校以下方案/代码并指出缺陷：...
EOF
node index.js --doctor   # 检查 Chrome CDP 连通性
```
