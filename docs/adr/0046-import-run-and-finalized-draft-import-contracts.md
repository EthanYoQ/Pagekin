# 导入运行与定稿草稿导入的共享契约

2026-11-26，注释清理（#852）第 3 个 PR（src/shared）。

## 背景

`import-run.ts`、`import-generation.ts`、`import-global-facts.ts`、`import-fill-empty.ts`、`finalized-draft-import.ts` 定义导入运行的阶段、冻结的来源快照与收据。注释记录了哪些字段只在主进程、哪些对渲染端安全。

## 决定

导入运行的来源清单、授权与身份只留在主进程；渲染端拿到的是有界、安全的显示视图。作者原稿导入要把确认绑到被检查的章节清单与权威指纹，并在提交事务里复核。反推结果写进设定、文风与蓝图一律只补空白，不论用途和导入目标（2026-11-28，#855 后续）。下面按文件列出各条口径。

## 共享层口径（注释清理 #852 第 3 个 PR，src/shared）

### `src/shared/finalized-draft-import.ts`

- `expectedAuthorityFingerprint`：作者原稿预览时冻结，提交事务里复核（原文：Frozen during author-manuscript preview and rechecked in the commit transaction.）
- `expectedManifestFingerprint`：把确认绑定到被检查的那份章节清单（原文：Binds confirmation to the exact inspected chapter manifest.）
- `expectedCommitManifestFingerprint`：把收据绑定到本次操作写入的恰好那批新增章节（原文：Binds the receipt to the exact new-only chapter subset written by this operation.）

### `src/shared/import-fill-empty.ts`

- `ImportFillField`：只补空白：每个可补字段按类型判空，非空且与反推值不同的进建议。
- `FILL_RULES`：suggest=false：导入章数不是作者计划的总章数，只在项目总章数为空或仍是建库默认值时补上，不当作建议。
- `projectDefault`：总章数 100、每章 3000 字、三幕结构、第三人称有限是建库时 project_core 的列默认值。项目里的值等于它就算空白，反推值照补（维护者 2026-11-28 选定）。作者有意设成同样的值也会被补上，这是接受的后果，而且只在导入的只补空白写入里生效。只用来判断项目现值，反推值碰巧等于默认值时仍算反推结果。

### `src/shared/import-generation.ts`

- `IMPORT_SLOT_MAX_REQUESTS`：一个导入 slot 最多发出的请求数（含推演、语法修复和补卡）。主进程按请求序号核对，根的额度更大也不能超过。
- `ImportGenerationSlot`：持久的导入检查点，绝非渲染端选定的生成根（原文：A durable import checkpoint, never a renderer-selected generation root.）

### `src/shared/import-run.ts`

- `ImportCoreWriteMode`：导入运行一律 fill-empty（2026-11-28，#855 后续）：非空字段不动，不同的反推值进 suggestions，已有蓝图的章不调模型、不改动。维护者原话：「继续导入」「重新开始」一律只补空白，不会再丢作者手改的设定。对话框新建的项目除 `projectDefault` 列出的四项外都是空白，又没有蓝图，所以首次导入的结果与原来的整体写入一致；导入运行不再冻结写入模式，也不再带导入目标。replace 只剩直接提交全局事实的通道使用。
- `IMPORT_STAGE_PLANS`：阶段顺序由运行用途、冻结的 `authorInference` 与 `blueprintsBeforeGlobal` 选项决定；新运行统一在 `import_effect_ledger` 冻结 `blueprints-before-global` 选项，按 `style → blueprints → global → refresh → completed` 执行，使全书花名册聚合与补卡建立在全书蓝图之上，升级前在途旧运行无此账本行仍沿用旧顺序。作者原稿的反推放在后处理之后，知识库里已经有定稿正文。
- 蓝图分批、持久收据与仓库检查点共用的规范身份（原文：Canonical identity shared by blueprint batching, durable receipts, and repository checkpoints.）
- 存储提交前与渲染端重放共用的绑定检查（原文：Common binding checks used before storage commit and renderer replay.）
- `ImportSourceDisplayMetadata`：仅作显示的来源事实，路径、授权、凭据与服务商数据一律禁止（原文：Display-only source facts. Paths, grants, credentials, and provider data are forbidden.）
- `ImportSourceFileIdentity`：外部文件授权签发时捕获的别名，仅主进程用（原文：Main-process-only aliases captured while the external file grant is issued.）
- `sourceIndex`：主进程来源列表的下标，绝不由渲染端输入（原文：Index into the main-process source list; never supplied by renderer input.）
- `sourceChapterNumber`：单个来源内稳定的章归属（原文：Stable chapter affiliation within one source.）
- `content`：项目自有的冻结快照，外部授权有意不持久化（原文：Project-owned frozen snapshot; external grants are deliberately not persisted.）
- `ImportRunChapterSnapshot`：对渲染端安全的冻结章节快照，来源归属仍仅主进程（原文：Renderer-safe frozen chapter snapshot; source affiliations remain main-process-only.）
- `sourceIds`：与 sourceDisplay 对齐的每来源不透明 ID，仅主进程（原文：Opaque per-source IDs aligned with sourceDisplay. Main-process only.）
- `sourceFingerprints`：与 sourceIds 对齐的每来源指纹，用现行算法对单个来源 ID 计算，仅主进程。原注释称它为旧算法（Legacy），有误；旧算法的是 `legacySourceFingerprints`（2026-12-05，#872）。
- `authorityFingerprint`：作者原稿必填，从只读项目预览冻结（原文：Required for author manuscripts; frozen from a read-only project preview.）
- `expectedManifestFingerprint`：作者原稿必填，把确认绑定到被检查的章节清单（原文：Required for author manuscripts; binds confirmation to the inspected chapter manifest.）
- `authorInference`：作者原稿：「同时反推设定、架构、角色和蓝图」，创建运行时冻结。
- `ImportChapterTargetStatus`：对渲染端安全的检查元数据，章节正文与来源身份留在主进程内存（原文：Renderer-safe inspection metadata. Chapter content and source identities stay in main memory.）
- `targetStatus`：持久项目账本给目标章分过类之后才有（原文：Present once the durable project ledger has classified the target chapter.）
- `previewRemaining`：有界持久预览才有，旧的内存检查可省略（原文：Present for bounded durable previews; legacy in-memory inspections may omit it.）
- `authorInference`：「同时反推设定、架构、角色和蓝图」，创建运行时冻结。
- `ImportNovelFileSelectionRequest`：当前项目选择把解析绑到一个冻结的项目租约，早于读任何来源（原文：Current-project selection binds parsing to one frozen project lease before any source is read.）
- `manifestFingerprint`：作者原稿快照只暴露恢复其已确认提交所需的哈希（原文：Author-manuscript snapshots expose only the hashes needed to resume their confirmed commit.）
- `authorInference`：作者原稿：创建运行时冻结的「同时反推设定、架构、角色和蓝图」。
- `unfinishedSourceDisplay`：仍需用户重新授权的来源的安全显示事实（原文：Safe display facts for sources that still need user reauthorization.）
- `inspection`：由主进程冻结清单派生的、有界且渲染端安全的视图（原文：Bounded renderer-safe view derived from the main-process frozen manifest.）

