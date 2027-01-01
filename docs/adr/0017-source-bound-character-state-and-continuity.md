# 角色状态与连续性投影绑定定稿来源

`characters.currentState` 继续保存在既有角色表中，但它不是一组来源一致的作者事实。每个动态字段分别记录作者输入、定稿派生或 legacy 来源。作者编辑只改变实际编辑字段的来源；同一状态对象可以同时包含作者值和派生值。升级前无法归属的非空值保留为 legacy，不推断为作者确认，也不由新的章节后处理静默覆盖。

章节后处理只提交模型实际返回的动态字段补丁（已生效章节按 `#1422` 单步重算角色状态时，整章替换本章旧派生节点并回退本 `finalizationId` 拥有的遗漏字段）。派生字段绑定既有定稿收据的 `draftId`、`finalizationId`、章节号和正文哈希；主进程在写入时重查该收据和当前定稿状态。作者值从它生效的那一章起算数，之后定稿的章写出新变化时照常更新（2026-12-17 按 #1349 修订，原为一律保留，见「作者填过的状态怎么更新」）；来源未知的 legacy 值优先保留。人工状态的章节号只说明该输入的已知时点，不使伤势、位置或物品持有成为永久约束。

章节摘要与连续性事实继续使用 `summary_snapshots`，不建立第二套角色事实库。新投影绑定同一份定稿收据；引用必须能在该不可变正文中精确定位，但精确定位不证明摘要或陈述在语义上正确。较早章节被删除时不推进水位（2026-11-05 按 [ADR-0025](0025-chapter-trash-soft-delete-and-restore.md) 修订，原为从被删章起推进水位）：被删章自己的投影经 live 视图排除，不进写作提示；后续各章的投影绑定它们自己的正文，照常可信，可能依赖被删章情节的代价在删除确认里交给作者。补写缺口章与从回收站恢复也不推进水位。较早章节被重开稿替换时不推进水位（2026-11-03 按 [ADR-0024](0024-replace-finalized-chapter-via-reopened-draft.md) 修订）：该章自身的投影绑定旧收据，随来源绑定失效；后续各章的派生状态保留，继续进写作提示，它们与新正文可能的冲突由影响提示交给作者。替换后重跑该章的角色状态时，字段当前由后续章的派生值拥有、且那一章的来源仍是权威定稿的，不被覆盖。

同一章以现在的定稿为准，不靠稿号大小认新旧（2026-12-18，#1367）。彻底删除一章后，稿号从 1 重新算起，字段上记着的稿号可能比新稿大。记着的那一稿仍是权威定稿时，比它小的稿照旧拒绝；它已经不在或被替换时，按现在的定稿写入。旧稿盖不了新稿，靠的是整理结果只能写进它读取的那份定稿，而且那份必须仍是这一章最新的定稿。同理，字段来自本章另一份定稿时，提示词一律按「本章替换了旧定稿」要求重新给出，不比稿号。

结果已生成却没写入，之后提示词变了（软件升级，或作者改了这一步的模板），作者点重试就按现在的提示词另起一次生成，用作者现在给这一步指定的模型，旧的结果留作记录。提示词没变、只换了模型的，仍报来源已变，不另起；换过写作语言的也一样，哪怕模板同时改过。

角色页头「第 N 章更新了当前状态」按时间线现算：取现在还定稿着、整理或采用过这个角色状态的最大章号，没有就不写。采用过的内容在那一章删掉后照样保留，只是页头不再写那一章更新过。作者手填、导入和升级前没有整理来源的，沿用 `cs_updated_at_chapter`，那一章已不是定稿时不写。只改显示，不回写这一列。

派生投影过期而定稿原文仍可校验时，调用方回退到带版本的原文并可重建确定性定位。它不得把旧摘要重放成正确语义，也不得默认触发全书模型重抽取。正文提交、删除收据和现有自动定稿失败停批规则保持不变。

现在只有打开项目时修复遗留的重复定稿会推进水位。水位推进后，某一章的章节要点行过期，它的待确认项（角色状态与人物关系建议）没有有效的行可存，角色状态那一步以 `GENERATION_FINALIZATION_PREDECESSOR_REQUIRED` 拒绝（2026-11-12 修订）。作者在这一章点重试时，章节要点由模型重新生成并写到当前水位，再跑角色状态；旧要点不重放。只有作者重试的那一章重新生成，其他过期的章不动。重新生成时，蓝图里的章节要点若已被作者改过，不覆盖。

## 作者填过的状态怎么更新（2026-12-17，#1349）

原来只要作者填过或采用过一次，这一栏以后每章都只给建议，角色页停在旧值。当初这样定是怕悄悄盖掉作者的输入，那时还没有按章的时间线。现在作者那条始终留在时间线里，看得到也改得回，所以改成按章接续。只管六个状态栏，关系网和固定设定仍只由作者改。

- 定稿章晚于作者那条的生效章，直接写入角色页；同一章或更早，以作者为准，只给建议。作者再填一次，就从新的生效章重新起算。
- 生效章只认时间线节点，不认 `cs_provenance.chapterNumber`。后者记的是保存时已定稿到第几章，只用来挡住一种情况：作者选了较早的生效章，之后重新定稿旧章，不能越过他后填的值。盖过作者的那一章已经作废时，这一栏只记得那一章的章号，重新整理比它更早的章也只给建议。所以后几章删掉重写时，比原来更新过的那一章早的都先给建议；采用一次，下一章起恢复自动更新；一直不采用，写到原来更新过的那一章也照常更新。
- 没有作者节点的非空旧值，不知道从哪章算起，仍只给建议；采用一次就有了节点，之后照上面的规则。
- 作者那条还管着这一章开头时，模型返回空值不清空，也不给建议：空值分不清是「没有了」还是「没提到」。自动整理出来的栏不受这条限制。
- 身体状态这一栏只要作者填过或采用过，章开头又是写明的死亡，后一章整理出的值只要不是写明的死亡，一律只给建议，空值不清空。写了复活也一样：「复活后才能离开冰棺」「醒来后才发现是梦」和真的复活句式相同，靠词句分不开，所以由作者接受一次建议。采用后下一章起恢复自动更新；采用之前，角色页、写章材料和死亡提醒都仍按已死。那条死亡是作者写的，还是后来的定稿换个说法写的，都一样。否则角色页和蓝图提示词里的「已死」会被顶掉，和死亡提醒说法不一。认死亡时按写下那条时的名字认，改过名也算。作者从没碰过的角色不受这条限制。章开头那条是作者写的或采用的时，「左肋中刀，失血身亡」「心口中箭，当场身亡」这类死因加死也算写明的死亡（`writesCausedDeath`，2026-12-18，#1346）；整理出的值能不能直接写入，仍只按 `isDeathState` 判。所以这里只会比只认首句直写时多给建议，不会少。
- 盖过作者的那一章删掉或换稿以后，角色页和写章材料都用时间线上还算数的那条（`survivingAuthoredStates`），来源照它标。不写回库；作者从没碰过的栏照旧留空，把作废的值列成历史。
- 作者每改一次，这一栏的修订号加 1。把字改回原样，更早的建议也不会重新冒出来。
- 建议列表只列还能采用的。这一栏后来改过的，采用会因修订号不符被拒，不再列出。

## 派生值交给蓝图模型（2026-12-17，#1346）

生成蓝图时，目标章之前有定稿章且有状态的，把身体状态、关键物品、实力和关系的最新值直接写进提示词，每条带来源（第几章定稿，或作者设定自第几章起），并写明以原文为准。派生值只在这一次生成里当依据，不升格为作者事实：不写回角色表，同一项既有作者设定又有定稿记录时以作者设定为准。来历不明的 legacy 状态不给。大纲或更晚的蓝图明确写了后来的变化时，照后来的变化写。

这一段随运行冻结在 `directory:character-states`。接着生成和重试沿用原来那份；升级前的运行没有这一项，接着生成时也不加。状态读不出来时，在调用模型之前就失败。一批跨过已定稿的章时，批里后来才有的变化单列在后面，写明从第几章起，前面的章不提前知道。作者清掉的状态、解除的关系，以及定稿整理写成空的状态，也写明从第几章开头起不再成立，并带上原值，否则模型会照旧状态接着写。关系按单独一条算：同一对人还有别的关系时，只说结束的是哪一条；同样的说法仍在别的来源里的，不算结束。定稿整理一次能写空很多项，所以一章最多列 40 项，大纲里写到的人物优先，其余只写项数。清掉与否从时间线节点算，不从提示词少了哪一行算：人物因人数上限没列出时，状态还在。冻结段里它是可选的 `removed`，升级前冻结的段没有，照旧能读。

### 采纳来的状态从哪一章算起

「从第 N 章起」有两种来历，不能并成一种：

- 作者手填「从第 N 章起」，以及采用生成或导入的关系：第 N 章开头就成立。后者的 `adopted` 没有 `source`。
- 从第 N 章定稿采纳的状态：那一章写完后的结果，重新生成第 N 章蓝图时还没发生。它的 `adopted` 带 `source`。按 `source.chapterNumber` 算，不按生效章：作者已经写过更晚的章时，采纳的结果会存到那一章（不早于同字段已有节点），按生效章算会在重写那一章时退回作者的旧值。

### 采用角色提议时保留 `currentState`（2026-12-18，#1371；2026-12-26 按 #1471 修订）

`import` 与 `finalized-generation` 角色提议经作者显式批准（`CharacterProposalService.approve` 或跨批次聚合入口 `CharacterProposalService.resolveFinalizedGroup`）时，在同一写事务里、刷新投影前由 `character-proposal-state-repository` 落盘 `currentState`，全部经 `character-continuity-repository`（`writeCharacterStateField`、`appendDerivedCharacterStateNode`、`appendAdoptedCharacterStateNode`、`updateCharacterStateMeta`）写入状态列并追加连续性节点，不改现有待审信封的 `sourceHash`，不迁移数据库：

- `import` 提议：从 `rawValue.currentState` 提取非空字段，滤除空白与占位词（`（待确认）`、`(待确认)`、`待确认`、`(to be confirmed)`、`(unknown)`）。统一以基线章号 `0` 写入无 `source` 的 `adopted` 事件与 `{ kind: 'author', chapterNumber: 0, revision }` 来源，避免阻塞第 1..N 章定稿提议按原文证据升级字段，也避免重写早章时剧透。映射到已有角色时按有效投影与时间线判空：保留已有作者值、作者在正章清掉的值、legacy 值和当前有效的派生值，仅补真正空缺或来源已失效的派生字段。`legacy-roster-generation` 仍不采用旧 Markdown 状态。
- `finalized-generation` 提议（单批与跨批次聚合重放）：
  - **单条提议决策状态**：不改 `character_identity_proposals` 表结构，亦不物理删除 `cpb:*` 行；在 `CharacterProposalBatch` JSON 中向后兼容地扩展 `itemDecisions?: Record<selectionKey, { status: 'pending' | 'approved' | 'rejected'; resolvedCharacterId?; resolvedAt?; resolvedOperationId? }>`（缺省时 `pending-approval` 批次的条目均视为 `pending`）。批次内仅处理部分条目时，只推进对应条目的 `itemDecisions`，保持整批 `status = 'pending-approval'`，直至批次下再无 `pending` 条目才按既有审批回执推进至终态（存在已批准条目则归入 `approved` 并对齐 `character_identity_approvals` 修订号，全项忽略则置 `cancelled`），确保 `FinalizationGeneration.sealedEffect` 与旧库 `isDeepStrictEqual(envelope.proof, currentProof)` 字节级兼容。
  - **跨批次同名聚合与按章升序无损重放**：`listPendingFinalizedGroups` 汇总所有有效未过期 `finalized-generation` 批次中仍为 `pending` 的条目，按 `characterRosterIdentityKey(name)` 聚合；组间按首次出场章 `MIN(chapterNumber) ASC` 排序，组内按 `(chapterNumber ASC, proposalId ASC, selectionKey ASC)` 排序。`resolveFinalizedGroup` 在单个事务内支持新建合并、归入已有角色（可选经 `commitCharacterIdentities` 将原名记入 `character_aliases`，静态字段仅做 `fill-empty`）、拆分为逐章处理以及忽略。重放多章动态状态严格按 `chapterNumber ASC` 执行，并将「补录历史时间线节点」与「更新当前 `characters.cs_*` 投影列」解耦：若目标字段已由更晚定稿章或更晚作者编辑拥有（`later-source-owns` 或严格更晚的作者生效章），仍按 `(character_id, chapter_number, field, finalizationId, value)` 幂等补录带证据的 `effective_chapter = source.chapterNumber` 历史节点（有当前 `summary_snapshots` 时经 `appendDerivedCharacterStateNode` 写 `derived`，缺失快照时经 `appendAdoptedCharacterStateNode` 写 `preserveChapter: true` 的 `adopted`，不再把历史章号抬升到后续章），仅保护高章 `characters.cs_*` 不被倒退覆盖；且作者显式确认新建或归入目标 `characterId` 时，不再要求历史章 `fcs:<finalizationId>` 冻结快照里已存在 `uniqueFrozenCharacter` 才允许写入状态或时间线节点（仅写入 `summary_snapshots` 冲突候选队列时仍校 `uniqueFrozenCharacter`）。
  - **零额外调用提取轻量静态初稿**：复用 `update_character_cards` 与 `STATE_OUTPUT_CONTRACT`，仅允许对尚未入库的新出场命名人物附带可选 `newCharacterProfile`（`role`、`gender`、`age`、`appearance`、`personality`、`background`，文本总长不超过 100 字符，正文未提及填 `null`，禁止编造；已入库角色忽略该字段）。旧产物无 `newCharacterProfile` 时解析结果不附加该键，`proveCharacterProposal` 保持 `{ name }` 不变；多章聚合预览按章号升序互补合并各章非空字段并允许作者确认前微调。
