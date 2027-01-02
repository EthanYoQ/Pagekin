import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const brandingSources = [
  'src/components/stage/settings/AboutSection.tsx',
  'electron/main.ts',
  'package.json',
  'pnpm-lock.yaml',
  'electron-builder.json5',
  'README.md',
]

const visibleSettingsSources = [
  'src/components/stage/settings/StageSettings.tsx',
  'src/components/stage/settings/AboutSection.tsx',
  'src/components/settings/ModelForm.tsx',
  'src/components/settings/PromptSettings.tsx',
]

function readSources(files: string[]): string {
  return files
    .map((file) => readFileSync(resolve(process.cwd(), file), 'utf8'))
    .join('\n')
}

const brandingSource = readSources(brandingSources)
const visibleSettingsSource = readSources(visibleSettingsSources)

const forbiddenDonationPatterns = [
  /(?:微信|支付宝|扫码)(?:打赏|赞赏|收款|赞助)/u,
  /赞助与支持|打赏支持|扫码收款/u,
  /\b(?:donate\s*qr|buymeacoffee|ko-fi|afdian|patreon)\b/iu,
  /(?:public|assets)\/[^"'\s]*(?:donate|sponsor|payment|reward|tip-qr)/iu,
]

const pseudoIconPattern = new RegExp([
  '[\\u2600-\\u27BF]',
  '[\\u{1F300}-\\u{1FAFF}]',
  '\\uFE0F',
].join('|'), 'u')

describe('settings visible branding', () => {
  it('keeps official package identity and blocks donation or pseudo-icon branding', () => {
    const pkg = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8')) as {
      name?: string
    }
    const builder = readFileSync(resolve(process.cwd(), 'electron-builder.json5'), 'utf8')

    expect(pkg.name).toBe('ai-novel-writer')
    expect(builder).toContain('"appId": "com.ai-novel-writer.app"')
    expect(builder).toContain('"productName": "书童"')

    for (const pattern of forbiddenDonationPatterns) {
      expect(brandingSource).not.toMatch(pattern)
    }

    expect(visibleSettingsSource).not.toMatch(pseudoIconPattern)
    expect(visibleSettingsSource).not.toMatch(/<svg\b|<path\b/)
  })

  it('does not keep starter template icons in public assets', () => {
    const starterAssets = [
      'public/vite.svg',
      'public/electron-vite.svg',
      'public/electron-vite.animate.svg',
    ]

    for (const asset of starterAssets) {
      expect(existsSync(resolve(process.cwd(), asset)), asset).toBe(false)
    }
  })
})
