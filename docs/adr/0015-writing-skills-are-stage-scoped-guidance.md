# 写作 Skill 是按阶段冻结的补充指导

写作 Skill 只能补充设定与规划、章节正文、AI 审稿、修稿与定稿前润色四个阶段的创作方法。每个项目每阶段最多绑定一个 Skill；工作流启动时按项目写作语言冻结当次内容，运行中的配置变化不影响已启动任务。

作者事实、项目写作语言、结构化输出格式和工具协议始终高于 Skill。第一版只接受自包含的提示词型 Skill；带脚本、hook、子代理、相对引用或任意工具执行要求的包不得作为写作指导安装执行。Skill 内容计入提示词预算，预算不足时明确失败，不静默截断。

内置 Skill 可停用但不可删除；用户 Skill 可以在确认后安装、解除绑定或卸载。运行日志记录实际使用的冻结 Skill，使生成结果可以追溯到本次工作流输入。

## 测试口径

`test/helpers/installed-writing-skill-fixture.ts`（注释清理 M30 第 2 个 PR 迁入）：

- 对拍基准：`MASTER_*` 与 `master*` 函数是 origin/master（d21207c8）上 `inspectWritingSkillMarkdown` 的逐字副本。没有安装清单的历史已安装 Skill（含旧版 GitHub 导入等目录内无 `.pagekin-bundle.json` 的存量条目，`bundle.status === 'none'`）在附带文件隔离策略上必须与它保持一致（一律不读磁盘附带文件、继续拦截相对路径引用）；元信息解析（目录 `fallbackName` 回退与多行 YAML 块标量 `|` / `>`）与附带文件信任策略解耦（2026-12-27，#1511），使无清单旧包也能正确解析目录名与多行描述，而缩进块内文本不再误覆写顶层键。新导入（本机与 GitHub）及软件内保存统一写入 `.pagekin-bundle.json`。不要随实现一起修改 `MASTER_*` 副本。
- `masterVisibleFields` 只取 master 检查结果里的字段：`metadata`、`content`、`compatible`、`reasons`、`suggestedStage`、`utf8Bytes`。比对的是用户能看到的判定与提示词，不比新增的附带文件字段。
- `LegacyInstalledSkillCase.name` 既是 Skill 目录名，也是 frontmatter 里的 `name`。
- `LegacyInstalledSkillCase.plant(directory, outside)` 在 Skill 目录里放进被引用的文件；`outside` 是 Skill 目录之外的临时目录。
- `LEGACY_INSTALLED_SKILL_CASES` 是复审员列出的写法：Skill 目录里真有被引用的文件（旧版 `~/.vela` 迁移会原样复制，用户也可能手动放），但目录里没有安装清单。按 master，这些文件一概不读。

## 共享层口径（注释清理 #852 第 3 个 PR，src/shared）

### `src/shared/writing-skills.ts`（2026-12-24，#1447 / #1408 扩展）

