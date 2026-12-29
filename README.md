# AgentChat — Minimal WebSubAgent Bridge

> 用本地已登录的调试 Chrome 桥接 **10 家免费网页 AI**，让 Claude Code / Antigravity / 命令行脚本以零 API 成本完成单问降级、多 AI 并发讨论与串行研究审校流水线。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-18+-green.svg)](https://nodejs.org/)
[![Providers](https://img.shields.io/badge/Providers-10-orange.svg)](#-支持的-10-家网页-ai)
[![Zero API Cost](https://img.shields.io/badge/Cost-$0-success.svg)](#-核心特性)

---

## 核心特性

- **极简架构**：`skills/` 核心生产代码仅 **8 个文件（~1,800 行）**，10 家提供商集中在单源配置 `skills/lib/providers.js`，`WebSubAgent` 进程内直调 `OneWeb`（零子进程开销）。
- **单问自动降级 + 并发多问**：支持按优先级自动切换，也支持 `--all` / `--fanout` 将同一问题并发派发给多家或全部 10 家 AI 并自动落盘各家 `.md` 与 `summary.json`。
- **额度冷却记忆**：自动解析页面中的中/英文额度重置时间与限额弹窗（如 Claude 重置时刻、Kimi 5 小时付费墙、MiniMax 无可用套餐），持久化至 `quota-cooldowns.json`，冷却期内 **0 标签页 / ~0 ms 秒跳过**，到期或恢复后自动解冻。
- **前端抗改版自愈**：内置 SSR→ProseMirror 水合重绑、Shadow-DOM 穿透识别、几何弹窗过滤、停止按钮防误触、DOM-DIFF 容器自愈、KaTeX 公式还原、`beforeunload` 自动放行与文件上传就绪等待。
- **CDP 自动探测**：默认探测 `127.0.0.1:9222`，在 `slirp4netns` / `agy-tun` 隔离网络命名空间内自动回退至宿主机映射 `10.0.2.2:9222`。

---

## Skills 概览

| Skill | 模式 | 核心职责 | 典型场景 |
| :--- | :--- | :--- | :--- |
| **AgentChat-OneWeb** | 自动降级 / 并发多问 | 10 家网页 AI 统一桥接，支持自动降级单问、`--all`/`--fanout` 并发多问、`--files` 传附件与额度冷却管理 | 日常提问、多 AI 方案评审、文件/图片分析 |
| **AgentChat-WebSubAgent** | 串行 6 步管道 | 进程内直调 `OneWeb`：规划 → `--search`（Kimi→Qwen）→ `--reason`（Gemini→ChatGPT→Claude）→ 合成 → `--review`（ChatGPT→Claude→Qwen）→ 修复 | 深度调研、架构设计、代码/方案审校 |

> 原 `AgentChat-IndependentTasks`、`mcp-server` 与旧辅助脚本已归档至 `archive/`，日常并发多问统一由 `AgentChat-OneWeb --all` / `--fanout` 承担。

---

## 架构示意

![AgentChat Architecture](1.png)

---

## 快速开始

### 1. 安装依赖

```bash
git clone https://github.com/ziwang-Physics/AgentChat.git && cd AgentChat
npm install
(cd skills/AgentChat-OneWeb && npm install)
pip3 install playwright websocket-client   # 仅 Linux Chrome 守护进程需要
```

### 2. 配置并启动调试 Chrome

```bash
cp .env.example .env                 # 配置 CHROMIUM_PATH、PROXY_SERVER 等
bash scripts/setup.sh                # 检查本机环境
bash scripts/start-chrome-debug.sh   # 启动带持久化登录态的调试 Chrome（默认端口 9222）
```

在打开的 Chrome 窗口中手动登录需要使用的网页 AI（Cookie 持久化保存在 `CHROME_PROFILE`，只需登录一次）。

### 3. 常用命令

```bash
# 1) 自动降级单问（支持 stdin 长文本与特殊字符）
node skills/AgentChat-OneWeb/index.js <<'EOF'
请对比周期性 RPA+SOSEX 与 FN-DMC 在金属表面势垒计算中的主要误差来源。
EOF

# 2) 并发多问（一次并发询问全部或指定多家 AI，自动保存各家 .md 与 summary.json）
node skills/AgentChat-OneWeb/index.js --all --timeout=180 --out-dir=/home/wangzi/tmp/multi-ai <<'EOF'
请对以下方案给出独立评审意见：...
EOF
node skills/AgentChat-OneWeb/index.js --only=chatgpt,deepseek,chatglm,qwen --fanout "一句话对比 TCP 与 UDP 的代价"

# 3) 定向单家 / 附带本地文件或图片 / 保存生成图
node skills/AgentChat-OneWeb/index.js --only=deepseek --single "解释热力学第二定律"
node skills/AgentChat-OneWeb/index.js --only=chatgpt --single --files=/abs/path/data.csv "读取附件并计算差值"

# 4) 串行研究与审校管道（WebSubAgent）
node skills/AgentChat-WebSubAgent/index.js --search --timeout=180 "检索 2026 年 Typst 最新特性"
node skills/AgentChat-WebSubAgent/index.js --reason --timeout=240 "推导该热力学边界条件"
node skills/AgentChat-WebSubAgent/index.js --review --timeout=180 "严格审校以下实现是否存在竞态：..."

# 5) 诊断、测试与额度冷却管理
node skills/AgentChat-OneWeb/index.js --doctor               # 检查 CDP 连通性（自动识别 10.0.2.2）
node skills/AgentChat-OneWeb/index.js --smoke                # 4 路并行冒烟测试
node skills/AgentChat-OneWeb/index.js --cooldowns            # 查看当前冷却中的提供商
node skills/AgentChat-OneWeb/index.js --clear-cooldown=all   # 手动清零冷却（支持单家或 all）
node test/run.js                                             # 运行核心单元测试
```

---

## Agent 集成（Claude Code / Antigravity）

每个 Skill 目录包含机器可读的 `SKILL.md` 与可执行入口 `index.js`：

```bash
ln -s /path/to/AgentChat/skills/AgentChat-OneWeb ~/.claude/skills/AgentChat-OneWeb
ln -s /path/to/AgentChat/skills/AgentChat-WebSubAgent ~/.claude/skills/AgentChat-WebSubAgent
```

> 网页 AI 无法读取本机文件路径；调用前需先读取本地文件并将关键上下文写入 prompt。

---

## 支持的 10 家网页 AI

默认降级优先级按以下顺序排列（可通过 `--only` / `--exclude` 自定义）：

| 优先级 | Provider | 入口地址 | 说明 |
| :---: | :--- | :--- | :--- |
| 1 | **Gemini** | `https://gemini.google.com/u/0/app` | 支持模型与思考等级切换（`AGENTCHAT_GEMINI_MODEL`） |
| 2 | **ChatGPT** | `https://chatgpt.com/` | 完整保留 KaTeX 公式，支持文件/图片上传 |
| 3 | **Claude** | `https://claude.ai/` | 自动解析免费消息重置时刻入冷却 |
| 4 | **Qwen** | `https://www.qianwen.com/?source=tongyigw` | 优先抽取纯净 Markdown 正文 |
| 5 | **Kimi** | `https://www.kimi.com/` | 自动切快速模式、关深度思考，拦截 5 h 限额弹窗 |
| 6 | **MiniMax** | `https://agent.minimaxi.com/` | 兼容 `agent.minimax.cn` 自动跳转 |
| 7 | **ChatGLM** | `https://chatglm.cn/` | 智谱清言新版入口，自动清理思考前缀 |
| 8 | **Doubao** | `https://www.doubao.com/chat/` | 适配 TipTap/ProseMirror 编辑器与未登录检测 |
| 9 | **MiMo** | `https://mimo.mi.com/studio/#/c` | 兼容新旧域名，自动新建对话 |
| 10 | **DeepSeek** | `https://chat.deepseek.com/` | 支持深度思考状态保持与完整抽取 |

---

## 目录结构

```text
AgentChat/
├── .env.example                       # 环境变量模板
├── package.json                       # 根依赖（playwright-core 等）
├── README.md                          # 项目文档
├── 1.png                              # 架构示意图
├── test/run.js                        # 单元测试入口
├── scripts/                           # Chrome 守护进程与环境初始化脚本
├── archive/                           # 归档的历史模块（IndependentTasks / mcp-server / 旧脚本）
└── skills/
    ├── lib/
    │   ├── cdp.js                     # CDP 探测（127.0.0.1 → 10.0.2.2）与连接重试
    │   ├── cooldown.js                # 额度重置时间解析与冷却持久化
    │   ├── providers.js               # 10 家 AI 单源配置与轻量站点 hook
    │   ├── engine.js                  # 抗改版自动化内核（输入/上传/发送/DOM-DIFF/提取/锁/回执）
    │   └── test/test_core.js          # 核心回归单元测试
    ├── AgentChat-OneWeb/
    │   ├── SKILL.md                   # AI 调用契约
    │   ├── index.js                   # 单问降级 / 并发多问 CLI 与进程内 API
    │   └── data/                      # 运行回执与 quota-cooldowns.json
    └── AgentChat-WebSubAgent/
        ├── SKILL.md                   # 6 步串行管道契约
        └── index.js                   # 进程内直调 OneWeb 的串行管道 CLI
```

---

<details>
<summary>环境变量与故障排查</summary>

### 常用环境变量

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `CDP_HOST` / `CDP_PORT` | 自动探测 / `9222` | 指定调试 Chrome 地址（默认先测 `127.0.0.1`，`slirp4netns` 下自动切 `10.0.2.2`） |
| `CHROMIUM_PATH` | 无 | 系统 Chrome 可执行文件路径（不要使用 Playwright 自带 Chromium） |
| `CHROME_PROFILE` | `~/.chrome-debug-profile` | 持久化登录态目录 |
| `PROXY_SERVER` | `http://127.0.0.1:7897` | Chrome 启动代理（访问海外 AI 时配置） |
| `AGENTCHAT_IGNORE_COOLDOWN` | `0` | 设为 `1` 可单次忽略额度冷却强制请求 |
| `AGENTCHAT_GEMINI_MODEL` | `gemini4` | Gemini 目标模型（`gemini4` / `pro` / `flash`） |
| `AGENTCHAT_KIMI_KEEP_DEEPTHINK` | `0` | 设为 `1` 保留 Kimi 深度思考不自动关闭 |

### 常见问题

| 症状 | 原因 | 处理方式 |
| :--- | :--- | :--- |
| `Chrome CDP NOT reachable` | 调试 Chrome 未启动或端口不一致 | 启动 `bash scripts/start-chrome-debug.sh` 或显式设置 `CDP_HOST` / `CDP_PORT` |
| 返回退出码 `2`（`auth`） | 登录态过期或出现滑块/人机验证 | 在可见 Chrome 窗口中手动登录或通过验证（本工具不绕过人机验证） |
| 返回退出码 `5`（`quota`） | 命中额度或仍在冷却记忆中 | 用 `--cooldowns` 查看解冻时间；换号/充值后用 `--clear-cooldown=<key>` 清零 |
| `MODULE_NOT_FOUND: playwright-core` | Node 依赖未安装 | 在仓库根目录执行 `npm install` |

</details>

---

## Contributing & License

欢迎提交 Issue 和 PR。新增或调整提供商只需修改单源配置 `skills/lib/providers.js`，改动后运行 `node test/run.js` 验证回归通过。

MIT © [ziwang-Physics](https://github.com/ziwang-Physics)