## 主进程口径（注释清理 #852 第 6 个 PR，electron）

### `electron/controllers/__tests__/generation-controller.test.ts`

- `index`：导入后的冻结历史原样带着原作品号：只有原作品号能在索引里认出它。

### `electron/controllers/__tests__/import-controller-persistence.test.ts`

- 重选同一来源应续接已存的英文运行，即便界面换成中文并签发新运行号。（原文：An ordinary re-selection uses a fresh UI run id and current Chinese UI locale, but matching source identity must resume the durable English run.）

### `electron/controllers/__tests__/kb-controller-project-context.test.ts`

- 导入运行的授权与收据校验（#474 B1）：先于写入抛出的与知识库交回的码都按导入运行的语言说明。

### `electron/controllers/import-controller.ts`

- `defaultFileIdentity`：原文件身份仅留在主进程内存，项目持久化只接收加盐 HMAC。（原文：Raw identities never leave main-process memory; project storage only receives a salted HMAC.）
- `selectedFileIdentity`：解析所选文件的路径在安全文件层之前，系统拒绝时 Node 只给错误号。
- 作者原稿只存正整数章号。导入新作品和当前作品都在目标作品的会话中选稿。原稿和候选边界保留在主进程的限时检查中。渲染端只拿到来源序号、页码、行号、节选、操作和完整的章号清单。复核时只接受这次检查提供的选项，不能指定新的正文或删改范围。
- 第 0 章、序章、引子、楔子等需要作者指定去向。可以把原题和正文放在本次实际新增的第 1 章开头，或先单独确认为创作资料。原稿只有明确序章、只从后面的章节追加，或已有第 1 章且合并后与定稿不一致时，只能转存。续导同一母稿时，若原前文与第 1 章组合后能通过现有定稿判重，作者也可选择核对已有前文。第 1 章只作为重复项，不重复写入或覆盖。序章不占章号，续写、反推和导出仍按正文章号处理。独立序章作为可编辑章节留待另案。
- 转存沿用创作资料的同名冲突处理，保留同名旧文，重试复用同文。回读副本全文一致且索引就绪后才允许继续。从 EPUB 转存的片段以纯文本 .txt 命名。转存成功后资料可从知识库取回，不随正文导出。后续取消或正式章节提交失败不会撤销已经确认的资料。
- 有书头、可疑大纲或分隔线时，作者核对实际范围。保留原文和跳过由作者选择。分章使用原稿中的位置。把疑似标题改回正文时，保留缩进、空行和换行符。成对围栏内的示例和引用不作章界。未闭合的围栏符不影响其后的章界。真正重号、空章、非法标号或缺章需要先解决，不能重排成从 1 开始的连续正号。
- 无号原稿中的卷首疑句和明确章节旁的无号独立文件可由作者确认作为正文或转存。真正的空文件和只有空白的原稿须明确提示文件名，整组重新选择，不允许跳过后错用其他来源的内容。
- 卷首不作为正章有正文的证据。所有正章都只有标题时，保留各自的核对项。首行标题改回正文后，按原位拼到下一处确认的章界，沿用后者的章名与章号。原稿跨页时，作者可将下一页内容接到独立章名页，也可指定跳过目录的正文起点。重新选起点或既有定稿发生变化后，原来无法继续执行的并入决定回到待选，章节预览按撤回后的原文重新计算。
- 每次核对产生新的确认凭据，原凭据不再有效。准备时复核同一窗口、作品会话、检查和决定，仍按权威定稿及清单指纹核验。写入正章沿用提交事务和效果收据。既有持久运行从已冻结的来源和章节恢复，不重切已完成来源。
- 作者原稿、参考书和独立样章共用数字解析。读入全角数字、逐位中文数字、带单位的中文数字，保留明确的原正号。参考书和样章按来源阅读顺序取样。原章号逆序或重复时，参考书源内定位使用阅读次序，避免排序后标题与原文错位。
- EPUB 解包时区分文档标题与包内文件名。同页多处同级章标题按阅读顺序核对，排版缩进和纯图片页不计作正文。没有标题时，文件名只供展示，不用它推断章号或同书前缀。正文也无章界时按阅读顺序编号。来源标记只用于本次解析，不进入定稿或恢复记录。
- 文件名与明确的 EPUB 页标题优先采用框外标号，框内和框外按相同规则取最早成立的章号，后续副题不能覆盖主号。同批文件或同一本 EPUB 只比较主号之前的前缀，忽略排序号和大小写。不能将去掉排序号后余下的单个数字当成零章。“雨城 第12章 的士司机”取 12。前缀和零号后的“的”可能表示说明文字，需要同书前缀佐证。没有系列证据时，带英文前缀的文本文件名仍采用独立的 Chapter 正整数标号，EPUB 沿用页序。孤立的英文说明短语中提到序章或零号不构成拒绝整份原稿的依据。
- `hasChapterHeadings`：如果内容中没有匹配到任何章节标题，则整文件视为一章
- 选择、限量读取和检查合为一次主进程操作，对外只给检查令牌及安全展示信息。（原文：Selection, bounded reading, and inspection are one main-process operation. The renderer receives only the final inspection token and safe display facts.）
- 重选按来源身份续接未完成运行，解析文案及失败均沿用持久化运行的语言。（原文：An ordinary selection may discover an unfinished run by source identity even when the renderer supplied a fresh run id and a changed UI locale. From this point onward, the durable run owns user-facing parsing copy as well as persisted failures.）
- `numbered`：预览编号仅供渲染层展示，稳定全局章号由 SQLite 按来源及源内章号分配。（原文：Preview numbers are renderer-only. Stable global numbers are assigned later from (opaque source id, source-local chapter number) in SQLite.）

### `electron/controllers/import-run-failure.ts`

- `importErrorLocale`：导入的运行语言来自请求或运行记录，界面语言取主进程配置。

### `electron/knowledge-base.ts`

- `importReferenceText`：稳定来源身份只用于参照导入，普通文本与定稿导入继续沿用各自身份规则。（原文：Reference-import-only seam with a stable identity; ordinary/finalized text keeps legacy behavior.）

### `electron/migrations/baseline-schema.ts`

- `importRunColumns`：早期导入表分次引入字段，升级既有库须补齐租约和清单约束。（原文：Import-run columns were introduced incrementally during pre-release development. Existing project databases must receive the same lease and manifest invariants.）

### `electron/migrations/m04-import-effect-ledger.ts`

- `applyM04ImportEffectLedger`：中央事务负责 M04 和版本推进，旧完成字段须逐字节保留作证据。（原文：The central runner owns the transaction and user_version. Old completion fields remain byte-for-byte evidence.）

### `electron/repositories/__tests__/import-run-author-inference-integration.test.ts`

- `runRemainingStages`：照导入对话框建的工作流，按运行冻结的阶段表从当前阶段一路跑到完成。

### `electron/repositories/__tests__/import-run-author-inference.test.ts`

- `authorRunAt`：作者原稿已定稿后，把运行推到某个反推阶段。

### `electron/repositories/finalized-draft-import-repository.ts`