- Unicode 安全路径段与目录命名：目录名、清单相对路径段与相对引用段严格校验已处于 NFC 的 Unicode 路径段（`isValidWritingSkillDirectoryName`，拒绝非 NFC 字符串），同时强制目录段三重上限（码点数 `<= 128`、UTF-16 码元 `<= 128`、UTF-8 字节 `<= 200`；由名称自动派生目录 slug 时另限制码点数 `<= 80` 以预留去重后缀空间），允许 Unicode 字母/汉字（`\p{L}`）、数字（`\p{N}`）、常用连接符 `._-`、词间单个 ASCII 空格与成对括号/书名号，严禁 `.`、`..`、未闭合单字符开括号、首点隐藏段、尾点（含 NFKC 归一尾点如 `⒈`）、首尾空格、连续空格、路径分隔符、控制字符与零宽/双向格式控制符（`\p{Cc}`/`\p{Cf}`）、Windows 保留设备名（含 NFKC 归一后的全角 `ＣＯＮ`/`CON`/`PRN`/`AUX`/`NUL`/`COM1-9`/`LPT1-9`）及非法文件系统字符 `<>:"/\|?*`。GitHub API 返回的 `default_branch` 走 `isValidWritingSkillPathSegment`（在目录名规则基础上放行首点隐藏段，仍拦截 Windows 保留设备名）；GitHub URL 解码段走 `isValidGitHubUrlSegment` 与 `safePart`（要求解码后本身已是 NFC、拒绝非 NFC 百分号编码段而不静默改写远端路径，放行 `.agents`、`.claude` 等首点隐藏目录段及远端合法的 Windows 设备同名分支/文件段如 `aux`，并支持指向任意 `.md`、`.markdown`、`.txt` 文本文件）。目录冲突检测与附带文件集合去重统一以 `canonicalWritingSkillPathKey`（逐段 `NFKC + toLowerCase`）为准，同时拒绝附带文件「文件路径 vs 父目录前缀冲突」（如 `foo.md` 与 `foo.md/bar.md`）。
- 人类可读名称与安装目录名解耦：`metadata.name` 由前后端共用的 `isValidWritingSkillHumanName` 校验去首尾空白后非空、`<= 128` 码点且拒绝控制符、格式符与孤立代理项（`\p{Cc}`/`\p{Cf}`/`\p{Cs}`），允许保留中文冒号、斜杠与引号等人类可读字符（如 `金庸武侠：古风润色`），前后端生成的单行引号标量通过 `formatWritingSkillFrontmatterScalar` 与 `unquote` 对双引号内 `\"`/`\\` 做对称往返解码；安装或新建保存时由纯函数 `deriveWritingSkillDirectoryName(preferredName, existingNames?)` 在扣除后缀三重长度预算的前提下规整为 NFC 安全目录名，必要时按 `existingNames` 的 `canonicalWritingSkillPathKey` 自动追加 `-2`、`-3` 去重。绑定主键仍统一为 `<scope>:<directoryName>`。
- 中英文 Frontmatter 与精准工具依赖检测：`parseFrontmatter` 兼容 UTF-8 BOM、已知元信息与能力声明的中英文键名及全角冒号（元信息键：`名称`、`显示名称`/`标题`、`描述`/`简介`/`说明`、`语言`、`阶段`/`适用阶段`、`版本`；能力拦截键：`allowed-tools`/`allowed_tools`/`tools`/`工具`/`允许工具`/`mcp`/`hooks`/`钩子`/`scripts`/`脚本`/`sub-agents`/`subagents`/`子代理`/`子智能体`）以及中文语言值（`中文`/`简体中文`/`汉语`/`英文`/`双语`/`中英`）和中文阶段值（`设定`/`规划`/`正文`/`写作`/`审稿`/`修稿`/`润色`）。`stage`/`stages`/`阶段`/`适用阶段` 同时支持逗号、顿号、YAML 内联数组、YAML 块级列表（缩进 `- <item>` 项）与 `all`/`全阶段` 多阶段声明：单阶段 Skill 保持仅写入 `metadata.stage`（与 `masterVisibleFields` 对拍一致），多阶段 Skill 按 `WRITING_SKILL_STAGES` 规范顺序去重后额外写入 `metadata.stages`（`metadata.stage` 与 `suggestedStage` 取首阶段保兼容），界面卡片、查看弹窗、派生编辑器与导入预览统一经 `writingSkillSuggestedStages` 展示全部适用阶段。中文 `tool-dependency` 与 `script-dependency` 检测排除「工具人」「叙事工具」「修辞工具」「日常工具」等文学与器物语境以及「像在运行脚本」的比喻句式，保留对真实 Agent 工具与脚本调用指令的拦截；无安装清单的历史 Skill（`bundle.status === 'none'`）在 `LEGACY_INSTALLED_SKILL_CASES` 上继续保持与对拍基准一致。

### `src/shared/builtin-writing-skills.ts`