- 作者原稿导入（`FinalizedDraftImportRepository.commit`）在写 `finalization_outbox_all` 的同一事务里调用 `freezeFinalizedCharacterSnapshot`，与正常定稿对齐。`finalized-generation` 在 `resolveItems` 中启用项目级别名回查，只填 `candidateIds`、保持 `unresolved` 且不自动合并；无档案字段的单批 `finalized-generation` 条目在界面默认选「暂不采用，保留候选」，并展示来源章号与状态摘要。

`firstVisibleChapter` 把两种都算成第 N 章。蓝图提示词、蓝图预检里的关系反转和写正文的人物时间线，都先过 `knownBeforeWriting` 再往下算，几处对「从哪章起看得到」口径相同（2026-12-18，#1346 补齐写正文和关系）。死亡提醒仍用 `withoutOutcomesAdoptedFrom`，只去掉采纳自本章及以后定稿的结果，被推迟存的采纳仍按存储章算：采纳的复活推迟存时，中间几章仍会提醒，留待后续统一。

- 采纳自第 N 章及以后定稿的结果去掉。从第 N 章定稿采用的关系存成作者节点、不带 `source`，靠操作号前缀 `finalized-relation:accept:` 认出，来源章取同一操作号里最早的生效章，连同这次解除的旧行一起去掉。
- 采纳的结果因作者写过更晚的章而存到第 M 章时，上面这几处按来源章 N 算（死亡提醒除外，见上），第 N+1 章到第 M-1 章也看得到；同一项里生效章在第 N+1 到第 M 章之间、写在采纳之前的旧节点，是这次采纳盖掉的，一并不算。只改读法，不改库。
- 关系没有记来源章。同一次采用写下的新行存在来源章，解除旧行的节点可能被推迟存到旧行所在的更晚章，所以按同一操作号里最早的一章算来源章。

写正文的人物时间线随运行冻结，续写和重试沿用原来那份，改读法不影响在途运行。审稿材料里的人物状态段和 AI 蓝图检查仍直接用 `firstVisibleChapter`：审稿续跑会重算冻结材料并逐字比对，改了以后，升级前对重开的定稿章开始的审稿就续不了。以后要统一，先处理这条续跑。审稿报告里的一致性提醒和写章预检是同一个函数，跟着这里变；升级前开始、冻结的提醒里已有关系反转一条的审稿，升级后读法不同时续不了，要重新审一次。

死亡提醒把人物的身体状态和定稿死亡事实按章排成一条，只看目标章开头时最后一段连续的死亡。同一章里作者设定压过定稿事实，定稿事实压过派生状态。作者手写的状态从第 N 章开头就成立：从本章起活着的，本章不提醒；从本章起已死的，本章就提醒，文案不写章号，升级前作者手填的也一样。从第 N 章定稿采纳的状态是那一章写完后的，重写第 N 章时不提醒，见上一节。键是 `death:<死亡章>:<characterId>`；人物在时间线里没有身体状态、只有定稿死亡事实时，仍用那条事实的 `fact:` 键。作者对旧键 `fact:` 记过「这是有意安排」的，按原来的章或全书范围继续有效，但只管那一次死亡。

只认首句直接写明的死亡，例如「已死，被油布盖住」。写得绕、后文有转折或疑问的一律不提醒，也不为漏掉的写法补词：误报比漏报更伤人。范围按 169 个真实身体状态值定，其中 2 个是死亡，其余 167 个误报为 0。真实模型常写的「左肋中刀，失血身亡」这类死因加死的写法也不提醒，交给后续的自动检查（#1346 后续）；定稿整理的写入保护另认作者写的这类写法，见「作者填过的状态怎么更新」。首句之后出现「不、未、没、生、活、但」这类可能翻转意思的字，也不提醒，例如「已死，尸体未处理」。身体状态分三种：直写死亡、写明活着、看不出来。看不出来的（如「心口中箭，当场身亡」「遗体已下葬」「左肩有伤」）既不单独触发提醒，也不取消已经成立的死亡。只有写明活着（「已复活」「从假死中醒来」），或作者把身体状态清空，才取消。活着也只认直接写明的：分句要以「活着、已复活、被救活、醒来、Alive、Revived by …」这类已完成的说法开头。没说成的（「可能复活」「等待复活」「复活失败」「awaiting resurrection」）和别人活过来，都算看不出来。「被大夫救活」这类写了施动者的也算看不出来：中间是人名还是「未能」「以为」，分不开。说法后面只能到此为止，或接「后……」、by、after 这类后续；同一分句里接「并」「但」、and、but 的也算看不出来，「复活并归队」和「复活并未成功」分不开。这类后续里带「不、没、未、难、无」或 not、never、no 的，同样看不出来，例如「醒来后不久断气」。整个值里又写到死亡（含去世、离世、牺牲、遇害、气绝）的不算活着，「复活后遇害」「醒来后去世」都是死；紧跟在险些、差点、差一点、几乎后面的死亡说法（可隔「被」加至多三个字，如「险些遇害」「差点离世」「险些被人杀死」）和「牺牲了」加手、臂、腿、脚、眼、耳、指不算写到死亡，死亡词表与判活用的是同一份，「还活着，险些遇害」仍算活着；后面另写的死仍算，「已复活，险些遇害但后来去世」是死。「仍然活着」「依然活着」「依旧活着」算活着。英文 survived 后面不接 by：「Survived by his daughter」是讣告写法，人已经死了。不列推测词：漏认只是多提醒一次，错认则死人不再提醒。日文写法一律看不出来，写作语言只有中英。作者改了同一章整理出的值，就以作者的为准，被换掉的「已死」不再作依据；定稿事实写明的死亡不受影响。复活后写得含糊会多提醒一次，作者可以点「这是有意安排」；死了却不再提醒不可接受。依据是真实模型的原值：4 种死法各定稿一章后事，共 12 次，写出身体状态的 3 次都不写活着；假死醒来和复活共 6 次，都写明活着。审稿续跑时，冻结的提醒与升级前的算法结果相同，就沿用升级前的内容。

## 定稿后蓝图状态检查（2026-12-18，#1346）

定稿后的自动状态检查作为独立图谱运行种类 `state-check`（操作名 `blueprint-state-check`，独立开根）存在现有生成账本中，不新增表、不新增列，数据库版本保持 13。

- **结果不落库、读取时现算**：检查发现留在生成产物里，不单建提醒表。`listStateFindings` 先按当前未定稿蓝图快照预筛相关 `blueprint-state-check` 运行，不按运行条数过期仍未定稿章节的有效提醒，也不走全书重绑定（`graphRecovery`），直接校验冻结上下文与产物哈希后解析，再按当前蓝图快照、定稿状态和四栏（身体状态、关键物品、实力、关系）生效节点现算有效提醒。蓝图被改、依据节点失效、目标章定稿或来源章删除后，提醒自动消失。
- **「已对过」按节点编号集合推算**：不用章号水位。某章已对过的节点等于此前可读且该章快照未变的 `state-check` 运行中与之对照过的节点编号并集；窗口取触发章之后最近 5 章未定稿蓝图，按蓝图提及的人物名筛选出场人物的四栏生效值。重新定稿旧章、作者手填与采纳的状态节点编号不同，下次触发自然纳入；空值不算变化；没有新节点要对时不建运行（`GENERATION_GRAPH_STATE_CHECK_NOTHING_NEW`）。
- **豁免按人物加栏目**：写进现有 `consistency_exemptions`，键为 `state:<subjectId>:<aspect>`（关系再加 `:<targetId>`），不按节点集合哈希。同一矛盾在不同次运行引用的节点集合或重新定稿后的节点编号会变化，按人物加栏目保持豁免稳定，且旧版 1.5.6 可无错读取。
- **全书在途守卫排除后台状态检查**：`projectGenerationInFlight` 在内存 `pending` 与账本 `generation_attempts` 两端都排除 `blueprint-state-check`，避免后台检查在途时阻塞情节大纲恢复稿保存与续写；手动 AI 蓝图检查仍保持原守卫行为。

## 已定稿章节单步重新生成要点与角色状态（2026-12-24，#1422）

本节为 `#1422` 先行架构契约，紧随本 PR 的实现 PR 按此落地。

已定稿章节在后处理生效后，支持作者单独发起「重新生成章节剧情要点」（`chapter_notes`）与「重新生成角色状态更新」（`character_cards`）。这两项操作属于在当前权威定稿收据之上发起的可选刷新，不撤回既有定稿完成态，也不推进 `continuity_projection_meta.generation` 连续性水位。数据库表结构不变，版本保持 13。

### 已生效定稿基线与可选刷新解耦