- `deletedChapterNumbers`：留有删除收据的章号：这些章的缺口是作者删掉的，不是误导入。
- `FinalizedDraftImportRepository`：导入小说的不可分割数据库提交：正文、finalized 草稿与发布 outbox 要么全部 成功，要么全部回滚。operationId 只允许重放完全相同的规范化载荷。

### `electron/repositories/import-global-facts-repository.ts`

- `ImportGlobalFactsRepository`：导入配置、非角色架构及名单事实必须原子提交。（原文：Atomic import seam for config, non-character architecture and roster facts.）
- 历史 ACK 只证明当时提交的操作，不能证明当前项目仍是相同事实。（原文：Historical ACK only: proves the saved operation, not the current project facts.）
- 已提交的导入效果以只读回执提供权威证据。（原文：Read-only authoritative evidence for a previously committed import operation.）

### `electron/repositories/import-run-repository.ts`

- `RUN_OPTION_STAGE`：运行创建时冻结的选项，占导入账本里的一行，有这一行即选中。 它不是进度：completedBatches 不读它。
- `nextStageForRun`：完成只能走 complete()，所以 refresh 之后没有可推进的阶段。
- `ledgerBound`：快照是提交当时的蓝图。作者之后改或删这些章是正常编辑，收据只和提交账本比。
- 载荷、谱系或元数据任何一项校验不过都按收据损坏处理，不重放。
- `chaptersMissingBlueprint`：只补空白的运行只为还没有蓝图的章反推，已有蓝图的章不归本次运行。
- `present`：作者删掉蓝图的章要补回，不算已完成。
- `recordAuthorInference`：evidence_kind 只能取 M04 的四个值；legacy-checkpoint 是现有直接检查点（无收据）用的那个，校验也认它。
- `prepareImportsForBlueprintClearWithinTransaction`：清空蓝图前调用，返回要保留的蓝图提交记录；有导入正在运行时抛 BLUEPRINT_CLEAR_IMPORT_RUNNING。
- `authorManuscriptConflictGuidance`：作者原稿与现有定稿冲突时给作者的说明，带上章节号，按导入运行的语言写。
- `boundImportSlot`：槽位不合法就不可能开过；封存的运行不算。

### `electron/repositories/import-source-identity-repository.ts`

- `sourceId`：来源以位置为主键以支持原位替换，文件别名把重命名后的文件连回同一不透明身份。（原文：Location is primary so replacing a file in place preserves source identity. The file alias links a later rename to the same opaque id.）

### `electron/services/__tests__/import-generation.test.ts`

- `legacy`：master 上一次补卡可以在同一份 delta 里补完所有悬空端点（最多补到 8 张）。

### `electron/services/character-proposal-service.ts`

- 导入角色提议的操作号是 novel-import-global-<导入运行号>；找不到这次运行时分不出用途，界面用通用说法。

### `electron/services/draft-unit-migration.ts`

- 迁移缺少完整冻结章节集时保留旧汇总，不能用部分章节低估可恢复导入。（原文：Preserve legacy or interrupted source aggregates when their complete frozen chapter set is unavailable. Reconstructing from a partial subset would silently undercount a resumable import.）
- 原稿运行可只存新提交章而清单含重复章，缺少不可变快照时保留已有汇总。（原文：Some author-manuscript runs intentionally persist only newly committed chapters while the manifest also includes exact duplicates. Those missing immutable source snapshots cannot be reconstructed safely; preserve the existing aggregate instead of inventing a new value.）

### `electron/services/epub-extraction-service.ts`

- `extractEpubChapters`：EPUB 只按阅读顺序提取文字，图片、样式与阅读器排版不纳入导入。（原文：Extracts only the textual EPUB reading order; images, CSS and reader layout are intentionally ignored.）

### `electron/services/import-generation-source.ts`

- `captureImportGenerationContext`：导入生成的不可变材料须从捕获的数据库读取，渲染层样本无权提供。（原文：Read immutable import material from the captured database, not renderer samples.）

### `electron/services/import-generation.ts`

- `SINGLE_BATCH_STAGE`：批次号固定为 done 的阶段：开树点击的槽位键能用导入号重算。
- `ImportGeneration`：效果归既有导入检查点所有，生成服务只关联相应运行。（原文：Existing import checkpoints own effects; this class only joins their generation runs.）
- 空白回复没有可提交的内容，结构化批次会拆开重发，所以它不单独拒收运行；只有空白、没有一份可用输出时才拒收。 补卡批次失败后渲染端不再发请求（主进程也不再接），这最后一次补卡不拒收运行，它那批人列进缺卡提示。
- 导入运行要停在这一阶段且仍在进行；作者已请求取消时报取消码，渲染端才能如实显示已取消。
- `lineage`：清空蓝图退役了最新的运行，这条根就到头了：重新导入另开一条根，不等旧根上还在途的请求。

### `electron/services/import-inspection-store.ts`

- 每个渲染会话只持有一份待检查结果，重选须撤销先前结果。（原文：One renderer session owns at most one pending inspection; reselection replaces it.）

### `electron/services/import-source-identity-secret.ts`

- `loadApplicationImportSourceSecret`：导入来源 HMAC 密钥属于应用级，项目库不得持有。（原文：Application-level HMAC key. The project DB never receives this value.）

### `electron/services/project-archive-service.ts`

- `PRESERVED_SAFE_ID_FIELDS`：导入效果的命名空间与键由运行号和固定字面量拼成，各行互不相同（receipts 表有唯一约束），校验后保留原值。

### `electron/vector-store.ts`

- `getDocumentIntegrity`：稳定导入须同时复核文档提交行及每个规范分块。没有向量行也算完整，有向量行时才逐行核对。

## 工作流与组件余下口径（注释清理 #852 第 7 个 PR，src/services/workflows 与 src/components 余下文件）

### `src/components/dialogs/ImportNovelDialog.tsx`

- `resumableFailure`：取消的运行也会残留上次的原因，只在失败时显示。

### `src/components/stage/run/ImportSuggestions.tsx`

- `ImportSuggestions`：作者原稿反推只补空白；与已有内容不同的反推结果在这里逐条采用。 列表每次从收据和当前设定算出来，采用过或作者改成一样的不再出现。
- `session`：建议存在这次运行的收据里：同一作品重开后会话换了新的，用当前会话照样能读；换成别的作品就不显示。 只随会话本身变化，设定页改字段不触发重读。

### `src/services/workflows/__tests__/import-failure-copy.test.ts`

- `importStopsAtGenerationBegin`：主进程在生成开始前就以码拒绝这一步；cancelFirst 时作者先点了取消。
- `blueprintFailure`：结构化批次的会话在发请求时就抛出：蓝图推演按批次失败收尾。

### `src/services/workflows/__tests__/import-inference-syntax.fixture.ts`

- `unclosedNovelConfig`：真实模型（DeepSeek V4.1 Flash）的导入推演原文：novelConfig 少了闭合的 `}`。

### `src/services/workflows/__tests__/import-run-orchestrator.test.ts`

- `storedText`：续导入面板按界面语言说明存下的失败。

### `src/services/workflows/__tests__/import-workflow.test.ts`

