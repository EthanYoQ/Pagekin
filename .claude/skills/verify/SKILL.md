---
name: verify
description: 在真实 Electron 里驱动书童做实机验证：截图、复现界面缺陷、跑 redesign 场景、测启动耗时与内存、读只读诊断。Use for real-app verification of Pagekin (书童) - screenshots, reproducing UI bugs, running redesign scenarios, startup timing, idle memory, read-only DOM and console diagnostics.
---

# verify

驱动脚本是 `scripts/redesign/drive.mjs`。它用 Playwright 的 `_electron` 启动当前工作树的构建产物（`electron .`），每个会话（一次冷启动）一个全新的隔离目录，模型调用默认走本机假服务。只有带 `--real-model` 跑 `real-*` 场景时，请求才发往所选服务商（默认硅基流动）。单跑一个场景就是只含这个场景的会话。

窗口开在屏幕外，不抢焦点，不打扰正在用电脑的人。不碰 `%APPDATA%\ai-novel-writer` 与 `%APPDATA%\ai-novel-writer-data`（macOS 为 `~/Library/Application Support/ai-novel-writer*`），也不碰维护者正在运行的书童。

## 启动前

在要验证的工作树根目录依次运行。Windows 用 Git Bash（Bash 工具）。`cmd //c` 是 Git Bash 的写法，在 PowerShell 里它只打开一个提示符、不执行命令；在 PowerShell 里要写成 `cmd /c`。

```bash
fnm exec --using=22.23.1 -- cmd //c pnpm install --frozen-lockfile --ignore-scripts
fnm exec --using=22.23.1 -- node node_modules/electron/install.js
fnm exec --using=22.23.1 -- cmd //c pnpm build
```

macOS 没有 `cmd`，在终端里直接调 `pnpm`：

```bash
fnm exec --using=22.23.1 -- pnpm install --frozen-lockfile --ignore-scripts
fnm exec --using=22.23.1 -- node node_modules/electron/install.js
fnm exec --using=22.23.1 -- pnpm build
```

- 驱动直接 import 应用里的 `.ts`，要 Node 自带的类型剥离。本机默认 Node 不一定满足，统一用 fnm 的 22.23.1 跑驱动。版本不对时驱动报错并给出这条命令。
- 驱动加载的是 `dist/` 与 `dist-electron/`，改了 `src/` 或 `electron/` 必须重新 `pnpm build`。未启用构建校验且没构建时驱动退出码 2 并提示先构建；启用 `--verify-build`（或传入 `--build-manifest`/`--expected-sha`）时缺少构建产物返回 `BUILD_MISMATCH`，退出码 1。
- `better-sqlite3` 是 Node-API 预编译包，vitest 与 Electron 共用同一份二进制，跑测试和驱动之间不用切换。

## 构建清单、驱动命令与统一证据校验

正式或跨宿主验收前，先确保工作树干净并生成构建清单，再把 `--build-manifest` 与 `--expected-sha` 传给 `drive.mjs`，跑完后统一用 `scripts/evidence/verify-evidence.mjs` 裁决（细则见 `docs/quality/evidence.md`、`docs/quality/product-contracts.md`）：

```bash
fnm exec --using=22.23.1 -- node scripts/evidence/build-manifest.mjs generate --repo <目标工作树，默认 .> --out .runtime/build-manifest.json --build-id "<build-id>"
fnm exec --using=22.23.1 -- node scripts/redesign/drive.mjs --scenario <名称> [--theme light|dark] [--out <目录>] [--dump-dom] [--console] [--video] [--app-root <目录>] [--real-model] [--build-manifest <路径>] [--verify-build] [--expected-sha <40位SHA>] [--target-kind source-dev-build] [--host agy|codex|claude] [--check-dialog-visibility] [--require-dialog-visible]
fnm exec --using=22.23.1 -- node scripts/evidence/verify-evidence.mjs --repo <与生成清单一致的工作树> --sha <40位SHA> --profile <验收配置> --platform <win32|darwin> --arch <x64|arm64> --themes <light|dark|light,dark> --evidence-dir <目录> --build-manifest .runtime/build-manifest.json --host agy --json
```

改动业务或准备提交 PR 前，同时校验产品行为契约与改动规模：

```bash
fnm exec --using=22.23.1 -- node scripts/quality/run-product-contracts.mjs
fnm exec --using=22.23.1 -- node scripts/quality/check-change-scope.mjs --base origin/master --head HEAD
```

