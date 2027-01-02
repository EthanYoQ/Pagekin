# ADR-0071 产品行为契约、结构改动规模门禁与人机决策边界

日期：2026-12-31，关联 `#1639`。

## 背景

近期批次复盘暴露出三类治理失灵：第一，在修复局部缺陷时，实现代理曾通过放宽断言、关闭多章自动拆批或加硬上限等方式让测试变绿，却无意牺牲了既有产品能力（对应 `#1539`、`#1618`、`#1535`、`#1620`）；第二，数千行跨多模块的巨型 PR 将多种风险混在一次合并中，难以独立验证与安全撤回；第三，让非技术维护者审批大规模技术改造方案会制造虚假安全感，无法真正识别底层技术风险。

## 决定

### 1. 明确人机决策边界

- 永久取消以代码规模、架构拆分、并发策略、测试框架或技术重构复杂度为由要求非技术维护者审批的流程；AI 团队对技术正确性负责，依靠结构门禁、契约验证与异源对抗审查解决技术争议。
- 仅在六类事项出现时由维护者拍板：产品能力缩水、产品承诺变更、未解决故障的发布取舍、正式对外发布、对外公开沟通、不可逆现实影响。
- 涉及上述六类事项时，必须提供 30 秒内可读的六字段非技术决策卡（要决定什么、用户之前能做什么、用户以后得到或失去什么、1 到 3 个选项、能否恢复、不回复时的默认行为），严禁使用技术方案审批标题。

### 2. 建立结构改动规模门禁

- 新增 `scripts/quality/change-policy.json` 与 `scripts/quality/check-change-scope.mjs`，基于目标分支共同基点的 NUL 分隔 `git diff --numstat -M -z` 独立统计手写代码行数、测试行数、生成/文档/纯翻译字典行数、二进制文件与受影响业务领域，对非法或意外的二进制实现文件默认阻断。
- 初始硬门槛：手写代码增删超过 800 行发出 `WARN`（进入高风险审查）；超过 1,500 行默认 `BLOCK`；同时修改超过 3 个独立业务领域的核心实现默认 `BLOCK`；同时修改产品实现（`src/`、`electron/`，含 `src/i18n/*.ts` 逻辑文件）与任何受保护路径（含契约、契约测试、门禁脚本、受保护 CI 工作流与 `.gitattributes`）默认 `BLOCK`。
- 极少数确无法拆分的纯机械变更（机械重命名、可复现代码生成、必须原子完成的接口迁移）须通过绑定具体提交 SHA 的技术例外清单（`.quality-exception.json`）放行，包含不可拆分反例、独立审查记录、前后行为对照与回滚方案，不要求维护者审批。

### 3. 建立受保护的产品行为契约框架

- 新增 `contracts/product/schema.json`、`contracts/product/README.md`、`scripts/quality/check-contract-changes.mjs` 与 `scripts/quality/run-product-contracts.mjs`，并在 `.github/workflows/pr-ci.yml` 中新增必需的 `quality-gates` 作业接入 `Desktop PR CI (Windows)` 汇总门禁。
- 契约 JSON 扁平存放于 `contracts/product/<id>.json`（禁止子目录嵌套），校验器按 `schema.json` 规则验证并强制核验每个全局唯一 `testId` 在 `test/product-contracts/` 内与单条叶子测试标题一一对应、真实执行一次并通过（缺失、跳过、重复、多 ID 共用一条用例、目录越界或失败均阻断）。
- CI 在执行任何 PR 代码或安装依赖之前，先从目标分支受信任基线提取并运行改动规模与契约变更门禁，再用基线契约执行器运行产品契约，最后才运行 PR 自带的门禁单元测试。纯新增契约或纯追加条款放行；任何修改或删改既有契约、既有受保护测试文件或跨受保护路径混改，都必须提供本次 PR 新鲜提交且绑定 `merge-base` 与 `affectedPaths` 的迁移清单（布尔字段 `userCapabilityDecreased` 为 `true` 时额外强制校验六字段非技术决策卡）。

## 后果

- Wave 1B 的四项核心产品契约（[`finalization-recovery.json`](../../contracts/product/finalization-recovery.json)、[`generation-progress.json`](../../contracts/product/generation-progress.json)、[`import-recovery.json`](../../contracts/product/import-recovery.json)、[`knowledge-semantic-search.json`](../../contracts/product/knowledge-semantic-search.json)）及其回放测试（位于 `test/product-contracts/`）现已落地并接入产品契约校验。
- 任何超规模 PR、跨领域混改 PR、顺带修改受保护工作流或弱化既有受保护测试的 PR 都会在 CI 阶段被自动拦截，并给出明确的拆分或迁移指引，不再把技术正确性负担转嫁给维护者。
