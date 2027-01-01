# 产品行为契约（Product Behavior Contracts）

本目录登记书童（Pagekin）不可静默降级的核心产品行为承诺，用于防止在修 bug 或重构时意外删减用户原有能力。

## 目录分工

- `contracts/product/`：扁平存放产品承诺（`<id>.json`，禁止子目录嵌套）与格式约束（`schema.json`）。
- `test/product-contracts/`：存放验证每条承诺的自动化测试（`*.test.ts`）与测试夹具。
- `scripts/quality/`：提供改动规模门禁、契约防弱化门禁与契约执行校验器。

## 契约格式与 `testId` 映射规则

每份契约 JSON 必须符合 `contracts/product/schema.json`：

- `id`：短横线小写标识，须与文件名 `<id>.json` 一致。
- `version`：从 `1` 开始的正整数。
- `sourceIssues`：非空正整数数组，登记对应的历史 GitHub Issue 编号。
- `promise`：一句话描述必须长期保住的用户体验承诺。
- `must`：必须成立的行为条目，每条包含 `id`、`given`、`expect`、`testId`。
- `mustNot`：严禁发生的退化条目，每条包含 `id`、`expect`、`testId`（可选 `given`）。

`testId` 映射要求：

1. 全局唯一，采用点分/短横线命名（如 `import.multi-chapter-split`）。
2. `test/product-contracts/**/*.test.ts` 中每条用例的叶子测试名（`it(...)` / `test(...)` 标题，不依赖外层 `describe`）必须恰好绑定一个 `testId`（直接以 `<testId>` 命名或在标题中写成 `[<testId>]`），禁止单条用例同时申领多个 `testId`。
3. 运行 `pnpm run test:contracts`（即 `node scripts/quality/run-product-contracts.mjs`）时，每个登记的 `testId` 必须在 `test/product-contracts/` 目录内一一对应真实执行一次且状态为 `passed`；缺失、被跳过、重复登记、重复命中、目录越界或失败都会直接阻断。

## 权责与修改边界

- **只增不减**：新增契约文件、新增不含跳过指令的契约测试文件，或在既有契约中只追加新的 `must` / `mustNot` 条目，默认放行。
- **实现与受保护路径隔离**：普通业务 PR 禁止同时改动产品实现（`src/`、`electron/`）与任何受保护路径（`contracts/product/`、`test/product-contracts/`、`scripts/quality/`、`scripts/evidence/`、`test/evidence/`、受保护 CI 工作流与 `.gitattributes`）。
- **合法迁移流程**：任何修改或删改既有契约、既有受保护契约测试文件或跨边界迁移，都必须在当前 PR 内新鲜提交绑定本次基线提交的迁移清单（`contracts/product/migration.json`），包含 `boundBaseCommit`（等于本次 PR 的 `merge-base` 提交 SHA）、`affectedPaths`（覆盖本次改动的全部受保护文件）、`reason`、`oldDefects`、`equivalenceProof`、`negativeControlReplay`、`independentReview` 以及布尔字段 `userCapabilityDecreased`；等价技术迁移（`userCapabilityDecreased: false`）不需要维护者审批，旧 PR 遗留的迁移清单不会对后续 PR 生效。

## 何时提交非技术决策卡

AI 自主承担技术方案、代码行数、PR 拆分与测试写法，不要求维护者审批技术细节。仅当变更涉及以下产品取舍时，才在迁移清单中声明 `userCapabilityDecreased: true` 并附带 30 秒内可读的六字段非技术决策卡（`maintainerDecisionCard`）：

1. `decision`：一句话说明要决定什么（禁止写“是否批准重构”等技术标题）。
2. `beforeExperience`：用户之前能做什么。
3. `afterImpact`：用户以后会得到或失去什么。
4. `options`：1 到 3 个清晰选项的字符串数组（含推荐项）。
5. `reversibility`：明确可逆、不可逆或未知。
6. `defaultIfNoReply`：不回复时的默认动作（默认保留现有能力、维持冻结或继续调查）。