- `whenToUse`：使用场景（用于 Agent 自动匹配）
- `getBuiltinWritingSkills`：每次返回新数据，使对注册表的改动碰不到主进程的来源权威（原文：Fresh data keeps registry mutations out of the main-process source authority.）
- `readBuiltinWritingSkill`：所选语言的正文恰是渲染端 Skill 绑定使用的正文（原文：The selected language body is exactly the body used by renderer skill bindings.）

### `src/shared/ipc-channels.ts`

- `return`：bundle：按安装清单读到的附带文本；没有清单的历史 Skill 为 `none`，只看 `SKILL.md`；当 `bundle.status === 'intact'` 且有附带文件时同步附带 `bundledFiles`。
- `skills:list-user`、`skills:list-project`：由主进程共用同一套 `listInstalledSkillsInRoot` 读取用户级与当前作品 `.ai-novel/skills/`（`createIfMissing: false`，忽略点开头临时目录，名称做 NFC 归一），消除渲染端串行读取循环与 BOM 哈希口径差异。
- `skills:pick-local`：主进程弹出系统对话框选择本机 `.md`/`.markdown`/`.txt`/`.zip` 文件或 Skill 文件夹，只读检查后返回候选。
- `inspectDroppedWritingSkill`（`preload.ts` -> 内部通道 `skills:inspect-dropped-path`）：在预加载隔离世界内跳过跨 V8 世界恒为假的 `instanceof File` 预检，对非空对象直接经 `try/catch` 调用 `webUtils.getPathForFile` 后直调内部通道（通用 `aiNovelAPI.invoke` 显式拦截该通道，主世界拿不到宿主路径也无法伪造任意路径；主进程额外拒绝空路径与 `VELA_HOME` 应用数据路径）。
- `skills:install-local`、`skills:install-github`、`skills:save-custom`、`skills:uninstall-project`：以判别联合契约支持 `user`（全局用户库）与 `project`（当前作品 `.ai-novel/skills/<dir>/`，须校验有效冻结 `projectSession`）双作用域安装、软件内新建/派生/原子覆盖编辑与无写副作用的幂等项目级卸载。

## 渲染端其余口径（注释清理 #852 第 4 个 PR，src 其余）

### `src/services/agent/skill-registry.ts`

- Skill 注册中心 管理所有可用的 Skill（基于 SKILL.md 的模块化知识包）。 支持： - 内置 Skill（随 Vela 发布的预设 Skill） - 用户 Skill（用户放在 ~/.vela/skills/ 下的自定义 Skill） - 项目 Skill（放在项目的 .ai-novel/skills/ 下的项目级 Skill） Skill 格式兼容 Cursor 的 SKILL.md 生态。
- 项目级 `.ai-novel/skills/<dir>/` 通过主进程 `skills:list-project` 与用户级共用同一套字节级 SHA-256 清单校验逻辑读取 `.pagekin-bundle.json` 及附带文件；清单不存在时为无清单历史兼容（`none`），仅清单损坏或清单所列附带文件缺失/哈希不符时判为 `bundle-damaged`。`LoadedSkill` 同时保留未剥离 frontmatter 的原始 `rawMarkdown` 与 `bundledFiles`，并在写入注册表前复验当前 `projectSession` 未切换。
- `whenToUse`：使用场景（用于 Agent 自动匹配）
- `skillId`：字段用途：skillId 是稳定的项目绑定键，按它查找，不同于可重名的 metadata name（原文：Stable project-binding key.）
- `writingSkill`：现行规则：只含提示词的工作流兼容检查，不兼容的包仍然可见但从不注入（原文：Prompt-only workflow compatibility; incompatible packages remain visible but are never injected.）
- 从主进程管理的用户 Skill 目录加载，渲染进程不接触 VELA_HOME 路径。
- `userCount`：用户 Skill 路径只能由主进程的固定应用数据服务访问。

### `src/stores/workflow-store.ts`