- 参考文件里的命令都省略了前缀，运行时补上：`node …` 前加 `fnm exec --using=22.23.1 --`；`pnpm …` 在 Windows 的 Git Bash 里加 `fnm exec --using=22.23.1 -- cmd //c`（`fnm exec` 找不到 `pnpm.cmd`，直接写 `pnpm` 会报 program not found），macOS 加 `fnm exec --using=22.23.1 --`。
- 不带参数运行 `drive.mjs` 会打印全部场景名，退出码 2。场景定义在 `scripts/redesign/*-scenarios.mjs`。
- `--theme` 默认 `light`（浅色），`dark` 为深色。界面类改动浅色、深色各截一次。
- `--out` 默认 `.runtime/redesign-baseline/`。batch 线按任务书指定的截图目录传。
- `--dump-dom` 在每个截图点另写 `.dom.html` 与 `.aria.yml`。`--console` 写渲染进程、主进程与假模型的日志。排查时两个一起开。
- `--video` 录屏，要本机有 `ffmpeg`。
- `--app-root` 指向另一个已构建的工作树，用同一个驱动测 trunk 与 head。只支持 RD-10 起的构建。指向其他工作树时，必须把同一工作树路径作为 `--repo` 同时传给 `build-manifest.mjs generate` 与 `verify-evidence.mjs`，否则会触发 `BUILD_MISMATCH`。
- `--build-manifest` 与 `--expected-sha` 在启动 Electron 前核验产物哈希、干净工作树与提交 SHA；不匹配直接返回 `BUILD_MISMATCH` 且不启动应用。`drive.mjs` 的 `--allow-dirty` 仅用于非正式本地调试；正式验签要求干净工作树并重新生成构建清单，因为 `verify-evidence.mjs` 没有对应放行参数，始终拒绝 `dirty` 清单。运行 `verify-evidence.mjs` 时须传入与实机运行一致的 `--platform`、`--arch`、`--themes`（默认值为 `win32`/`x64`/`light`，在 macOS 或深色主题下不显式传参会导致 `BUILD_MISMATCH` 或场景集合不匹配）。
- `--check-dialog-visibility` 校验当前已打开 `.paper-ink` 弹窗的非零边界、1280px 宽度预算、视口裁剪与防遮挡（若当前无打开弹窗则放行）；`--require-dialog-visible` 在此基础上强制要求至少存在一个可见弹窗，未打开弹窗时直接判失败。
- `--real-model` 只用于 `real-*` 场景。用 `REAL_MODEL_PROVIDER` 选择 `siliconflow`、`deepseek` 或 `gemini`。从 `REAL_API_KEY` 或对应的 `SILICONFLOW_API_KEY`、`DEEPSEEK_API_KEY`、`GEMINI_API_KEY` 读取密钥，不要打印。改动模型传输、思考预算/中断保护、流式拼接或定稿结构化后处理时，连接诊断、封面生成等轻量 `real-*` 场景仅证明连通性与鉴权可用；实机验收必须至少跑通（`exit 0`）1 个走默认 UI/IPC 入口、覆盖受影响最重负载阶段（长章正文、审稿、蓝图反推或定稿后处理）的 `real-*` 场景。

## 输出

在 `--out` 目录下：

- `<场景>-<主题>.png`：截图，1440×900。
- `<场景>-<主题>.json`：结果数组，每个截图点一项。包含 `measured`、`error`、三态 `externalRequestsState`（`CLEAR`/`DETECTED`/`UNKNOWN`）与脱敏 `provenance`。
- 失败时另有 `<失败场景>-<主题>.failure.png`、`.dom.html`、`.aria.yml` 和 `<会话>-<主题>.console.log`，隔离目录保留以便排查。

## 退出码

`drive.mjs` 退出码：

- 0：全部通过。
- 1：有场景失败、`BUILD_MISMATCH`（含启用 `--verify-build` 或传入 `--build-manifest`/`--expected-sha` 时缺少构建产物），或会话结束检查没过（`externalRequestsState` 非 `CLEAR`、存在 `residualProcesses`、`externalWrites` 或 `quit.forced` 强杀退出）。
- 2：参数错误、场景名不对，或未启用构建校验时目标工作树没构建。
- 3：未跑。场景声明的前置（平台、夹具环境变量、主题）不齐，没有启动应用；stderr 写了缺什么、怎么设。哪些场景有前置见 `references/driver.md`。

`verify-evidence.mjs` 统一裁决退出码：`0 = PASS`、`1 = FAIL`、`2 = UNVERIFIED`（仅 `0` 可推进，见 `docs/quality/evidence.md`）。

