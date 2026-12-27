export interface StyleLeakCheckSource {
  sourceTitle?: string
  sourceFileNames?: readonly string[]
  chapterTitles?: readonly string[]
  sampleTexts?: readonly string[]
  characterNames?: readonly string[]
}

export type StyleLeakReason =
  | 'source-title'
  | 'chapter-title'
  | 'character-name'
  | 'sample-proper-noun'

export interface StyleLeakFinding {
  term: string
  reason: StyleLeakReason
}

export interface StyleLeakReport {
  findings: StyleLeakFinding[]
}

const MAX_LEAK_FINDINGS = 12

const GENERIC_SOURCE_TITLES = new Set([
  'sample', 'novel', 'reference', 'book', 'chapter', 'story', 'draft', 'text', 'document', 'untitled',
  '参考书', '参考小说', '样章', '样本', '小说', '测试', '测试小说', '文档', '正文', '草稿', '未命名', '新建文本文档',
])

const GENERIC_CHAPTER_TITLES = new Set([
  '序章', '序言', '楔子', '引子', '前言', '导读', '正文', '终章', '尾声', '后记', '番外', '番外篇', '感言', '附录', '开篇', '尾章',
  'prologue', 'preface', 'foreword', 'introduction', 'epilogue', 'afterword', 'chapter', 'untitled', 'bonus', 'extra',
])

const CRAFT_STOPWORDS_ZH = new Set([
  '风格档案', '仿写指南', '节奏与结构', '句式与场景', '对话与情绪', '叙述声线', '幽默节拍', '心动节拍', '幽默与心动节拍',
  '可选有效技法', '谨慎采用', '适用边界', '参考书', '参考文本', '参考小说', '写作建议', '叙事技法', '句式习惯',
  '描写比例', '场景推进', '对白组织', '结构节奏', '人物声线', '内心独白', '情绪曲线', '结构模板', '开场钩子', '章末钩子',
  '冲突升级', '信息释放', '转场频率', '段落长度', '长短句', '白描', '留白', '伏笔', '悬念', '冲突', '高潮', '反转',
  '收尾', '开篇', '结尾', '段落', '描写', '叙事', '氛围', '语气', '风格', '指南', '档案', '技巧', '技法', '手法', '笔法', '句法', '写法',
  '动作', '心理', '环境', '细节', '感官', '铺垫', '节奏感', '代入感', '画面感', '压迫感', '爽感', '笑点', '心动',
  '反差', '吐槽', '自嘲', '克制', '冷峻', '幽默', '热血', '压抑', '暧昧', '人物', '角色', '主角', '配角', '反派',
  '场景', '情节', '剧情', '画面', '对话', '对白', '情绪', '节奏', '结构', '视角', '人称', '距离', '重心', '密度',
  '部门', '山峰', '城市', '世界', '阵营', '门槛', '门派', '宗门', '帝国', '王朝', '国家', '城镇', '村庄', '江湖', '朝堂',
  '学院', '家族', '势力', '功法', '技能', '心法', '剑法', '刀法', '阵法', '神器', '法宝', '境界', '体系', '规则',
  '心理描写', '动作描写', '环境描写', '外貌描写', '感官描写', '细节描写', '对话推进', '动作收束', '镜头切换', '短句推进',
  '第一人称', '第三人称', '全知视角', '限知视角', '双线叙事', '倒叙', '插叙', '顺叙', '悬疑感', '史诗感', '临场感',
  '简单', '明显', '明确', '冷静', '安静', '平静', '平衡', '容易', '通过', '常见', '后续', '干脆', '干净', '强烈',
  '连续', '全部', '关键', '关系', '空间', '空白', '文笔', '章末', '左右', '直接', '自然', '尽量', '保持', '避免', '控制',
  '时间', '时刻', '时期', '时机', '时代', '时分', '时辰', '期间', '瞬间', '片刻', '过程', '方式', '方法', '方向', '结果',
  '原因', '条件', '问题', '答案', '内容', '信息', '背景', '主题', '思路', '线索', '语言', '句子', '章法', '气口', '节拍',
  '镜头', '独白', '转场', '结局', '开端', '发展', '收束', '对比', '层次', '质感', '张力', '速度', '长度', '比例', '频率',
  '重点', '边界', '核心', '整体', '局部', '变化', '推进', '展开', '切换', '过渡', '衔接', '呼应', '基调', '口吻', '语感',
  '语速', '用词', '造句', '行文', '篇幅', '字数',
])