- `cancelDuringFirstChapter`：主进程收到取消请求后，这一批剩下的章节都被拒绝；reply 是这时 kb:import-reference-text 给的回答。

### `src/services/workflows/commands/__tests__/import-novel.command.test.ts`

- 此断言仅核验渲染端构造的 IPC 收据，不能作为 SQLite 已持久化的证据。（原文：This checks the renderer's synthetic IPC receipt, not SQLite persistence.）

### `src/services/workflows/commands/analyze-style.command.ts`

- `fillEmpty`：作者原稿导入只补空白：保存结果按库里的值发布，作者还没保存的文风保留。
- 返回实际保存下来的文风（作者原稿补空时可能保留原值）；不返回就当作照写。

### `src/services/workflows/commands/import-inference-contract.ts`

- `ImportRecoveryTarget`：一位还没有角色卡的人。合同允许不同人物同名，所以按出现位置算，note 是原稿里的身份，用来区分同名的人。
- `importEndpointRecoveryTargets`：名单里的人逐条算、按模型列的顺序（和卡上或彼此同名也是另一个人），再是关系指向、卡和名单里都没有的名字（按被指向的次数）。
- `importRecoveryBatches`：按出场频次排序后连续切批，每批最多五位（`IMPORT_CARD_BATCH_SIZE = 5`）；遇到和本批同名的人就另起一批，模型回的卡按名字就能对上是哪一位。中途停下时没卡的总是排在后面的人。
- `accepted`：按顺序用上的补卡批数。遇到第一批不合格就停，后面的批不再算。

### `src/services/workflows/commands/import-novel.command.ts`

- `ImportedChapter`：拆分后的章节数据（从 context.data 中传递）
- `importGenerationSelection`：导入生成身份必须来自持久编排器，不得借用界面工作流 ID。（原文：Import identity comes from the durable orchestrator, never the UI workflow ID.）
- `importRunPurpose`：导入运行的用途：作者原稿反推停下时的说明与参考小说不同。
- 作者原稿只从作者自己的正文取材，不混入项目里的参考小说。
- 章名归作者（2026-12-14，#1298）：作者原稿有章名的章，写进蓝图的章名由代码取原稿的，不用模型返回的；没有章名或只有章号的章才用模型拟的。判断只在 `chapter-retitle-rules.ts`；拆章后残留在开头的分隔符（「Chapter 3. 」的句点）不算章名。参考小说的章名不是当前作品作者写的，蓝图仍用模型拟的。
- 导入记录不存章名的来源。文件名或电子书页面标题补出来的章名分不清是不是作者写的，除下面三种外按有章名处理：
  - 章名只有数字，且等于本章章号（「001」是第 1 章）。别的数字照样保留，如「第5章 1984」。
  - 整次导入有两章以上，且全部同名，多半是电子书每页标题都写书名。按整次导入的全部章比较，不按当前这一批，继续导入时结论不变；只有部分重名的照样保留。
  - 章名超过 `chapterTitleFitsFileName` 的上限（作者手动改章名用的也是它）。否则重新打开再定稿会写不出文件。
- 这三种情形发给模型时也不带原章名，免得模型照抄。参考小说的蓝图章名本来就用模型拟的，这三条只影响发给模型的章标题。
- 只有章号的章，发给模型时章号只写一次；有章名的逐字照写。导入记录与定稿文件名不改。已提交或已准备好的蓝图收据照原样使用，不改章名。
- 根的请求额度或这个导入 slot 的请求序号用完，某批到了模型却没拿回完整结果（失败、截断），或拿回的卡不合格时，不再发后面的批次，已补出的卡照常提交，其余的人列进缺卡提示。取消、租约过期这类错误照常抛出。
- ===== 解析 JSON 结果 ===== Keep the exact visible candidate even when the legacy name-based contract rejects ambiguity. This is not a formal fact or an adoption authorization.

### `src/services/workflows/import-run-orchestrator.ts`

- `stopIfCancelled`：取消在安全边界生效：这句进运行卡片的步骤详情与日志，按导入运行的语言写。
- `ImportRecordKey`：收据或检查点与持久化记录对不上的目录键：每句都接上继续或重新导入的办法。
- `importRecordError`：收据或检查点与持久化记录对不上：作者无法自行修复，只能继续或重新导入。
- 续租拿回的执行身份变了，与主进程判定的执行代号过期是同一件事，用同一句说明。
- 只有取消本身造成的中止才在边界记为取消；取消请求之后的真实错误照常记失败。
- `code`：生成开始或发送前就被预算、阻断拒绝时报错只有裸码，在这里换成导入的说明；码只进诊断日志。 只改写生成阶段（global、style、blueprints）：非生成阶段抛出的码保留原报错。
- 续跑时先按原检查点重放已提交的批次，再对没被它们覆盖的章分批。 蓝图集合在两次运行之间可能变了，重新分批会和旧检查点重叠。

### `src/services/workflows/import-suggestions.ts`

- `SUGGESTION_STAGES`：补空导入在 global、style 两个阶段的收据里记下建议。
- `loadPendingImportSuggestions`：还没采用的建议：当前设定已经等于反推值的（采用过，或作者自己改成了一样的）不再列出。
- `adoptImportSuggestions`：把选中的建议一次写进项目设定。采用的几项按库里的值显示并算已保存； 点击之后作者又改过的项保留界面上的值并仍算未保存，设定页里其他还没保存的改动也保持原样。

### `src/services/workflows/import-workflow.ts`

- `executionOwner`：导入各步骤共用一个冻结的渲染端执行身份。（原文：One frozen renderer execution identity for every step in this workflow.）
- `authorChapterNumbers`：作者原稿写入必须携带持久清单中的章号。（原文：Durable manifest chapter numbers; required for author-manuscript writes.）
- `required`：兜底说明按导入运行的语言写，不跟随当前界面语言（interfaceLocale 随 run.locale）。
- `durableReceipt`：重放须经主进程仓库重算哈希并校验结构，与持久收据不同的渲染端对象必须拒绝。（原文：Re-read through the main-process repository so replay receives the same canonical rehash and schema checks as get/commit, then reject any renderer-side object that differs from that durable receipt.）
- 取消判定只凭这个码，必须带上。

## 全文反推动态缩批与缺蓝图定稿章补反推（2026-12-24，#1421）

- **全文读取与按模型窗口动态缩批（`src/shared/finalized-blueprint-inference.ts`、`src/shared/import-run.ts`）**：
  - 导入原稿反推蓝图与已定稿补反推蓝图一律读取章节完整正文，取消 `6000` 字静默截断。
  - 默认单批最大章数统一收口在 `IMPORT_RUN_BLUEPRINT_BATCH_SIZE = 3`，消除编排器保存点与命令批次错位；升级前已持久化的历史 `4–5` 章蓝图收据（含 `committed` 及源校验仍有效的 `prepared` 收据）通过 `IMPORT_RUN_LEGACY_BLUEPRINT_BATCH_SIZE = 5` 原样重放提交，未落盘收据（或因源/模型变更失效被丢弃 `prepared` 收据）的历史 `> 3` 章 `import-blueprints` 生成槽位在 `startOrResume` 事务内自动标记 `$importRetirement = 'legacy-batch-resized'` 退役后再按 `3` 章重切，新建检查点一律不超过 `3` 章。
  - `planBlueprintInferenceBatches` 按所选规划模型 `contextWindowTokens`（预留提示词固定骨架与单章输出余量）将批次从 `3` 章自动缩减至 `2` 或 `1` 章；单章全文仍超出模型输入上限时立即前置报错引导切换模型，绝不截断；确认弹窗的预计批次数与实际执行共用同一纯函数。
