import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { deflateSync } from 'node:zlib'

import { chooseProjectDirectoryGrant } from '../project-directory-grant.mjs'
import { FAKE_MODEL } from './fake-model.mjs'
import * as stage from './pages/stage.mjs'

const CLOUD_PRO_MODEL = Object.freeze({
  ...FAKE_MODEL,
  id: 'cover-cloud-pro',
  name: '旗舰插画模型',
  modelName: 'gpt-4.1-pro',
  maxTokens: 8192,
})

const ROUTE_B_MOTIF_SAIBEI = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" fill="none"><circle cx="80" cy="40" r="16" stroke="currentColor" stroke-width="2" opacity="0.85"/><path d="M64 40 H96" stroke="currentColor" stroke-width="2" opacity="0.35"/><path d="M6 78 H114" stroke="currentColor" stroke-width="1.5" opacity="0.5"/><path d="M6 78 L24 64 L42 78" stroke="currentColor" stroke-width="2"/><path d="M30 78 V18" stroke="currentColor" stroke-width="2.5"/><path d="M30 20 L60 28 L30 38" fill="currentColor" opacity="0.8"/></svg>'

const ROUTE_B_MOTIF_XIANMEN = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" fill="none"><path d="M60 14 A46 46 0 0 1 106 60" stroke="currentColor" stroke-width="3" stroke-linecap="round"/><path d="M106 60 A46 46 0 0 1 60 106" stroke="currentColor" stroke-width="3" stroke-linecap="round" opacity="0.6"/><path d="M60 30 A30 30 0 0 1 90 60" stroke="currentColor" stroke-width="2" opacity="0.75"/><circle cx="60" cy="60" r="7" stroke="currentColor" stroke-width="2"/><circle cx="60" cy="60" r="2.5" fill="currentColor"/></svg>'

const ROUTE_A_ORBIT_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 400"><defs><radialGradient id="spaceGrad" cx="56%" cy="28%" r="88%"><stop offset="0%" stop-color="#17273f"/><stop offset="48%" stop-color="#0a1423"/><stop offset="100%" stop-color="#020408"/></radialGradient><linearGradient id="earthGrad" x1="0%" y1="0%" x2="0%" y2="100%"><stop offset="0%" stop-color="#2c6fae"/><stop offset="22%" stop-color="#1a4a7d"/><stop offset="100%" stop-color="#030b16"/></linearGradient><radialGradient id="beaconGlow" cx="50%" cy="50%" r="50%"><stop offset="0%" stop-color="#ffffff" stop-opacity="1"/><stop offset="30%" stop-color="#ffe8c0" stop-opacity="0.85"/><stop offset="100%" stop-color="#ff9636" stop-opacity="0"/></radialGradient></defs><rect width="300" height="400" fill="url(#spaceGrad)"/><g fill="#dce9f5"><circle cx="34" cy="46" r="1" opacity="0.6"/><circle cx="264" cy="36" r="1.1" opacity="0.65"/><circle cx="242" cy="118" r="0.9" opacity="0.45"/><circle cx="58" cy="142" r="0.9" opacity="0.45"/><circle cx="114" cy="120" r="0.8" opacity="0.4"/></g><circle cx="150" cy="548" r="265" fill="url(#earthGrad)"/><circle cx="150" cy="548" r="265" fill="none" stroke="#8ecdf8" stroke-width="1.5" opacity="0.6"/><path d="M-20 300 Q152 62 322 232" fill="none" stroke="#c8d6e3" stroke-width="1.4" opacity="0.72"/><path d="M-20 314 Q152 76 322 246" fill="none" stroke="#8fa6bb" stroke-width="1" opacity="0.42"/><circle cx="194" cy="166" r="28" fill="url(#beaconGlow)" opacity="0.8"/><circle cx="194" cy="166" r="3" fill="#ffffff"/><text x="150" y="72" text-anchor="middle" font-family="serif" font-size="30" font-weight="600" letter-spacing="6" fill="#e6eef7">灰玻璃轨道</text><line x1="86" y1="88" x2="214" y2="88" stroke="#6e8499" stroke-width="0.8" opacity="0.7"/><text x="150" y="366" text-anchor="middle" font-family="serif" font-size="12" letter-spacing="4" fill="#cbd9e6">硬核科幻</text></svg>'