- `writingSkills`：字段用途：启动时冻结的写作 Skill 的安全展示元数据（原文：Safe display metadata for workflow-start-frozen writing skills.）
- `writingSkills`：现行规则：完整不可变内容在第一步开始前冻结一次；工作流定义通过 `skillStages` 声明实际消费的写作阶段（如规划工作流只冻 `['planning']`，单章或批量初稿只冻 `['drafting']`，审稿只冻 `['review']`，修稿只冻 `['refinement']`，不消费写作 Skill 的后处理与纯入库工作流标记 `withoutWritingSkills: true`），避免无关阶段的失效绑定阻断当前工作流。

## 主进程口径（注释清理 #852 第 6 个 PR，electron）

### `electron/controllers/__tests__/writing-skill-app-data.test.ts`

- 设置页经由 Skill 注册中心读取 skills:list-user；这里把渲染层的 IPC 直接接到主进程处理器上。
- `settingsView`：设置页看到的已安装 Skill：经注册中心解析 skills:list-user 的结果。

### `electron/controllers/app-data-controller.ts` 与 `electron/services/writing-skill-store-service.ts`

- `writeWritingSkillAtomically` / `installWritingSkillToScope`：通过同目录临时隐藏目录 `.staging-*` 先写入 `.pagekin-bundle.json`、`SKILL.md` 与并入的附带文件，再原子重命名就位；GitHub 导入（预检阶段即与安装后一致走空清单 `inspectInstalledWritingSkill` 管线）、本机导入与新建/显式 `bundledFiles` 保存统一写入 `.pagekin-bundle.json`（无附带文件时 `files: []`）。原地 Markdown 编辑（`overwrite: true` 且未显式传入 `bundledFiles`）仅从既有完好 `.pagekin-bundle.json` 读取附带文本（与渲染端编辑器 `editor.bundledFiles` 严格一致，绝不静默纳管磁盘上未托管文件），同时经 `copyUnmanagedSkillEntriesToStagingSync` 先校验根目录本身非链接目录、再逐项 `lstatSync` 拷贝目录内单链接（`nlink === 1`）未托管文件与空子目录到暂存区并返回确定性未托管树摘要 `unmanagedTreeSha256`（累计拷贝上限 16 MiB，精确跳过 `SKILL.md`、`.pagekin-bundle.json` 及受管清单条目，遇到规范键碰撞别名、硬链接、内部符号链接或超限条目/深度前置 fail-closed，不重建仅含已丢弃受管文件的空目录），且对无清单历史 Skill 不额外写出 `.pagekin-bundle.json`，主进程保存校验与渲染端编辑预览均与其重载口径一致走无清单的 `inspectWritingSkillMarkdown`；显式传入 `bundledFiles` 的覆盖不拷贝未托管条目。原地编辑同时实行乐观并发控制：列表条目附带 `SKILL.md` 原始字节摘要 `contentSha256` 以及完好/无清单状态下的受管清单与附带文件摘要 `managedBundleSha256`，`hashInstalledSkillMarkdownSync` 直接对磁盘 `SKILL.md` 原始字节计算 SHA-256（保留非法 UTF-8 字节差异），编辑保存请求携带 64 位小写十六进制 `expectedContentSha256` 与 `expectedManagedBundleSha256`，`overwrite: true` 拒绝在目标目录已被外部删除时静默重建，并在落盘预检、切换 `.backup-*` 前以及重命名到 `.backup-*` 后、提交 `stagingDir -> requestedDirectory` 前分别核对磁盘 `SKILL.md` 仍为单链接普通文件且摘要匹配（不施加 64 KiB 或无 NUL 限制，上限 16 MiB，允许作者把超长或含非法字节的旧 Skill 裁剪修复为合规新稿），并在保留未托管文件时经 `verifyPreservedSkillBackupSync` 同时复验 `.backup-*` 中的未托管目录树摘要（`hashUnmanagedSkillEntriesSync`，含常规文件与目录权限位）与原始 `.pagekin-bundle.json` 及全部原受管附带文件（含本次编辑不再引用、待移除的原受管文件）原始字节摘要（`hashManagedBundleSnapshotSync`）均与读盘暂存快照严格一致（显式传入 `bundledFiles` 且携带 `expectedManagedBundleSha256` 的覆盖同样在 `.backup-*` 复验原受管快照），任何 `SKILL.md`、清单、受管附带文件或未托管条目（含权限位）不符或校验出错时立刻将 `.backup-*` 还原回原目录、清理暂存区并返回 `error.writingSkillChangedExternally`。拷贝未托管文件与子目录时保留原权限位（子目录在 POSIX 下自底向上回写权限；清理临时/卸载目录时按 `O_DIRECTORY | O_NOFOLLOW` 临时补齐所有者可写权限），并在写完目标描述符后显式关闭以向上传播延迟落盘错误。覆盖替换仅在 `stagingDir -> requestedDirectory` 提交成功后才清理 `.backup-*`（清理异常仅记告警不回退成功结果），若替换与回滚均失败则保留 `.backup-*` 供恢复。所有 Skill 卸载、备份与暂存目录清理统一走逐级 `lstatSync` 的 `removeOwnedSkillDirectorySync`，遇到符号链接或 Windows 目录联接点仅解除链接本身，绝不递归进入目标目录。
- `withoutContent`：回给渲染层的检查结果不带提示词正文，安装时以主进程重新读取的内容为准。
- `registerAppDataController`：已准入全局 generation 的提示词和用户 Skill 由固定应用数据根目录受控访问；项目级 Skill 写入与卸载必须通过 `projectAccess.assertCurrentProjectContext` 校验当前打开作品的有效会话租约，并逐层拒绝符号链接/联接点与越界路径。
- `localCandidates`：每个渲染进程最多保留一个待安装的本机候选，新的选择或拖拽检查会替换旧的。
- 确认后须重新获取 GitHub 内容，不信任渲染端提交的检查结果。（原文：Refetch after confirmation. Renderer-provided inspection data is never trusted as install input.）
- `loaded`：确认后重新读盘，只安装与检查时逐字节相同的内容。