- **禁改后处理跑批表且失败不降级完成态。** 章节定稿后处理的 `chapter_notes` 已写出当前有效的 `summary_snapshots` 行，或 `character_cards` 已完成提交并封存收据后，该步骤即进入已生效态。已生效后的可选刷新不新建 `trigger_source_type = 'chapter_finalize'` 的 `post_process_runs` 行，也不调用 `PostProcessRepository.markStepFailed` 把既有已通过步骤的 `post_process_steps.ok` 置回 `0`。可选刷新在途、失败或取消时，原有的 `summary_snapshots`、蓝图章节要点、`characters.cs_*`、`character_continuity_events` 与既有待确认项全部保持不变。`post_process_runs.all_critical_passed` 保持为真，不会触发 `guardChapterWriting` 阻断下一章开写，也不会阻断同章发起或重试 `character_cards`。`GenerationDraftEffects.postProcessComplete` 保持已完成判定，`characterStateRetrySteps` 也不会把可选刷新失败误算进批量续写的 `characterStatePending`。
- **叠加层状态由生成账本槽位驱动。** `finalization-generation:read` 返回当前槽位的已生效运行及最近一次未生效刷新尝试。`PostProcessSteps` 仅按该槽位状态叠加展示刷新中、刷新失败或已取消提示、「已保留原有结果」说明与重试入口。
- **单步刷新 `chapter_notes` 原地更新且不推进水位。** 单独重新生成 `chapter_notes` 提交时，主进程在同一 SQLite 写事务内原地更新该 `draft_id` 在 `summary_snapshots_all` 中的 `chapter_notes` 与 `continuity_facts`，保留同行的 `character_state_candidates`，不推进连续性水位。提交事务同时对照当前活跃名册与 `fcs:<finalizationId>` 及 `preservedCharacterRefs` 校验新 `continuity_facts`。若新 `continuity_facts.characterRefs` 含有不在 `fcs:<finalizationId>.characters` 中的角色引用，或 `fcs:<finalizationId>` 已存有 `preservedCharacterRefs`，事务按新引用同步更新 `preservedCharacterRefs` 并重算 `character_identity_proposals.source_hash`，不改动 `fcs:<finalizationId>.characters` 本体。蓝图章节要点 `blueprints.notes` 已被作者手改过时保留作者文本，未手改时同步更新。
- **槽位链追加刷新运行且账本关联与前驱统一读 `latestInForce`。** `FinalizationGeneration` 允许同一槽位在已有生效运行之后追加显式重算运行，不抛 `GENERATION_FINALIZATION_SLOT_CONFLICT`。新运行提交生效前，槽位的当前生效运行仍为链上最近一次 `effectInForce` 为真的运行，记作 `latestInForce`；若较晚的已封存替代运行随后过期（`sealedEffect` 存在而 `effectInForce` 为空），它清除较早运行的生效态，不复活已被替代的旧结果，也不把已封存的过期刷新或其后的未封存刷新误标为待处理 `latestPendingRefresh`（`hasSealed && !latestInForce` 时 `latestPendingRefresh` 恒为空且 `refreshMode: true` 拒收 `GENERATION_FINALIZATION_SLOT_CONFLICT`）；无账本历史章的 `readFinalizationGeneration` 在无 `latestInForce` 与 `latestNonRefresh` 时回退到 `latest`，且 `canRegenerateFinalizationStep` 仅在未封存待处理刷新（`latestRefresh` 存在）时放行，已封存过期刷新及其后残留未封存刷新一律拒刷。在 `beginFinalizationGeneration` 中，非刷新运行解析相邻槽位前驱校验 `sibling` 时统一取该槽位的 `latestInForce`（无已生效运行时回退 `latestNonRefresh`），而推导父根与默认模型的 `predecessor` 只读非刷新运行（`nonRefreshPrior ?? slotState.latestNonRefresh ?? siblingState.latestNonRefresh`），确保历史章在已封存刷新过期后执行普通修复不误走 `refreshMode` 也不挂载到刷新根。显式刷新运行独立开根并使用请求传入的 `modelId`，其 `character_cards` 前驱校验同样只读同一 `source` 下 `notesSlot` 的 `latestInForce`。槽位链末尾尚未生效的在途、失败或已取消可选刷新运行不会污染父根与模型选择，也不会误触发 `GENERATION_FINALIZATION_PREDECESSOR_REQUIRED`。
- **手动刷新独立开根、提交中断零重发复用且重试耗尽旧根时另开新根。** 手动发起的可选刷新在主进程独立开启新的生成根，不挂载到历史 `batch-chapters` 根或已处于 `ROOT_BUDGET_EXHAUSTED` 的旧根下。运行在 `begin` 与 `commit` 阶段是否读取活跃名册、刷新 `fcs:<finalizationId>`、替换待确认项与整章替换派生节点，只认该运行自身冻结的重算令牌。主进程不扫描同槽位历史运行推断重算身份。仅对未封存的待处理刷新，作者通过 `retryRunId` 重试时新运行继承原运行冻结的重算令牌；`refreshAttempt` 仅在最新尝试以 `finishReason === 'stop'` 结束、最新候选满足 `status === 'completed'` 与 `compositionEligible === true`、且来源与提示词均未过期时报告 `failureCode: null`；无尝试或缺少 `finishReason`（含崩溃中断后恢复的 `reserved`/`dispatch-marked` 尝试）报 `POST_PROCESS_INTERRUPTED`，`finishReason === 'stop'` 但最新候选缺失或不可用报 `FINALIZATION_GENERATION_RESULT_UNUSABLE`。当未封存刷新已完成有效候选但提交中断时，界面叠加层、渲染端调用与 `RunFinalizePostProcessCommand`（`retryInvalidResult`）统一经共享判定（`isReusableCompletedRefresh` / `refreshRetryRunId`）省略 `retryRunId`，渲染端照常传入当前选定的 `modelId`；`planBegin` 直接复用该已完成且合规的候选运行（不要求 `request.modelId` 与原刷新模型一致，原刷新模型已删除时仍以零次模型请求完成提交，不因 `attempts.length` 达到上限而拒收）。若原刷新无可提交候选、提示词或来源已变化、或原刷新根已处于 `ROOT_BUDGET_EXHAUSTED` 等阻断态，`beginFinalizationGeneration` 按调用方当前 `request.modelId` 开启新的独立生成根，不沿用旧刷新的模型 ID 或已阻断旧根。普通定稿后处理重试不携带该令牌。

### 角色身份快照分离与待确认项原子替换

- **普通路径读冻结快照而显式刷新读活跃名册。** 初次定稿与不带重算令牌的普通定稿后处理重试，继续通过 `SummaryRepository.readFinalizedCharacterContext` 读取 `fcs:<finalizationId>` 冻结快照，保留既有冻结身份绑定与 `FINALIZED_CHARACTER_ID_RETIRED` 校验。携带重算令牌的显式手动刷新运行同时覆盖 `chapter_notes` 与 `character_cards`，在 `begin` 捕获上下文与 `commit` 提交复验时均直接读取并校验当前活跃名册，即 `retired = 0` 的在册角色、当前显示名、当前有效别名与当前 `character_relationships` 作者关系行。定稿后新增、改名、补充别名或退休角色直接反映到本次刷新上下文，单独刷新 `chapter_notes` 即使先于 `character_cards` 执行，也不会因旧快照含已退休角色而触发 `FINALIZED_CHARACTER_ID_RETIRED`。`fcs:<finalizationId>.characters` 始终保持 `characterId` 唯一，每个在册 `characterId` 至多保留一条当前记录，绝不塞入已退休角色或同一 `characterId` 的旧名副本。两个不同在册 `characterId` 合法共用同一 `displayNameSnapshot` 时照常并存，继续按既有 `hasUniqueFrozenDisplayName` 与 `sharedLabel` 规则将同名更新转入待确认项交作者消歧。
- **历史与跨步事实引用分离至 `preservedCharacterRefs`。** 显式刷新运行在途、校验失败或取消时，原有的 `fcs:<finalizationId>` 快照、`summary_snapshots_all.character_state_candidates` 与既有的 `finalized-generation` 角色提议批次全部保持不变。单独刷新 `chapter_notes` 提交时，主进程对照当前活跃名册与 `fcs:<finalizationId>` 及 `preservedCharacterRefs` 校验 `continuity_facts`，在 `fcs:<finalizationId>` 的可选字段 `factsCharacters` 记录本次参与事实校验的活跃角色 `{ characterId, displayNameSnapshot }` 姓名快照集合，按新引用同步更新 `preservedCharacterRefs` 与 `character_identity_proposals.source_hash`，不改写已有 `fcs:<finalizationId>.characters`；若迁移旧章尚无 `fcs:<finalizationId>`，则按当前活跃名册与 `factsCharacters` 初始化写入快照。单独刷新 `character_cards` 校验通过并进入同一 SQLite 写事务提交时，主进程将 `fcs:<finalizationId>.characters` 原子刷新为当前活跃名册并替换本章待确认项：若已有旧 `fcs:<finalizationId>`，沿用其 `factsCharacters`（缺省取旧 `characters` 的 `{ characterId, displayNameSnapshot }` 集合），使角色改名或定稿后新建角色复用普通名词及旧名时不误降级尚未重算的 `chapter_notes`，同时保持参与角色的绑定完备性校验；若无旧 `fcs:<finalizationId>`，则不设 `factsCharacters`，若既有 `continuity_facts` 含任一未绑定 `characterRefs` 的实体事实则记 `factsLegacyUnbound: true` 以在刷新 `chapter_notes` 或普通修复前保持 `'legacy'` 不误抬升为 `'current'`，并将本章既有 `continuity_facts.characterRefs` 中存在于 `characters` 表、显示名唯一映射且不在新唯一在册名集合内的历史 `(characterId, displayNameSnapshot)` 一并分离写入可选辅助字段 `preservedCharacterRefs`，同步重算 `character_identity_proposals.source_hash`。`preservedCharacterRefs`、`factsCharacters` 与 `factsLegacyUnbound` 不进入 `SummaryRepository.readFinalizedCharacterContext`、状态候选校验与 `CharacterProposalService.assertFinalizedSourceCurrent`。`SummaryRepository.listFinalizedContinuityBefore` 核验 `fact.characterRefs` 时同时接受 `fcs:<finalizationId>.characters` 与 `preservedCharacterRefs` 中 `(characterId, displayNameSnapshot)` 的精确匹配，对照 `fact.entities` 时以 `factsCharacters ?? characters` 按未退休角色过滤后依据抽取时点显示名判定，忽略已退休角色与事实生成后新建角色，不因角色退场、改名后先单刷任一步或在册新角色复用旧名而降级失败。当前序章节重开导致连续性水位失效、后续经普通 `SummaryRepository.saveFinalizedContinuity` 按 `fcs:<finalizationId>.characters` 重新校验写入 `continuity_facts` 时，若 `fcs:<finalizationId>` 存有此前单步刷新留下的 `factsCharacters`、`preservedCharacterRefs` 或 `factsLegacyUnbound`，在同一 SQLite 写事务内一并清除以恢复与 `fcs:<finalizationId>.characters` 对齐。
- **旧提议批次置为 `cancelled` 并保留 `receipts` 去重回执。** 提交事务将同一 `finalizationId` 下仍处于 `pending-approval` 的旧 `character_identity_proposals` 批次状态更新为 `cancelled`，严禁物理 `DELETE` 该行，以免破坏历史运行 `FinalizationGeneration.sealedEffect` 的回执校验。本轮存在未决新角色出现项时另建新的 `pending-approval` 批次，不存在时不留待审批次。提交事务同时清空 `summary_snapshots_all.character_state_candidates` 中归属本 `finalizationId` 的未决定 `pending` 与 `relationPending` 候选，再按 `receipts` 过滤后写入本轮新候选。`summary_snapshots_all.character_state_candidates` JSON 中的 `receipts` 按 `candidateKey`（`fcs-state:*` 与 `fcs-relation:*`）记录的历史接受与拒绝去重回执、已 `approved` 或已 `cancelled` 的历史提议批次、受保护角色字段及作者关系行全部保留，不覆盖也不重复提议。

### 重算中间已定稿章节的整章派生节点替换与状态回退

全书已定稿至第 `M` 章、作者回头单独重新生成第 `k` 章（`1 <= k <= M`）的 `character_cards` 时，主进程按本章 `finalizationId` 边界在同一 SQLite 写事务内执行确定性本地重算。该操作不触发第 `k+1` 章至第 `M` 章的模型重抽取。