退出码 1 先看结果 JSON 的 `error`，再看 `.failure.png` 和 `.console.log`。不要只凭退出码 0 宣称验证通过，还要看截图。`--real-model` 退出码非 0 或最终落库产出条目数少于输入夹具期望总数（例如 14 个角色仅恢复 13 张卡）一律维持 **FAIL** 裁决，严禁定性为「温和降级」或「模型偶发波动」；在从 `.console.log` 及隔离目录 SQLite 提取出供应商原始响应与具体校验错误前，仅可将**根因归属**记为「未定位」（不得据此把已观测到的 `FAIL` 裁决降格为 `UNVERIFIED`，也不得归咎于外部模型）。

## 截图规则

- 每张截图都用 Read 工具亲自看，不只看退出码和 `measured`。
- 面向维护者的界面改动，除自己用 Read 核对外，还必须将本轮关键浅色、深色实机截图直接展示给维护者验收（在 Antigravity 中将关键 PNG 复制到当前对话的 artifact 目录后，写入 `UserFacing: true` 的看图汇总 artifact 并在回复中附链接，配一句中文说明验证点与控件位置，禁止只回复「实机截图已核对」的纯文字代替发图）；发图与后续审计并行，不阻塞审查。
- 截图说明逐项写出画面上每个动态值的期望值，并和同屏其他值互相核对。动态值指时间、计数、章号、字数、进度这类会随数据变化的值。
  - 反例：batch10 #600 的一屏里有两个时间，相差 8 小时。验收只看了文案长短，没有核对两个时间是否一致，缺陷被放行了。
  - 写法：「<位置 A> 的 <值>：期望 X，实际 X；与 <位置 B> 的同一值 X 一致」。同一事件在两处显示的时间、同一计数在标题和列表里的数目、当前章号在各处的显示，都要两两对上；同时必须将最终落库/展示条目总数与输入夹具或用户请求的期望总数逐项对账（防止同屏两处均显示 13 而掩盖丢卡 1 张）。
- 改界面的 PR，浅色、深色各一张。宽度敏感的改动加跑 1280 宽的场景（见 `references/rd-review-scenarios.md` 的 `rd10-widths`）。
- 比较前后截图，先确认同一场景连续跑稳定，再谈差异。做法见 `references/measurement.md`。

## 什么时候读哪份参考

| 要做的事 | 读 |
|---|---|
| 统一证据校验、构建清单与三态外连规则 | `docs/quality/evidence.md` |
| 产品行为契约、改动规模与防弱化门禁 | `docs/quality/product-contracts.md` |
| 人机决策边界、决策卡与六态问题处置 | `docs/quality/maintainer-decisions.md` |
| 治理规则到结构门禁总表 | `docs/quality/enforcement-table.md` |
| 按 10 大产品功能区查当前全量实机验证场景（含 1.5.6 至 1.6.2 新增功能）与双主题截图清单 | `references/feature-map.md` |
| 查参数细节、结果 JSON 每个字段、会话结束检查的范围、只读诊断、改页面对象或假模型 | `references/driver.md` |
| 找纸墨外壳某一页的现成场景（流程脊、运行侧页、书房、设定、设置、架构、角色、蓝图、正文、作品资料页） | `references/rd-stage-scenarios.md` |
| 键盘、英文界面、宽度、对比度、标签菜单这类横跨页面的场景 | `references/rd-review-scenarios.md` |
| 某个已修 issue 的回归场景（#382 起） | `references/issue-scenarios/<短名>.md`，用法见 `references/issue-scenarios.md` |
| 截图可重复性、启动耗时、空闲内存、页面内计时 | `references/measurement.md` |
| `baseline-all` 的 8 个基线场景 | `references/baseline-scenarios.md` |

参考里没写到的场景，以 `scripts/redesign/*-scenarios.mjs` 的源码为准。

新加场景时只新建文件，不改共享文件：
- 场景写进新的 `scripts/redesign/<短名>-scenarios.mjs`，导出名以 `_SCENARIOS` 结尾。驱动自动收进同目录的场景文件，不用改 `drive.mjs`。两个文件定义同名场景时，驱动报错并写出两个文件名。
- 修 issue 的场景，说明写进新的 `references/issue-scenarios/<短名>.md`，每个场景一行。旧的单文件说明已拆分，不再往 `references/issue-scenarios.md` 里加场景条目。
- 场景的前提写进 `requires`：只能在某个平台跑写 `platform`（`process.platform` 的值，如 `'win32'`），要环境变量写 `env`，要主题写 `theme`。不在 `setup`、`run`、`after` 里自己判断平台再报错，否则驱动在别的平台上会启动应用后算失败，而不是列为未跑。说明行同样写明这些前提。两条约定由 `scripts/redesign/__tests__/` 下的测试检查，细则见 `references/issue-scenarios.md`。

## 提交本 skill 的改动

`.claude/` 在 `.gitignore` 里，提交要用 `git add -f .claude/skills/verify`。
