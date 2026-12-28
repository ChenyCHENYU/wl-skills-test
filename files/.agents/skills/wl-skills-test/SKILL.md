---
name: wl-skills-test
description: "测试计划与用例、补回归用例、测试评审、测试代码审计（弱断言、空断言和恒真断言）、冒烟验证、接口回归、Playwright、失败复盘、JMeter 与质量门禁。普通代码变更可评估测试覆盖。Use for API regression, test cases and failed test reports. 仅用于自身已接入的项目，不继承父目录安装，不适用移动端。"
---

# WL 测试与验证任务入口

仅在目标自身已有本包清单、直接依赖或 `.wl-skills-scope.json` 显式启用时使用。沿最近项目边界判定，父目录、兄弟包和文件类型不能证明接入。未接入项目不自动安装。移动端不适用。

1. 原生调用可写 `$wl-skills-test <任务原话>`。在目标根使用同版本本地命令 `node node_modules/@agile-team/wl-skills-test/bin/wl-skills-test.js task "<完整任务>" --json` 或已连接的 MCP `wls_test_task({ mode: "task", input: "<完整任务>" })`。只讨论或列计划时用 `route` 或 `explain`，不建立任务记录，不自动检查或改写。无执行器时仅复用已有同版本缓存 `npx --offline --yes --package @agile-team/wl-skills-test@__WL_SKILLS_TEST_VERSION__ wl-skills-test task "<任务>" --json`，否则明示未执行。
2. 首条进度按 `notice.summary` 展示匹配技能、基线或缺口、待检查项与 runId。遵守 `action.mode`、`checksAllowed` 和 `ruleRefs`。组合任务按阶段处理，关键选择有歧义再询问。Read selected Skill and standards from the exact physical paths in requiredFiles. 项目覆盖优先。
3. 按 `requiredChecks` 区分用例生成、静态审计、实际执行和失败复盘。`suggestedTools` 仅供选择。复盘不重跑，生成不算通过。API 事实不足时保留待验证。网络调用、压测、数据写入和清理须符合实际授权。没有接口事实也可按页面规范设计 UI 场景。
4. 同一任务与其他适用包复用同一 `runId`（`--run-id` 或 `WL_TASK_RUN_ID`），允许本包独立使用。沿用同一执行器和版本，以 `status --run-id <id> --json` 或 MCP `mode: "status"` 收尾，列出实际调用的工具、结果和未验证项。失败时说明原因。

只允许查询时使用 `run-api --read-only` 或 `wls_test_run_api({ readOnly: true, ... })`，带上原任务号。查询通过仅证明查询响应。要求检查场景覆盖时，逐项列出对应断言和缺失样本，不能仅凭静态审计宣称覆盖。

宿主诊断可用 `doctor-host --host zcode --json` 或 `doctor-host --host codex --json`，按实际宿主替换名称。安装与路由都不能证明模型已加载、读取或遵守规范。