- **整章替换派生节点并保留真实章号与全新 `event_id`。** 提交事务先删除 `character_continuity_events` 中归属本 `finalizationId` 的上一轮全部六个动态状态栏 `derived` 节点与 `derived:${finalizationId}:relation:*` 派生关系节点，再写入本轮新产出的 `derived` 节点。`character-continuity-repository.ts` 的 `appendNode` 将 `preserveChapter` 扩展至全部 `provenance.kind === 'derived'` 节点。重算第 `k` 章写入的状态与关系节点始终保持 `effective_chapter = k`，不被后续已定稿章节 `> k` 向上钳制到 `M`。重算写入的 `derived` 状态节点 `event_id` 必须纳入本次重算运行标识或 `randomUUID()`，与 `appendDerivedRelationNode` 保持一致。该节点号不得依赖先删除旧行后由 `appendNode` 按剩余行计算的 `seq`。当更晚章 `m > k` 拥有 `characters.cs_*` 时，删除后重算的 `seq` 会在多次重算间重复碰撞。纳入重算运行标识或 `randomUUID()` 后，即便 `characters.cs_*` 当前由更晚章 `m > k` 拥有且未推进 `cs_provenance[field].revision`，每次重算替换仍产出全新 `event_id`。
- **按第 `k` 章时点判定局部保护并与更晚章列归属解耦。** 判定第 `k` 章自身能否写入时间线 `derived` 状态节点时，主进程按第 `k` 章时点检查局部保护，不走 `evaluateFinalizedFieldPatch` 的 `later-source-owns` 短路。第 `k` 章局部保护包含四类情形。第一类是生效章 `>= k` 的 `author` 或 `adopted` 设定。第二类是保存时点覆盖第 `k` 章的作者回写保护，满足当前 `cs_provenance[field]` 为 `author` 且 `chapterNumber >= k`，或该字段最近一次写入的有效 `author` 或 `adopted` 节点为 `author` 且其保存时点章号 `saveChapter >= k`。该条件覆盖生效章 `< k`、`= k`、`> k`，更晚定稿章已接管书末列，或后续定稿作废后仅余该章号的情形。第三类是未知章号的非空 `legacy` 值。第四类是第 `k` 章开头处于死亡保护且新值不是直写死亡。命中任一局部保护时，第 `k` 章不写 `derived` 状态节点。第 `k` 章开头由作者或死亡保护管辖且新值为空白时，同样不写节点也不生成候选。触发第 `k` 章局部保护且新值非空时，若书末当前列 `characters.cs_*` 尚未被更晚的有效定稿章 `m > k` 接管，主进程写入绑定本 `finalizationId` 的第 `k` 章待确认状态候选。若书末当前列已由更晚的有效定稿章 `m > k` 拥有，或由生效章 `>= k` 及保存时点 `>= k` 的作者保护、非空 `legacy` 保护或死亡保护持有，`characters.cs_*` 与对应 `cs_provenance` 保持不变。其中书末当前列已由更晚有效定稿章 `m > k` 拥有（同时核验 `cs_provenance` 当前有效派生来源与时间线中 `effective_chapter > k` 的权威 `derived` 节点，覆盖末章 `M` 删除或重开替换留下失效 `cs_provenance` 而中间章 `m` 仍在生效的情形）时，触发第 `k` 章局部保护直接跳过旧章状态候选，避免接受旧章候选把第 `m` 章的书末列回写覆盖。当第 `k` 章未触发局部保护而已有更晚有效定稿章 `m > k` 拥有时，主进程仅写入 `effective_chapter = k` 的历史 `derived` 节点，供第 `k+1` 章至下一个覆盖节点之前的章节按时间线读取。
- **本 `finalizationId` 拥有当前列时执行更新或遗漏确定性回退。** 作者保存角色状态时，主进程在 `author` 连续性节点的 `evidence_json.fieldProvenance` 元数据中同步记下保存时点已定稿章号上界 `saveChapter`，其值等于保存时写入 `cs_provenance[field].chapterNumber` 的章号，直接复用既有 `fieldProvenance.chapterNumber` JSON 结构，无需数据库表结构迁移。若某字段在 `characters.cs_*` 当前仍由本 `finalizationId` 拥有，且本轮给出未受保护的新值，主进程直接更新该列并递增 `cs_provenance[field].revision`。若同一角色的 `update` 省略该字段，或上一轮由本 `finalizationId` 更新过的在册角色本轮未出现在 `updates` 中，主进程不保留上一轮留下的旧值，也不写空值 `derived` 节点。主进程从移除本 `finalizationId` 旧节点后的剩余有效时间线节点中，确定性取最新有效节点回写当前列。候选回退节点涵盖剩余权威定稿来源的 `derived` 节点，以及仍生效的 `author`、`adopted` 与 `legacy` 节点。`CharacterStateFieldProvenance` 与 `currentCharacterProjection` 仅接受 `kind` 为 `'author'`、`'derived'` 或 `'legacy'` 的三类结构，不存在 `kind: 'adopted'` 或 `legacy.authorChapter` 字段。回退到更早 `derived` 节点时，主进程关联该稿 `drafts.version`、`summary_snapshots.projection_generation` 与当前权威 `projectId` 重建 `sourceOrder`，其中 `continuityEpoch` 取 `${projectId}:${projectionGeneration}`，将该字段来源写为 `{ kind: 'derived', source, sourceOrder, revision }`。回退到 `author` 节点时，主进程读取该节点记录的 `saveChapter`，写为 `{ kind: 'author', chapterNumber: Math.max(effectiveChapter, saveChapter ?? effectiveChapter), revision }`，保留 `#1349` 阻断 `<= saveChapter` 旧章重算越过作者后填值的保存时点保护。`#1422` 之前创建且原 `cs_provenance.chapterNumber` 已被后续定稿覆盖的历史 `author` 节点无 `saveChapter`，回退至 `effectiveChapter`。回退到 `adopted` 节点时，主进程按现有落盘约定写为 `{ kind: 'author', chapterNumber: source ? source.chapterNumber : effectiveChapter, revision }`。回退到带 `authorChapter` 的 `legacy` 节点时，主进程写为 `{ kind: 'author', chapterNumber: authorChapter, revision }`。回退到无 `authorChapter` 的 `legacy` 节点时，主进程写为 `{ kind: 'legacy', revision }`。没有任何有效节点时，主进程将该列置为 `''`，并将 `cs_provenance[field]` 写为 `{ kind: 'legacy', revision }`，不删键归零 `revision`。`src/shared/character-identity.ts` 的 `decideDerivedPatch` 非空非派生保护分支仅对 `current.value !== ''` 的非派生字段触发 `legacy` 保护，因此 `value = ''` 配合 `{ kind: 'legacy', revision }` 既满足 `CharacterStateFieldProvenance` 与 `currentCharacterProjection` 的三类严格键结构校验，又保留单调递增的 `revision` 拦截过期候选，且不会阻塞后续章节的正常派生写入。以上各类回退均保持 `revision` 单调递增。主进程同时按该角色剩余有效的 `derived`、`author` 与 `adopted` 章号来源重算 `characters.cs_updated_at_chapter`，防止角色失去全部派生来源后 `readStateUpdatedChapter` 兜底误显「第 `k` 章更新了当前状态」。`CharacterRepository.rowToData` 在 `cs_updated_at_chapter` 为 `NULL` 时会跳过构造 `currentState`。仅当该角色已无任何剩余有效的 `derived`、`author` 或 `adopted` 章号来源，且至少还有一个非空 `legacy` 状态栏时，主进程才将 `characters.cs_updated_at_chapter` 置为合法哨兵 `0`，不影响 `readStateUpdatedChapter` 页头隐藏规则。当该角色无任何剩余有效的 `derived`、`author` 或 `adopted` 章号来源且六个状态栏均为空串时，主进程将 `characters.cs_updated_at_chapter` 置为 `NULL`，同时在 `cs_provenance` 中保留已递增的 `{ kind: 'legacy', revision }`。
- **页头章号与蓝图状态检查按新 `event_id` 自然收敛。** 角色页头「第 N 章更新了当前状态」从更新后的 `character_continuity_events` 与重算后的 `cs_updated_at_chapter` 现算。`blueprint-state-check` 以 `uiActionNonce = state-check:${finalizationId}` 按 `finalizationId` 幂等复用原次检查运行，单步重算不复用该点击号重跑旧 `finalizationId`。引用已删旧 `event_id` 的历史提醒在 `listStateFindings` 读取时立即自动失效，本轮新产出的 `event_id` 在后续新 `finalizationId` 触发定稿检查时自动纳入比对。

## 共享层口径（注释清理 #852 第 3 个 PR，src/shared）

### `src/shared/character-continuity.ts`

- `ContinuityProvenance`：节点的来历，与 character_continuity_events.provenance_json 的 kind 一一对应。
- `kind: 'legacy'`：authorChapter：升级前这个状态字段就是作者填的，值是当时记下的章号。
- `value`：空串表示已清除。
- `seq`：同一系列内的写入次序。基线节点没有记录，按 0 算。
- `matchedAuthor`：只有定稿关系带：抽取这一章时，这条说法和作者当时的设定一样。作者之后怎么改设定都不改它。
- `CharacterRelationPair`：同一对角色（不分方向）的有效关系。conflict 为真表示说法互相冲突，交给读者判断，不替作者选。
- `firstVisibleChapter`：作者定的值「自第 N 章起」生效；派生值和基线是第 N 章写完后的状态，重写第 N 章时还不存在。升级前作者填的状态按当时记下的章，不按升级快照章。
- `withoutOutcomesAdoptedFrom`：去掉采纳自本章及以后定稿的结果。只给死亡提醒用，理由见「采纳来的状态从哪一章算起」。
- `knownBeforeWriting`：写第 chapter 章之前已知的节点：去掉采纳自本章及以后定稿的结果，被推迟存的采纳按来源章算，它盖掉的旧节点不算。蓝图提示词、蓝图预检里的关系反转（含审稿报告里的一致性提醒）和写正文用，审稿材料里的人物状态段和 AI 蓝图检查不用，理由见「采纳来的状态从哪一章算起」。
- `seriesKey`：状态每角色每字段一个系列；关系每一行一个系列，同一对角色的多行互不覆盖。
- `DerivedRelationRun`：定稿对一对人物的说法里，值、方向、matchedAuthor 都相同的连续几章是一段，head 是最早那一章。 作者拒绝过其中一章的说法，整段都算拒绝。
- `authorMovedOn`：正文当时是照着作者设定写的，作者之后给这对人物换了从更晚的章起生效的设定：这段说法不再算数，也不和新设定并存。 作者只删掉设定、没写新的时，定稿记录照旧生效。
- `derivedRelationRuns`：按 relationshipId 分组，段按章升序。同一章重跑过几次时只认最后写入的说法。
- `latestNodesBefore`：写第 chapter 章时已经生效的最新节点。传 Infinity 得到当前值。ids 只筛结果里的主语，判断冲突时两个方向的节点都算。 定稿关系返回所在那一段的段首，不是最新一章的节点。 nodes 应来自只含有效节点的读取（派生节点的稿仍是定稿，见 ADR-0024、ADR-0025）。
- `StateChapterRange`：last 是下一章和蓝图最后一章里较大的那个。
- `resolveStateEffectiveChapter`：章号不合法时退回下一章。上限挡住手误：节点不早于同系列已有的章，写太大的章号后这个字段之后的改动都会被推到那一章。（仅约束作者手填与采纳生效章。`#1422` 落地后，定稿派生节点在 `appendNode` 中按来源章号保留 `effective_chapter`，不向上钳制。）
- `value`：removed 时是被去掉的旧值，其余时候是节点的值。
- `replaced`：作者采用定稿发现的关系时被换掉的旧值，这时 node 带着定稿的原文。
- `foldAdoptedRelations`：采用在事件表里是解除旧行、派生值、作者新值三个节点，作者看到的是一件事。靠同一次操作认定，手工改的不合并。
- `withoutRelationRestatements`：时间线只列变化：一段定稿关系只留段首，重述的段首也不留。 和作者设定一致的段只有在上一段是定稿自己的另一种说法时才算变化（正文回到了作者设定）。 说法和上一段一样、上一段和作者一致而这一段不一致时，是作者中途改了设定，正文没跟，算变化。 nodes 要带上这对人物两个方向的节点，只有一边时会把隔着对方说法的两段并成一段。
- `characterTimeline`：同章同字段的取舍规则与 latestNodesBefore 相同。

### `src/shared/character-death-state.ts`

- `isDeathState`：只认身体状态首句整句就是死亡的写法，可以带本人名字；拿不准的都不算。死亡提醒用它，所以「左肋中刀，失血身亡」这类死因写法不提醒，交给后续处理（#1346 后续）。定稿整理的写入保护也用它，并另加下一条。真实值语料在 `src/shared/__tests__/fixtures/physical-state-values.json`。
- `writesCausedDeath`：只给定稿整理的写入保护用，判作者写的或采用的身体状态是不是死因加死：有分句以身亡、毙命、气绝、丧命、殒命、离世、去世、病逝、溺亡、死亡结尾，全句没有拿不准、险些、传闻这类说法。写别人死的句子（「目睹同伴中刀，失血身亡」）也会认，代价是本人后一章的身体状态多给一条建议，作者采用一次即恢复自动更新。不接死亡提醒、预检和提示词，那几处口径不变。上面 167 个不是死亡的真实值，它一个也不认；对照语料在 `electron/repositories/__tests__/fixtures/author-death-corpus.json`。
- `isAliveState`：只认写明活着、醒来或复活的小句，带否定的不算；整个值里又写到死亡的（「假死」除外）不算。原值语料在 `src/shared/__tests__/fixtures/after-death-states.json`。

