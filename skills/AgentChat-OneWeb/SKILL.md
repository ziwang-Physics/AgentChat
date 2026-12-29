---
name: AgentChat-OneWeb
description: >-
  Minimal multi-provider CDP bridge (Gemini->ChatGPT->Claude->Qwen->Kimi->MiniMax->ChatGLM->Doubao->MiMo->DeepSeek)
  with automatic fallback, concurrent multi-AI fan-out (--all / --fanout), and quota cooldown memory.
  MANDATORY EXECUTION: run `node index.js` first and quote its `[receipt] AGENTCHAT_RUN` line.
---

# AgentChat-OneWeb

经宿主机调试 Chrome（自动探测 `127.0.0.1:9222` → `slirp4netns` `10.0.2.2:9222`）向 10 家网页 AI 提问，支持**自动降级单问**与**并发多问**，并自带**额度重置冷却记忆**（冷却期内 ~15 ms / 0 标签页跳过）。

## 强制执行规则
1. **必须实跑**：调用 `node index.js`，在最终回复中引用其 `[receipt] AGENTCHAT_RUN` 行；严禁口述结果或凭记忆代答。
2. **本地内容内嵌**：网页 AI 读不到本地路径，先读文件把关键内容写进 prompt。
3. **长文本/含特殊符号走 stdin**：含反引号、`$`、`|`、`&` 或长文时用 heredoc（`<<'EOF'`）。
4. **人机验证/登录不绕过**：遇到登录页或验证码报错时停下请用户在 Chrome 窗口手动完成。

## 常用命令（均从 skill 目录执行）

```bash
# 1. 自动降级单问（默认顺序：gemini→chatgpt→claude→qwen→kimi→minimax→chatglm→doubao→mimo→deepseek）
node index.js <<'EOF'
你的问题（已内嵌本地上下文）
EOF

# 2. 并发多问（同一问题并发问多家/全部 10 家，不互相降级，自动落盘各家 .md + summary.json）
node index.js --all --out-dir=/home/wangzi/tmp/multi-ai <<'EOF'
你的讨论背景与问题
EOF
node index.js --only=chatgpt,deepseek,chatglm,qwen --fanout --timeout=240 <<'EOF'
你的问题
EOF

# 3. 定向单家 / 附带文件或图片 / 保存生成图片
node index.js --only=deepseek --single "你的问题"
node index.js --only=gemini --files=/abs/a.png,/abs/b.pdf --save-images=/home/wangzi/tmp/imgs "分析附图"

# 4. 诊断与额度冷却管理
node index.js --doctor                    # 检查 Chrome CDP（自动识别 10.0.2.2）
node index.js --smoke                     # 4 路并行冒烟检查
node index.js --cooldowns                 # 查看当前额度冷却中的提供商
node index.js --clear-cooldown=claude     # 手动清零冷却（支持 all）
```

## 退出码与关键环境变量
- **退出码**：`0` 成功 | `1` 无 CDP | `2` 需登录/验证码 | `3` 安全拒绝 | `4` 内部错误 | `5` 额度耗尽/冷却中 | `9` 全部耗尽 | `10` 超时。
- **环境变量**：`CDP_HOST` / `CDP_PORT`（默认自动探测）、`AGENTCHAT_IGNORE_COOLDOWN=1`（临时忽略冷却）、`AGENTCHAT_GEMINI_MODEL=gemini4|pro|flash`、`AGENTCHAT_KIMI_KEEP_DEEPTHINK=1`。
