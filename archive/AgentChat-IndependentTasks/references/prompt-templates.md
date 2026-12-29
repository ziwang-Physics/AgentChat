# Prompt Template Reference

> 唯一真相源位于 `skills/lib/plan.js`（由 `expandSharedPlan()` 自动展开）。使用压缩 Plan JSON 时**无需手写 prompt**，只需填写 `shared` + `questionBank`。

## 模板名 (`shared.template`)

| Template | 语言 / 题数 | 核心硬约束 |
|----------|------------|------------|
| `single_en` / `dual_en` | EN · 1 / 2 题 | 首行逐字 `[ANSWER {ID}]`；一句复述后作答；≤`{MAX_WORDS}` 词（默认 300）；禁止推断/合并/改编号 |
| `single_zh` / `dual_zh` | ZH · 1 / 2 题 | 首行逐字 `[ANSWER {ID}]`；一句复述后作答；≤`{MAX_WORDS}` 字（默认 300）；禁止推断/合并/改编号 |

## 题型要求 (`questionBank[id].type`)

当 `shared.domain = "generic"` 时统一覆盖为直接回答与展示关键推理；`domain = "academic"` 时按 `type` 匹配：

| `type` | 适用场景 | 自动注入要求摘要 |
|--------|----------|------------------|
| `explain` | Why / 解释机制 | 解释物理机制 + 结合结果 + 简明审稿回复风格 |
| `compare` | Compare / 对比讨论 | 系统对比各项 + 基本原理阐释趋势 + 可直接入稿 |
| `provide` | Provide / 补充数据 | 描述数据/计算 + 说明结论意义 + 建议正文/SI 位置 |
| `clarify` | Clarify / 澄清方法 | 直接回应关切 + 文献/方法依据 + 说明手稿修改 |
| `literature` | 文献引用/机理关联 | 具体文献（期刊/年份）+ 机理解释 + 联系当前体系 |
| `mixed` | 混合或默认 | 直接回应核心关切 + 推理/数据支撑 + 修改建议 |

## `{BG}` 背景摘要规范

- 仅从源文档摘要/开头提取一次，英文 ≤100 词、中文 ≤150 字，所有子任务共用同一 `shared.background`。
- 单题 `【Task n】[ANSWER {ID}]` 块、作者思路（`author_draft`）与要求均由 `lib/plan.js` 自动拼装。
