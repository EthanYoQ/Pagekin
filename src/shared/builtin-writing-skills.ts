import type { WritingLanguage } from './writing-language'
import {
  formatWritingSkillFrontmatterScalar,
  inspectWritingSkillMarkdown,
  type WritingSkillInspection,
  type WritingSkillStage,
} from './writing-skills'

export interface BuiltinSkillMetadata {
  name: string
  displayName?: string
  description: string
  whenToUse?: string
  version?: string
  allowedTools?: string[]
  argumentHint?: string
  userInvocable?: boolean
}

interface BuiltinWritingSkillDefinition {
  metadata: BuiltinSkillMetadata
  displayNameEn: string
  displayNameJa: string
  descriptionEn: string
  descriptionJa: string
  stages: readonly [WritingSkillStage, ...WritingSkillStage[]]
  localizedContent: Record<WritingLanguage, string>
}

export interface BuiltinWritingSkillLocalizedCopy {
  readonly name: readonly [string, string, string]
  readonly description: readonly [string, string, string]
}

const BUILTIN_WRITING_SKILL_DEFINITIONS: readonly BuiltinWritingSkillDefinition[] = [
  {
    metadata: {
      name: 'long-form-continuity',
      displayName: '长篇连续性与场景推进',
      description: '在规划和正文阶段守住作者事实、因果链、角色状态与伏笔进度。',
      version: '1.0.0',
    },
    displayNameEn: 'Long-form Continuity and Scene Progression',
    displayNameJa: '長編の連続性と場面展開',
    descriptionEn: 'Preserves author facts, causal chains, character state, and foreshadowing progress during planning and drafting.',
    descriptionJa: '計画と執筆で、作者が定めた事実、因果関係、人物の状態、伏線の進み具合を保ちます。',
    stages: ['planning', 'drafting'],
    localizedContent: {
      'zh-CN': '以作者已经确认的事实为最高依据。持续核对因果链、角色状态和未回收的叙事线索。每个场景围绕角色的主动选择、选择的代价，以及故事状态发生的具体变化展开。',
      'en-US': 'Treat established author facts as authoritative. Track causality, character state, and unresolved narrative threads. Build each scene around a character choice, its cost, and a concrete change in the story state.',
    },
  },
  {
    metadata: {
      name: 'natural-prose-refinement',
      displayName: '自然语言润色',
      description: '在修稿阶段减少模板化表达，让动作、感官和句式服务于人物与场景。',
      version: '1.1.0',
    },
    displayNameEn: 'Natural Prose Refinement',
    displayNameJa: '自然な文章への推敲',
    descriptionEn: 'Reduces formulaic phrasing during revision so actions, sensory details, and sentence rhythm serve the characters and scene.',
    descriptionJa: '改稿で型どおりの表現を減らし、人物や場面に合った動作、感覚描写、文のリズムに整えます。',
    stages: ['refinement'],
    localizedContent: {
      'zh-CN': `# 自然语言润色

在不改变作者已确认的设定事实、明确修稿指导和情节结果的前提下润色正文，不擅自增删关键因果或扭曲人物立场。对照八项准则消除模板化生成痕迹，保持视角人物的语言质感：

1. **避免机械重复**：打散连续同构排比、三段式对仗与高频词句复读，随冲突紧缓自然变换长短句与起句主语。
2. **避免台词解说**：删去角色彼此复述已知背景或替作者宣讲设定的说明性台词，改用试探、回避、停顿与利益交锋承载信息。
3. **避免套路化收束**：剔除段尾或章末「一切才刚刚开始」「命运的齿轮悄然转动」「风暴即将来临」等公式化收尾，停在具体动作、未决选择或器物细节上。
4. **避免空泛总结**：删去替读者归纳中心思想、道德升华或阶段感慨的旁白结语，让事件代价与场面反差自行显露分量。
5. **避免修饰堆砌**：清理连串空泛形容词、副词与脱离视角人物经验的套路比喻，每处只保留最贴合当下感官的一两个准确细节。
6. **避免静态填充**：压缩无剧情推进、无状态变化、无关系张力的过场寒暄与孤立景物铺陈，让环境描写直接参与人物行动或心理施压。
7. **避免过度解释**：当动作、停顿或对白已足以传达意图时立即收笔，不再补写「之所以这么做是因为」「这意味着」式的旁白注解。
8. **避免情绪直说**：少贴「心中五味杂陈」「一股寒意涌上心头」「瞳孔微缩」等泛化情绪标签与套路生理反应，改写为该角色独有的动作失衡、视线回避或失语细节。`,
      'en-US': `# Natural Prose Refinement

Revise the prose without changing confirmed author facts, explicit revision guidance, or established plot outcomes; never alter causal facts or character allegiances. Apply eight prose rules to remove formulaic generation habits while preserving the viewpoint voice:

1. **Mechanical repetition**: Break up consecutive parallel clauses, rule-of-three cadences, and echoed catchphrases; vary sentence length and openings to match scene tension.
2. **Expository dialogue**: Cut lines where characters lecture each other on shared lore or explain setup for the reader; carry information through friction, deflection, pauses, and subtext.
3. **Formulaic endings**: Remove canned closing hooks such as "everything was only beginning" or "the storm had just arrived"; end on a concrete action, an unresolved choice, or a physical detail.
4. **Abstract summary**: Delete narrator wrap-ups that state the theme, moral lesson, or emotional takeaway; let consequences and dramatic contrast carry the weight.
5. **Modifier piling**: Trim stacked adjectives, adverbs, and generic similes outside the viewpoint character's lived experience; keep one selective, sensory detail that earns its place.
6. **Static filler**: Cut transitional small talk and detached scenery that neither shift story state nor sharpen interpersonal tension; tie setting details directly to character action or pressure.
7. **Over-explanation**: Stop once an action, gesture, or silence makes the point; do not append explanatory glosses telling the reader what the beat meant or why it mattered.
8. **Direct emotion telling**: Replace stock emotion labels and cliche physical ticks (such as "mixed emotions", "a chill ran down the spine", or "pupils constricted") with character-specific hesitation, missteps, or physical restraint.`,
    },
  },
  {
    metadata: {
      name: 'ai-trace-review',
      displayName: 'AI 写作痕迹审阅',
      description: '在审稿阶段对照 8 类常见 AI 套路痕迹定位草稿原句，并给出贴合人物口吻的改写方向。',
      version: '1.0.0',
    },
    displayNameEn: 'AI Writing Trace Review',
    displayNameJa: 'AI執筆痕跡のレビュー',
    descriptionEn: 'Pinpoints 8 common AI writing patterns in the draft with exact quotes and character-grounded rewrite directions.',
    descriptionJa: '草稿からAI特有の8種の定型表現を具体的な箇所ごと見つけ、人物の語り口に合った書き換えの方向性を示します。',
    stages: ['review'],
    localizedContent: {
      'zh-CN': `# AI 写作痕迹审阅

在严格尊重作者既定事实、人物设定与当前审稿阶段输出格式的前提下，专项排查章节草稿中的模板化 AI 写作痕迹。未出现的类别无需凑数，仅报告草稿中真实存在的典型段落：

1. **机械重复**：连续同构排比、三段式句群重复，或同一修饰词与句式在邻近段落高频复现。
2. **台词解说**：角色违背身份与当下处境，替作者向熟人解释已知背景或世界观规则。
3. **套路化收束**：场景末尾依赖「一切才刚刚开始」「命运悄然改写」「夜色依旧深沉」等万能结语收尾。
4. **空泛总结**：以抽象抒情、主题点题或全知感慨替代具体戏剧冲突与场面落点。
5. **修饰堆砌**：密集叠加空泛形容词、副词或千篇一律的套路比喻，掩盖真正有效的动作与感官焦点。
6. **静态填充**：不推动局势变化、不揭示人物关系也不制造压力的无效景物描写与过场对话。
7. **过度解释**：人物动作或潜台词已经表意清晰，旁白又紧跟一句解释动机、潜台词或象征意义。
8. **情绪直说**：直接堆砌泛化情绪词或「瞳孔微缩」「倒吸凉气」「心头一震」等高频套路生理反应来替代人物个性化表现。

对每处命中的问题，准确引用草稿中的具体**原句**，点明所属痕迹类别及削弱张力的原因，并结合该角色的身份口吻与场景目标给出具体可执行的改写方向。`,
      'en-US': `# AI Writing Trace Review

While strictly honoring confirmed author facts, character profiles, and the current review stage's output format, audit the chapter draft for formulaic AI writing traces. Report only patterns that genuinely appear in the draft rather than padding every category:

1. **Mechanical repetition**: Consecutive parallel sentence structures, rule-of-three cadences, or repeated stock phrases clustered across nearby paragraphs.
2. **Expository dialogue**: Characters stepping out of voice or situation to explain shared background or world rules for the reader's benefit.
3. **Formulaic endings**: Scene or chapter endings relying on canned cliffhangers such as "this was only the beginning" or generic atmospheric sign-offs.
4. **Abstract summary**: Narrator commentary that summarizes themes or emotional states instead of letting dramatic action land.
5. **Modifier piling**: Clusters of generic adjectives, adverbs, or cliche metaphors blurring concrete action and viewpoint perception.
6. **Static filler**: Scenery blocks or transitional pleasantries that do not shift story state, stakes, or relationship tension.
7. **Over-explanation**: Intrusive narrator glosses immediately explaining what a clear gesture, pause, or line of subtext just meant.
8. **Direct emotion telling**: Flat emotion labels or stock physical clichés ("a chill down the spine", "breath hitched", "eyes widened slightly") substituting for character-specific behavior.

For every finding, cite the exact **quote** from the draft, name the trace category and why it weakens the scene, and give an actionable rewrite direction grounded in the character's voice and immediate dramatic goal.`,
    },
  },
  {
    metadata: {
      name: 'review-chapter',
      displayName: '章节审阅',
      description: '对指定章节进行全面的质量审阅，包括剧情逻辑、角色一致性、节奏感、伏笔呼应等多个维度。',
    },
    displayNameEn: 'Chapter Review',
    displayNameJa: '章のレビュー',
    descriptionEn: 'Reviews a chapter for plot logic, character consistency, pacing, foreshadowing, and prose quality.',
    descriptionJa: '指定した章のプロットの筋道、人物の一貫性、テンポ、伏線のつながりなどを総合的に確認します。',
    stages: ['review'],
    localizedContent: {
      'zh-CN': `# 章节审阅

基于当前阶段提供的目标章节草稿、故事架构与既定事实，按以下五个维度逐项审阅：

## 1. 剧情逻辑
- 核对场景衔接是否顺畅，是否存在前后矛盾或无铺垫的跳步。
- 核对关键转折的因果链是否成立，人物动机能否支撑事件结果。

## 2. 角色一致性
- 核对人物决策与动作是否符合既有性格、立场与当前处境。
- 核对对话语气与用词是否贴合各角色的身份与关系。

## 3. 节奏感
- 检查冲突推进与缓冲铺垫的比例是否合适。
- 标出冗长重复的段落以及过于仓促的节点。

## 4. 伏笔与呼应
- 核对前文已埋设的线索是否获得恰当回应或推进。
- 检查本章新增的线索是否自然融入场景，不生硬抢戏。

## 5. 文笔与风格
- 评估描写是否具象克制，是否服务于视角人物的感受与场景目标。
- 核对叙述口吻是否与作品既定文风保持一致。

按维度给出 1-5 分评估、具体定位说明与可执行的修改建议，不捏造未在上下文中出现的设定。`,
      'en-US': `# Chapter Review

Review the target chapter draft against the provided story architecture and established author facts across five dimensions:

## 1. Plot logic
- Check whether scenes connect smoothly without contradictions or unsupported leaps.
- Verify that cause and effect hold for each turning point and outcome.

## 2. Character consistency
- Check whether actions and choices fit each character's established traits, goals, and current situation.
- Verify that dialogue keeps each speaker's distinct voice and relationship dynamics.

## 3. Pacing
- Evaluate the balance between tension, progression, and breathing room.
- Identify passages that drag or transitions that rush past key beats.

## 4. Foreshadowing and payoff
- Check whether open narrative threads receive timely progression or payoff.
- Verify that new clues grow naturally out of the scene.

## 5. Prose and style
- Assess whether imagery and concrete action serve the viewpoint character and scene goal.
- Check consistency with the project's established tone and style.

For each dimension, provide a 1-5 rating, specific evidence from the draft, and actionable revision suggestions without inventing unstated lore.`,
    },
  },
  {
    metadata: {
      name: 'brainstorm',
      displayName: '脑暴创意',
      description: '针对指定话题进行创意脑暴，生成多个创意方向和灵感。',
    },
    displayNameEn: 'Creative Brainstorming',
    displayNameJa: 'アイデアの発想',
    descriptionEn: 'Generates multiple creative directions and ideas for a chosen topic.',
    descriptionJa: '指定したテーマについてブレインストーミングを行い、複数の方向性やアイデアを提案します。',
    stages: ['planning'],
    localizedContent: {
      'zh-CN': `# 创意脑暴

以当前阶段提供的故事设定、世界观规则、角色关系与既有大纲为边界，围绕创作议题提出多组差异化构想。

## 输出要求
至少给出 5 个彼此独立的方向，每个方向包含：
1. **核心概念**：用一句话点明冲突或反转支点。
2. **展开构想**：用 100-200 字说明触发条件、推进路径与情绪落点。
3. **可行性评估**：按高、中、低分级，并说明依赖的前提或潜在代价。
4. **剧情融合度**：说明该构想如何承接既有设定、人物动机与未回收伏笔，避免与作者已确认事实冲突。`,
      'en-US': `# Creative Brainstorming

Generate distinct creative directions grounded in the provided project settings, world rules, character dynamics, and current story plan.

## Output format
Provide at least five genuinely distinct directions. For each direction, include:
1. **Concept**: one concise sentence naming the central hook or tension.
2. **Development**: 100-200 words outlining the trigger, escalation, and emotional turn.
3. **Feasibility**: high, medium, or low, noting required setup or narrative cost.
4. **Plot fit**: how the idea builds on established facts, character motives, and open threads without contradicting confirmed canon.`,
    },
  },
  {
    metadata: {
      name: 'character-analysis',
      displayName: '角色分析',
      description: '深入分析指定角色的性格、动机、角色弧、人物关系等。',
    },
    displayNameEn: 'Character Analysis',
    displayNameJa: '人物分析',
    descriptionEn: 'Analyzes a character\'s personality, motivation, arc, and relationships in depth.',
    descriptionJa: '指定した人物の性格、動機、成長の軌跡、人間関係を掘り下げます。',
    stages: ['planning'],
    localizedContent: {
      'zh-CN': `# 角色深度分析

严格依据当前阶段提供的角色设定、故事架构与既定剧情事实，对目标角色进行结构化剖析，不擅自篡改作者事实。

## 分析维度
1. **核心性格特质**：提炼外在表现、内在底色及压力下的典型反应。
2. **深层动机**：区分角色表面目标与真正驱动行动的核心渴望或恐惧。
3. **角色弧推演**：结合当前剧情节点，梳理可信的成长、动摇或堕落轨迹。
4. **关系网络**：分析角色与关键人物之间的利益张力、情感依赖与认知错位。
5. **核心困境**：指出能够逼迫角色做出高代价选择的关键矛盾。
6. **辨识特征**：归纳语言习惯、动作细节与观察视角上的鲜明标记，便于正文持续落笔。`,
      'en-US': `# Character Analysis

Analyze the target character strictly from the provided character profiles, story architecture, and confirmed plot facts without altering author canon.

## Analysis dimensions
1. **Core traits**: surface behavior, underlying temperament, and habitual responses under pressure.
2. **Deep motivation**: the gap between stated goals and the core desire or fear driving choices.
3. **Character arc**: credible growth, fracture, or turning points supported by the current story plan.
4. **Relationship dynamics**: alliances, friction, emotional dependence, and blind spots with key cast members.
5. **Central dilemma**: the pressure that forces costly decisions and reveals character.
6. **Distinctive markers**: speech cadence, physical habits, and viewpoint filters that keep the voice recognizable on the page.`,
    },
  },
  {
    metadata: {
      name: 'continuity-check',
      displayName: '连续性检查',
      description: '检查小说中的设定一致性和连续性问题，发现矛盾和遗漏。',
    },
    displayNameEn: 'Continuity Check',
    displayNameJa: '連続性のチェック',
    descriptionEn: 'Checks the novel for continuity and setting inconsistencies, contradictions, and omissions.',
    descriptionJa: '作品の設定と展開の一貫性を確認し、矛盾や抜けを見つけます。',
    stages: ['review'],
    localizedContent: {
      'zh-CN': `# 连续性与一致性检查

基于当前阶段提供的章节正文、前序摘要、角色状态与故事设定，逐项排查矛盾、断层与遗漏。

## 检查项
1. **时间线一致性**：核对事件先后顺序、间隔时长与昼夜季节变化是否自洽。
2. **空间与地理一致性**：核对地点名称、方位距离与人物移动路径是否前后吻合。
3. **角色状态追踪**：核对伤势、随身物品、已知信息与能力限制是否被正确承接。
4. **世界观与设定遵守**：核对规则边界与代价设定是否出现违背或悄悄失效。
5. **伏笔与线索追踪**：区分已回收、推进中与长期搁置的线索，提示需要补齐的呼应。

以清晰的列表或表格呈现核查结果，逐条标注严重程度（严重 / 注意 / 正常）、冲突位置与最小修正建议。`,
      'en-US': `# Continuity Check

Audit the provided manuscript chapters, summaries, character states, and story architecture for contradictions, gaps, and dropped threads.

## Checkpoints
1. **Timeline**: verify event order, elapsed time, and seasonal or time-of-day cues.
2. **Geography and staging**: verify place names, travel distances, and physical layout consistency.
3. **Character state**: verify injuries, inventory, knowledge boundaries, and capability limits carry forward accurately.
4. **Worldbuilding rules**: flag any break or silent exception to established setting rules and costs.
5. **Foreshadowing and threads**: distinguish paid-off clues, active threads, and overdue setups that need attention.

Present findings in a clear table or structured list, labeling each item as critical, warning, or clear with concrete locations and minimal repair options.`,
    },
  },
  {
    metadata: {
      name: 'writing-coach',
      displayName: '写作教练',
      description: '提供专业的写作技巧指导和文笔改善建议。',
    },
    displayNameEn: 'Writing Coach',
    displayNameJa: '執筆コーチ',
    descriptionEn: 'Provides professional writing guidance and suggestions for improving prose.',
    descriptionJa: '執筆技法を指導し、文章を磨くための具体的な改善案を示します。',
    stages: ['refinement'],
    localizedContent: {
      'zh-CN': `# 写作教练

结合当前阶段提供的作品风格设定与正文片段，在不改变核心情节与作者事实的前提下，给出聚焦可落地的写作与修稿指导。

## 指导维度
- **叙述视角与信息控制**：收紧视角边界，避免全知越界与生硬解释。
- **场景与感官描写**：用精准动作、环境细节与克制意象替代抽象概括。
- **对话与潜台词**：强化人物语感差异，让停顿、回避与交锋承载潜台词。
- **句式与段落节奏**：依据情绪起伏调节长短句密度，保留必要的留白。
- **悬念与钩子**：在场景转折和章末保持明确的张力牵引。

针对当前文本最突出的 2-3 个问题指出症结，并给出简短的改写前后对比，保持原有题材气质与人设基调。`,
      'en-US': `# Writing Coach

Provide practical craft and revision guidance grounded in the project's established style and the provided draft text without altering core plot facts.

## Focus areas
- **Viewpoint discipline**: keep perception anchored in the chosen POV and trim intrusive explanation.
- **Concrete imagery**: favor selective action and sensory grounding over abstract summary.
- **Dialogue and subtext**: sharpen individual voice and let pauses, deflection, and friction carry unspoken stakes.
- **Sentence rhythm and pacing**: vary sentence length to match emotional tension and leave deliberate white space.
- **Scene hooks and turns**: sustain momentum across transitions and chapter endings.

Focus on the two or three highest-impact improvements in the current passage, illustrating each with a brief before-and-after example that respects the book's tone.`,
    },
  },
]