### `src/shared/blueprint-character-states.ts`

- `blueprintCharacterStates`：请求范围里每一章各存一份，内容是那一章开始之前的状态。
- `blueprintCharacterStatesFor`：先写这一批最早那份，批里后来的变化只列变了的人物。
- `keptRelationPairs`：每人最多 5 条关系，作者设定过的先留；同一对人的几种说法要么都留，要么都不留。

### `src/shared/character-identity.ts`

- `resolveCharacterIdentity`：候选来自项目与来源限定的精确别名查找，绝不用相似度（原文：Input candidates come from a project/source-scoped exact alias lookup; never similarity.）
- `advancesProjectContinuity`：验证过的转移来源共享拷贝的投影世代计数，同世代允许、章与修订顺序仍拒回退（原文：A verified transfer origin shares the copied projection generation counter: `${origin}:G` is treated as `${projectId}:G`, so an equal generation is allowed and chapter/revision order below still rejects regressions.）
- `decideDerivedPatch`：调用方在同一同步提交事务里重算哈希并读字段与权威（原文：Caller recomputes hashes and reads field/authority in the same synchronous commit transaction.）
- `rejectedCharacterProposalKey`：拒绝键按来源与值精确去重，新的定稿来源可以再提（原文：Exact source/value-scoped dedupe; a new finalization source may propose again.）
- `resolveScopedCharacterIdentity`：名字单独从不证明身份，匹配是精确、限定范围且带版本的（原文：Names alone are never proof of identity. Matching is exact, scoped and versioned.）
- `action`：作者动作由主进程显式给出，绝不从生成文本推断（原文：Main-process explicit author action, never inferred from generated text.）

### `src/shared/character-proposal.ts`

- `edits`：对规划材料候选的作者改动，只在显式采用决定时才应用（原文：Author changes to planning-material candidates, applied only with an explicit adoption decision.）

### `src/shared/character-role.ts`

- `normalizeCharacterRole`：角色值规整：未知旧值有意回退到最不意外的可编辑角色（原文：Normalize persisted or external role values before they enter application state. Unknown legacy values deliberately fall back to the least surprising editable role.）
- `getCharacterRoleLabels`：与语言无关的显示数据，供渲染端使用（原文：Locale-neutral display data for renderer consumers.）

### `src/shared/character-timeline-prompt.ts`

- `CharacterTimelinePromptLines`：按 characterId 存的提示词行。没有任何节点的角色不在里面，档案沿用原来的行。
- `withTimelessBaselineRelations`：M08 基线的状态是升级那一刻的快照；关系基线没有章号，是名单里一直有的事实，按开篇就有算。

### `src/shared/finalized-continuity.ts`

- `FinalizedSourceIdentity`：现有定稿收据字段，用来把派生材料绑到不可变正文（原文：Existing finalization receipt fields needed to bind derived material to immutable prose.）
- `projectionGeneration`：语义抽取开始前冻结的项目连续性水位（原文：Project continuity watermark frozen before semantic extraction starts.）
- `characterRefs`：显示标签保持可读，只有这些证明过的 ID 才是身份引用（原文：Display labels remain readable; only these proven IDs are identity references.）
- `FinalizedCharacterStateCandidate`：机器派生的定位器，从不成为作者确认的事实（原文：A machine-derived locator only; it never becomes an author-confirmed fact.）
- `characterId`：仅在保留的旧定位器上缺失，不足以作新写入（原文：Absent only on preserved legacy locators, never sufficient for a new write.）
- `candidateKey`：当前来源绑定的决定上存在，仅保留的旧行省略（原文：Present on current source-bound decisions; omitted only by preserved legacy rows.）
- `FinalizedCharacterEvidence`：偏移按 JS UTF-16 码元计，作用于不可变、未规整的正文（原文：Offsets count JS UTF-16 code units in the immutable, unnormalized prose.）
- `authorRelations`：只用来告诉模型作者已有的关系，不参与身份比较。升级前冻结的在途定稿没有这个字段。
- chapterNumber 标识已验证项目谱系内的章，草稿 ID 标识版本不是章（原文：chapterNumber identifies the chapter within the verified project lineage; draft IDs identify versions, not chapters.）
- `finalizedCharacterPromptCards`：只用于渲染，原字段仍是 CAS 基线；originProjectId 必须是主进程验证的转移权威（原文：Render only: the original fields remain the CAS baseline. originProjectId must be main-verified transfer authority.）
- `FinalizedCharacterStateOccurrence`：需要显式身份决定的模型出现项，绝不自动合并（原文：A model occurrence requiring an explicit identity decision, never an automatic merge.）
- `FinalizedRelationChange`：模型报告的一条关系变化，角色身份和原文都已校验。
- `FinalizedRelationCandidate`：派生关系与作者设定不一致时留给作者的待确认项，存在 summary_snapshots.character_state_candidates 里。
- `authorLinesAtCreation`：建议创建时这对人物两个方向的作者行，每项是 [来源, 目标, 关系] 的 JSON，已排序。升级前写的候选没有这个字段。
- `authorRelations`：列出时现读，作者后来改过就是改后的值。
- `parseRelationChanges`：relations 是附带产物：不合格的条目丢掉，绝不让它挡住状态更新或触发重新生成。
- `parseFinalizedCharacterStateResponse`：主进程用自己冻结的上下文重新解析已落定产物后才做领域提交（原文：Main re-parses the settled artifact with its own frozen context before domain commit.）
- 独立的码让修复回合能点名缺失字段，而不是只给空退出（原文：A distinct code lets the repair turn name the missing field instead of offering only the empty exit.）
- `sharedLabel`：即使模型给了明确 ID 也无法区分冻结显示标签相同的两个来源角色，保留出现项交作者批准（原文：Even an explicit model ID cannot disambiguate two source characters with the same frozen display label. Preserve the occurrence for author approval.）
- `currentFinalizedDraftId`：派生定位器过期时要读的当前定稿正文（原文：Current finalized prose to read when this derived locator is stale.）
- `characterStateCandidates`：只用来定位绑定的定稿正文，从不作为事实显示（原文：Used only to locate the bound finalized prose, never rendered as a fact.）
- `source`：仅缺失于来源无法安全重建的 v2 之前行（原文：Missing only for pre-v2 rows whose source cannot be safely reconstructed.）
- `sourceStatus`：缺失的旧调用方须与 legacy 完全同等对待，绝不算 current（原文：Missing legacy callers must be treated exactly like `legacy`, never current.）
- `projectionGeneration`：抽取前冻结的水位，过期的在途结果不得推进它（原文：Watermark frozen before extraction; stale in-flight results must not advance it.）
- `source`：抽取前冻结，主进程提交时重新校验（原文：Frozen before extraction; the main process revalidates it at commit time.）
- `projectionGeneration`：抽取前冻结的水位，过期的在途结果不得推进它（原文：Watermark frozen before extraction; stale in-flight results must not advance it.）
- `source`：抽取前冻结，主进程提交时重新校验（原文：Frozen before extraction; the main process revalidates it at commit time.）

## 渲染端其余口径（注释清理 #852 第 4 个 PR，src 其余）

### `src/services/workflow-guards.ts`

- `chars`：检查角色卡是否存在（不变量 1 的反向约束）
- `chars`：检查角色卡是否存在（不变量 1 的反向约束：无角色卡则阻断写稿）
- `prevScope`：不变量 2 的反向约束：前一章定稿后处理必须全部通过
- `guardCharacterRegeneration`：角色卡重新生成/补齐的前置校验： 不变量 1：角色卡仅允许在蓝图目录为空时重新生成， 否则会破坏已有蓝图/章节的角色状态链。

### `src/stores/character-rename-ledger.ts`

- `mergeCurrentStateDraftWithRemote`：定稿后处理按字段写入当前状态，作者也按字段改。作者改过的字段保留草稿值， 其余字段、来源标记与 updatedAtChapter 都取数据库最新值。刷新会把数据库快照当成新基线， 作者输入可能与基线文本相同，所以来源标记不同也算改过。

### `src/stores/character-store.ts`

- `currentDerivedFields`：现行规则：这是 IPC 校验过的展示授权，原始角色卡仍是作者编辑与历史的来源（原文：IPC-verified display grant; raw cards remain the author edit and history source.）
- `rosterLoads`：定稿发现的建议不改名单版本，建议列表靠这个计数重读。

## 界面组件口径（注释清理 #852 第 5 个 PR，src/components）

### `src/components/editor/character-state-fields.ts`

- `stateFieldView`：当前状态档案的一个字段：定稿派生、但已不在当前派生集合里的值是历史记录。时间线上还有算数的那条就显示那条；没有才把编辑框留空，原值只作参考显示。
- `rosterStateChanged`：口径与保存时判定要写节点的字段相同。
- `authorStateEdit`：作者手改一个状态字段：记为作者输入，章节号沿用最后更新的那一章。

## 主进程口径（注释清理 #852 第 6 个 PR，electron）

### `electron/migrations/baseline-schema.ts`

- `summaryColumns`：在既有摘要投影上新增连续性事实，升级保留旧快照，新行绑定定稿身份。（原文：Durable continuity facts were added to the existing summary projection so older projects keep their legacy snapshots while new rows bind to a finalized draft identity.）
- 兼容旧库：将「无 currentState」的哨兵 0 迁移为 NULL（chapter 0 合法状态不受影响）

### `electron/migrations/m08-continuity-foundation.ts`

- `M08_CONTINUITY_FOUNDATION_SQL`：角色会被整表删除后回填（手工保存名单），所以 subject_id、target_id 不挂外键，靠名字快照留住当时的称呼。 外键目标带引号，与 SQLite 改名时改写出的写法相同，表来回改名后 schema 文本不变。

### `electron/repositories/__tests__/character-continuity-writers.test.ts`

- `REGISTERED_WRITERS`：写 cs_* 值列或关系表的全部源文件。新增写入方必须走 character-continuity-repository，或在这里写明为什么不追加节点。

### `electron/repositories/character-continuity-repository.ts`

- `kind: 'derived'`：fieldRevision 进节点号：同一份定稿重跑时模型可能给出新值，那是一个新节点，不是重复。（`#1422` 落地后，重算写入的 `derived` 状态节点 `event_id` 纳入本次重算运行标识或 `randomUUID()`，不依赖先删除旧行后由 `appendNode` 按剩余行计算的 `seq`。）
- `nextChapter`：作者的改动从下一章开始算，下一章指已定稿的最大章之后。
- `requireTransaction`：业务写入和节点要一起成败，放在写业务列之前检查。
- `effectiveChapter`：不早于同系列已有节点：否则按章折叠会读到更早写入的值，与当前列分叉。派生关系没有当前列，按章记。（`#1422` 落地后，`appendNode` 将 `preserveChapter` 扩展至全部 `provenance.kind === 'derived'` 节点，重算中间章的状态节点按来源章号保留 `effective_chapter`，不向上钳制。）
- `writeCharacterStateField`：写 cs_* 值列的唯一入口。返回 false 表示角色已不在名单上，什么也没写。
- `deleteCharacterRelationship`：删除 character_relationships 的唯一入口。节点的值为空，靠 relationshipId 指出删的是哪一行。
- `derivedRelationSeries`：派生关系与作者关系行分开记，派生值不会盖掉作者设定。
- `appendDerivedRelationNode`：只进事件表，不碰 character_relationships（ADR-0007）。节点绑定定稿稿，稿被替换后随之失效（ADR-0024、ADR-0025）。
- `effectiveChapter`：M08 记的是升级时的快照章；升级前作者填的状态按当时记下的章排。
- `readCharacterContinuityNodes`：读有效节点，喂给 latestNodesBefore。挂稿的节点要求稿仍是定稿，被替换和进回收站的稿不再算数。 退休角色不产生删除节点，这里统一排除，迁移基线里早已退休的角色也一并覆盖。 characterIds 筛主语或关系对象的节点，null 不筛。
- `readCharacterStateNodes`：只读在册角色的状态节点，不含关系事件。
- `readContinuityNodesWithCurrentNames`：节点里的名字是写入时的快照，改名后对不上蓝图。给预检用的读取换成角色现在的名字。

