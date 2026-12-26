import { getBuiltinWritingSkills, readBuiltinWritingSkill } from '../../shared/builtin-writing-skills'
import { ipc } from '../ipc-client'
import { ignoreFailure } from '../../shared/ignore-failure'
import { useProjectStore } from '../../stores/project-store'
import type { InstalledWritingSkillEntry, ProjectSessionContext } from '../../shared/ipc-channels'
import {
  projectSessionContextFromProject,
  sameProjectSessionContext,
} from '../../shared/project-session-context'
import type { WritingLanguage } from '../../shared/writing-language'
import {
  inspectInstalledWritingSkill,
  inspectWritingSkillMarkdown,
  isValidWritingSkillDirectoryName,
  type InstalledWritingSkillBundle,
  type WritingSkillBundledFile,
  type WritingSkillInspection,
  type WritingSkillSource,
} from '../../shared/writing-skills'

export type SkillSource = WritingSkillSource

export interface SkillMetadata {
  name: string
  displayName?: string
  description: string
  whenToUse?: string
  version?: string
  allowedTools?: string[]
  argumentHint?: string
  userInvocable?: boolean
}

export interface LoadedSkill {
  metadata: SkillMetadata
  directoryName: string
  content: string
  readonly rawMarkdown: string
  readonly contentSha256?: string
  readonly managedBundleSha256?: string
  readonly bundleStatus?: InstalledWritingSkillBundle['status']
  readonly bundledFiles: readonly WritingSkillBundledFile[]
  source: SkillSource
  baseDir: string
  filePath: string
  projectSession?: ProjectSessionContext
  skillId: string
  writingSkill: WritingSkillInspection
  localizedContent?: Partial<Record<WritingLanguage, string>>
}

const EMPTY_BUNDLED_FILES: readonly WritingSkillBundledFile[] = Object.freeze([])

function currentProjectSession(): ProjectSessionContext | null {
  return projectSessionContextFromProject(useProjectStore.getState().currentProject)
}

function sameNullableProjectSession(
  left: ProjectSessionContext | null,
  right: ProjectSessionContext | null,
): boolean {
  if (left === null && right === null) return true
  return sameProjectSessionContext(left, right)
}

function bundleFromEntry(entry: InstalledWritingSkillEntry): InstalledWritingSkillBundle {
  if (entry.bundle) return entry.bundle
  if (entry.bundledFiles) return { status: 'intact', files: entry.bundledFiles }
  return { status: 'none' }
}

class SkillRegistryImpl {
  private skills: Map<string, LoadedSkill> = new Map()
  private loadTail: Promise<void> = Promise.resolve()

  register(skill: LoadedSkill): void {
    this.skills.set(skill.skillId, skill)
  }

  getById(skillId: string): LoadedSkill | undefined {
    return this.skills.get(skillId)
  }

  listAll(): LoadedSkill[] {
    return Array.from(this.skills.values())
  }

  listBySource(source: SkillSource): LoadedSkill[] {
    return this.listAll().filter(s => s.source === source)
  }

  get size(): number {
    return this.skills.size
  }

  clear(): void {
    this.skills.clear()
  }

  private async loadUserSkills(target: Map<string, LoadedSkill>): Promise<number> {
    let count = 0
    await ignoreFailure('user skills unavailable', async () => {
      const entries = await ipc.invoke('skills:list-user')
      for (const entry of entries) {
        const skill = parseSkillMd(
          entry.content,
          entry.name,
          'user',
          entry.baseDir,
          entry.filePath,
          undefined,
          bundleFromEntry(entry),
          entry.contentSha256,
          entry.managedBundleSha256,
        )
        target.set(skill.skillId, skill)
        count++
      }
    })
    return count
  }

  private async loadProjectSkills(
    projectPath: string,
    projectSession: ProjectSessionContext,
    target: Map<string, LoadedSkill>,
  ): Promise<number> {
    const entries = await ipc.listProjectWritingSkills(projectPath, projectSession)
    if (!sameProjectSessionContext(projectSession, currentProjectSession())) {
      return 0
    }
    let count = 0
    for (const entry of entries) {
      if (!sameProjectSessionContext(projectSession, currentProjectSession())) {
        return count
      }
      const skill = parseSkillMd(
        entry.content,
        entry.name,
        'project',
        entry.baseDir,
        entry.filePath,
        projectSession,
        bundleFromEntry(entry),
        entry.contentSha256,
        entry.managedBundleSha256,
      )
      target.set(skill.skillId, skill)
      count++
    }
    return count
  }

