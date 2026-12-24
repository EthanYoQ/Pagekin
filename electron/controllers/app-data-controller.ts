import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import { parsePromptKey } from '../../src/shared/prompt-key'
import { showOpenDialogInLastDirectory } from '../utils/remembered-dialog'
import type {
  AppPromptLoadReceipt,
  AppPromptTemplate,
  InstallWritingSkillOptions,
  ProjectSessionContext,
  SaveCustomWritingSkillRequest,
  UninstallProjectWritingSkillRequest,
} from '../../src/shared/ipc-channels'
import { IPC_HANDLER_FAILED, registeredErrorCode } from '../../src/i18n/app-errors'
import { failureCode, type WireFailure } from '../../src/shared/failure'
import type { WritingLanguage } from '../../src/shared/writing-language'
import type { LocalWritingSkillSourceKind } from '../../src/shared/writing-skills'
import { mainText } from '../i18n'
import { VELA_HOME, writeJsonFile } from '../utils/config-utils'
import { assertGlobalDataReady } from '../services/app-data-locator'
import { backupLegacyPrompt } from '../services/prompt-file-normalization'
import { isValidPromptTemplate } from '../../src/shared/prompt-template-validity'
import { handle } from '../ipc/handle'
import {
  createWritingSkillStoreService,
  isContainedPath,
  SkillRejected,
} from '../services/writing-skill-store-service'

type SkillEvent = { sender: { id: number; isDestroyed: () => boolean } }

function text(zhCNText: string, enUSText: string, jaJPText: string): string {
  return mainText(app.getLocale(), zhCNText, enUSText, jaJPText)
}

function appDataFailure(error: unknown): WireFailure {
  if (error instanceof SkillRejected) return { code: 'WRITING_SKILL_REJECTED', note: error.note }
  const code = failureCode(registeredErrorCode(error))
  if (!code) console.error('[app-data] 提示词或写作 Skill 操作失败:', error)
  return { code: code ?? IPC_HANDLER_FAILED }
}

function promptKeyPath(key: string, writingLanguage: WritingLanguage): string {
  if (!parsePromptKey(key)) {
    throw new Error(text('提示词标识无效', 'The prompt identifier is invalid', 'プロンプトの識別子が無効です。'))
  }
  const promptsDirectory = path.join(VELA_HOME, 'prompts')
  const candidatePath = path.resolve(promptsDirectory, `${key}.${writingLanguage}.json`)
  if (!isContainedPath(promptsDirectory, candidatePath)) {
    throw new Error(text('提示词目标超出应用目录', 'The prompt target is outside the app directory', 'プロンプトの保存先がアプリのフォルダー外にあります。'))
  }
  return candidatePath
}

function validSender(event: SkillEvent): boolean {
  return Boolean(event?.sender && Number.isSafeInteger(event.sender.id) && event.sender.id > 0
    && typeof event.sender.isDestroyed === 'function' && !event.sender.isDestroyed())
}

function promptDiagnosticCode(error: unknown): string {
  const message = error instanceof Error ? error.message : ''
  if (message === 'PROMPT_TEMPLATE_INVALID' || message === 'PROMPT_FILENAME_MISMATCH') return message
  console.error('[prompts] 读不出全局提示词文件:', error)
  return 'PROMPT_FILE_UNREADABLE'
}

function promptFilename(template: AppPromptTemplate): string {
  return `${template.key}.${template.writingLanguage}`
}

function promptKeyFromFilename(filename: string): string {
  return path.basename(filename, '.json').replace(/\.(?:zh-CN|en-US)$/u, '')
}

function promptLanguageFromFilename(filename: string): WritingLanguage | undefined {
  const match = filename.match(/\.(zh-CN|en-US)\.json$/u)
  return match?.[1] as WritingLanguage | undefined
}