const CRAFT_STOPWORDS_EN = new Set([
  'the', 'this', 'that', 'these', 'those', 'there', 'their', 'they', 'them', 'then', 'than', 'when', 'where', 'while', 'which', 'what', 'with', 'from', 'into', 'over', 'under', 'after', 'before', 'during', 'between', 'through', 'about', 'above', 'below',
  'she', 'her', 'hers', 'he', 'him', 'his', 'you', 'your', 'yours', 'we', 'our', 'ours', 'who', 'whom', 'whose', 'one', 'ones', 'all', 'some', 'many', 'most', 'any', 'each', 'both', 'few', 'other', 'another', 'such',
  'chapter', 'prologue', 'epilogue', 'preface', 'afterword', 'section', 'part', 'book', 'novel', 'story', 'sample', 'reference',
  'style', 'profile', 'guide', 'writing', 'pacing', 'structure', 'sentence', 'sentences', 'scene', 'scenes', 'dialogue', 'emotion', 'voice', 'tone', 'rhythm', 'action', 'detail', 'details', 'imagery', 'tension', 'conflict', 'hook', 'beats', 'beat', 'narrative', 'prose', 'character', 'characters', 'protagonist', 'world', 'setting', 'mood', 'humor', 'romance',
  'short', 'long', 'tight', 'sparse', 'vivid', 'crisp', 'dry', 'sharp', 'direct', 'restraint', 'restrained', 'avoid', 'keep', 'use', 'prefer', 'focus', 'open', 'close', 'shift', 'build', 'drop', 'first', 'second', 'third', 'person', 'point', 'view',
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december',
])

const CJK_CHAR = /[\u3400-\u9FFF\uF900-\uFAFF]/u
const CJK_HAN_CHAR = /[\u4E00-\u9FFF]/u
const NON_NAME_ZH_CHARS = /[一不了的地得在是有和与或但而这那个些里中上下前后时候方面式法度感性点线处声色光影气力心意情理事物人家国天地大小多少高低长短快慢轻重冷热明暗新旧好坏真假对错文字句段章节篇书风格调味道可会能要将把被让给向往从对以于之其所都也又还就才再很更最挺非常比较如何怎么什么谁哪几每各某本该此]/u

const COMMON_SURNAMES_SINGLE = '赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦尤许何吕施张孔曹严华金魏陶姜戚谢邹喻柏水窦章云苏潘葛奚范彭郎鲁韦昌马苗凤花方俞任袁柳鲍史唐费廉岑薛雷贺倪汤滕殷罗毕郝邬安常乐于时傅皮卞齐康伍余元卜顾孟平黄和穆萧尹姚邵湛汪祁毛禹狄米贝明臧计伏成戴谈宋茅庞熊纪舒屈项祝董梁杜阮蓝闵席季麻强贾路娄江童颜郭梅盛林刁钟徐邱骆高夏蔡田樊胡凌霍虞万支柯管卢莫经房裘缪干解应宗丁宣邓郁单杭洪包诸左石崔吉龚程嵇邢滑裴陆荣翁荀羊惠甄曲家封芮储靳汲松井段富巫乌焦巴弓牧山谷车侯全班仰秋仲伊宫宁仇栾甘厉戎祖武符刘景詹束龙叶幸司韶黎薄印宿白怀蒲邰从鄂索咸籍赖卓蔺屠蒙池乔阴胥苍双闻莘党翟谭贡劳姬申扶堵冉宰雍桑桂濮牛寿通边扈燕冀浦尚农温别庄晏柴瞿阎充慕连茹习宦艾鱼容向古易慎戈廖庾居衡步都耿满弘匡国文寇广禄东欧沃利蔚越夔隆师巩聂晁勾敖融冷辛阚那简饶空曾沙养鞠须丰巢关蒯相查后荆红游竺权盖益桓公'
const SINGLE_SURNAME_SET = new Set(Array.from(COMMON_SURNAMES_SINGLE))
const COMPOUND_SURNAME_SET = new Set([
  '司马', '欧阳', '上官', '诸葛', '东方', '独孤', '慕容', '南宫', '西门',
  '轩辕', '令狐', '皇甫', '尉迟', '公孙', '长孙', '司徒', '宇文', '夏侯',
])