- **事务级只补缺失与定稿源一致性门禁（`db:blueprint-commit-missing`、`BlueprintRepository.commitMissingFinalized`）**：
  - 在单个 SQLite `immediate` 事务内逐章核对：① `blueprints` 表中已存在的章节一律保留（`retainedByFillEmpty: true`），绝不覆盖作者手写或期间新增的蓝图；② 待写入章节当前权威最新定稿的 `draftId` 与正文 SHA-256 `contentHash` 必须仍与反推启动时冻结的 `expectedFinalizedSources` 完全一致且无在途重开草稿，若定稿章在反推期间被删除、重开或重新定稿，立即以 `GENERATION_FINALIZED_SOURCE_NOT_CURRENT` 原子回滚；主进程源绑定在 `infer-finalized-blueprints` 下同步兼容无 `finalization_outbox` 行的历史权威 `legacy-finalized` 定稿章。
  - 已定稿章节的角色提取归属定稿后处理（`finalized-generation`），补缺反推命令与 `BlueprintRepository.commitMissingFinalized` 一律抑制并剥离 `newCharacterCandidates: []`，同步操作在同事务内以 `already-satisfied` 完成，不在 `directory` 通道暂存无溯源角色提案。
  - 每批反推前重读作品实质核心设定与该批首章之前已落库的章节蓝图作为上下文；判断定稿章名是否全部重复前，先按 `chapterNumber` 仅取最新生效定稿（`version DESC, id DESC`）去重，避免同一章历史重复定稿误触发章名替换。

## 2026-12-27 演进（#1494，见 ADR-0069）

- `RUN_OPTION_LEDGERS` 在 `import_effect_ledger`（`stage = 'prepared'`）新增 `styleOnly`、`referenceIsolated`、`skipKnowledge`、`skipStyle`、`skipGlobal`、`skipBlueprints` 六个可选账本行，零 SQLite 迁移；旧运行无这些行时默认全为 `false`，保持完全向后兼容。模块账本校验、隔离收据校验与按模块覆盖集去重独立收口于 `electron/repositories/import-run-module-options.ts`。
- 新建的「拆解参考书供借鉴或查阅」运行冻结 `referenceIsolated = true`，在 `ImportRunRepository.commitEffectReceipt` 中以 `mode: 'reference-isolated'` 封存收据，不写入 `project_core`、`characters`、`character_identity_proposals` 或 `blueprints`，其宏观与蓝图提示词同步与本书设定及混合知识库隔离；重启失败隔离运行时延续已提交的隔离收据，并支持随 `db:import-run-restart` 传入新模块选项；详见 `docs/adr/0069-decoupled-import-intents-and-reference-isolation.md`。
- 「只学文风与写法」运行（`styleOnly = true`）仅执行 `style → refresh → completed`，仅对 `writingStyle` 单字段采用 `fill-empty`；参考书来源去重按已完成模块覆盖集与隔离模式判定，避免单模块完成后阻塞后续未执行模块。
- 样章选择由「前 3 后 2」统一升级为五分位采样（`selectStyleSampleChapters` / `selectStyleSampleChaptersWithEndpoints`），并新增只读收据列表通道 `db:import-run-list-effect-receipts`、准备期模块调整通道 `db:import-run-configure-options`、在现有 `db:project-core-update` 上支持可选 `expected` 原子条件更新参数及主进程样章文件读取通道 `dialog:select-style-sample-file`（返回完整 `sampleTexts` 数组）。

## 2026-12-30 有界前文子集续导判重边界（#1583，Decision — Bounded Opening Subset Reconciliation）

第 1 章之前存在多个独立待处理前文片段（`K`）时，系统在 `electron/controllers/db-controller.ts` 采用有界候选搜索恢复历史合并关系：

- 当 `K <= 6` 时，检查全部非空子集（最多 63 组候选）。
- 当 `K > 6` 时，仅检查全集、当前明确选择的合并集合及每个独立单段。
- 未能通过既有判重机制（`FinalizedDraftImportRepository.preview`）确认的组合，不授予自动合并资格（fail-closed）。
- 不保证自动恢复超过 6 段前文中的任意历史选择组合。
- 禁止通过无界子集枚举扩大覆盖范围。
- 禁止控制器绕过既有判重接口直接读取定稿正文以推断历史选择。

**ACCEPTED_RISK**：超过搜索边界（`K > 6`）的部分历史跳选组合可能出现重复识别假阴性，导致作者需要手动处理冲突、转存或跳过。接受该便利性损失，以维持既有定稿保护及候选搜索成本的可控性。

**Reopen Criteria**：仅当出现可复现的真实用户受阻案例、既有定稿保护失效，或产品明确要求持久化恢复任意历史导入选择时，重新评估该决策。

## 2026-12-31 蓝图多章输出截断自动拆批与单章精简重试槽位契约（#1622）