### `electron/repositories/character-repository.ts`

- `updatedChapter`：currentState 存在与否由列是否为 NULL 决定（chapter 0 为合法状态）

### `electron/repositories/character-roster-repository.ts`

- `refreshCharacterStateProjection`：刷新动态状态须使读者失效，但不得重写作者静态展示文本。（原文：Dynamic state refreshes invalidate readers without rewriting author/static compatibility prose.）
- `fields`：静态角色编辑不得改动 cs_* 动态状态的来源记录。（原文：Static edits leave all cs_* dynamic provenance untouched.）

### `electron/repositories/summary-repository.ts`

- `freezeFinalizedCharacterSnapshot`：定稿角色身份回执只读，须与不可变 outbox 在同一事务建索引。（原文：A read-only identity receipt, atomically indexed alongside the immutable outbox.）（仅约束初次定稿与普通重试。`#1422` 落地后，已生效章节显式单步重算 `character_cards` 提交通过校验时原子刷新 `fcs:<finalizationId>.characters` 活跃名册、分离历史引用至 `preservedCharacterRefs` 并重算 `source_hash`；显式单步重算 `chapter_notes` 提交时亦按新引用同步 `preservedCharacterRefs` 与 `source_hash`。）
- `candidate`：重跑同一份定稿时沿用当初的作者行快照，否则作者后改作废的建议会复活。
- originProjectId 必须由本项目的便携权威读取入口提供，且仅允许原纪元派生字段推进。（原文：originProjectId must come from readPortableCurrentAuthority for this project; it only lets origin-epoch derived fields advance.）
- 实体还可能是物件或地点，只有绑定来源的 characterRef 才能证明角色关联。（原文：Entities also include objects and places. A readable tag is not a character association; only a source-bound characterRef is one.）

### `electron/services/__tests__/character-continuity-roundtrip.test.ts`

- `openProject`：release 为 '1.3.2' 时模拟旧版本打开：不做续写纪元改记。

### `electron/services/__tests__/finalization-generation.test.ts`

- 原项目在 generation 0 派生；恢复副本复制同一计数器，重新定稿后绑定更大的 generation。
- C17-B 夹具同时推进修订号和代号，分别区分新旧来源。（原文：C17-B shape: prior revision 3 / generation 2, new revision 4 / generation 3.）
- 过滤提示词不能丢掉原比较基线或绕开作者并发编辑检查。（原文：Filtering the prompt must not erase the old comparison baseline or bypass a concurrent author edit.）
- `templateShaped`：夹具重现按模板仅给姓名、无证据且带全字段和新角色的实际模型输出。（原文：Replays the observed template-following shape: name instead of characterId, no evidence, all fields, newCharacters.）
- `f`：提取内容由替身提供，用例覆盖提示词、来源和持久化之间的数据传递。（原文：The double supplies the extraction: this verifies prompt/source/persistence wiring, not model understanding.）

### `electron/services/__tests__/finalized-character-generation-proof.test.ts`

- `binding`：历史夹具保留原有持久产物并移除专用元数据，单独验证旧证明的精确纪元要求。（原文：Historical fixture only: public generic admission is intentionally closed. Retain the actual persisted artifact, then remove dedicated metadata to exercise the legacy proof's exact-epoch rules independently of admission.）
- `updateBinding`：此夹具仅模拟主进程清单及已存恢复身份，准入和转换另测。（原文：Simulate only the new main-issued manifest and stored resume identity. The owner admission/transition is tested separately.）

### `electron/services/__tests__/main-generation-owner.test.ts`

- `envelope`：历史夹具模拟旧版本持久化证明时未写派生标记的状态。（原文：Historical fixture: the old release persisted this proof without a derivation marker.）

### `electron/services/__tests__/review-revision-context.test.ts`

- 手写 SQL 绕过了作者保存入口，需要 M08 基线才有时间线节点。

### `electron/services/character-proposal-service.ts`

- 只有主进程专用上下文支持历史 ACK，其他旧类型仍须通过写入门槛。（原文：Only the dedicated main context supports historical ACKs. Legacy kinds keep their write gate.）

### `electron/services/current-character-projection.ts`

- `currentCharacterProjection`：写章材料。来源作废的栏，作者填过或采用过的换成时间线上还算数的值，别的去掉。
- `currentDerivedCharacterFields`：只看原来的来源证明，不受上一条影响，角色页靠它判断哪一栏已经作废。展示用派生角色字段须根据写稿所用的同一来源证明授予。（原文：Display-only field grant derived from the same source proof used for drafting.）

### `electron/services/finalization-generation.ts`

- `applied`：transferOrigin 同步读取已验证的转移凭据，与本事务同属一次同步执行；凭据被篡改只会读出 null/抛错，趋向冲突而非放行。

### `electron/services/finalized-character-generation-proof.ts`

- `proveFinalizedCharacterGeneration`：生成值全部来自不可变产物，请求只能携带引用。（原文：All generated values are read from the immutable artifact; the request carries references only.）
- `normalizeFinalizedCharacterProposalSource`：稳定证据身份不能充当现场写授权，调用方必须另查当前句柄。（原文：Stable evidence identity is not live write authority; callers must separately check currentHandle.）

### `electron/services/finalized-character-generation.ts`

- 生成清单里的身份和字段快照由主进程签发，不能由渲染端构造。（原文：A renderer cannot manufacture the identity/field snapshot placed in a generation manifest.）
- `receipt`：transferOrigin 同步读取已验证的转移凭据，与本事务同属一次同步执行；凭据被篡改只会读出 null/抛错，趋向冲突而非放行。

### `electron/services/generation-source-binding.ts`

- `finalizedCharacterContextHash`：主进程签发的角色定稿上下文须经所有者准入才可注入其哈希。（原文：Injected only after the owner admits a main-issued finalized identity context.）

### `electron/services/main-generation-owner.ts`

- 角色状态的自动重试分两种。回复不能解析成 JSON 时，不带那份回复，只说明格式问题，按原任务重新生成：同一条真实请求，带着坏回复重试 60 次有 18 次能解析，不带 60 次有 55 次（2026-12-15，DeepSeek V4.1 Flash，#1305）。回复能解析但不合规时，仍带上一份回复请求修正，因为说明要求保留其中有正文支持的更新。
- `transferOrigin`：转移来源项目号须在提交时读取已验证的便携凭据。（原文：Verified portable-transfer originProjectId (readPortableCurrentAuthority), read at commit time.）

### `electron/services/review-revision-context.ts`

- `authorStates`：按被审章节读时间线：作者选了更晚生效章的状态，审更早的章时还不成立。

### `electron/services/transferred-character-continuity.ts`

- `localSourceProof`：来源在本库留有证明：定稿收据还在，或者这一章已经删除、删章记录与来源对得上。 删章记录离开 authorization_required 时稿件和收据已在同一事务里删掉，原项目照常允许后面的章节覆盖这类字段（#484）。
- `adoptTransferredCharacterContinuity`：派生字段的续写纪元写成「写下它的项目 ID:投影代数」。项目每经一次备份恢复就换一个新 ID， 而当前项目只认自己和上一个来源项目，隔两次恢复以上的字段就会被当成历史记录、定稿时报来源冲突（#491）。 同一个数据库文件里的投影代数是随文件一路复制下来的同一个计数器，所以前缀只说明是谁写的。 这里只改写前缀：字段的来源必须在本库留有证明，代数不超过本库的当前代数；值、来源与章节顺序都不动。 返回改写的字段数；再次执行不再改动。调用方必须先确认本项目来自经验证的转移。
- `adoptTransferredCharacterContinuityOnOpen`：打开项目时调用。转移凭据缺失或无效时什么也不改，派生字段照旧按历史记录显示，打开项目不受影响。

## 工作流与组件余下口径（注释清理 #852 第 7 个 PR，src/services/workflows 与 src/components 余下文件）

### `src/components/characters/use-pending-relation-candidates.ts`

- `usePendingRelationCandidates`：定稿发现的、和作者设定不一致的关系：采用、保留原设定，或以后再说（什么都不记）。

### `src/components/characters/use-pending-state-candidates.ts`

- `usePendingStateCandidates`：定稿产生的待处理角色状态建议：列出、检查、接受、拒绝。

### `src/services/workflows/commands/__tests__/finalize-postprocess-character.integration.test.ts`

- `modelFixtureResponse`：测试模型须显式给出预置身份与 UTF-16 证据，生产解析器不可根据角色姓名推断映射。（原文：The deterministic model double explicitly emits the seeded ID and UTF-16 evidence. The production parser is never allowed to infer this mapping from a name.）
- FINALIZED_CHARACTER_CONTEXT_CHANGED 比对的字段，提交前的来源校验已经整组比过，同一条件在这里先以 IDENTITY_CHANGED 拒写。

### `src/services/workflows/commands/finalize-chapter.command.ts`

- 模型给出的角色 ID 仅引用原次定稿冻结的身份快照。（原文：Model IDs refer only to the identity snapshot frozen by the original finalization.）（仅适用初次定稿与普通重试。`#1422` 落地后，携带重算令牌的显式单步刷新按当前活跃名册捕获与校验上下文，其中 `character_cards` 提交事务原子刷新 `fcs:<finalizationId>` 快照。）

## 百章角色状态保底、`keyItems` 增量合并与世界观边界（2026-12-26，#1472）

- **时间线提示词恢复 `derived` 状态 `node.value` 并分池配额（`src/shared/character-timeline-prompt.ts`）**：`case 'derived'` 仍要求存在非空 `node.quote.text` 作为证据门禁，状态节点同时输出结构化 `node.value` 与原文依据，关系节点沿用既有 `（第N章，原文：...）` 格式以保持关系连续性兼容。取消动态状态与静态人物关系共用 8 条上限的混排配额，改为动态状态池（6 项 `CHARACTER_STATE_TEXT_FIELDS`，其中 `keyItems`、`powerLevel`、`location`、`physicalState` 保底最新 `< currentChapter` 有效节点，加上 `mentalState` 与 `recentEvents`）与静态关系池（独立上限 5 条，优先保留目标角色同在本章出场名单中的关系）。提示词渲染阶段 `keyItems` 截断上限由 `CHARACTER_KEY_ITEMS_MAX_CHARS = 400` 管控，其余状态字段保持 80 字。
- **`keyItems` 确定性增量合并与向上幂等重算（`src/shared/character-key-items-merge.ts`、`character-key-items-replay.ts`、`character-continuity-repository.ts`、`summary-repository.ts`、`finalized-character-state-refresh.ts`、`character-proposal-state-repository.ts`）**：`update_character_cards` 提示词向模型喂入每个角色 `< currentChapter` 的 `keyItems` 基线（`preChapterKeyItems`），要求优先在 update 同级返回 `keyItemsDelta: Array<{ op: 'acquire' | 'consume' | 'update' | 'remove'; item: string; detail?: string }>`（明确 `consume` 仅用于彻底耗尽并移除物品，部分消耗改用 `update` 在 `detail` 写剩余数量），并兼容弱模型仅返回整串 `currentState.keyItems` 的回退路径。持久化合并 `applyKeyItemsDelta` 无损保留完整物品名，仅在提示词展示阶段截断。定稿提交（含乱序迟到低章提交）、单步刷新（含低于高章作者锚点的历史章刷新与首章刷新）、待确认提案审批（新建或归入已有角色）与状态候选采纳均按 `< currentChapter` 严格基线归并，允许显式 `consume`/`remove` 清空更早章作者持有的物品，并在事务内经唯一 `replayToken` 向上重算后续带 `keyItemsDelta` 的派生 `keyItems` 节点，遇第一个更高章 `author`/`adopted` 锚点或无 `keyItemsDelta` 的整串快照即止，绝不双扣且绝不覆盖更高章作者手改值。作者在当前状态页手改 `keyItems` 则直接作为当前最新节点覆写，写入时钳制章号不低于角色已有最高有效章并由回读校验保证列值等于作者输入，不触发 `replayKeyItemsAfterChapter` 向上重算后续 `keyItemsDelta` 节点。所有 `UPDATE characters SET cs_...` 仍严格收口在 `electron/repositories/character-continuity-repository.ts`。
- **大纲防剧透、知识库检索一致性与世界观持有边界**：大纲按章截取逻辑抽离至共享模块 `src/shared/synopsis-chapter-range.ts`，支持嵌套卷/幕与分章区间标题，不截断已命中的单章长纲；结构化多区间大纲未命中目标章时仅返回首个区间标题前的总览段落（无总览则返回空串），严禁回退灌入未来幕剧透；`generation-knowledge-source.ts` 移除作者知识库块数 `<= 16` 时跳过相关性筛选直接 `whole-library` 全量注入的特例（见 ADR-0063）；`readArchitecture` 在写稿上下文中为 `worldbuilding` 显式加注「世界客观设定（世界存在不等于角色当前已持有或已知情，角色实际持有物与数值以角色状态卡唯一为准）」。