  loadAll(): Promise<void> {
    const load = this.loadTail.then(() => this.loadAllAtomic())
    this.loadTail = load.catch(() => undefined)
    return load
  }

  private async loadAllAtomic(): Promise<void> {
    const expectedContext = currentProjectSession()
    const staged = new Map<string, LoadedSkill>()

    registerBuiltinSkills({ register: skill => staged.set(skill.skillId, skill) })

    const userCount = await this.loadUserSkills(staged)
    if (userCount > 0) {
      console.log(`[Skills] 加载了 ${userCount} 个用户 Skill`)
    }

    if (
      ipc.isElectron
      && expectedContext
      && sameProjectSessionContext(expectedContext, currentProjectSession())
    ) {
      const projectCount = await this.loadProjectSkills(
        expectedContext.projectPath,
        expectedContext,
        staged,
      ).catch((error: unknown) => {
        if (sameProjectSessionContext(expectedContext, currentProjectSession())) {
          this.skills = staged
        }
        throw error
      })
      if (projectCount > 0) {
        console.log(`[Skills] 加载了 ${projectCount} 个项目 Skill`)
      }
    }

    if (!sameNullableProjectSession(currentProjectSession(), expectedContext)) {
      if (this.skills.size === 0) {
        const nonProject = new Map<string, LoadedSkill>()
        for (const [id, skill] of staged) {
          if (skill.source !== 'project') nonProject.set(id, skill)
        }
        this.skills = nonProject
      }
      return
    }

    this.skills = staged

    console.log(`[Skills] 共加载 ${this.size} 个 Skill`)
  }
}

export const skillRegistry = new SkillRegistryImpl()

export function parseSkillMd(
  raw: string,
  directoryName: string,
  source: SkillSource,
  baseDir: string,
  filePath: string,
  projectSession?: ProjectSessionContext,
  bundle: InstalledWritingSkillBundle = { status: 'none' },
  contentSha256?: string,
  managedBundleSha256?: string,
): LoadedSkill {
  const rawWritingSkill = inspectInstalledWritingSkill(raw, bundle, directoryName)
  const validDirectoryName = source === 'builtin' || isValidWritingSkillDirectoryName(directoryName)
  const writingSkill: WritingSkillInspection = validDirectoryName
    ? rawWritingSkill
    : {
        ...rawWritingSkill,
        compatible: false,
        reasons: rawWritingSkill.reasons.includes('invalid-directory-name')
          ? rawWritingSkill.reasons
          : [...rawWritingSkill.reasons, 'invalid-directory-name'],
      }
  const inspectedName = writingSkill.metadata.name === 'unnamed-writing-skill'
    ? directoryName
    : writingSkill.metadata.name
  const metadata: SkillMetadata = {
    name: inspectedName,
    displayName: writingSkill.metadata.displayName,
    description: writingSkill.metadata.description || `Skill: ${directoryName}`,
    version: writingSkill.metadata.version,
    userInvocable: true,
  }
  const skillId = validDirectoryName
    ? `${source}:${directoryName}`
    : `invalid:${source}:${encodeURIComponent(directoryName)}`
  const bundledFiles = bundle.status === 'intact' && bundle.files.length > 0
    ? Object.freeze(bundle.files.map(file => Object.freeze({ path: file.path, content: file.content })))
    : EMPTY_BUNDLED_FILES

  return {
    metadata,
    directoryName,
    content: writingSkill.content,
    rawMarkdown: raw,
    ...(contentSha256 ? { contentSha256 } : {}),
    ...(managedBundleSha256 ? { managedBundleSha256 } : {}),
    bundleStatus: bundle.status,
    bundledFiles,
    source,
    baseDir,
    filePath,
    projectSession,
    skillId,
    writingSkill,
  }
}

function registerBuiltinSkills(registry: Pick<SkillRegistryImpl, 'register'>): void {
  const builtins = getBuiltinWritingSkills()

  for (const { metadata, content, writingSkill, localizedContent } of builtins) {
    const rawMarkdown = readBuiltinWritingSkill(metadata.name, 'zh-CN')
      ?? `---\nname: ${metadata.name}\ndescription: ${metadata.description}\n---\n${content}`
    const inspected = writingSkill ?? inspectWritingSkillMarkdown(rawMarkdown)
    registry.register({
      metadata,
      directoryName: metadata.name,
      content,
      rawMarkdown,
      bundledFiles: EMPTY_BUNDLED_FILES,
      source: 'builtin',
      baseDir: '',
      filePath: `builtin://${metadata.name}`,
      skillId: `builtin:${metadata.name}`,
      writingSkill: inspected,
      localizedContent,
    })
  }
}
