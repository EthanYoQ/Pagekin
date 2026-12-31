# 统一构建身份与实机证据校验

书童（Pagekin）用统一的仓库级证据校验工具核验构建产物与实机回执，防止旧构建冒充当前版本、局部覆盖被说成全量通过、强杀退出被隐瞒或缺失外连监测被当成零外连。

## 组件分工

| 文件 | 职责 |
|---|---|
| `scripts/evidence/build-manifest.mjs` | 生成与校验构建清单，绑定提交 SHA、构建输入、锁文件、工具链与输出文件摘要 |
| `scripts/evidence/scenario-catalog.mjs` | 从冻结提交的 `scripts/redesign/*-scenarios.mjs` 计算预期场景全集与摘要 |
| `scripts/evidence/validate-receipt.mjs` | 单条实机回执校验、来源身份核对与 `externalRequests` 三态判定 |
| `scripts/evidence/verify-evidence.mjs` | 统一证据裁决入口，汇总构建校验、覆盖率、重复记录、强杀、外连与三态退出码 |
| `scripts/evidence/summarize-evidence.mjs` | 生成面向维护者的中文汇总报告，统计六态问题处置并校验非技术决策卡 |
| `scripts/evidence/schema/` | 构建清单、回执与审查记录的 JSON Schema 契约 |

## 构建清单与 `BUILD_MISMATCH`

执行隔离验证前先为当前工作树生成构建清单。清单记录 `sourceSha`、`dirty`、`inputDigest`、`lockfileDigest`、`toolchain`（`node`、`pnpm`、`electron`）、`platform`、`arch`、`targetKind` 与全部输出文件的 `sha256`。

- **三种产物层级严格区分**：`source-dev-build`（源码开发构建）、`packaged-app`（打包后应用）、`installed-artifact`（安装包产物）。开发构建通过不能替代后两项。
- **防过期产物**：生成 `source-dev-build` 清单时，若核心编译产物（`dist/`、`dist-electron/`，不含原样复制的 `public/` 静态资源）修改时间早于 `HEAD` 提交时间或早于 `src/`、`electron/`、`public/` 源码，直接失败并报错 `STALE_BUILD_OUTPUTS`。
- **防串包与脏树**：调用 `verifyBuildManifest` 或 `drive.mjs --build-manifest <清单> --expected-sha <40位SHA>` 启动前，工具会重新校验 `HEAD` SHA、干净工作树、输入与锁文件摘要、工具链以及每一个运行产物（渲染端、主进程、preload、安全文件辅助程序）的实时哈希。任何替换、缺失、多余文件、符号链接或工作树偏移都会返回 `BUILD_MISMATCH` 并拒绝计入正式验收。

## 冻结提交覆盖率计算

预期场景全集 `E` 由冻结提交的 `scripts/redesign/*-scenarios.mjs` 与验收配置生成，不允许由回执自己声明总数。每条执行身份由 7 个维度唯一标识：

`scenarioId | platform | architecture | locale | theme | mode | variant`

覆盖率计算遵循严格集合规则：

- **预期集合 `E`**：冻结提交要求执行的全部唯一场景（`baseline-all` 自动展开为子场景，不与组合入口重复计数）。
- **有效通过集合 `P`**：构建校验通过、来源 SHA/构建 ID/产物类型一致、退出码为 `0`、无强杀/残留进程/越界写入、且 `externalRequests` 为 `CLEAR` 的唯一场景。
- **有效覆盖率**：`|E ∩ P| / |E|`；漏跑集合为 `E - P`。
- **重复执行处理**：允许显式登记的合法重试链（`attemptId` / `retryOf`），但重复记录永远不会增加有效分子，也不能覆盖隐藏先前失败；未登记的重复执行或悬空重试引用直接判 `FAIL`。
- **跨 SHA 拼接**：任一条回执的 `provenance.headSha` 与冻结提交不符，直接判 `FAIL`（`CROSS_SHA_MISMATCH`）。

## `externalRequests` 三态判定

实机回执中的外连监测严格采用三态，严禁把缺失字段用 `?? []` 回退为空数组：

| 状态 | 判定条件 | 能否放行 |
|---|---|---|
| `CLEAR` | `externalRequestsMonitorActive === true`，未发生重启丢失监测、提前崩溃或覆盖不全，`externalRequests` 为数组且全部请求为空（或在 `real-model` 模式下全部命中显式白名单） | 可以 |
| `DETECTED` | 出现未授权外连或回执声明为 `DETECTED` | 不可以（`FAIL`） |
| `UNKNOWN` | 缺少 `externalRequests` 字段、监测器未确认启动、重启后监测丢失（`monitorLostAfterRestart`）、提前崩溃（`earlyCrash`）、覆盖不全或回执截断无法解析 | 不可以（`UNVERIFIED`） |

## 三态总体裁决与退出码

`scripts/evidence/verify-evidence.mjs` 统一返回以下退出码，只有 `0` 允许推进到下一阶段：

| 退出码 | 裁决 | 含义 |
|---|---|---|
| `0` | `PASS` | 构建一致、覆盖完整、无强杀/残留/越界写入、全部 `externalRequests` 为 `CLEAR` |
| `1` | `FAIL` | 存在明确违规事实（如 `BUILD_MISMATCH`、覆盖不全如 `58/828`、跨 SHA 拼接、非法重复、`quit.forced` 强杀、残留进程、越界写入、`DETECTED` 外连） |
| `2` | `UNVERIFIED` | 证据不足无法判断（如缺少构建清单、缺少回执、回执截断、目录摘要缺失、存在 `UNKNOWN` 外连） |

## 跨宿主等价调用

Antigravity、Codex CLI、Claude Code 与 GitHub CI 全部调用同一套仓库 CLI，不维护多套通过规则。`--host` 参数仅用于标识来源宿主，对同一份证据目录产出字节级一致的 JSON 裁决与退出码：

```bash
fnm exec --using=22.23.1 -- node scripts/evidence/build-manifest.mjs generate \
  --repo . --out .runtime/build-manifest.json --build-id "<build-id>"

fnm exec --using=22.23.1 -- node scripts/redesign/drive.mjs \
  --scenario baseline-all --theme light --out .runtime/evidence \
  --build-manifest .runtime/build-manifest.json --expected-sha "<40位SHA>" --host agy

fnm exec --using=22.23.1 -- node scripts/evidence/verify-evidence.mjs \
  --repo . --sha "<40位SHA>" --profile baseline \
  --platform "<win32|darwin>" --arch "<x64|arm64>" --themes "<light|dark|light,dark>" \
  --evidence-dir .runtime/evidence --build-manifest .runtime/build-manifest.json \
  --host agy --json > .runtime/evidence-report.json

fnm exec --using=22.23.1 -- node scripts/evidence/summarize-evidence.mjs \
  --report .runtime/evidence-report.json --review .runtime/review.json
```

说明：`verify-evidence.mjs` 默认 `--platform win32 --arch x64 --themes light`，在 macOS 或深色主题验证时必须显式传入与实机运行一致的参数，并将 `--json` 标准输出重定向保存到 `.runtime/evidence-report.json`；`.runtime/review.json` 由审查者准备，且其中的 `headSha` 与 `verdict` 必须与报告一致。

对应 `package.json` 脚本别名：`pnpm run evidence:manifest`、`pnpm run evidence:verify`、`pnpm run test:evidence`。