## 审修统一连续性快照、物品增量防造物与确定性数值算术、泛称消歧（2026-12-27，#1514）

- **审稿与全章修稿统一消费定稿派生状态与已失去物品记录（P1-01）**：`electron/services/review-revision-context.ts` 通过 `filterCurrentContinuityNodes` 与 `knownBeforeWriting` 纳管当前权威的 `derived` 节点（要求非空 `quote.text`），在保留「作者状态」最高优先级原样输出的同时，附加带来源标注与原文引用的「定稿推导状态」行；对经 `remove`/`consume` 失去且未被后续重获或作者覆写的关键物品（含库存因此清空为空串的情形），由 `summarizeLostKeyItemsBeforeChapter` 在目标章保留「已不再持有」摘要。对升级前已冻结的 v2 在途审修上下文保留旧快照重捕获兼容回退，不破坏在途续跑。
- **`keyItemsDelta` 禁止 `update` 凭空造物、确定性数值余额算术与相关性预算筛选（P1-02）**：`src/shared/character-key-items-merge.ts` 中 `op: 'update'` 未命中已有持有项时严禁追加为新物品，改由 `applyKeyItemsDeltaDetailed` 记入 `unmatchedUpdates`。`CharacterKeyItemDelta` 向后兼容扩展可选数值字段 `quantity`、`delta`、`unit`，并安全解析既有字符串中的数量与单位（如 `银票（100两）`），对 `delta` 增减与部分 `consume` 由程序确定性计算余额并覆盖模型手算偏差；历史章重算经 `replayDerivedKeyItemsAfterChapterDetailed` 向上重放绝不双扣，遇历史整串快照边界仍确定性停止并标记 `stopReason: 'legacy-full-snapshot'` 与 `needsRecheckFromChapter`。提示词渲染上限提升至 `CHARACTER_KEY_ITEMS_MAX_CHARS = 800`，并由 `selectKeyItemsForPrompt` 按「固定关注 > 本章提及 > 近期变化 > 尾部新获」优先筛选，避免盲目从前截断丢掉尾部新得关键物品。
- **角色自动召回确定性分层与泛称/多义别名消歧（P1-03）**：`src/shared/character-context-selection.ts` 按 `POV > 蓝图显式 > always > 当前章唯一主名 > 当前章唯一有效别名（统一纳入未退役历史别名） > 上章尾段出场 > 泛称/多义别名` 分层召回。对「掌柜」「师父」「长老」等泛称及 2 人以上共享别名，优先由显式出场、上章共现或已有关系消歧；无法消歧的多候选共享别名不占据 8 个自动召回槽位，单主泛称上限压至 `MAX_UNRESOLVED_GENERIC_AUTO_RECALL = 2`。

## 角色状态解析自愈、原文证据规范化定位与自动修复降耗（2027-01-01，#1642）

本节为 `#1642` 第一阶段契约更新，不改动 SQLite 表结构，数据库版本保持 13。

- **原文证据安全放宽与反伪证底线（`src/shared/finalized-continuity.ts`）**：定位证据时严格保持精确匹配优先，兼容既有精确批次的 `sourceHash` 证明链；纯空白或空 `evidence.text` 在严格路径下无论是否附带精确偏移均先于快路径拦截并归类为 `missing` 诊断（仅 `legacySealedReplay` 保留旧版已封存精确偏移与无偏移唯一精确匹配的纯空白切片重放）。当 `evidence.text` 非空但模型仍输出错误或残缺的 `start`/`end` 时，先按 `evidence.text` 精确与规范化重定位；规范化仅做带 UTF-16 坐标映射的空白/段内单换行折叠（对非中日韩表意文字的完整 Unicode 码点——含增补平面代理对字符——保留词间空格与精确 UTF-16 偏移映射）、常见全半角标点等价（含 6 点/3 点省略号与破折号）及外层成对引号剥离，命中后一律还原为冻结原文精确切片 `{ start, end, text: content.slice(start, end) }`，并严格把含段尾/行内水平空白的空行视作不可跨越的段落边界。反伪证底线不可突破：严禁异体字替换（如 `林岚` 与 `林嵐`）、同义改写、模糊编辑距离与跨空行 `\n\n` 拼接；多处命中仅当规范化实质长度满足中文 `>= 8` 字或非表意词 `>= 3` 词、角色名或别名非空（已绑定角色仅信任冻结名与别名，拉丁/英文名按词边界匹配）、且全部命中有且仅有 1 处落在包含该角色名/别名的自然段或其前后相邻 1 段内时才消歧（`disambiguateSpans` 按有序段落游标单趟推进并在第 2 个合格命中处立即提前终止），短词、单人名与单标点仍判 `FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE`。`parseRelationChanges` 复用同一 `locateEvidence` 能力。`STATE_OUTPUT_CONTRACT` 明确要求模型只返回 `evidence.text`、不要输出 `start`/`end`。
- **结构化解析自愈与单角色原子隔离诊断契约（`src/shared/finalized-continuity.ts`、`src/shared/character-key-items-merge.ts`）**：外层 JSON 解析先直接解析合法 JSON，失败后在共享工作预算上限约束下（超预算立即 fail-closed 抛 `SyntaxError`，避免深嵌套畸形输入阻塞主进程），仅在 JSON 字符串与代码围栏外部剥离思考标签（孤立 `</think>` 仅允许在进入首个 `{`/`[` 或代码围栏前剥离，严禁篡改合法 JSON 字符串内的字面 `<think>`/`</think>`），再提取代码围栏（`findCodeFenceBlock` 复用字符串感知配对扫描器 `findBalancedJsonEnd`，保留 JSON 字符串内部的字面量三反引号并同步覆盖 `stripOuterThinking` 与 `legacySealedReplay` 历史封存重放）/平衡对象与尾逗号（仅移除合法值或闭合符后的尾逗号，拒收 `[,]` 等空位逗号）；损坏含 `{`/`[` 的非空代码围栏、括号平衡但含 `"`/`:` 且解析失败的类 JSON 对象、截断 JSON 数组包裹（如 `[{"updates":[]},`）、多 fenced JSON 块、围栏内外竞争 JSON、或裸对象数组与 `{}`/`{"updates":[]}` 并存一律拒收抛 `SyntaxError`，仅允许纯短基础类型脚注数组与非 JSON 容器的普通正文方括号作为干扰忽略（`scanLooseJsonValues` 对 `{` 与 `[` 维护单调递增游标缓存，保证大量短方括号注解下仍严格单趟 O(n)）；仅剥离思考标签后整段为 `[]` 或唯一合法代码围栏主体为 `[]` 时归一为 `{ updates: [] }`（散落正文中的 `[]` 不得升格，缺失 `updates` 数组的 `{}` 仍按原契约拒收报 `FINALIZED_CHARACTER_UPDATES_INVALID`）。安全兼容 `"evidence": "..."` 与 `quote`、`id`/`character_id`、`characterName`/`character_name`（非 `legacySealedReplay` 路径下角色标识 `characterId`/`character_id`/`id` 读取后做去首尾空白归一化以保证名单查找与同角分组/隔离一致，`name` 原文保持原样供未解析提议使用，`legacySealedReplay` 保持原有未 trim 语义；同一更新项出现多个非空且互不相同的身份或姓名别名一律报 `FINALIZED_CHARACTER_FIELD_INVALID` 并隔离全部涉事角色）、扁平状态栏（含空或部分 `currentState` 与同级无歧义扁平字段按字段规范化值深等比对合并，保留显式空串与省略语义差异，同键实质冲突双写拒收）与缺 `currentState` 仅含 `keyItemsDelta`、字符串数组拼接（其中 `keyItems` 数组拼接后须经 `splitTopLevelItems` 无损回拆一一对应，含未加引号顶层物品分隔符或未闭合括号/引号破坏条目边界的元素在严格路径一律拒收报 `FINALIZED_CHARACTER_FIELD_INVALID`）、以及无论嵌套/扁平/纯 `keyItemsDelta` 均校验的 `updatedAtChapter`；`currentState` 受支持字段出现非字符串数字等非法类型、或 `rawState`/`input` 存在任意非空未知状态/增量键（即使同时存在受支持兄弟字段；未知键深度/节点检测 `inspectUnknownValue` 采用显式迭代栈，上限深度 64、访问节点 1024，超限按非空拒收而不触发调用栈溢出）一律报 `FINALIZED_CHARACTER_FIELD_INVALID`，仅当全部字段均为合法字段的 `null`/`""`/`[]` 占位且无非空未知键时才静默跳过（显式空串如 `keyItems: ""` 仍保持清除语义）。`keyItemsDelta` 兼容无歧义动词同义词（`KEY_ITEM_OP_ALIASES` 由 `KEY_ITEM_DELTA_OPS` 派生主键并追加别名，以 `Map` 查找防原型属性绕过，且移除危险的 `use -> consume` 映射；仅允许 `op`/`item`/`detail`/`quantity`/`delta`/`unit` 六键，出现非空未知键一律拒收报 `FINALIZED_CHARACTER_FIELD_INVALID`；`remove`/`lose`/`drop` 严禁携带 `quantity`/`delta`，且 `VALID_UNIT_PATTERN`（含 `isValidUnit` 直接分支）统一排除 Unicode 十进制数字 `\p{Nd}`（堵死 `unit: '２枚'` 绕过）；在严格路径下 `remove`/`lose`/`drop` 或无显式 `quantity`/`delta` 的 `consume`（`rejectAmbiguousNumericLoss`）只要 `detail`、带括号附注 `unit` 或降级进 `detail` 的非法 `unit` 包含任意 Unicode 数字 `/\p{Nd}/u`（含 `'2 of 10'`、`'2/10'`、`'约2颗'`、`'２枚'`、`'（２）'`、`'lost 2 coins'` 等部分损耗描述）一律拒收，须改用 `consume` 并明确填写 `quantity`/`delta` 以防误清空既有库存，上述限制在 `legacySealedReplay` 下保持兼容）、先以 `parseDeltaScaled` / `parseDecimalStringToScaled` 校验原始数字字符串（支持去空白与标准千分位分组如 `1,000` 并拒收乱序逗号如 `1,2,3`）再转数值（拒收空白数字串与 `consume`/`remove`/`lose`/`drop` 上无显式 `quantity`/`delta` 的纯数字及带单位数字 `detail` 如 `2颗`/`２枚` 与含数字附注的 `unit` 如 `颗（2）`/`枚（２）`，防止误清空既有库存，并防浮点舍入绕过范围/6 位小数门禁，旧库封存重放仍保持兼容）；带平衡括号附注的 `unit`（如 `瓶（每瓶3颗）`、`两（折银）`）拆分出满足 `isValidUnit` 的真实主单位并将附注并入 `detail` 以维持下游 `unitsConflict` 护栏，无法提取合法主单位的非法 `unit` 在携带 `quantity`/`delta` 时一律拒收报 `FINALIZED_CHARACTER_FIELD_INVALID`，无数值的纯定性条目中亦禁止纯数字/可解析数量串并入 `detail`。同章同 `characterId` 合法条目先按 `characterId` 分组再每角色仅执行一次按 `evidence.start` 升序排序与单趟扫描合并（后项空串不覆写前项非空状态、`recentEvents` 按完整事件句去重拼接防止前文否定句吃掉后文反转、保留末条有效证据），若两条记录均含 `keyItemsDelta`/全量 `currentState.keyItems` 或任意两条实际重叠的原始来源项在非 `recentEvents` 字段上冲突，一律判 `FINALIZED_CHARACTER_DUPLICATE_ID` 交由定向修复合并。纯函数 `parseFinalizedCharacterStateResponseWithDiagnostics` 贯彻单角色原子隔离：同一 `characterId` 任一条更新被拒或冲突重复时，将该 `characterId` 已暂存的更新从 `result.updates` 整体撤出，保证 `result.updates` 与 `result.rejected` 在 `characterId` 维度严格互斥（同章其余干净角色保留在 `result.updates` 中）；严格入口 `parseFinalizedCharacterStateResponse` 共用同一实现并在存在 `rejected` 时抛出挂有结构化 `rejected` 清单的错误，为后续 PR 2 单角色部分落盘与待修清单提供单一安全解析底座。
- **存量升级历史封存与历史暂存提议只读重放边界（`electron/services/finalized-character-generation-proof.ts`、`electron/services/finalization-generation.ts`、`electron/services/finalized-character-generation.ts`）**：所有新生成校验（`characterContractFailure`）、首次提交（`FinalizationGeneration.commit` 与 `FinalizedCharacterGeneration.commit`，显式传 `allowLegacySealedReplay: false`）以及未封存/未暂存的新提议暂存路径 100% 保持严格校验，严禁放宽未知键、顶层 `updatedAtChapter` 或别名冲突检查。仅当 `FinalizationGeneration.sealedEffect` 读取已封存 `finalizationEffect` 产物，或 `proveFinalizedCharacterGeneration` 验证目标产物已存在于经哈希校验的 `generation_attempts.usage_receipt_json.finalizationEffect` 或 `character_identity_proposals` 持久记录中，且（1）严格解析抛出 `FINALIZED_CHARACTER_FIELD_INVALID`、`FINALIZED_CHARACTER_DUPLICATE_ID` 或 `FINALIZED_CHARACTER_EVIDENCE_INVALID`（兼容旧版精确偏移及无偏移唯一精确匹配的非空纯空白切片），或（2）严格解析产出与已持久化提议 `sourceHash` 不一致且仅当旧语义重放产出精确命中该 `sourceHash` 时，才回退启用 `{ legacySealedReplay: true }` 重放 `origin/master` 曾放行的旧语义（如 `aliases`/`role`/`relationships`/`mood` 等额外未知键、顶层 `updatedAtChapter`、`id` 别名与未合并重复项），确保老项目升级后已封存章节的读取、单步重算与待审角色提议审批均不断链不锁死。
- **7 类校验错误码拆分人话说明与阻止外层 `withRetry` 空转（`src/shared/finalization-step-error.ts`）**：将原先合并为一句的 7 个 `FINALIZED_CHARACTER_*` 错误码拆分为各自独立的中/英/日三语文案（满足 30 字长度门禁，中文保留「定稿后处理」分工槽位名且不露技术原码），并新增 `describeFinalizedCharacterRejectionReason` / `describeFinalizedCharacterRejection` 区分 `no-exact-match` 与 `multiple-exact-matches`。将全部 8 个 `FINALIZED_CHARACTER_*` 模型输出校验错误码加入 `MANUAL_ONLY_RETRY_CODES` 以阻止外层 `withRetry` 无人介入空转，同时保持其在 `FINALIZATION_STEP_ERRORS` 中的 `retry: 'described'` 不变，不破坏 `planFinalizationRetry` 与批量定稿手工/换模型重试契约。
- **全类型手术刀定向修复与单轮自动修复封顶（`electron/services/finalization-generation-source.ts`、`electron/services/finalization-generation.ts`、`electron/services/main-generation-owner.ts`）**：`buildFinalizationRepairTask` 消费 `rejected` 清单逐条指出问题 `updates[i]`、角色与字段及改法，并按 `item.detail`/`item.field` 为 `field-invalid` 细分未知状态键（明示 6 个合法 `currentState` 键及 `keyItemsDelta` 顶层位置）、未知顶层更新键、嵌套与扁平冲突、角色身份/姓名别名冲突、`consume` 数字 `detail`、`remove`/`lose`/`drop` 附带数量或数字描述（先于通用数值与单位分支匹配，明确指引部分扣减改用 `consume` 与 `quantity`/`delta`、整项移除则不带数量与数字描述）、`keyItemsDelta` 未知键（明示仅允许 `op`/`item`/`detail`/`quantity`/`delta`/`unit` 六键）与 `keyItemsDelta` 单位/数值非法的中英双语精准指引（英文零汉字，不再出现与「省略 start/end」矛盾的偏移纠偏提示，要求对每条被拒更新重新核对并修正其全部字段而非仅列出的首项错误，超出单次展开上限时明确要求同步核修其余未展开项），同时要求保留本轮已通过校验的其余角色更新。`generateWithRepairs` 重放历史运行时先沿已存储且可重放的 attempt 链走到末尾（跳过崩溃残留且不在途的 `reserved`/`dispatch-marked` 尝试，并由具名常量 `FINALIZATION_CHARACTER_MAX_REPAIR_ROUNDS`/`FINALIZATION_CHARACTER_MAX_REPLAY_ORDINAL` 统一约束上限），再对新发起的 `character_cards` 运行收敛为最多 1 轮自动定向修复（共至多 2 次模型请求），兼容历史账本中已存 `finalization:1`/`finalization:2` 尝试的无冲突只读回放。