const ROUTE_A_SAIBEI_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 400"><defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#190e20"/><stop offset="45%" stop-color="#6b2321"/><stop offset="78%" stop-color="#c95b24"/><stop offset="100%" stop-color="#1c0b09"/></linearGradient><radialGradient id="sun" cx="50%" cy="50%" r="50%"><stop offset="0%" stop-color="#fff0c2"/><stop offset="45%" stop-color="#f59e3d"/><stop offset="100%" stop-color="#b93815" stop-opacity="0"/></radialGradient></defs><rect width="300" height="400" fill="url(#sky)"/><circle cx="150" cy="210" r="76" fill="url(#sun)" opacity="0.92"/><path d="M0 250 L62 214 L126 238 L194 202 L260 232 L300 218 L300 400 L0 400 Z" fill="#2d1118" opacity="0.88"/><path d="M0 296 L78 274 L168 294 L244 268 L300 288 L300 400 L0 400 Z" fill="#14090c"/><line x1="214" y1="284" x2="214" y2="178" stroke="#5b3d2e" stroke-width="3"/><path d="M214 182 Q244 190 256 208 Q236 220 214 214 Z" fill="#8b1e1e"/><text x="150" y="68" text-anchor="middle" font-family="serif" font-size="34" font-weight="600" letter-spacing="6" fill="#f7e9d7">塞北残阳</text><line x1="78" y1="84" x2="222" y2="84" stroke="#d4a373" stroke-width="0.9" opacity="0.72"/><text x="150" y="106" text-anchor="middle" font-family="serif" font-size="12" letter-spacing="4" fill="#f0d9bc">传统武侠</text></svg>'

function crc32(buffer) {
  let crc = 0xffffffff
  for (let index = 0; index < buffer.length; index += 1) {
    crc ^= buffer[index]
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const tag = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0)
  return Buffer.concat([length, tag, data, crc])
}

function createTwilightCoverPng(width = 180, height = 240) {
  const rows = Buffer.alloc((width * 3 + 1) * height)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (width * 3 + 1)
    rows[rowStart] = 0
    const fy = y / (height - 1)
    for (let x = 0; x < width; x += 1) {
      const fx = x / (width - 1)
      const dx = fx - 0.64
      const dy = fy - 0.34
      const dist = Math.hypot(dx * 0.85, dy)
      const glow = Math.max(0, 1 - dist * 2.5)
      let r = Math.round(28 + fy * 78 + glow * 135)
      let g = Math.round(38 + fy * 52 + glow * 102)
      let b = Math.round(58 + fy * 46 + glow * 64)
      const ridge = 0.68 + Math.sin(fx * 6.5) * 0.05 + Math.cos(fx * 13) * 0.025
      if (fy > ridge) {
        r = Math.round(24 + (1 - fy) * 20)
        g = Math.round(28 + (1 - fy) * 18)
        b = Math.round(38 + (1 - fy) * 22)
      }
      const px = rowStart + 1 + x * 3
      rows[px] = Math.min(255, r)
      rows[px + 1] = Math.min(255, g)
      rows[px + 2] = Math.min(255, b)
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(rows)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

async function createAndSaveCover(context, spec) {
  const { app, page, roots, invoke } = context
  const grant = await chooseProjectDirectoryGrant(app, page, roots.projects)
  const created = await invoke(page, 'project:create', {
    parentGrantId: grant.grantId,
    name: spec.name,
    genre: spec.genre,
    targetAudience: '成年读者',
    writingLanguage: 'zh-CN',
  }, randomUUID(), null)
  assert.equal(created.success, true, created.error)
  const opened = await invoke(page, 'project:open', created.projectPath, randomUUID(), null)
  assert.equal(opened.success, true, opened.error)
  const session = {
    projectId: created.projectId,
    projectPath: created.projectPath,
    leaseId: opened.project.sessionLease,
  }
  assert.equal((await invoke(page, 'db:project-core-update', {
    coreOutline: spec.outline,
    totalChapters: spec.totalChapters,
    wordsPerChapter: 3000,
  }, created.projectPath, session)).success, true)

  if (spec.coverInput) {
    const saved = await invoke(page, 'book-cover:save', spec.coverInput, session)
    assert.equal(saved.success, true)
  }
  return { projectPath: created.projectPath, session }
}

async function seedMixedShelf(context) {
  const { page, invoke, reload } = context
  assert.equal((await invoke(page, 'llm:save-model', FAKE_MODEL)).success, true)
  assert.equal((await invoke(page, 'llm:save-model', CLOUD_PRO_MODEL)).success, true)
  assert.equal((await invoke(page, 'llm:set-default-model', FAKE_MODEL.id)).success, true)

  await createAndSaveCover(context, {
    name: '叩问仙门',
    genre: '仙侠',
    totalChapters: 80,
    outline: '残镜映云海，山外问长生。',
    coverInput: {
      kind: 'route-b',
      tone: 'navy',
      layout: 'modern-obi',
      sealText: '残镜卷',
      tagline: '半镜映云海，叩门问长生',
      motifSvg: ROUTE_B_MOTIF_XIANMEN,
    },
  })

  await createAndSaveCover(context, {
    name: '雾钟旅馆',
    genre: '悬疑',
    totalChapters: 36,
    outline: '暴雪封岛，午夜钟停，多出第七把钥匙。',
    coverInput: {
      kind: 'image',
      base64: createTwilightCoverPng().toString('base64'),
      showTitleOverlay: true,
    },
  })

  await createAndSaveCover(context, {
    name: '灰玻璃轨道',
    genre: '科幻',
    totalChapters: 42,
    outline: '三十年前失联的飞船，在废弃观测站外亮起单盏航标灯。',
    coverInput: {
      kind: 'route-a',
      svg: ROUTE_A_ORBIT_SVG,
      modelId: CLOUD_PRO_MODEL.id,
    },
  })

  const active = await createAndSaveCover(context, {
    name: '塞北残阳',
    genre: '武侠',
    totalChapters: 24,
    outline: '孤骑立于雁门关外断崖，守着半面残旗与旧日盟约。',
    coverInput: {
      kind: 'route-b',
      tone: 'umber',
      layout: 'thread-bound',
      sealText: '雁门卷',
      tagline: '孤骑立断崖，残旗映暮云',
      motifSvg: ROUTE_B_MOTIF_SAIBEI,
    },
  })

  assert.equal((await invoke(page, 'project:open', active.projectPath, randomUUID(), null)).success, true)
  await reload()
  await stage.openFromLibrary(page, '塞北残阳')
  await stage.showLibrary(page)
}

function installCoverFakeHandler(fake) {
  fake.setScenarioRequestHandler((request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') return false
    void (async () => {
      const body = JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString('utf8'))
      const prompt = (body.messages ?? [])
        .map(message => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content)))
        .join('\n')
      if (!prompt.includes('viewBox="0 0 300 400"') && !prompt.includes('motifSvg')) {
        response.writeHead(400, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ error: { message: 'Unexpected prompt in cover scenario' } }))
        return
      }
      const content = prompt.includes('viewBox="0 0 300 400"')
        ? ROUTE_A_SAIBEI_SVG
        : JSON.stringify({
            tone: 'sage',
            layout: 'framed-emblem',
            sealText: '关山志',
            tagline: '风沙吹不散旧盟',
            motifSvg: ROUTE_B_MOTIF_SAIBEI,
          })
      response.writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }))
    })()
    return true
  })
}

