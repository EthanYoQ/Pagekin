# 产品行为契约与改动防线

书童（Pagekin）用三层机器防线保护既有产品能力，避免修补局部故障或做重构时把用户原本能用的功能静默删减。

## 三层防线

| 防线 | 负责拦截 | 核心判据 | 入口工具 |
|---|---|---|---|
| 第一层：结构拆分与改动规模 | 数千行巨型 PR、跨多业务域混改、实现与门禁同改 | 改动能否独立验证并独立撤回 | `scripts/quality/check-change-scope.mjs` |
| 第二层：产品行为契约 | 用放宽断言、硬上限或关闭恢复换取测试变绿 | 用户原有能力是否真实保留 | `scripts/quality/run-product-contracts.mjs`、`scripts/quality/check-contract-changes.mjs` |
| 第三层：异源对抗审查与历史回放 | 同源盲区、自证通过、历史事故卷土重来 | 独立反例与历史故障回放能否通过 | `test/evidence/historical-incidents.test.mjs`、跨模型独立审查 |

任何一层失败，其他层的通过都不能抵消。

## 目录结构与首批受保护契约

- `contracts/product/`：扁平存放产品承诺 JSON（`<id>.json`，禁止子目录嵌套）与结构约束 `schema.json`。
- `test/product-contracts/`：验证每条承诺的自动化测试。每条用例的叶子测试标题必须恰好绑定一个全局唯一 `testId`（直接命名为 `<testId>` 或在标题中包含 `[<testId>]`），不允许单条用例同时申领多个 `testId`。
- `scripts/quality/`：存放改动规模策略 `change-policy.json`、规模门禁、契约防弱化门禁与契约执行校验器。

首批四份永久受保护的核心契约源自历史真实事故，共登记 17 个 `testId`：

| 契约文件 | 关联 Issue | 保护的核心产品承诺 |
|---|---|---|
| `contracts/product/generation-progress.json` | `#1539` | 模型持续输出有效思考或正文时不得被固定字符数或墙钟硬上限打断；真正停滞、用户取消与服务端终态拒绝须准确止损 |
| `contracts/product/import-recovery.json` | `#1615`、`#1618` | 长篇导入遇到输出截断时保留多章自动拆批与单章恢复指引，不无预算重发，不丢章不重章 |
| `contracts/product/knowledge-semantic-search.json` | `#1535` | 向量索引就绪后语义检索必须真实命中字面不重合的相关资料，且后端状态与展示严格区分未配置、空库、待补全、待续传与就绪 |
| `contracts/product/finalization-recovery.json` | `#1620` | 定稿后处理中断后按统一重试规则动态读取最新运行标识恢复，不复用旧标识、不重复产生副作用 |

## 谁写、谁改、谁审核

| 操作 | 负责角色 | 必要条件 |
|---|---|---|
| 首次建立行为契约 | 独立产品验证代理 | 对齐原始需求、既有行为与真实失败反例 |
| 编写契约测试 | 独立验证代理 | 证明在已知错误实现上失败、在正确实现上通过 |
| 修改业务实现 | 执行代理 | 不改动受保护路径，并通过全部既有契约 |
| 新增更严格的契约或条款 | 验证代理 | 纯增量新增、不含跳过指令，经独立审查 |
| 等价迁移测试接口 | 技术验证代理 | 提供 `contracts/product/migration.json`（`userCapabilityDecreased: false`）、等价证明与负例回放，无需维护者审批 |
| 删减或放宽产品承诺 | 独立产品变更流程 | 提交 `migration.json`（`userCapabilityDecreased: true`）并附带维护者批准的六字段非技术决策卡 |
| 修改门禁脚本或受保护工作流 | 独立治理变更流程 | 由基线旧门禁校验新门禁，并完成正负例回放 |

## CI 受信任基线防自削弱机制

`.github/workflows/pr-ci.yml` 中的 `quality-policy` 与 `quality-gates` 作业采用受信任基线校验，防止 PR 顺手削弱自身验收标准：

1. **基线提取**：在安装依赖或执行 PR 代码前，CI 直接用 `git archive "$BASE_SHA" scripts/quality` 从目标分支提取受信任的策略文件与门禁脚本，对 `BASE_SHA..HEAD_SHA` 执行规模检查与契约变更检查。
2. **改动规模硬门槛**（`scripts/quality/change-policy.json`）：
   - 手写代码增删超过 `800` 行触发 `WARN`（进入高风险跨模型审查）；超过 `1500` 行默认 `BLOCK`。
   - 同时修改超过 `3` 个独立业务领域核心实现默认 `BLOCK`。
   - 同时修改产品实现（`src/`、`electron/`）与受保护路径（`contracts/product/`、`test/product-contracts/`、`scripts/quality/`、`scripts/evidence/`、`test/evidence/`、受保护 CI 工作流、`.gitattributes`）默认 `BLOCK`。
   - 极少数不可拆分的纯机械变更（机械重命名、可复现代码生成、原子接口迁移）须提供绑定当前提交 SHA 的 `.quality-exception.json`，不要求维护者审批。
3. **契约只增不减与新鲜迁移清单**：
   - 纯新增契约、追加 `must`/`mustNot` 条目或新增带显式断言且不含 `.skip`/`.todo`/`.only`/`.skipIf`/`.runIf` 的契约测试文件直接放行。
   - 任何修改或删改既有契约、既有契约测试文件或 `schema.json` 的改动，必须在本 PR 内新鲜提交绑定当前 `merge-base` 且覆盖全部受影响受保护路径的 `contracts/product/migration.json`；旧 PR 遗留的迁移清单不会对后续 PR 生效。
4. **全量 `testId` 一一执行核对**：`run-product-contracts.mjs` 核验所有登记的 `testId` 都在 `test/product-contracts/` 目录内真实执行恰好一次且为 `passed`，任何缺失、跳过、重复、越界、裸 `expect(...)` 或失败都会阻断。

## 常用验证命令

```bash
fnm exec --using=22.23.1 -- node scripts/quality/run-product-contracts.mjs
fnm exec --using=22.23.1 -- node scripts/quality/check-change-scope.mjs --base origin/master --head HEAD
fnm exec --using=22.23.1 -- node scripts/quality/check-contract-changes.mjs --base origin/master --head HEAD
fnm exec --using=22.23.1 -- node --test scripts/quality/__tests__/quality-gates.test.mjs
```

对应 `package.json` 脚本别名：`pnpm run test:contracts`、`pnpm run check:change-scope`、`pnpm run check:contract-changes`、`pnpm run test:quality-gates`。