const ZH_PERSON_PRECEDE_RE = /[的与和向对跟被让给将把看望听问说叫喊骂打杀救帮找追等见送拿]/u
const ZH_PERSON_ACTION_FOLLOW_RE = /^(?:说|道|笑|问|叹|盯|望|皱眉|抬头|低头|伸手|开口|起身|站起|坐下|推开|握紧|拔出|冷笑|沉声|轻声|摇头|点头|淡淡|微微|停下|顿了顿|没有说话|笑了笑|看了看|想了想|走了|转身|回头)/u

const ZH_PROPER_SUFFIX_LIST = '剑法|刀法|心法|功法|神功|剑诀|刀诀|掌法|印诀|大阵|帝国|王朝|宗|派|阁|殿|宫|谷|盟|教|帮|府|院|庄|城|镇|村|州|郡|山|峰|岛|湖|海|河|楼|司|局|署'
const ZH_PROPER_SUFFIX_RE = new RegExp(`(?:${ZH_PROPER_SUFFIX_LIST})`, 'gu')
const ZH_BOUNDARY_CHAR_RE = /[一二三四五六七八九十百千万零两不了的地得在是有和与或但而却仍还就才再又也都并很更最这那个些里中上下前后内外旁边处间可会能要将把被让给向往从对以于之其所看望听问说叫喊打杀救帮找追等见送拿推拉走来去入出到像似如为无没着过]/u

const ZH_QUOTED_TITLE_RE = /[《「『]([\u4E00-\u9FFFA-Za-z0-9·]{2,12})[》」』]/gu

const EN_PROPER_NOUN_RE = /\b([A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,}){0,2})\b/g

function stripExtensionAndBrackets(raw: string): string {
  return raw
    .trim()
    .replace(/\.(?:txt|md|markdown|epub|docx|text)$/iu, '')
    .replace(/^[《「『【[(\s]+|[》」』】\])\s]+$/gu, '')
    .trim()
}