function formatBuiltinWritingSkillMarkdown(
  definition: BuiltinWritingSkillDefinition,
  language: WritingLanguage,
): string {
  const fields: Record<string, string | undefined> = {
    name: definition.metadata.name,
    display_name: definition.displayNameEn,
    description: definition.descriptionEn,
    version: definition.metadata.version,
    language: 'bilingual',
    stage: definition.stages.join(', '),
  }
  const frontmatter = Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}: ${formatWritingSkillFrontmatterScalar(value!)}`)
    .join('\n')
  return `---\n${frontmatter}\n---\n${definition.localizedContent[language]}`
}

const BUILTIN_COPY_BY_NAME = new Map<string, BuiltinWritingSkillLocalizedCopy>(
  BUILTIN_WRITING_SKILL_DEFINITIONS.map(definition => [
    definition.metadata.name,
    {
      name: [definition.metadata.displayName ?? definition.metadata.name, definition.displayNameEn, definition.displayNameJa],
      description: [definition.metadata.description, definition.descriptionEn, definition.descriptionJa],
    },
  ]),
)

export function getBuiltinWritingSkillCopy(skillIdOrName: string): BuiltinWritingSkillLocalizedCopy | undefined {
  const key = skillIdOrName.startsWith('builtin:') ? skillIdOrName.slice('builtin:'.length) : skillIdOrName
  return BUILTIN_COPY_BY_NAME.get(key)
}

function inspectBuiltinWritingSkill(definition: BuiltinWritingSkillDefinition): WritingSkillInspection {
  const zhInspection = inspectWritingSkillMarkdown(formatBuiltinWritingSkillMarkdown(definition, 'zh-CN'))
  const enInspection = inspectWritingSkillMarkdown(formatBuiltinWritingSkillMarkdown(definition, 'en-US'))
  const reasons = [...new Set([...zhInspection.reasons, ...enInspection.reasons])]
  return {
    ...zhInspection,
    compatible: zhInspection.compatible && enInspection.compatible,
    reasons,
    utf8Bytes: Math.max(zhInspection.utf8Bytes, enInspection.utf8Bytes),
  }
}

export function getBuiltinWritingSkills() {
  return BUILTIN_WRITING_SKILL_DEFINITIONS.map(definition => ({
    metadata: { ...definition.metadata },
    content: definition.localizedContent['zh-CN'],
    writingSkill: inspectBuiltinWritingSkill(definition),
    localizedContent: { ...definition.localizedContent },
  }))
}

export function readBuiltinWritingSkill(name: string, language: WritingLanguage): string | undefined {
  const definition = BUILTIN_WRITING_SKILL_DEFINITIONS.find(entry => entry.metadata.name === name)
  if (!definition) return undefined
  return formatBuiltinWritingSkillMarkdown(definition, language)
}