### `electron/services/generation-source-binding.ts`

- 内置 Skill 与外部导入走同一条写作 Skill 兼容性与语言门禁（2026-12-23，#1414/#1417/#1418 修订，移除 `scope !== 'builtin'` 免检特权）；所有 8 个内置 Skill 的中英文正文均为自包含纯阶段指导，不依赖任何工具调用。
- 外部写作 Skill（`user` 与 `project`）统一以磁盘目录名作为唯一稳定主键（`user:<directoryName>` / `project:<directoryName>`，统一由 `parseWritingSkillId` 校验 NFC Unicode 安全目录段），并且 `user` 与 `project` 两个作用域均调用 `readInstalledWritingSkillBundle` 读取各自 `skills/<resolvedName>/.pagekin-bundle.json` 及清单内附带文件参与兼容性门禁与 `skillSnapshotHash` 计算；同时 `.ainovel` 便携导出原样归档 `.ai-novel/skills/` 下的中文目录、清单与附带文本。对旧 `writing-skills.json` 按 `frontmatter.name` 存下的绑定，仅当当前作用域内存在唯一合法目录匹配该 `frontmatter.name` 时兼容解析，存在重名歧义或无匹配时保持失效态拒绝执行。
- 目标语言兼容性（`bilingual` 或与作品 `writingLanguage` 一致）在 `evaluateWritingSkillBinding`、保存绑定、冻结快照与主进程源绑定四处共用同一判定函数，异语言绑定在保存与冻结阶段前置拒绝。

### `electron/services/writing-skill-package.ts` 与 `electron/services/safe-zip-reader.ts`