- **不放松既有单槽位防重复计费护栏**：主进程 `executeImportGeneration` 继续强制校验 `GENERATION_IMPORT_PREVIOUS_ATTEMPT_INCOMPLETE`，`ImportGeneration.rejected` 与 `assertImportGenerationSources` 继续拒绝任何含非 `stop` 尝试的运行直接提交，绝不在已被截断的同一 `DurableGenerationRun` 上继续追加后续 `ordinal`。
- **多章批次 `length` 截断的合规槽位拆批与持久边界（`import-generation:split-blueprint-slot`）**：
  - 当 `blueprints` 阶段的多章批次（章数 `> 1`）在未落盘收据前以 `finishReason === 'length'` 且无 `failureCode` 结算时（含先触发 `stop` 畸形 JSON 语法修复或内部子批后再遇 `length`），渲染端通过 `import-generation:split-blueprint-slot` 请求主进程在 SQLite `immediate` 事务内核验全部前置条件（当前会话有效、`stage === 'blueprints'`、多章范围、无 `prepared`/`committed` 收据、执行租约有效且未取消、根预算未耗尽、无在途尝试、末次尝试确以 `length` 且无 `failureCode` 结算），然后原子退役该槽位整条未退役重试链（统一写入 `$importRetirement = 'blueprint-batch-split'` 与 `$importSplitAt`）。
  - 已标记 `'blueprint-batch-split'` 的槽位不可继续派发、提交（`GENERATION_IMPORT_EFFECT_STALE`）或被 `ImportGeneration.admit` 重新打开（拒绝并报 `GENERATION_IMPORT_SLOT_SPLIT`），不再阻塞更小范围子批次槽位准入；与 `'blueprints-cleared'` 不同，它在 `ImportGeneration.admit` 中保留原 `rootActionId` 谱系、冻结模型与根预算——在同一工作流中（携带 `parentRootActionId`）所有子批始终共用原根，若原根请求次数或时长预算已耗尽直接返回 `ROOT_BUDGET_EXHAUSTED` 绝不另起新根；该根下发生拆批且该根尚未提交任何蓝图批次前，即使子批已开启或未携带 `parentRootActionId` 也拒绝耗尽的原根；待该根已有蓝图批次落库保存进度且工作流因原根预算耗尽停止后，用户显式发起的新一轮「继续导入」（无 `parentRootActionId`）沿用既有继续导入契约另开新根，避免长篇导入永久卡死。若后续用户触发清空全部蓝图，旧标记会被覆盖为 `'blueprints-cleared'` 并清除 `$importSplitAt`，正常切断根谱系。
  - 若多章或单章批次在 `length` 回执落盘后、调用 `import-generation:split-blueprint-slot` 或开启 `compact-single` 替代运行前进程中断，重开且原模型与源未变化时，支持拆批交接的蓝图工作流通过 `import-generation:read` 的 `recoverPendingBlueprintSplit: true` 与 `ImportGeneration.pendingBlueprintLengthRecovery` 恢复该待恢复运行，由 `executeImportGeneration` 零网络重放已落盘 `length` 回执并按与在线路径完全一致的规则触发 `split-blueprint-slot` 拆批或 `compact-single` 推进，绝不二次派发原超大请求；不支持拆批的既有调用方保持原读取与重试语义不变。
  - `ImportRunRepository.startOrResume` 仅在进入 `blueprints` 阶段时通过 `rowToSnapshot(..., { includeBlueprintLedger: true })` 调用 `GenerationRunRepository.importBlueprintLedgerState` 汇总 `splitBlueprintBatches` 与 `activeBlueprintBatch`（`get`、`listResumable`、`rowToEffectReceipt`、`listEffectReceipts` 与参考书档案读取均不扫描生成账本，避免收据校验产生跨运行重扫）；`importBlueprintLedgerState` 先经 `runIndexOf` 索引筛出 `import-blueprints` 候选，再按 `run_id` 主键定向提取槽位与退役元字段并按 `importRunId` 前置过滤，不解析无关导入的完整 `binding_json`，严守账本 SQL 边界。`ImportRunOrchestrator.executeBlueprints` 启动和续跑时先按持久拆批边界、未提交活跃槽位边界与模型上下文窗口预规划（`planBlueprintInferenceBatches`）构建待跑槽位，再将动态拆批交接的未完成多章二分拆为独立规范子槽位（直至单章），任一子批完成后立即落库；即使在退役父批后、子批开启未落盘前或任意中途崩溃/取消续跑，均精准重开子槽位且绝不重派已退役父批。
- **单章 `length` 截断的合规 `retryOf` 精简重试与准确停止**：
  - 同槽位 `advanceMainGenerationRun` 严格限定于真正单章槽位（`orderedChapters.length === 1 && recovery.kind === 'compact-single' && validatedCount === 0`），绝不对任何多章槽位执行同槽位 `retryOf` 推进。单章批次（或拆批到单章后）触发 `finishReason === 'length'` 时，主进程拒绝 `split-blueprint-slot`（`GENERATION_IMPORT_SPLIT_NOT_ALLOWED`），渲染端通过 `advanceMainGenerationRun` 携带 `importBlueprintRetryMode: 'compact-single'` 在同一单章槽位上按 `importSlotNonce(slotKey, existing)` 原子开启新的 `retryOf` 运行（复用同 `rootActionId` 与冻结模型、`ordinal` 归零，并在同一事务中持久写入 `$importBlueprintRetryMode = 'compact-single'`），附带精简输出约束执行至多一次单章精简重试；即使在开启新运行后首条请求落盘前崩溃重开，恢复读取 `import-generation:read` 仍还原 `compact-single` 模式并直接以精简提示词派发；若该精简运行自身因传输失败或进程中断变为可重试并在同模型上开启未退役的替代 `retryOf` 运行，主进程同步继承 `$importBlueprintRetryMode = 'compact-single'`，绝不回退重发完整长提示词；若成功则以新运行句柄提交，若在提交前崩溃重开则直接重放该新运行的已结算结果；若精简重试仍触发 `length`，立即以 `OUTPUT_TOO_LONG` 指引停止，绝不覆盖为 `GENERATION_IMPORT_PREVIOUS_ATTEMPT_INCOMPLETE`。
- **既有 `stop` 路径不变**：`finishReason === 'stop'` 下的纯语法修复、校验诊断单章重试、空白回复拆批及 `GENERATION_CONTEXT_LENGTH_EXCEEDED` 终态阻断均保持原契约。

## 2027-01-01 导入续跑换模型与有效输出能力升级解绑契约（#1651 阶段 1A）

