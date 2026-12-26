import type { UsageReport, UsageReportFields, UsageReportKind } from '../../shared/usage-report'

type Label = readonly [zh: string, en: string, ja: string]
type FieldName = { [Kind in UsageReportKind]: keyof UsageReportFields<Kind> }[UsageReportKind]

export const PROGRAM_TITLE: Label = ['参与软件改进计划', 'Join the Software Improvement Program', 'ソフトウェア改善プログラムに参加']

export const REPORT_TITLES: Record<UsageReportKind, Label> = {
  weekly: ['每周一份', 'Weekly report', '週に1回'],
  newcomer_step: ['新用户进度', 'New user progress', '新規ユーザーの進み具合'],
  first_connection_failure: ['第一次连接测试失败', 'First failed connection test', '最初の接続テストの失敗'],
}

export const ENVELOPE_LABELS: Record<Exclude<keyof UsageReport, 'fields'>, Label> = {
  formatVersion: ['格式版本', 'Format version', '形式のバージョン'],
  kind: ['报告种类', 'Report kind', 'レポートの種類'],
  id: ['去重用的一次性随机号', 'One-time random number for removing duplicates', '重複を除くための使い捨ての乱数'],
}

export const FIELD_LABELS: Record<FieldName, Label> = {
  week: ['哪一周', 'Which week', '対象の週'],
  appVersion: ['书童版本', 'Pagekin version', '書童のバージョン'],
  platform: ['系统', 'System', 'OS'],
  statsAge: ['参与多久了', 'How long you have taken part', '参加してからの期間'],
  daysOpened: ['这一周打开了几天', 'Days opened this week', 'この週に開いた日数'],
  longestWorkChapters: ['定稿最多的作品有几章', 'Finalized chapters in your longest book', '定稿が最も多い作品の章数'],
  modelEndpoint: ['模型地址在云端还是本地', 'Cloud or local model address', 'モデルの接続先（クラウドかローカルか）'],
  usedSingleChapter: ['用过单章写作', 'Used single-chapter writing', '1章ずつの執筆を使った'],
  usedBatchWriting: ['用过批量创作', 'Used batch writing', '一括執筆を使った'],
  usedSelectionAi: ['用过选区 AI', 'Used AI on a selection', '選択範囲へのAIを使った'],
  usedAnnotationRewrite: ['用过批注改写', 'Used annotation rewriting', '注釈による書き直しを使った'],
  usedReview: ['用过审稿', 'Used review', 'レビューを使った'],
  usedRevision: ['用过修稿', 'Used revision', '改稿を使った'],
  usedKnowledgeSearch: ['搜索过知识库', 'Searched the knowledge base', 'ナレッジベースを検索した'],
  usedKnowledgeImport: ['导入过资料到知识库', 'Imported material into the knowledge base', 'ナレッジベースに資料を取り込んだ'],
  usedPlotTree: ['用过情节树', 'Used the plot tree', 'プロットツリーを使った'],
  usedExport: ['导出过作品', 'Exported a book', '作品を書き出した'],
  usedReopenFinalized: ['重新打开过定稿', 'Reopened a finalized chapter', '定稿を開き直した'],
  usedCloudBackup: ['用过云备份', 'Used cloud backup', 'クラウドバックアップを使った'],
  hasArchitecture: ['打开的作品里有架构', 'An opened book has an architecture', '開いた作品に構成がある'],
  hasBlueprint: ['打开的作品里有蓝图', 'An opened book has blueprints', '開いた作品に章の設計図がある'],
  hasImitation: ['打开的作品里有拆书仿写', 'An opened book uses imitation', '開いた作品で分析と模倣を使っている'],
  hasImportedManuscript: ['打开的作品里有导入的原稿', 'An opened book has an imported manuscript', '開いた作品に取り込んだ原稿がある'],
  hasStageModels: ['设置了分工模型', 'Uses models per stage', '工程ごとのモデルを設定している'],
  hasCustomPrompts: ['设置了自定义提示词', 'Uses custom prompts', 'プロンプトを変更している'],
  hasWritingSkills: ['设置了写作 Skills', 'Uses writing Skills', '執筆スキルを設定している'],
  primary_work_mode: ['主要创作模式', 'Primary writing mode', '主な執筆モード'],
  weekly_finalized_chapters: ['本周定稿章数区间', 'Chapters finalized this week', '今週の定稿章数の範囲'],
  longest_work_chars_bucket: ['最长作品字数区间', 'Word count range of your longest book', '最も長い作品の文字数の範囲'],
  writing_skill_tier: ['写作 Skills 层级', 'Writing Skills tier', '執筆スキルの利用段階'],
  used_continuity_check: ['用过连续性检查', 'Used continuity check', '連続性チェックを使った'],
  used_foreshadowing: ['用过伏笔线索', 'Used foreshadowing threads', '伏線スレッドを使った'],
  used_blueprint_inference: ['用过蓝图反推', 'Used blueprint inference', '設計図の逆推定を使った'],
  used_postprocess_regen: ['用过定稿后处理重生成', 'Used post-finalization regeneration', '定稿後の再生成を使った'],
  weekly_furthest_stage: ['本周走到的最远阶段', 'Furthest stage reached this week', '今週到達した最先の工程'],
  revision_outcome: ['审修稿采纳倾向', 'Revision adoption tendency', '改稿の採用傾向'],
  inline_ai_outcome: ['行内 AI 采纳倾向', 'Inline AI adoption tendency', 'インラインAIの採用傾向'],
  dominant_inline_action: ['最常用的行内 AI 动作', 'Most used inline AI action', '最もよく使ったインラインAI操作'],
  dominant_generation_failure: ['最常见的生成失败类别', 'Most common generation failure kind', '最も多い生成失敗の種類'],
  import_outcome: ['拆书或原稿导入结果', 'Import outcome', '取り込みの結果'],
  step: ['走到哪一步', 'Step reached', '到達した段階'],
  failure: ['失败的类别', 'Kind of failure', '失敗の種類'],
}

