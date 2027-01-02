# 治理规则到结构化门禁映射表

凡是反复踩过的坑，优先用脚本、测试、CI 作业或受保护工作流在结构上拦截，不再只靠长篇提示词提醒。

下表按**执行层级**区分五类机制：（1）PR 自动范围及契约门禁、（2）PR 自动门禁及证据回放测试、（3）非纯文档 PR 的桌面静态检查、（4）本机或独立验收流程执行的实机、构建清单与证据校验 CLI、（5）发布流程与人工独立核查。完整实机验收（`drive.mjs`、`verify-evidence.mjs` 等）不在每次 PR 自动运行；此外，在现行 PR 工作流中，`quality-policy` 与测试/静态检查作业在 `changes` 之后并行触发，并不由 `quality-policy` 串联前置阻断所有作业启动（该时序差异仍待按现行契约独立评估）。

| 执行层级 | 历史踩坑 / 治理规则 | 结构化执行机制 | 对应文件 / 门禁入口 | 拦截效果 |
|---|---|---|---|---|
| 1. PR 自动范围及契约门禁 | 9,000 行巨型 PR 或跨多业务域混改 | 改动规模与领域计数门禁 | `scripts/quality/check-change-scope.mjs`、`scripts/quality/change-policy.json`、CI `quality-policy` | 超过 800 行手写代码 `WARN`；超过 1,500 行或超 3 个业务域 `BLOCK`（退出码 `1`）；不含产品目录、受保护路径与二进制文件的纯清理大删除（手写新增不超过 100 行）标记为高风险 `WARN`，合并前须完成独立审查 |
| 1. PR 自动范围及契约门禁 | 业务 PR 顺带修改或放宽受保护测试、契约或门禁 | 受信任基线提取 + 契约防弱化门禁 | `scripts/quality/check-contract-changes.mjs`、CI `quality-policy`（`git archive "$BASE_SHA"`） | 混改实现与受保护路径、删减 `testId`、加 `.skip`/`.only` 或删断言一律 `BLOCK` |
| 2. PR 自动门禁及回放测试 | #1539 / #1618 / #1535 / #1620 四类核心产品能力退化 | 产品行为契约 + 全量 `testId` 强绑定执行 | `contracts/product/*.json`、`test/product-contracts/*.test.ts`、`scripts/quality/run-product-contracts.mjs`、CI `quality-gates` | 17 个受保护 `testId` 逐一真实执行并通过，缺测/跳过/失败直接阻断 |
| 4. 本机或独立验收流程 | 旧构建产物、替换渲染端文件或脏工作树冒充终版实机 | 构建清单哈希绑定 + 启动前预检 | `scripts/evidence/build-manifest.mjs`、`scripts/redesign/drive.mjs` | 过期产物报 `STALE_BUILD_OUTPUTS`；篡改/偏移/脏树报 `BUILD_MISMATCH` 且不启动 Electron |
| 4. 本机或独立验收流程 | 局部覆盖冒充全量（58/828）、重复场景虚增（830/829）、跨 SHA 拼接、强杀退出、残留进程、越界写入 | 统一证据校验器 + 冻结提交场景全集 | `scripts/evidence/verify-evidence.mjs`、`scenario-catalog.mjs`、`validate-receipt.mjs` | 有效覆盖严格按 `|E ∩ P| / |E|` 核算，上述违规一律 `FAIL`（退出码 `1`） |
| 4. 本机或独立验收流程 | 外连监测缺失被 `?? []` 误判为零外连、重启丢监测、回执截断 | `externalRequests` 三态模型 | `scripts/evidence/validate-receipt.mjs`、`scripts/redesign/drive.mjs` | 仅完整确认且零未授权外连为 `CLEAR`；越权为 `DETECTED`（退出码 `1`）；缺失/未知/截断为 `UNKNOWN`（退出码 `2`） |
| 4. 本机或独立验收流程 | 仅改文案冒充已修复、漏报未解决缺陷、用技术标题让维护者审批 | 六态处置统计 + API `expectedIssueIds` 对账 + 决策卡校验 | `scripts/evidence/summarize-evidence.mjs` | CLI 汇总六态时 `MITIGATED`/`DEFERRED`/`UNVERIFIED`/`FAILED`/`SCOPE_CHANGED` 均不计入 `FIXED` 并拦截技术审批标题；调用方传入 `expectedIssueIds` 时强制与原始问题清单逐项对账 |
| 2. PR 自动门禁及回放测试 | 历史灾害在后续迭代中回潮 | 历史事故端到端回放测试集 | `test/evidence/historical-incidents.test.mjs`、CI `quality-gates`（`test:evidence`） | 每次 PR 自动回放巨型 PR、契约弱化、过期构建、串包、批次回执失真、文案冒充与三宿主一致裁决 |
| 4. 本机或独立验收流程 | 1280px 宽度下弹窗溢出、不可见或被遮挡 | 结构化弹窗几何可见性校验 | `scripts/redesign/ui-visibility-check.mjs`、`scripts/redesign/drive.mjs`（`--check-dialog-visibility`） | 自动校验非零尺寸、视口裁剪、1280px 宽度预算与命中防遮挡 |
| 3. 非纯文档 PR 桌面静态检查 | 源码残留说明性注释、硬编码颜色、纸墨令牌漂移、测试墙钟抖动、翻译漏项 | 仓库级静态门禁 | `scripts/check-comments.mjs`、`pnpm run lint`、`pnpm run check:i18n`、CI `desktop-checks` | 任意一项违规即阻断合并 |
| 3. 非纯文档 PR 桌面静态检查 | 内部流程文档或本地配置误入公开仓库 | 公开仓库卫生测试 + `.gitignore` | `scripts/__tests__/public-repository-hygiene.test.ts`、`scripts/__tests__/gitignore-worktree-hygiene.test.ts` | 阻止内部文件与构建缓存进入公开分支 |
| 5. 发布流程与人工独立核查 | 三平台安装包发布一致性校验 | 共享推广工作流与冻结 SHA 核验 | `.github/workflows/cross-platform-runtime-artifact-promotion.yml`、`.release/scripts/github-desktop-promotion.mjs` | 核验同一冻结提交的三平台资格产物并正常发布，不设增加维护者手工负担的人工审批或本机命令拦截 |
| 5. 发布流程与人工独立核查 | 完工或发版前口径夸大、漏报待修项 | 零上下文独立高阶核查（流程门禁） | 新启动的 0-context 高阶审查代理直查最终 `HEAD`、平台实时记录与磁盘原始证据 | 存在任何失实、阻塞缺陷遗漏或证据过时即一票否决完工与发版 |