- **单一来源的模型切换与能力升级判定（`electron/services/import-generation-model.ts`）**：主进程 `evaluateImportModelTransition` 统一对比旧 run 冻结的 `modelReceipt`（`modelId`、`provider`、`protocol`、`endpointFingerprint`、`modelName`、`modelRevision`、`capabilityEvidence`）、同根同底层模型能力单调高水位（`highestEffectiveMaxOutput` 与同阶段全部已执行非拒收思考基线 `executedReasoningBaselines`）与本次请求当前注册的可用生成模型，严格输出六态之一（`unchanged` / `previous-model-removed` / `switched-model` / `switched-same-underlying-model` / `capacity-upgraded` / `identity-changed-disallowed`）：
  - **换模型（`switched-model`）、同底层克隆切换（`switched-same-underlying-model`）与同执行禁切保护（`identity-changed-disallowed`）**：处于新执行代际（跨项目会话或 `selection.importExecution.epoch` 大于旧 run 创建代际）或旧槽位已失败/可重试/尚未发出任何 attempt（`allowModelSwitch` 为真）时，满足以下任一即判 `switched-model`（解锁新根预算并清零 `compact-single`）：① 请求了不同的合法生成模型（无论旧模型仍在注册表还是已删除），且其底层模型身份发生变化或有效输出上限严格大于同根同底层历史高水位/思考预算严格低于同根同阶段历史已执行思考基线；② 沿用同一 `modelId` 但作者原地编辑了底层模型身份字段集合（`provider`、`protocol`、`endpointFingerprint`、`modelName`，其中 `subjectFingerprint` 仅在旧回执存在字符串值时参与比对）中的任一项且仍为合法可用生成模型。若旧模型仍在注册表、本次请求了不同 `modelId` 但底层模型身份未变且无有效输出/思考降档升级（含更低 `maxTokens`、纯温度分身或同厂商备用 API Key 档案），返回 `switched-same-underlying-model`：在 `splitLineage` 下先守住 `ROOT_BUDGET_EXHAUSTED` 检查，根预算未耗尽时允许切换到该档案并复用同一根预算，不重置 `compact-single` 且不丢弃 `pendingBlueprintLengthRecovery`；若旧模型已被删除且新条目为同底层无升级/更弱克隆，仍落回 `previous-model-removed`（守住 ADR-0030 防删模型重加绕过 `ROOT_BUDGET_EXHAUSTED` 红线，放行前复核 `isGenerationModel`，且不再无条件赋予 `resetCompactSingle: true`，单章继续保留 `compact-single`；真正换不同底层或更高上限/降思考的新条目已走 `switched-model` 清零 `compact-single`）。未注册模型名、非生成模型或同一执行代际内的正常跨阶段流转（如 `global → style`）均不触发切换，维持既有钉扎行为；若同执行代际（`allowModelSwitch` 为假）下原地修改了底层模型身份，返回 `identity-changed-disallowed` 并由 `admit` 拒绝（`GENERATION_IMPORT_MODEL_CHANGED`），绝不在旧冻结预算下静默运行不同底层模型。
  - **同模型能力升级（`capacity-upgraded`）与同根单调能力高水位不变量**：同一 `modelId` 且底层模型身份不变时，`modelRevision` 未变仅短路输出上限提升判定，不短路输出缩水拦截与思考降档比较。`reasoningEvidenceFor` 复用单次 `repository.budget(run.rootActionId)`，在同一轮 `WHERE root_action_id=?` 线性遍历中同步汇总两项单调不变量：① **同根同底层模型有效输出上限高水位 `highestEffectiveMaxOutput`**：取同根内所有同底层模型历史运行（含所有同底层克隆及 0-attempt 运行）的 `min(frozen.maxOutputTokens, policy.budget.maxOutputPerRequest)` 最大值；判定基线按与 `newMainGenerationPolicy` / `buildMainGenerationPlan` 严格同口径夹紧为 `min(max(previousRunMaxOutput, highestEffectiveMaxOutput), modelMaxOutputTokens)`，新有效上限取 `min(current.maxOutputTokens, userMaxOutputTokens, modelMaxOutputTokens)`——仅在 `modelRevision` 变更且新有效上限严格大于该历史高水位时判 `max-output-increased`，新有效上限低于该高水位时一律判 `unchanged`，彻底封堵 `2048 → 1024 → 2048`（无论跨同底层克隆还是 0-attempt 降配）绕过 `ROOT_BUDGET_EXHAUSTED` 或清零 `compact-single`，同时真升至更高上限（如 `8192`）仍正常解锁；② **同根同底层同阶段已执行思考基线 `executedReasoningBaselines`**：收集同根内同底层模型、同导入阶段所有已成功派发（非 `supersededByCompatibilityRetry`、非 `cancelled-before-dispatch` 且非 `REASONING_REJECTED`）尝试的思考指令（含未控 `null`），`isReasoningBudgetReduced` 要求当前思考指令严格低于每一条历史已执行基线（等价于严格低于历史最低档位，并兼容跨适配器/自定义词与未控 `null`），彻底封堵 `low → high → low` 折返绕过 `ROOT_BUDGET_EXHAUSTED`，而 `low → high → off` 仍正常解锁。思考比较同时遵循：① `openai-reasoning-effort` 优先匹配标准线值 `OPENAI_EFFORT_RANK`（`minimal/low/medium/high/xhigh/max`），防止手动将标准高档词重标为 `low` 误判为降档，非标准自定义服务商词再退回 `options.effective` 与 `VerifiedReasoningMapping` 归一化逻辑档位比较，未识别字符串失败封闭；② `current === undefined`（超范围不支持、清空映射退回默认、参数解析抛错或过期 `probed` 映射）一律失败封闭返回 `false`，绝不误判为降档；③ 曾被同根同底层模型下 `REASONING_REJECTED` 拒收、被 `AutoReasoningProbeCoordinator` 隔离（`ImportGeneration.modelTransition` 在允许切换且候选 ID 与旧模型不同时同步合并 `previousModel` 与合法生成 `candidateModel` 两者的内存隔离指令）或因 `ensureReady` 临时未控派发省略的静态指令（零迁移持久写入 `generation_attempts.usage_receipt_json.omittedReasoning`，跨项目重开与应用重启保持有效）统一进入 `rejectedDirectives`，命中任一即失败封闭返回 `false`；任何因 `REASONING_REJECTED` 失败的尝试（含预算刚好耗尽未触发兼容性重试的末次尝试）只归集 `rejectedDirectives`、不误写为已执行基线或 `latest.reasoning`，避免阻塞作者修复为其他有效关闭思考映射；④ 上次未发思考指令（`previousReasoning === null`）且存在已观测尝试时，在 `modelRevision` 未变下仅新鲜匹配的 `reasoningAutoProbe` 落盘可触发 `reasoning-reduced`，在 `modelRevision` 变更或非拒收新映射下切换为明确关闭（含 `gemini-thinking-level: minimal`）或受控 `low` 档位判为 `reasoning-reduced`；`reasoningOverride: 'auto'` 下项目 `creativeStrategy` 切换（如 `auto → fluent-drafting`）使已有实发思考降档亦正确解锁；⑤ `reasoningEvidenceFor` 按真实导入阶段兜底（`blueprints → extraction`、`style → review`、`global → planning`），仅在同 `rootActionId` 内按未变底层模型身份回溯（杜绝跨根 `A → B → A` 复用陈旧证据，同时支持先虚调 `maxTokens` 开出 0-attempt 运行再关思考的两步排障）。仅修改 `temperature`、调小或虚调超文档上限的 `maxTokens`、调高思考档位或退回供应商默认思考均不视作能力升级。
- **解除全部 6 处续跑锁死且零 Schema 迁移**：
  - `import-generation:read`（`src/shared/import-generation.ts`、`electron/controllers/generation-controller.ts`、`main-generation-owner.ts`）新增可选 `preferredModelId?: string`（不传时向后兼容）；命中 `switched-model` 或 `capacity-upgraded` 时，`readImportGeneration` 不再返回陈旧的 `pendingBlueprintLengthRecovery` 或未发 attempt 的 `!retryable` 旧空槽，使渲染端进入 `generation:begin` 启用新模型与新参数；已有完整 `stop` 产出且来源未变的槽位仍优先零网络回放提交，不丢弃已付费结果。
  - `ImportGeneration.retryable` 与 `admit`（及 `begin` 事务内对 `modelReceipt(existing.binding).modelId` 的一致重检）将满足换模型或能力升级条件的未发 attempt 旧空槽判为可重试并作废，不再抛 `GENERATION_IMPORT_MODEL_CHANGED`；`admit` 始终将返回的 `modelId` 绑定到经验证的目标模型 ID（`switched-model` 绑定 `nextModelId`，`capacity-upgraded` 绑定已升级的 `previousReceipt.modelId`，绝不把未经校验或同代际禁止切换的候选模型传给 `leases.begin`），并切断旧 `parentRootActionId`（含 `splitLineage` 下冻结的小 `maxOutputPerRequest` 或 `ROOT_BUDGET_EXHAUSTED` 旧根，同时在 `splitLineage` 与非 `splitLineage` 全部解锁路径及 `modelTransition` 中保留对 `GENERATION_LEDGER_UNREADABLE` 及非预算类阻断码的封闭拒绝），开启新根使 `newMainGenerationPolicy` 按最新模型与有效输出上限重算预算。
  - `main-generation-owner.ts` 在 `resetCompactSingle` 为真（换模型或同模型有效输出能力升级）时同时屏蔽继承的 `inheritCompactSingle` 与显式传入的 `selection.importBlueprintRetryMode === 'compact-single'`，确保新根彻底清零 `compact-single` 恢复正常蓝图生成契约；同模型未升级时继续正常继承与记录 `compact-single`。
