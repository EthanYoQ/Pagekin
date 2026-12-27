# 匿名使用统计：主进程按周汇总，只发约定好的字段

2026-12-12，#1225。2026-12-13 改名，#1253。

状态：已接受。

## 改名（2026-12-13）

对作者显示的名字从「匿名使用统计」改成「参与软件改进计划」，按钮从「知道了」「关闭统计」改成「参与」「不参与」。原来的弹窗读起来像已经在发，点了按钮才开始这一点看不出来；「统计」「收集」也容易让人误会和担心。改后的名字写明这是自愿参加的。

- 简短说明里只讲目的、频率和不发送什么。版本、系统、章数区间等概况、新用户进度、首次连接失败的类别、首次测通生成模型和 Cloudflare 的连接记录，写在「查看详细内容」和 FAQ 里。不写「只发送功能使用情况」「完全匿名」这类和实际不符的话。
- 「查看详细内容」在参与之前就列出新用户另发的全部选项，不等到发生后才显示。没参与时还没有记录，每周那份里用过的功能全是 false、章数是 0，所以标题写明是示例，不说成原文。
- 界面和用户文档不写接收地址，测试守住这一条。
- 代码、文件、通道和配置里的名字不改，发送的内容和触发条件也不改。已经选过的人保持原来的选择，不再询问。

下面写的「知道了」对应现在的「参与」。「关闭」分两处：弹窗里原来的「关闭统计」，现在叫「不参与」；参与以后再关掉，现在叫「退出」。

## 背景

维护者要知道哪些功能有人用、用户怎么搭配 AI 写作、新用户卡在哪，同时不能带出作品内容和身份。接收端见 `workers/usage-stats/`（#1226）。

## 决定