## 零迁移持久化待修清单、局部提交保护与作者原稿导入熔断降级（2027-01-02，#1642）

本节承接上一节第一阶段解析自愈，记录 `#1642` 第二至第四阶段落地后的持久化与容错契约。数据库 Schema 版本严格保持 15，不新增表、不新增列，保证 v1.6.1 与便携归档无损读写。

- **零迁移 `fcr:` 持久化待修仓库（`electron/services/finalized-character-repair-store.ts`、`src/shared/finalization-character-repair.ts`）**：复用既有 `character_identity_proposals` 表，以独立命名空间 `source_key = 'finalized-character-repair:v1'`、`proposal_id = 'fcr:<finalizationId>'` 持久化未闭环待修记录（`kind: 'partial' | 'chapter-failed' | 'circuit-broken'`、`status: 'open' | 'handled'`、`failedItems`、`appliedCharacterNames` 与截断至 `1200` 字符的 `rawExcerpt`），通过 `source_hash` 校验完整性，并与 `fcs:` 冻结快照及 `cpb:` 提议批次严格隔离。查询 `listOpenFinalizedCharacterRepairs` 过滤已替换为非当前权威定稿的历史章，并按 `(chapterNumber ASC, finalizationId ASC)` 确定性排序。整章洁净补修提交成功后在同一事务内清除对应 `fcr:` 记录；作者手动「标记已处理」时仅将 `status` 置为 `'handled'`，不改写角色状态。
- **`allowPartialCommit` 单角色隔离与局部刷新保护（`electron/services/finalization-generation.ts`、`electron/repositories/finalized-character-state-refresh.ts`）**：仅当调用方显式传入 `allowPartialCommit: true`（限定于导入作者原稿 `author-postprocess` 与待修清单补修；普通单章定稿与 `batch_generate` 批量自动定稿保持默认严格契约不变）且定向修复后仍局部存在校验失败但同时存在合法角色更新时，合法角色原子落盘以供后续章节立即消费，失败条目写入 `fcr:<finalizationId>`（`kind: 'partial'`），响应携带 `partialRepair` 摘要。在 `refreshMode: true` 下发生部分提交时启用 `preserveUnmentionedCharacters: true`，仅替换本轮通过校验角色（及对应无歧义待确认提议）的派生节点，完整保留未出现在本轮干净输出中的其余角色已有派生状态与多义别名提议，严禁因部分补修误删同章既有有效状态。
- **未封存失败/熔断章的受控 `refreshMode: true` 乱序补修与模型解粘（`electron/services/finalization-generation.ts`、`src/shared/finalization-generation.ts`、`src/services/workflows/commands/finalize-chapter.command.ts`）**：当 `character_cards` 槽位存在同一活跃定稿的 `fcr:` 记录（含 `'open'` 与作者已手动「标记已处理」的 `'handled'`，覆盖未发起请求的 `circuit-broken` 空槽、未封存失败运行与已封存 `partial` 运行）且同章 `chapter_notes` 当前有效时，`planBegin` 受控放行显式 `refreshMode: true` 并独立开启新的生成根，直接使用作者本次选择的模型经既有乱序安全的 `commitRefreshedFinalizedCharacterStates` 整章重抽补修而不覆盖更晚章节新状态或作者手改；`canRegenerateFinalizationStep` 同步放行已标记处理的未封存失败 `character_cards` 槽位，同时严格守住水位过期章的拒绝红线。`RunFinalizePostProcessCommand` 仅在批量创作（存在 `generationBatchId`）时沿用 `context.data.finalizationModelId`，在作者原稿导入等非批量场景逐章按实时 `routeModelId('finalized-*')` 解析，消除跨章旧模型粘滞。
- **`author-postprocess` 统一 8 码校验白名单、续跑还原与连续 3 章步骤级熔断（`src/services/workflows/import-workflow.ts`、`src/services/workflows/character-repair-diagnostics.ts`、`src/components/stage/run/use-character-repairs.ts`）**：仅在导入作者原稿的 `author-postprocess` 阶段（且确为 `character_cards` 步骤自身失败，绝不吞掉 `kb_import`/`chapter_notes` 关键步骤错误）与待修清单补修中启用 `allowPartialCommit: true` 与模型输出校验白名单；白名单统一对齐 `FinalizedCharacterValidationErrorCode` 全部 8 种模型校验失败码（`FINALIZED_CHARACTER_UPDATES_INVALID`、`FINALIZED_CHARACTER_UPDATE_INVALID`、`FINALIZED_CHARACTER_EVIDENCE_MISSING`、`FINALIZED_CHARACTER_EVIDENCE_NOT_UNIQUE`、`FINALIZED_CHARACTER_EVIDENCE_INVALID`、`FINALIZED_CHARACTER_FIELD_INVALID`、`FINALIZED_CHARACTER_IDENTITY_REQUIRED`、`FINALIZED_CHARACTER_DUPLICATE_ID`），所有非白名单错误在导入与批量补修中一律严格 fail-closed 立即中止。补修再败时优先读取 `recovery.latestRefresh ?? recovery` 写入最新模型诊断，并在原本已落库 `partial` 章上保持 `kind: 'partial'` 与既有 `appliedCharacterNames`；连续达到 `3` 章触发步骤级熔断，剩余章节仍创建真实 `post_process_steps.character_cards` 行但跳过模型调用（0 次请求）并标记失败与登记 `kind: 'circuit-broken'`；导入中断续跑时严格读取 `finalization:character-repairs-list`（读失败即 fail-closed 不归零）按 `completedBatches['author-postprocess']` 零迁移还原熔断/计数状态。待修清单与运行中项目工作流保持双向并发互斥（章节定稿/重算/重开/删除、批量创作与导入均拦截在途补修，且 `repairAll` 每章前复检），洁净/部分补修或「标记已处理 / 全部标记已处理」后严格校验 `db:post-process-mark-step-ok` 写回成功并同步 `PostProcessSteps` 与单步重算叠加态。