function stripChapterPrefix(raw: string): string {
  return raw
    .trim()
    .replace(/^#{1,6}\s+/u, '')
    .replace(/^第[一二三四五六七八九十百千万零〇两\d]+[章节回卷集篇部][\s:：·\-—_]*/u, '')
    .replace(/^chapter\s+\d+[\s:：·\-—_]*/iu, '')
    .replace(/^\d+[\s.\-—:：]+/u, '')
    .trim()
}

function isMeaningfulTerm(term: string): boolean {
  const trimmed = term.trim()
  if (!trimmed) return false
  if (CJK_CHAR.test(trimmed)) {
    return trimmed.length >= 2 && trimmed.length <= 16
  }
  return trimmed.length >= 3 && trimmed.length <= 40
}

function isExplicitCharacterTerm(term: string): boolean {
  const trimmed = term.trim()
  if (!trimmed) return false
  if (CJK_CHAR.test(trimmed)) {
    return trimmed.length >= 2 && trimmed.length <= 16
  }
  return trimmed.length >= 2 && trimmed.length <= 40
}

function isCraftStopword(term: string): boolean {
  if (CRAFT_STOPWORDS_ZH.has(term)) return true
  const lower = term.toLowerCase()
  if (CRAFT_STOPWORDS_EN.has(lower)) return true
  if (lower.includes(' ')) {
    const words = lower.split(/\s+/u)
    if (words.every(word => CRAFT_STOPWORDS_EN.has(word))) return true
  }
  return false
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function appearsInStyleText(styleText: string, styleLower: string, term: string): boolean {
  if (CJK_CHAR.test(term)) {
    return styleText.includes(term)
  }
  const escaped = escapeRegExp(term.toLowerCase())
  return new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, 'u').test(styleLower)
}

function extractSampleProperNouns(sampleTexts: readonly string[]): string[] {
  const candidates = new Set<string>()
  const joined = sampleTexts.join('\n\n')
  if (!joined.trim()) return []

  for (const match of joined.matchAll(ZH_QUOTED_TITLE_RE)) {
    const term = match[1]?.trim()
    if (term && isMeaningfulTerm(term) && !isCraftStopword(term) && !GENERIC_CHAPTER_TITLES.has(term.toLowerCase())) {
      candidates.add(term)
    }
  }

  for (const match of joined.matchAll(ZH_PROPER_SUFFIX_RE)) {
    const suffix = match[0]
    const suffixStart = match.index ?? 0
    if (!suffix || suffixStart === 0) continue
    let prefixStart = suffixStart
    const maxPrefixLen = 3
    while (prefixStart > 0 && suffixStart - prefixStart < maxPrefixLen) {
      const ch = joined[prefixStart - 1]!
      if (!CJK_CHAR.test(ch) || ZH_BOUNDARY_CHAR_RE.test(ch)) break
      prefixStart -= 1
    }
    const minPrefixLen = suffix.length >= 2 ? 1 : 2
    const prefixLen = suffixStart - prefixStart
    if (prefixLen < minPrefixLen) continue
    for (let start = prefixStart; start <= suffixStart - minPrefixLen; start += 1) {
      const term = joined.slice(start, suffixStart + suffix.length)
      if (term.length < 3 || term.length > 6) continue
      if (isCraftStopword(term)) continue
      if (NON_NAME_ZH_CHARS.test(term[0] ?? '')) continue
      candidates.add(term)
    }
  }

  const zhNameCounts = new Map<string, number>()
  const zhNameWithAction = new Set<string>()
  const recordZhName = (term: string, withAction: boolean) => {
    if (term.length < 2 || term.length > 4 || isCraftStopword(term)) return
    zhNameCounts.set(term, (zhNameCounts.get(term) ?? 0) + 1)
    if (withAction) zhNameWithAction.add(term)
  }

  for (let index = 0; index < joined.length - 1; index += 1) {
    const prevChar = index > 0 ? joined[index - 1] ?? '' : ''
    if (CJK_CHAR.test(prevChar) && !ZH_PERSON_PRECEDE_RE.test(prevChar)) continue
    let surnameLen = 0
    if (index + 2 < joined.length && COMPOUND_SURNAME_SET.has(joined.slice(index, index + 2))) {
      surnameLen = 2
    } else if (SINGLE_SURNAME_SET.has(joined[index]!)) {
      surnameLen = 1
    } else {
      continue
    }
    const givenStart = index + surnameLen
    const firstGiven = joined[givenStart] ?? ''
    if (!CJK_HAN_CHAR.test(firstGiven) || NON_NAME_ZH_CHARS.test(firstGiven)) continue

    const secondChar = joined[givenStart + 1] ?? ''
    const afterShort = joined.slice(givenStart + 1, givenStart + 5)
    const shortFollowedByAction = ZH_PERSON_ACTION_FOLLOW_RE.test(afterShort)
    const shortFollowedByBoundary = !secondChar
      || !CJK_HAN_CHAR.test(secondChar)
      || NON_NAME_ZH_CHARS.test(secondChar)
      || ZH_BOUNDARY_CHAR_RE.test(secondChar)

    if (shortFollowedByAction || shortFollowedByBoundary) {
      recordZhName(joined.slice(index, givenStart + 1), shortFollowedByAction)
    }

    if (CJK_HAN_CHAR.test(secondChar) && !NON_NAME_ZH_CHARS.test(secondChar)) {
      const afterLong = joined.slice(givenStart + 2, givenStart + 6)
      const longFollowedByAction = ZH_PERSON_ACTION_FOLLOW_RE.test(afterLong)
      if (!shortFollowedByAction || longFollowedByAction) {
        recordZhName(joined.slice(index, givenStart + 2), longFollowedByAction)
      }
    }
  }
  for (const [name, count] of zhNameCounts) {
    if (name.length === 2) {
      if (count >= 2 && zhNameWithAction.has(name)) {
        candidates.add(name)
      }
    } else if (count >= 2 || zhNameWithAction.has(name)) {
      candidates.add(name)
    }
  }

  const enCounts = new Map<string, number>()
  const enMidSentence = new Set<string>()
  for (const match of joined.matchAll(EN_PROPER_NOUN_RE)) {
    const term = match[1]?.trim()
    if (!term || isCraftStopword(term)) continue
    const words = term.split(/\s+/u)
    if (words.some(word => CRAFT_STOPWORDS_EN.has(word.toLowerCase()))) continue
    const index = match.index ?? 0
    const before = joined.slice(Math.max(0, index - 6), index)
    const startsSentence = index === 0 || /(?:^|[\n.!?。！？:—–-]\s*['"“”‘’]?)$/u.test(before)
    enCounts.set(term, (enCounts.get(term) ?? 0) + 1)
    if (!startsSentence || words.length >= 2) {
      enMidSentence.add(term)
    }
  }
  for (const [term, count] of enCounts) {
    if (enMidSentence.has(term) || count >= 2) {
      candidates.add(term)
    }
  }

  return [...candidates]
}

export function checkStyleProperNounLeaks(
  styleText: string,
  source: StyleLeakCheckSource,
): StyleLeakReport {
  const trimmed = styleText.trim()
  if (!trimmed) return { findings: [] }
  const styleLower = trimmed.toLowerCase()
  const findings: StyleLeakFinding[] = []
  const seen = new Set<string>()

  const record = (rawTerm: string, reason: StyleLeakReason) => {
    const term = rawTerm.trim()
    if (reason === 'character-name') {
      if (!isExplicitCharacterTerm(term)) return
    } else if (!isMeaningfulTerm(term) || isCraftStopword(term)) {
      return
    }
    const key = term.toLowerCase()
    if (seen.has(key)) return
    if (!appearsInStyleText(trimmed, styleLower, term)) return
    seen.add(key)
    findings.push({ term, reason })
  }

  const rawTitles = [
    ...(source.sourceTitle ? [source.sourceTitle] : []),
    ...(source.sourceFileNames ?? []),
  ]
  for (const raw of rawTitles) {
    const cleaned = stripExtensionAndBrackets(raw)
    if (!cleaned || GENERIC_SOURCE_TITLES.has(cleaned.toLowerCase())) continue
    record(cleaned, 'source-title')
  }

  for (const name of source.characterNames ?? []) {
    const cleaned = name.trim()
    if (!cleaned || GENERIC_SOURCE_TITLES.has(cleaned.toLowerCase())) continue
    record(cleaned, 'character-name')
  }

  for (const rawTitle of source.chapterTitles ?? []) {
    const stripped = stripChapterPrefix(rawTitle)
    if (!stripped || GENERIC_CHAPTER_TITLES.has(stripped.toLowerCase())) continue
    record(stripped, 'chapter-title')
  }

  if (source.sampleTexts && source.sampleTexts.length > 0) {
    for (const candidate of extractSampleProperNouns(source.sampleTexts)) {
      record(candidate, 'sample-proper-noun')
    }
  }

  return { findings: findings.slice(0, MAX_LEAK_FINDINGS) }
}