- **报告格式只有一处定义**：`src/shared/usage-report.ts`。软件、接收端和「查看内容」都用它。每个字段只能是枚举、版本号、周次或是否，放不下自由文字。要加字段先升格式版本，旧格式照收。给已有字段加选项不升版本，但旧接收端会拒收新选项，软件收到 400 就丢弃那份报告，所以先部署接收端，再发布软件。系统这一项的 `linux` 就是这样加的（2026-12-13）。
- **主进程是唯一的记录方**：状态在全局数据目录的 `usage-stats.json`，不存时间线，只存当周功能标记与用于计算分桶/倾向/主导类别的临时周内计数（跨周清零、退出即删，不对外发送原始次数）。功能是否用过，从 IPC 处理器成功返回的结果推出（`electron/services/usage-stats/events.ts`）。渲染端仅由 4 处显式上报封闭枚举标记：知识库搜索、导出、行内 AI 采纳与行内 AI 放弃（均不传正文）。
- **只记作者发起的操作**：批量创作里的每一章、定稿后自动入库、合并后自动复查（旧版叫复验）都不算。
- **第一次测通也算一步**（2026-12-13，#1250）：`newcomer_step` 的 `step` 加 `model_connected`，看新用户里有多少人真的把模型连通。只认 `llm:test-connection` 对生成模型返回成功；兼作检索或重排的模型，这个通道测的不是生成，不算。和存好模型互不影响，谁先谁后都记。和第一次失败的类别是两份报告，先失败后测通就各发一份，说明里要分开写。范围和其他各步一样，只限新用户，每人一次，不带次数、服务商和模型名。
- **没有设备编号**：每份报告带一个一次性随机号，供接收端去重。发送成功后作废。新用户的各步各用一个随机号，彼此连不起来。
- **先说明，作者自己开启才开始**：配置里没有 `usageStats` 就弹说明。点「知道了」，或在「设置 → 关于与更新」里打开开关，才开始；在那之前不记、不落盘、不发。按 Esc 不算回答，下次启动再问。这项选择只能经 `usage-stats:choose` 改，`config:set` 会忽略它。
- **拿不准就不发**：不是中文界面、配置读不出、不是正式安装包、设了 `AI_NOVEL_APP_DATA_HOME`、换了用户数据目录，都整体停用。构建满 365 天的版本当作已停止：不问、打不开、不记、不发。
- **用 Node 的 `fetch` 发**，不用 Electron 的 `net`。Node 的网络栈不带 Chromium 的 Cookie，也不处理 `NEL`、`Report-To` 这类回复头，不会另外上报网络错误。`User-Agent` 固定为 `Pagekin`，不跟随跳转。
- **回复怎么处理**：204 作废随机号；410 永久停发，配置里的 `usageStats` 记成 `stopped`，重启和开关都不能恢复，排着队的其余报告不再发；429、5xx、断网、超时和没约定的回复，下次启动原样重发；其他 4xx 丢弃。同一份报告每次启动只试一次，一份一份依次发。每周报告只留最近一份没发出去的；一直开着没重启，过完一周也会发。
- **设置随周存下**：版本、系统和模型设置记在当周的记录里，升级后才发的上一周仍报当时的版本。
- **关闭或停止后立刻删除本机文件**，关闭时还会掐断正在发的请求。文件被占用删不掉时，回到窗口或下次启动时再删；是作者自己关闭的，界面照实提示。关了再开不再当新用户。
- **细化首次连接失败类别并补上架构与蓝图两步，2026-12-24，#1448。** `first_connection_failure` 的 `failure` 在保留 `credential`、`timeout`、`unreachable`、`proxy`、`provider`、`other` 的同时，按 `connectionAdvice` 与 HTTP 状态码细分出 `no_balance`、`model_not_found`、`address_not_found`、`web_page`、`rate_limited`、`not_enabled`、`server_error` 七类，`connectionFailureOf` 先查错误码与说明键再回退到状态码。`newcomer_step` 的 `step` 增加 `architecture_generated` 与 `blueprint_generated`，只在从设定往后 AI 生成架构（前提、世界观、采纳生成的角色架构与生成大纲）或生成章节蓝图成功落库时记一次，作者手改、导入已有原稿反推与已定稿缺蓝图章补反推都不算。「查看详细内容」在参与前列出全部新旧选项。这次只扩充格式 1 的枚举，不升格式版本，按上文规则先部署并核验 Cloudflare Worker 接收端兼容新旧枚举，再合入客户端改动。
- **升级至格式 2（FORMAT_2）并保留格式 1 兼容，2026-12-26，#1470。** `USAGE_REPORT_FORMAT_VERSION` 升至 `2`，`USAGE_REPORT_FORMATS` 同时保留 `{ 1: FORMAT_1, 2: FORMAT_2 }`，旧客户端发出的格式 1 报告与本地升级前队列中未发出的格式 1 报告至少继续接收 12 个月；D1 表结构（`WITHOUT ROWID`）与 `USAGE_REPORT_MAX_BYTES = 4096` 保持不变，`src/shared/usage-report.ts` 保持零外部导入，`workers/usage-stats/export-summary.mjs` 对 `format_version IN (1, 2)` 统一按 `k >= 10` 向下取整十导出。
  - `FORMAT_2` 周报在保留全部格式 1 字段的基础上新增 14 个全封闭枚举/分桶字段：`primary_work_mode`、`weekly_finalized_chapters`、`longest_work_chars_bucket`、`writing_skill_tier`、`used_continuity_check`、`used_foreshadowing`、`used_blueprint_inference`、`used_postprocess_regen`、`weekly_furthest_stage`、`revision_outcome`、`inline_ai_outcome`、`dominant_inline_action`、`dominant_generation_failure`、`import_outcome`。其中 `longest_work_chars_bucket` 与 `longestWorkChapters` 保持同口径，仅按每章权威非导入定稿章节统计字数；`weekly_finalized_chapters` 仅计新增定稿，不计幂等重放（`replayed: true`）；`primary_work_mode` 仅在无导入记录且作品已有实质创作活动（架构、蓝图或草稿）时记为 `original`，刚创建的空项目不计入；`writing_skill_tier` 轻量校验非符号链接 `SKILL.md`（作品内目录经安全文件层）并解析 `.pagekin-bundle.json` 的 `files` 长度区分 `custom_bundle` 与 `custom_single`，缺失、空目录、损坏清单或失效绑定记为 `none`；`dominant_generation_failure` 由 `observeUsage` 捕获预检与执行抛错（含 `error.receipt`）及非取消的 `outcome.status === 'incomplete'` 失败结果（排除正常多段续写 `finishReason === 'length'` 且无 `failureCode` 的情形，忽略 `*_CANCELLED` 取消码，`ROOT_BUDGET_EXHAUSTED` 归入 `timeout_or_network`），不记录任何原文与错误堆栈；行内 AI 的采纳与放弃由编辑器经 `usage-stats:mark-used` 上报封闭枚举标记，不传正文。
  - `FORMAT_2` 的 `newcomer_step` 新增三个互斥首书模式节点：`first_project_original`、`first_project_imitation`、`first_project_manuscript`，每名新用户最多只发第一次触发的一种模式。
  - `parseUsageState` 无损迁移旧版格式 1 的 `usage-stats.json`，完整保留 `enabledMonday`、`longestWorkChapters`、`sentNewcomerReports` 与 `outbox` 中待发报告，仅对新增字段补默认初值。按既有上线顺序，先部署并核验支持格式 1 与格式 2 的 Cloudflare Worker 接收端，再合并客户端代码。
- **格式 2 的 `import_outcome` 增量补充 `mixed`，2026-12-27，#1511。** `FORMAT_2.weekly.import_outcome` 在保留原有 `'none'`、`'completed'`、`'failed_or_abandoned'` 的前提下增量补充 `'mixed'`，避免同一周内既有失败或取消又有成功时被 `'completed'` 掩盖，同时保持旧 `FORMAT_2` 报告与本地待发 `outbox` 完全兼容、不升格式版本。`workers/usage-stats/index.ts` 直接复用 `src/shared/usage-report.ts` 的 `acceptUsageReport`，`workers/usage-stats/export-summary.mjs` 通过 `json_each` 自动聚合新枚举值；按本 ADR 既定发布顺序，须先构建并部署更新后的 Cloudflare Worker 接收端（`pnpm run build:usage-stats-worker` + `wrangler deploy`），再发布包含该枚举的桌面端版本，以免旧接收端对 `'mixed'` 周报回 400。

## 测试怎么连

测试、实机场景和开发运行默认停用统计，不会连正式地址。`AI_NOVEL_USAGE_STATS_TEST_ENDPOINT` 只接受 `http://127.0.0.1` 开头的地址，设了就只发到那里。

## 不做

- 对外报告不包含原始使用次数、时长和先后顺序（本机 `usage-stats.json` 为计算分桶、倾向与主导类别临时保存当周计数，跨周清零、退出或停止即删，不作为原始计数发出）。
- 不提供「删除已发出的报告」：服务器上分不出是谁的。维护者 2026-12-13 决定界面和 FAQ 不写这一句，因为容易误解；FAQ 写明原始报告满 90 天后删除。