export function registerAppDataController(): void {
  assertGlobalDataReady()
  const skillStore = createWritingSkillStoreService()

  handle('prompt:load-global', async (): Promise<AppPromptLoadReceipt> => {
    const promptsDirectory = path.join(VELA_HOME, 'prompts')
    if (!fs.existsSync(promptsDirectory)) return { templates: [], diagnostics: [] }

    const prompts: AppPromptTemplate[] = []
    const diagnostics: AppPromptLoadReceipt['diagnostics'] = []
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(promptsDirectory, { withFileTypes: true })
    } catch (error) {
      console.error('[prompts] 读不出全局提示词目录:', error)
      return { templates: [], diagnostics: [{ path: 'prompts', error: 'PROMPT_FILE_UNREADABLE' }] }
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      try {
        const candidatePath = path.join(promptsDirectory, entry.name)
        const canonicalPath = fs.realpathSync.native(candidatePath)
        if (!isContainedPath(fs.realpathSync.native(promptsDirectory), canonicalPath)) continue
        const parsed = JSON.parse(fs.readFileSync(canonicalPath, 'utf8')) as unknown
        if (!isValidPromptTemplate(parsed)) throw new Error('PROMPT_TEMPLATE_INVALID')
        const filenameKey = path.basename(entry.name, '.json')
        if (promptFilename(parsed) !== filenameKey) throw new Error('PROMPT_FILENAME_MISMATCH')
        prompts.push(parsed)
      } catch (error) {
        diagnostics.push({
          key: promptKeyFromFilename(entry.name),
          ...(promptLanguageFromFilename(entry.name)
            ? { writingLanguage: promptLanguageFromFilename(entry.name) }
            : {}),
          path: entry.name,
          error: promptDiagnosticCode(error),
        })
      }
    }
    return {
      templates: prompts,
      diagnostics: diagnostics.filter(item => item.writingLanguage || !prompts.some(
        prompt => prompt.key === item.key && prompt.writingLanguage === 'zh-CN',
      )),
    }
  })

  handle('prompt:save-global', async (_event, template: AppPromptTemplate) => {
    try {
      if (!isValidPromptTemplate(template)) {
        throw new Error(text('提示词内容无效', 'The prompt content is invalid', 'プロンプトの内容が無効です。'))
      }
      const filePath = promptKeyPath(template.key, template.writingLanguage)
      writeJsonFile(filePath, template)
      if (template.writingLanguage === 'zh-CN') {
        const legacyName = `${template.key}.json`
        try {
          backupLegacyPrompt(path.dirname(filePath), legacyName)
        } catch (error) {
          console.error('[prompts] 规整提示词失败:', path.join(path.dirname(filePath), legacyName), error)
        }
      }
      return { success: true }
    } catch (error) {
      return { success: false, failure: appDataFailure(error) }
    }
  })

  handle('prompt:delete-global', async (_event, key: string, writingLanguage: WritingLanguage) => {
    try {
      const filePath = promptKeyPath(key, writingLanguage)
      if (writingLanguage === 'zh-CN') backupLegacyPrompt(path.dirname(filePath), `${key}.json`)
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
      return { success: true }
    } catch (error) {
      return { success: false, failure: appDataFailure(error) }
    }
  })

  handle('skills:list-user', async () => {
    return skillStore.listUserWritingSkills()
  })

  handle('skills:list-project', async (_event, projectPath: string, projectSession?: ProjectSessionContext) => {
    return skillStore.listProjectWritingSkills(projectPath, projectSession)
  })

  handle('skills:inspect-github', async (_event, sourceUrl: string) => {
    try {
      const inspection = await skillStore.inspectGitHubWritingSkill(sourceUrl)
      return { success: true, inspection }
    } catch (error) {
      return { success: false, failure: appDataFailure(error) }
    }
  })

  handle('skills:install-github', async (_event, sourceUrl: string, options?: InstallWritingSkillOptions) => {
    try {
      const skill = await skillStore.installGitHubWritingSkill(sourceUrl, options)
      return { success: true, skill }
    } catch (error) {
      return { success: false, failure: appDataFailure(error) }
    }
  })

  handle('skills:pick-local', async (event: SkillEvent, kind: LocalWritingSkillSourceKind) => {
    try {
      if (!validSender(event)) throw new Error(text('请求来源无效', 'The request sender is invalid', 'リクエストの送信元が無効です。'))
      if (kind !== 'file' && kind !== 'folder') throw new Error(text('导入方式无效', 'The import kind is invalid', '取り込み方法が無効です。'))
      const selection = await showOpenDialogInLastDirectory('writing-skill', kind === 'folder'
        ? { title: text('选择 Skill 文件夹', 'Choose a skill folder', 'Skillフォルダーを選択'), properties: ['openDirectory'] }
        : {
            title: text('选择写作 Skill 文件或压缩包', 'Choose a writing skill file or zip', '執筆SkillファイルまたはZIPを選択'),
            properties: ['openFile'],
            filters: [{
              name: text('写作 Skill 文件', 'Writing Skill files', '執筆Skillファイル'),
              extensions: ['md', 'markdown', 'txt', 'zip'],
            }],
          })
      if (selection.canceled || selection.filePaths.length === 0) return { success: true, cancelled: true }
      skillStore.clearLocalCandidate(event.sender.id)
      if (selection.filePaths.length !== 1) throw new Error(text('请只选择一项', 'Choose exactly one item', '1件だけ選んでください。'))
      const inspection = skillStore.inspectPickedLocalWritingSkill(event.sender.id, { kind, path: selection.filePaths[0] })
      return { success: true, cancelled: false, inspection }
    } catch (error) {
      return { success: false, failure: appDataFailure(error) }
    }
  })

  handle('skills:inspect-dropped-path', async (event: SkillEvent, targetPath: string) => {
    try {
      if (!validSender(event)) throw new Error(text('请求来源无效', 'The request sender is invalid', 'リクエストの送信元が無効です。'))
      const inspection = skillStore.inspectDroppedWritingSkillPath(event.sender.id, targetPath)
      return { success: true, inspection }
    } catch (error) {
      return { success: false, failure: appDataFailure(error) }
    }
  })

  handle('skills:install-local', async (event: SkillEvent, candidateId: string, options?: InstallWritingSkillOptions) => {
    try {
      if (!validSender(event)) throw new Error(text('请求来源无效', 'The request sender is invalid', 'リクエストの送信元が無効です。'))
      const skill = skillStore.installLocalWritingSkill(event.sender.id, candidateId, options)
      return { success: true, skill }
    } catch (error) {
      return { success: false, failure: appDataFailure(error) }
    }
  })

  handle('skills:save-custom', async (_event, request: SaveCustomWritingSkillRequest) => {
    try {
      const skill = skillStore.saveCustomWritingSkill(request)
      return { success: true, skill }
    } catch (error) {
      return { success: false, failure: appDataFailure(error) }
    }
  })

  handle('skills:uninstall-user', async (_event, name: string) => {
    try {
      skillStore.uninstallUserWritingSkill(name)
      return { success: true }
    } catch (error) {
      return { success: false, failure: appDataFailure(error) }
    }
  })

  handle('skills:uninstall-project', async (_event, request: UninstallProjectWritingSkillRequest) => {
    try {
      skillStore.uninstallProjectWritingSkill(request)
      return { success: true }
    } catch (error) {
      return { success: false, failure: appDataFailure(error) }
    }
  })
}
