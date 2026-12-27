import { create } from 'zustand'
import type { BlueprintBridge } from '../shared/blueprint-bridge-fields'
import type { ImportPurpose, ImportRunModuleOptions } from '../shared/import-run'

export interface ImportNovelResumeRequest {
  runId: string
  purpose: ImportPurpose
  styleOnly?: boolean
  moduleOptions?: ImportRunModuleOptions
}

export type SidebarView = 'home' | 'project'

export type SettingsSection = 'appearance' | 'llm' | 'embedding' | 'stage-models' | 'proxy' | 'prompts' | 'skills' | 'backup' | 'about'

export type ChapterWritePrefill = BlueprintBridge & {
  title: string
  role: string
  purpose: string
  keyEvents: string
  characters: string
  suspenseHook: string
  userGuidance: string
}

export interface LayoutFields {
  sidebarView: SidebarView
  settingsOpen: boolean
  settingsSection: SettingsSection
  addModelRequested: boolean
  newProjectOpen: boolean
  exportOpen: boolean
  importNovelOpen: boolean
  importNovelResumeRequest: ImportNovelResumeRequest | null
}

interface LayoutState extends LayoutFields {
  setSidebarView: (view: SidebarView) => void
  closeSettings: () => void
  openNewProject: () => void
  closeNewProject: () => void
  openExport: () => void
  closeExport: () => void
  openImportNovel: (resume?: ImportNovelResumeRequest) => void
  closeImportNovel: () => void
}

export const useLayoutStore = create<LayoutState>()((set) => ({
  sidebarView: 'project',
  settingsOpen: false,
  settingsSection: 'llm',
  addModelRequested: false,
  newProjectOpen: false,
  exportOpen: false,
  importNovelOpen: false,
  importNovelResumeRequest: null,

  setSidebarView: (view) => set({ sidebarView: view }),
  closeSettings: () => set({ settingsOpen: false }),
  openNewProject: () => set({ newProjectOpen: true }),
  closeNewProject: () => set({ newProjectOpen: false }),
  openExport: () => set({ exportOpen: true }),
  closeExport: () => set({ exportOpen: false }),
  openImportNovel: (resume) => set({
    importNovelOpen: true,
    importNovelResumeRequest: resume ?? null,
  }),
  closeImportNovel: () => set({
    importNovelOpen: false,
    importNovelResumeRequest: null,
  }),
}))