export const B19_COVER_SCENARIOS = {
  'b19-cover-all': {
    model: true,
    setup: seedMixedShelf,
    run: async ({ page, fake, shoot }) => {
      installCoverFakeHandler(fake)

      await page.locator('.stage-book-cover--route-b').first().waitFor({ state: 'visible', timeout: 15_000 })
      await page.locator('.stage-book-cover--route-a img').first().waitFor({ state: 'visible', timeout: 15_000 })
      await page.locator('.stage-book-cover--image img').first().waitFor({ state: 'visible', timeout: 15_000 })

      const shelfCounts = {
        routeB: await page.locator('.stage-book-cover--route-b').count(),
        routeA: await page.locator('.stage-book-cover--route-a img').count(),
        image: await page.locator('.stage-book-cover--image img').count(),
      }
      assert.equal(shelfCounts.routeB, 2)
      assert.equal(shelfCounts.routeA, 1)
      assert.equal(shelfCounts.image, 1)

      await shoot('shelf-covers-mixed')

      await page.getByRole('button', { name: '设置封面…' }).click()
      const dialog = page.getByRole('dialog', { name: '设置《塞北残阳》封面' })
      await dialog.waitFor({ state: 'visible', timeout: 10_000 })
      await dialog.locator('.stage-cover-preview-surface').waitFor({ state: 'visible', timeout: 10_000 })

      await shoot('cover-dialog-route-b')

      await dialog.getByRole('tab', { name: 'AI 插画', exact: true }).click()
      const modelSelect = dialog.getByLabel('生成模型')
      await modelSelect.selectOption(CLOUD_PRO_MODEL.id)
      await dialog.getByLabel(/视觉意象提示/).fill('雁门关外残阳孤骑与半面战旗')
      await dialog.getByRole('button', { name: 'AI 生成插画封面' }).click()
      await dialog.locator('.stage-cover-preview-surface.stage-book-cover--route-a img').waitFor({ state: 'visible', timeout: 15_000 })

      await shoot('cover-dialog-upload-or-route-a')

      await dialog.getByRole('button', { name: '取消' }).click()
      await dialog.waitFor({ state: 'hidden', timeout: 10_000 })

      return {
        shelfCounts,
        dialogVerified: true,
        selectedRouteAModelId: CLOUD_PRO_MODEL.id,
      }
    },
  },
}