export const NEWCOMER_STEP_LABELS: Record<UsageReportFields<'newcomer_step'>['step'], Label> = {
  stats_enabled: ['参与', 'Joined', '参加した'],
  model_configured: ['存好第一个生成模型', 'Saved the first generation model', '最初の生成モデルを保存した'],
  model_connected: ['第一次测通生成模型', 'First successful generation model test', '生成モデルの接続テストに初めて成功した'],
  first_project_original: ['首部作品采用原创模式', 'Started the first book as original', '最初の作品をオリジナルで始めた'],
  first_project_imitation: ['首部作品采用拆书仿写模式', 'Started the first book with reference analysis', '最初の作品を参考作品の分析で始めた'],
  first_project_manuscript: ['首部作品采用导入原稿续写模式', 'Started the first book by importing a manuscript', '最初の作品を原稿の取り込みで始めた'],
  architecture_generated: ['第一次生成架构', 'Generated the first architecture', '初めて構成を生成した'],
  blueprint_generated: ['第一次生成蓝图', 'Generated the first blueprints', '初めて章の設計図を生成した'],
  first_draft: ['写出第一章草稿', 'Wrote the first chapter draft', '最初の章の下書きを書いた'],
  first_finalized: ['第一次定稿', 'Finalized the first chapter', '最初の定稿をした'],
}

export const CONNECTION_FAILURE_LABELS: Record<UsageReportFields<'first_connection_failure'>['failure'], Label> = {
  credential: ['密钥问题', 'API key problem', 'APIキーの問題'],
  timeout: ['超时', 'Timeout', 'タイムアウト'],
  unreachable: ['连不上', 'Unreachable', '接続できない'],
  proxy: ['代理问题', 'Proxy problem', 'プロキシの問題'],
  no_balance: ['余额不足', 'Not enough balance', '残高不足'],
  model_not_found: ['没有这个模型', 'Model not found', 'モデルが見つからない'],
  address_not_found: ['模型地址不对', 'Wrong model address', 'モデルのアドレスが違う'],
  web_page: ['地址填成了网页', 'Address opens a web page', 'アドレスがWebページになっている'],
  rate_limited: ['请求太频繁或限额', 'Rate limit or quota reached', 'リクエスト過多または利用枠の上限'],
  not_enabled: ['模型未开通或订阅到期', 'Model not enabled or subscription ended', 'モデルが未許可または契約終了'],
  server_error: ['服务商暂时不可用', 'Provider temporarily unavailable', '提供元が一時的に利用できない'],
  provider: ['模型服务商出错', 'Model provider error', 'モデルの提供元のエラー'],
  other: ['其他', 'Other', 'その他'],
}