- **守住防绕过与崩溃恢复红线**：同模型且未提升有效输出空间时，`splitLineage` 根预算耗尽仍抛 `ROOT_BUDGET_EXHAUSTED`，单章仍继承 `compact-single`，崩溃恢复仍命中 `pendingBlueprintLengthRecovery`；`models.json` 损坏时继续传播 `LLM_MODEL_CONFIG_CORRUPT`，绝不降级放行。

## 2027-01-02 拆书续跑精准提示、前序蓝图冻结、模型感知降载与安全批边界暂停契约（#1651 阶段 1B–4）

- **单章/多章输出超限精准指引与渲染端换模型续跑解绑（阶段 1B，#1669）**：
  - `src/services/workflows/workflow-main-generation.ts` 在 `import-generation:read` 传入当前路由/首选模型 `preferredModelId` 并承接其返回的 `blueprintRetryMode`（主进程内部在命中换模型或能力升级时按 `resetCompactSingle` 清零 `compact-single`），使作者在设置切换模型、调大 `maxTokens` 或关闭深度思考后点击「从断点继续」时真正启用新模型与新预算。
  - `src/services/workflows/commands/import-novel.command.ts` 通过 `describeBlueprintOutputLimitFailure` 与三语目录键 `BLUEPRINT_OUTPUT_LIMIT_KEYS` 输出精准报错，直指具体超限章号或区间、当前模型名、有效单次输出上限与深度思考占用证据（同步在 `electron/llm/gemini-provider.ts` 与 `openai-responses-provider.ts` 归一化零可见输出思考用量与非受控推理证据），不再退回笼统报错。
- **主进程冻结前 5 章已落库蓝图摘要与外内层预算估算对齐（阶段 2，#1674）**：
  - `src/shared/import-generation.ts` 定义 `IMPORT_PRIOR_BLUEPRINT_WINDOW = 5` 与规范摘要结构 `PriorImportBlueprintSummary`；`electron/services/import-generation-source.ts` 的 `captureImportGenerationContext` 在主进程按不可变事实冻结当前批次之前的至多 5 章已落库蓝图摘要——参考书运行（含隔离与传统参考书）严格仅查 `import_run_receipts` 并沿 `base_run_id` 谱系回溯，绝不混入本书 `blueprints` 表。
  - `src/services/workflows/blueprint-inference-task.ts` 的 `createBlueprintInferenceBudgetEstimator` 与 `planImportBlueprintBatches` 为外层分批（`ImportRunOrchestrator`）与内层命令执行（`InferBlueprintsPerChapterCommand`）提供同口径上下文预算估算，按 `ESTIMATED_PLANNED_PRIOR_BLUEPRINT_BYTES` 预留同轮尚未落盘前序章的摘要字节并保留对已删模型重放的兼容保护。
- **模型感知初始分批、零迁移跨运行降载记忆与运行内动态缩批（阶段 3A–3B，#1654 / #1678）**：
  - `src/shared/finalized-blueprint-inference.ts`（`resolveInitialBlueprintBatchSize`）与 `src/services/workflows/blueprint-inference-task.ts`（`resolveBlueprintModelBatchProfile`）综合当前路由模型的有效输出上限与思考启用状态给出初始每批章数（`1`、`2` 或 `3`）。
  - 零 SQLite Schema 迁移（保持 Schema 15）：`electron/repositories/generation-run-repository.ts` 与 `import-run-repository.ts` 从已退役的 `blueprint-batch-split` 生成槽位推导 `downscaledBlueprintBatchCaps`（按 `importBlueprintModelCapKey(modelId, modelRevision)` 绑定 `computeModelExecutionRevision`），续跑时若仍使用同一修订版本模型则直接沿用降载上限，切换模型或升级模型输出配置后自动解除旧上限。
  - `ImportRunOrchestrator.executeBlueprints` 维护运行内 `adaptiveMaxBatchSize`，任一多章批触发 `split-blueprint-slot` 降载后立即按新上限重排后续未开工章节；参考书拆解确认弹窗（`ImportIntentPicker`、`ImportNovelDialog`）与缺蓝图定稿章补反推弹窗（`InferFinalizedBlueprintsDialog`）共享同一 `resolveBlueprintModelBatchProfile` 口径估算调用次数。
- **拆书安全批边界优雅暂停与 `.run-step-wait` 动态剩余调用刷新（阶段 4）**：
  - `novel_import` 严禁在 `workflow-store.ts` 的 `waitForResumeAtSafeBoundary` 中进入内存 `paused` 挂起（绝不长时间占用 SQLite 执行租约）。点击运行卡片上的暂停按钮置 `pauseRequested` 后，若当前批次或阶段之后仍有剩余工作待做，`ImportRunOrchestrator` 在安全边界（蓝图每批落库后、`split-blueprint-slot` 降载重试前、超 100 章预检分页循环中，以及非末段 `style` / `global` / `blueprints` / `knowledge` / `author-commit` / `author-publish` / `author-postprocess` 阶段推进后）调用 `cancelAtBoundary` 立即释放 SQLite 执行租约；仅在 `cancelAtBoundary` 持久化成功后才写入 `pausedAtSafeBoundary = true`，若租约续期或 `cancelAtBoundary` 失败则不吞错误、按已推进后的真实阶段调用 `fail` 释放租约并暴露真实失败。暂停成功后工作流置为 `status: 'cancelled'` 且 `pausedAtSafeBoundary: true`、移入历史（历史行以暂停图标与「已暂停」展示）并清空 `activeRuns`，使作者可随时切换模型、调整输出上限或关闭应用并日后从断点续跑。复用既有 `cancelAtBoundary` 在零 `electron/` 改动下会使本机 `usage-stats` 将此类优雅暂停沿 `cancelled` 归入 `failed_or_abandoned` 统计口径，属于有意识的零迁移权衡。
  - 暂停请求若发生在全书最后一批或最后一个实际工作阶段（后续仅剩本地 `refresh`），不强行打断收尾，让本批正常落库并顺畅进入 `completed`；暂停请求后若作者又点击「取消」，`cancelWorkflow` 立即清除 `pauseRequested` 与 `pausedAtSafeBoundary` 并走既有取消流程；正在取消或已终态的运行忽略暂停请求。
  - `ImportRunOrchestrator.executeBlueprints` 在预检扫描阶段跨分页收集待生成章号列表（并在超 100 章的扫描与 `preflightPage` 分页循环内同时守住取消、暂停与游标单调递增检查），按连续章号段与 `splitBatches`/`activeBatchId` 切点分组汇总剩余调用次数，每次派发蓝图批次前与 `split-blueprint-slot` 降载瞬间刷新 `callbacks.setActivityText`（复用 `RunCard` 既有 `.run-step-wait`，按 `selectCopy` 支持中/英/日三语，并在降载后的紧邻批次携带降载前缀直至该批落库）且按导入运行语言（`ImportRunLocale` 中/英）写降载日志，退出时经 `try/finally` 清空 `activityText` 避免残留。