- `bundledFiles`：并入提示词的附带文件原文，顺序与 inspection.bundledFiles 相同；安装时原样写盘并记入清单。
- `readTextFile` / `decodeUtf8TextBytes`：读取单链接（`nlink === 1`）普通 UTF-8 文本（拒绝链接、硬链接、NUL 二进制伪造文件、单文件超过 64 KiB 或非法 UTF-8）。
- `loadZipWritingSkill` / `extractSafeZipEntries`：零外部依赖、基于 `node:zlib`（`inflateRawSync` 兼容 0 字节 Deflate 流 + Store）的内存只读 `.zip` 解析器，支持 UTF-8（含 Bit 11 与 `0x7075` 扩展字段）及 GB18030 文件名，在先拦截空段、`..` 与 `:` 后剥离 `.` 路径段以兼容 `zip -r .` 产生的 `./` 目录与前导 `./` 条目，先跳过 `__MACOSX` 与点开头隐藏路径段，再对可见目录项（`segments.length`）与文件项（`segments.length - 1`）统一校验 `maxDirectoryDepth`，自动定位根目录或唯一顶层子目录下的 `SKILL.md`（若压缩包内仅有单个 `.md`/`.markdown`/`.txt` 文件则按单文件 Skill 导入），严格拦截 Zip Slip（`..`、绝对路径、盘符、空段）、POSIX 符号链接与 DOS 重解析点属性、加密包、中央目录超过 4096 原始条目或过滤隐藏项/目录后超过 `MAX_FOLDER_ENTRIES` 有效文件、超过 2 MiB 总解压体积、NFKC/父目录前缀路径冲突及伪造大小头的压缩炸弹，不向磁盘释放任何临时文件。
- `skillDirectoryFileReader`：按刚选中的 Skill 文件夹读取附带文本。逐段 lstat，路径上任何一段是链接或不是目录都视为不存在。
- `listFolderFiles`：列出文件夹内的文件（POSIX 相对路径），遇到链接整体拒绝；以点开头的条目（如 .git）不计入。
- `loadLocalWritingSkill`：读取并检查一个本机 SKILL.md 文件或 Skill 文件夹；只读，不写任何位置。
- `bundledLower`：引用写法与磁盘上的大小写可以不同（`](Forms.md)` 读到 forms.md），比对时不分大小写。
- `WRITING_SKILL_BUNDLE_MANIFEST`：本机导入写进 Skill 目录的安装清单。以点开头，再次从这个目录导入时会被忽略。
- `writingSkillBundleManifest`：清单记录并入文件的相对路径（按引用顺序）与安装时写下的 UTF-8 字节的 SHA-256。
- `parseBundleManifest`：清单来自磁盘，按不可信输入解析；任何一项不合规都返回 null。
- `readInstalledWritingSkillBundle`：读取已安装 Skill 的附带文件：只读清单列出的文件，逐个比对哈希。 read 返回 null 表示文件不存在，抛错表示不安全或读不到。设置页的列表与生成来源绑定共用这一条判定。
- `readInstalledSkillFile`：按已安装 Skill 目录读取一个文件，规则与生成来源绑定的读取相同： 路径上任何一段是链接、中间段不是目录、末段不是只有一个硬链接的普通文件，都抛错；不存在返回 null。
- 不依赖调用方先校验：`.`/`..` 片段一律拒绝，读取不会越出 Skill 目录。

## 工作流与组件余下口径（注释清理 #852 第 7 个 PR，src/services/workflows 与 src/components 余下文件）

### `src/services/workflows/commands/base-command.ts`

- `writingSkillStage`：写作 Skill 由显式写作阶段选择，不能从推理策略推断。（原文：Explicit workflow-writing stage. Reasoning strategy never selects a writing skill.）

## 余下文件口径（注释清理 #852 第 8 个 PR，.cs、.m、.sql 与 #971、#1038 动过的文件）

### `src/components/settings/SkillSettings.tsx`

- `SkillCandidate`：待确认安装的候选：GitHub 候选按地址重新下载，本机候选由主进程按 candidateId 重新读盘。
- 安装失败：主进程在安装前就丢弃了候选，失败后卡片已无法再安装；GitHub 地址保留，作者可直接重新检查。
- `skillError`：IPC_HANDLER_FAILED 只是笼统失败，让给调用处的兜底句。
