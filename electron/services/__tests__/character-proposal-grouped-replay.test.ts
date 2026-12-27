import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseFinalizedCharacterStateResponse, type FinalizedCharacterContext } from '../../../src/shared/finalized-continuity'
import { defaultCharacterProposalSelections } from '../../../src/shared/character-proposal-preview'
import { listPendingFinalizedProposalNamesByChapter } from '../character-proposal-service'
import { CharacterRosterRepository, commitCharacterIdentities, refreshCharacterIdentityProjection } from '../../repositories/character-roster-repository'
import { readCharacterContinuityTimeline, writeCharacterStateField } from '../../repositories/character-continuity-repository'
import { SummaryRepository } from '../../repositories/summary-repository'
import { textHash } from '../../repositories/generation-run-repository'
import { currentCharacterProjection } from '../current-character-projection'
import { sanitizePortableDatabase } from '../project-archive-service'
import { createCharacterProposalStateFixture } from './helpers/character-proposal-state-fixture'

vi.mock('../../database', () => ({ getProjectDb: vi.fn(), getCurrentProjectPath: vi.fn(() => null) }))

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose()
  vi.restoreAllMocks()
})

describe('finalized-generation grouped character proposals & lossless chronological replay (#1471)', () => {
  it('aggregates 10 chapters of same-named proposals, extracts static profile, preserves 10 timeline nodes, keeps sibling pending, and passes portable export', async () => {
    const chapters = Array.from({ length: 10 }, (_, idx) => {
      const ch = idx + 1
      const sibling = ch === 3 ? '李捕头按刀守在巷口。' : ''
      return {
        chapterNumber: ch,
        title: `第${ch}章`,
        prose: `王掌柜在第${ch}章现身地点${ch}，完成了第${ch}件事。${sibling}`,
        withSummarySnapshot: true,
      }
    })
    const f = createCharacterProposalStateFixture(cleanup, { chapters })

    const batchIds: string[] = []
    for (const chapter of f.chapters) {
      const ch = chapter.chapterNumber
      const wangEvidence = `王掌柜在第${ch}章现身地点${ch}，完成了第${ch}件事。`
      const profile = ch === 1
        ? { role: 'supporting', gender: '男', age: '四十出头', appearance: null, personality: null, background: '南街当铺掌柜' }
        : ch === 2
          ? { role: null, gender: null, age: null, appearance: '青布长衫，指节粗大', personality: '精明沉稳', background: null }
          : undefined
      const updates: Record<string, unknown>[] = [{
        name: '王掌柜',
        currentState: { location: `地点${ch}`, recentEvents: `完成了第${ch}件事` },
        evidence: { text: wangEvidence },
        ...(profile ? { newCharacterProfile: profile } : {}),
      }]
      if (ch === 3) {
        updates.push({
          name: '李捕头',
          currentState: { location: '巷口', recentEvents: '按刀守在巷口' },
          evidence: { text: '李捕头按刀守在巷口。' },
          newCharacterProfile: { role: 'minor', gender: '男', background: '县衙捕头' },
        })
      }
      const receipt = await f.runFinalizedExtraction(chapter, { updates })
      expect(receipt.proposalBatchId).toBeTruthy()
      batchIds.push(receipt.proposalBatchId!)
    }

    const service = f.owner.characterProposals
    const groups = service.listPendingFinalizedGroups()
    expect(groups.map(g => [g.displayName, g.firstChapter, g.lastChapter, g.chapterCount])).toEqual([
      ['王掌柜', 1, 10, 10],
      ['李捕头', 3, 3, 1],
    ])
    const wangGroup = groups[0]!
    expect(wangGroup.occurrences.map(o => o.chapterNumber)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    expect(wangGroup.mergedProfile).toEqual({
      role: 'supporting',
      gender: '男',
      age: '四十出头',
      appearance: '青布长衫，指节粗大',
      personality: '精明沉稳',
      background: '南街当铺掌柜',
    })

    const snapshotBefore = service.identitySnapshot()
    const resolveReq = {
      operationId: 'resolve-wang-group-create',
      expectedRevision: snapshotBefore.revision,
      items: wangGroup.occurrences.map(o => ({ proposalBatchId: o.proposalBatchId, selectionKey: o.selectionKey })),
      action: 'create' as const,
      fields: { name: '王掌柜', ...wangGroup.mergedProfile },
    }
    const resolved = f.owner.resolveFinalizedCharacterGroup(resolveReq)
    expect(resolved.action).toBe('create')
    expect(resolved.characterId).toBeTruthy()
    expect(resolved.resolvedCount).toBe(10)
    expect(resolved.appliedStates).toBe(20)
    const replayed = f.owner.resolveFinalizedCharacterGroup(resolveReq)
    expect(replayed).toEqual(resolved)

    const wangId = resolved.characterId!
    const roster = CharacterRosterRepository.read(f.db)
    const wangCards = roster.entries.filter(entry => entry.name === '王掌柜')
    expect(wangCards).toHaveLength(1)
    expect(wangCards[0]).toMatchObject({
      name: '王掌柜',
      role: 'supporting',
      gender: '男',
      age: '四十出头',
      appearance: '青布长衫，指节粗大',
      personality: '精明沉稳',
      background: '南街当铺掌柜',
    })

    const projected = currentCharacterProjection(f.db, 'project').find(row => row.character_id === wangId)!
    expect(projected.cs_location).toBe('地点10')
    expect(projected.cs_recent_events).toBe('完成了第10件事')

    const timeline = readCharacterContinuityTimeline(f.db, wangId)
    const locationChapters = timeline.nodes.filter(n => n.aspect === 'location').map(n => n.effectiveChapter).sort((a, b) => a - b)
    const eventChapters = timeline.nodes.filter(n => n.aspect === 'recentEvents').map(n => n.effectiveChapter).sort((a, b) => a - b)
    expect(locationChapters).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    expect(eventChapters).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])

    const remainingGroups = service.listPendingFinalizedGroups()
    expect(remainingGroups.map(g => g.displayName)).toEqual(['李捕头'])
    expect(service.listPendingFinalized().map(s => ('characterNames' in s ? [s.chapterNumber, s.characterNames] : null))).toEqual([
      [3, ['李捕头']],
    ])

    const authMap = new Map(f.chapters.map(c => [c.finalizationId, {
      finalizationId: c.finalizationId,
      chapterNumber: c.chapterNumber,
      draftId: c.draftId,
      contentHash: textHash(c.prose),
      version: 1,
    }]))
    const pendingByCh = listPendingFinalizedProposalNamesByChapter(f.db, authMap, new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]))
    expect([...(pendingByCh.get(3) ?? [])]).toEqual(['李捕头'])
    expect(pendingByCh.has(1)).toBe(false)

    const ch3Batch = service.read(batchIds[2]!)
    expect(ch3Batch.status).toBe('pending-approval')

    const liGroup = remainingGroups[0]!
    service.resolveFinalizedGroup({
      operationId: 'reject-li-group',
      expectedRevision: service.identitySnapshot().revision,
      items: liGroup.occurrences.map(o => ({ proposalBatchId: o.proposalBatchId, selectionKey: o.selectionKey })),
      action: 'reject',
    })
    expect(service.listPendingFinalizedGroups()).toEqual([])
    expect(service.read(batchIds[2]!).status).toBe('approved')

    for (const id of batchIds) {
      expect(() => service.readSealed(id)).not.toThrow()
    }

    const portableDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-novel-portable-1471-'))
    cleanup.push(() => fs.rmSync(portableDir, { recursive: true, force: true }))
    const portableDbPath = path.join(portableDir, 'project.db')
    await f.db.backup(portableDbPath)
    expect(() => sanitizePortableDatabase(portableDbPath)).not.toThrow()
  })

  it('merges chapters 1..10 into an existing chapter-11 manual card with fill-empty profile, alias registration, preserved ch11 projection, and all 10 historical timeline nodes', async () => {
    const chapters = Array.from({ length: 10 }, (_, idx) => {
      const ch = idx + 1
      return {
        chapterNumber: ch,
        title: `第${ch}章`,
        prose: `老王在第${ch}章经过渡口${ch}，记下账目${ch}。`,
        withSummarySnapshot: true,
      }
    })
    const f = createCharacterProposalStateFixture(cleanup, { chapters })

    for (const chapter of f.chapters) {
      const ch = chapter.chapterNumber
      await f.runFinalizedExtraction(chapter, {
        updates: [{
          name: '老王',
          currentState: { location: `渡口${ch}`, recentEvents: `记下账目${ch}` },
          evidence: { text: `老王在第${ch}章经过渡口${ch}，记下账目${ch}。` },
          ...(ch === 1 ? { newCharacterProfile: { gender: '男', appearance: '留八字胡', background: '当铺老掌柜' } } : {}),
        }],
      })
    }

    let wangId = ''
    f.db.transaction(() => {
      const rev = (f.db.prepare("SELECT revision FROM character_identity_meta WHERE id='main'").pluck().get() as number)
      const receipt = commitCharacterIdentities(f.db, {
        approval: {
          operationId: 'author-create-wang-ch11',
          expectedRevision: rev,
          action: 'author-edit',
          source: {
            kind: 'author',
            source: { projectId: 'project', epoch: 'epoch', sourceId: 'author-ch11', revision: 1, contentHash: textHash('ch11') },
          },
        },
        changes: [],
        creations: [{
          selectionKey: 'manual-wang',
          fields: { name: '王掌柜', role: 'supporting', background: '作者手写背景' },
        }],
        retireIds: [],
        relationships: [],
        resolutions: [],
      }, () => true)
      wangId = receipt.created[0]!.characterId
      writeCharacterStateField(f.db, {
        characterId: wangId,
        characterName: '王掌柜',
        field: 'location',
        value: '京城总号',
        origin: { kind: 'author', operationId: 'author-loc-ch11', effectiveChapter: 11, saveChapter: 11 },
      })
      f.db.prepare('UPDATE characters SET cs_provenance=?,cs_updated_at_chapter=11 WHERE character_id=?')
        .run(JSON.stringify({ location: { kind: 'author', chapterNumber: 11, revision: 1 } }), wangId)
      refreshCharacterIdentityProjection(f.db)
    })()

    const service = f.owner.characterProposals
    const [laoWangGroup] = service.listPendingFinalizedGroups()
    expect(laoWangGroup?.displayName).toBe('老王')
    expect(laoWangGroup?.occurrences).toHaveLength(10)

    f.owner.resolveFinalizedCharacterGroup({
      operationId: 'map-laowang-to-wang',
      expectedRevision: service.identitySnapshot().revision,
      items: laoWangGroup!.occurrences.map(o => ({ proposalBatchId: o.proposalBatchId, selectionKey: o.selectionKey })),
      action: 'map',
      characterId: wangId,
      addAlias: true,
      aliasName: '老王',
      fields: laoWangGroup!.mergedProfile,
    })

    const card = CharacterRosterRepository.read(f.db).entries.find(e => e.characterId === wangId)!
    expect(card.name).toBe('王掌柜')
    expect(card.background).toBe('作者手写背景')
    expect(card.appearance).toBe('留八字胡')
    expect(card.gender).toBe('男')

    const aliases = service.identitySnapshot().aliases.filter(a => a.characterId === wangId && a.validThrough === null).map(a => a.name)
    expect(aliases).toContain('老王')

    const projected = currentCharacterProjection(f.db, 'project').find(row => row.character_id === wangId)!
    expect(projected.cs_location).toBe('京城总号')
    expect(projected.cs_recent_events).toBe('记下账目10')

    const timeline = readCharacterContinuityTimeline(f.db, wangId)
    const locNodes = timeline.nodes.filter(n => n.aspect === 'location').sort((a, b) => a.effectiveChapter - b.effectiveChapter)
    expect(locNodes.map(n => n.effectiveChapter)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
    expect(locNodes.at(-1)?.value).toBe('京城总号')
    expect(locNodes[0]?.value).toBe('渡口1')
    expect(locNodes[9]?.value).toBe('渡口10')
  })

  it('does not lift historical chapter to latestChapter when summary_snapshots is absent (notesRow === null)', async () => {
    const f = createCharacterProposalStateFixture(cleanup, {
      chapters: [
        { chapterNumber: 1, title: '第一章', prose: '王掌柜初到渡口一。', withSummarySnapshot: false },
        { chapterNumber: 2, title: '第二章', prose: '王掌柜行至渡口二。', withSummarySnapshot: false },
        { chapterNumber: 3, title: '第三章', prose: '王掌柜留宿渡口三。', withSummarySnapshot: false },
      ],
      initialCharacters: [{ name: '王掌柜', role: 'supporting' }],
    })
    const wangId = f.seededIds.get('王掌柜')!
    f.db.transaction(() => {
      writeCharacterStateField(f.db, {
        characterId: wangId,
        characterName: '王掌柜',
        field: 'location',
        value: '第5章手工地点',
        origin: { kind: 'author', operationId: 'author-ch5', effectiveChapter: 5, saveChapter: 5 },
      })
      f.db.prepare('UPDATE characters SET cs_provenance=?,cs_updated_at_chapter=5 WHERE character_id=?')
        .run(JSON.stringify({ location: { kind: 'author', chapterNumber: 5, revision: 1 } }), wangId)
      refreshCharacterIdentityProjection(f.db)
    })()

    for (const ch of f.chapters) {
      await f.runFinalizedExtraction(ch, {
        updates: [{ name: '王掌柜', currentState: { location: `渡口${ch.chapterNumber}` }, evidence: { text: ch.prose } }],
      })
    }

    const service = f.owner.characterProposals
    const [group] = service.listPendingFinalizedGroups()
    f.owner.resolveFinalizedCharacterGroup({
      operationId: 'map-no-notes-historical',
      expectedRevision: service.identitySnapshot().revision,
      items: group!.occurrences.map(o => ({ proposalBatchId: o.proposalBatchId, selectionKey: o.selectionKey })),
      action: 'map',
      characterId: wangId,
    })

    const projected = currentCharacterProjection(f.db, 'project').find(row => row.character_id === wangId)!
    expect(projected.cs_location).toBe('第5章手工地点')
    const locChapters = readCharacterContinuityTimeline(f.db, wangId).nodes
      .filter(n => n.aspect === 'location')
      .map(n => n.effectiveChapter)
      .sort((a, b) => a - b)
    expect(locChapters).toEqual([1, 2, 3, 5])
  })

  it('keeps sibling items pending during single-batch partial approve and supports split per-chapter resolution', async () => {
    const f = createCharacterProposalStateFixture(cleanup, {
      chapters: [
        { chapterNumber: 1, title: '第一章', prose: '王掌柜打开账本。', withSummarySnapshot: true },
        { chapterNumber: 2, title: '第二章', prose: '王掌柜合上账本。李捕头推门而入。', withSummarySnapshot: true },
        { chapterNumber: 3, title: '第三章', prose: '王掌柜锁上柜门。', withSummarySnapshot: true },
      ],
    })
    await f.runFinalizedExtraction(f.chapters[0]!, {
      updates: [{ name: '王掌柜', currentState: { location: '前厅', recentEvents: '打开账本' }, evidence: { text: '王掌柜打开账本。' } }],
    })
    const r2 = await f.runFinalizedExtraction(f.chapters[1]!, {
      updates: [
        { name: '王掌柜', currentState: { location: '内室', recentEvents: '合上账本' }, evidence: { text: '王掌柜合上账本。' } },
        { name: '李捕头', currentState: { recentEvents: '推门而入' }, evidence: { text: '李捕头推门而入。' } },
      ],
    })
    await f.runFinalizedExtraction(f.chapters[2]!, {
      updates: [{ name: '王掌柜', currentState: { location: '库房', recentEvents: '锁上柜门' }, evidence: { text: '王掌柜锁上柜门。' } }],
    })

    const service = f.owner.characterProposals
    const wangGroup = service.listPendingFinalizedGroups().find(g => g.displayName === '王掌柜')!
    expect(wangGroup.occurrences).toHaveLength(3)

    const ch1Created = service.resolveFinalizedGroup({
      operationId: 'split-ch1-create',
      expectedRevision: service.identitySnapshot().revision,
      items: [{ proposalBatchId: wangGroup.occurrences[0]!.proposalBatchId, selectionKey: wangGroup.occurrences[0]!.selectionKey }],
      action: 'create',
      fields: { name: '王掌柜', role: 'supporting' },
    })
    expect(ch1Created.characterId).toBeTruthy()

    service.resolveFinalizedGroup({
      operationId: 'split-ch2-map',
      expectedRevision: service.identitySnapshot().revision,
      items: [{ proposalBatchId: wangGroup.occurrences[1]!.proposalBatchId, selectionKey: wangGroup.occurrences[1]!.selectionKey }],
      action: 'map',
      characterId: ch1Created.characterId!,
    })

    service.resolveFinalizedGroup({
      operationId: 'split-ch3-reject',
      expectedRevision: service.identitySnapshot().revision,
      items: [{ proposalBatchId: wangGroup.occurrences[2]!.proposalBatchId, selectionKey: wangGroup.occurrences[2]!.selectionKey }],
      action: 'reject',
    })

    const timeline = readCharacterContinuityTimeline(f.db, ch1Created.characterId!)
    const locChapters = timeline.nodes.filter(n => n.aspect === 'location').map(n => n.effectiveChapter).sort((a, b) => a - b)
    expect(locChapters).toEqual([1, 2])

    const b2After = service.read(r2.proposalBatchId!)
    expect(b2After.status).toBe('pending-approval')
    expect(service.listPendingFinalized().find(s => s.proposalBatchId === b2After.proposalBatchId)).toMatchObject({
      characterNames: ['李捕头'],
    })

    const defaultSelections = defaultCharacterProposalSelections(b2After)
    expect(defaultSelections.find(s => s.selectionKey === wangGroup.occurrences[1]!.selectionKey)).toEqual({
      selectionKey: wangGroup.occurrences[1]!.selectionKey,
      action: 'keep-unresolved',
    })
  })

  it('rejects mixed unrelated characters in resolveFinalizedGroup without mutating state', async () => {
    const f = createCharacterProposalStateFixture(cleanup, {
      chapters: [
        { chapterNumber: 1, title: '第一章', prose: '王掌柜点头。李捕头抱拳。', withSummarySnapshot: true },
      ],
    })
    await f.runFinalizedExtraction(f.chapters[0]!, {
      updates: [
        { name: '王掌柜', currentState: { recentEvents: '点头' }, evidence: { text: '王掌柜点头。' } },
        { name: '李捕头', currentState: { recentEvents: '抱拳' }, evidence: { text: '李捕头抱拳。' } },
      ],
    })
    const service = f.owner.characterProposals
    const groups = service.listPendingFinalizedGroups()
    expect(groups).toHaveLength(2)
    expect(() => service.resolveFinalizedGroup({
      operationId: 'mixed-unrelated',
      expectedRevision: service.identitySnapshot().revision,
      items: [
        { proposalBatchId: groups[0]!.occurrences[0]!.proposalBatchId, selectionKey: groups[0]!.occurrences[0]!.selectionKey },
        { proposalBatchId: groups[1]!.occurrences[0]!.proposalBatchId, selectionKey: groups[1]!.occurrences[0]!.selectionKey },
      ],
      action: 'create',
      fields: { name: '王掌柜' },
    })).toThrow('CHARACTER_APPROVAL_SELECTION_INVALID')
    expect(service.listPendingFinalizedGroups()).toHaveLength(2)
    expect(CharacterRosterRepository.read(f.db).entries).toEqual([])
  })

  it('attributes author-edited group profile fields to author provenance and unedited later-chapter fields to their true source chapter', async () => {
    const f = createCharacterProposalStateFixture(cleanup, {
      chapters: [
        { chapterNumber: 1, title: '第一章', prose: '王掌柜站在铺前。', withSummarySnapshot: true },
        { chapterNumber: 2, title: '第二章', prose: '王掌柜推门进茶楼。', withSummarySnapshot: true },
      ],
    })
    const r1 = await f.runFinalizedExtraction(f.chapters[0]!, {
      updates: [{
        name: '王掌柜',
        currentState: { location: '当铺' },
        evidence: { text: '王掌柜站在铺前。' },
        newCharacterProfile: { role: 'supporting', gender: '男', background: '南街当铺掌柜' },
      }],
    })
    const r2 = await f.runFinalizedExtraction(f.chapters[1]!, {
      updates: [{
        name: '王掌柜',
        currentState: { location: '茶楼' },
        evidence: { text: '王掌柜推门进茶楼。' },
        newCharacterProfile: { appearance: '青布长衫', personality: '精明沉稳' },
      }],
    })

    const service = f.owner.characterProposals
    const [wangGroup] = service.listPendingFinalizedGroups()
    const resolved = service.resolveFinalizedGroup({
      operationId: 'author-edited-create',
      expectedRevision: service.identitySnapshot().revision,
      items: wangGroup!.occurrences.map(o => ({ proposalBatchId: o.proposalBatchId, selectionKey: o.selectionKey })),
      action: 'create',
      fields: {
        name: '王掌柜',
        role: 'supporting',
        gender: '男',
        appearance: '青布长衫',
        personality: '精明沉稳',
        background: '作者手改的真实身世',
        age: '四十五岁',
      },
    })

    const created = service.identitySnapshot().characters.find(c => c.characterId === resolved.characterId)!
    expect(created.fields).toMatchObject({
      name: '王掌柜',
      role: 'supporting',
      gender: '男',
      appearance: '青布长衫',
      personality: '精明沉稳',
      background: '作者手改的真实身世',
      age: '四十五岁',
    })
    const prov = created.provenance as {
      kind: string
      source?: { sourceId?: string }
      fields?: Record<string, { kind?: string; source?: { sourceId?: string } }>
    }
    expect(prov.kind).toBe('derived')
    expect(prov.source?.sourceId).toBe(f.chapters[0]!.finalizationId)
    expect(prov.fields?.appearance?.kind).toBe('derived')
    expect(prov.fields?.appearance?.source?.sourceId).toBe(f.chapters[1]!.finalizationId)
    expect(prov.fields?.personality?.kind).toBe('derived')
    expect(prov.fields?.personality?.source?.sourceId).toBe(f.chapters[1]!.finalizationId)
    expect(prov.fields?.background?.kind).toBe('author')
    expect(prov.fields?.age?.kind).toBe('author')

    expect(() => service.readSealed(r1.proposalBatchId!)).not.toThrow()
    expect(() => service.readSealed(r2.proposalBatchId!)).not.toThrow()
  })

  it('throws CHARACTER_APPROVAL_NONCE_CONFLICT when group operationId is replayed with any different payload', async () => {
    const f = createCharacterProposalStateFixture(cleanup, {
      chapters: [
        { chapterNumber: 1, title: '第一章', prose: '王掌柜打开账本。', withSummarySnapshot: true },
        { chapterNumber: 2, title: '第二章', prose: '王掌柜合上账本。', withSummarySnapshot: true },
      ],
      initialCharacters: [
        { name: '林岚', role: 'protagonist' },
        { name: '守塔人', role: 'supporting' },
      ],
    })
    await f.runFinalizedExtraction(f.chapters[0]!, {
      updates: [{ name: '王掌柜', currentState: { location: '当铺' }, evidence: { text: '王掌柜打开账本。' } }],
    })
    await f.runFinalizedExtraction(f.chapters[1]!, {
      updates: [{ name: '王掌柜', currentState: { location: '茶楼' }, evidence: { text: '王掌柜合上账本。' } }],
    })

    const service = f.owner.characterProposals
    const [group] = service.listPendingFinalizedGroups()
    const items = group!.occurrences.map(o => ({ proposalBatchId: o.proposalBatchId, selectionKey: o.selectionKey }))
    const baseRev = service.identitySnapshot().revision
    const mapReq = {
      operationId: 'group-op-strict-replay',
      expectedRevision: baseRev,
      items,
      action: 'map' as const,
      characterId: f.seededIds.get('林岚')!,
      addAlias: true,
      aliasName: '王掌柜',
    }
    const first = service.resolveFinalizedGroup(mapReq)
    expect(first.appliedStates).toBe(2)
    expect(service.resolveFinalizedGroup(mapReq)).toEqual(first)

    expect(() => service.resolveFinalizedGroup({ ...mapReq, characterId: f.seededIds.get('守塔人')! })).toThrow('CHARACTER_APPROVAL_NONCE_CONFLICT')
    expect(() => service.resolveFinalizedGroup({ ...mapReq, addAlias: false })).toThrow('CHARACTER_APPROVAL_NONCE_CONFLICT')
    expect(() => service.resolveFinalizedGroup({ ...mapReq, items: [items[0]!] })).toThrow('CHARACTER_APPROVAL_NONCE_CONFLICT')
    expect(() => service.resolveFinalizedGroup({
      operationId: mapReq.operationId,
      expectedRevision: baseRev,
      items,
      action: 'create',
      fields: { name: '王掌柜' },
    })).toThrow('CHARACTER_APPROVAL_NONCE_CONFLICT')
    expect(() => service.resolveFinalizedGroup({
      operationId: mapReq.operationId,
      expectedRevision: baseRev,
      items,
      action: 'reject',
    })).toThrow('CHARACTER_APPROVAL_NONCE_CONFLICT')
  })

  it('promotes partially approved finalized batches to approved on source refresh and explicit cancel per ADR-0017', async () => {
    const f = createCharacterProposalStateFixture(cleanup, {
      chapters: [
        { chapterNumber: 1, title: '第一章', prose: '王掌柜点头。李捕头抱拳。', withSummarySnapshot: true },
        { chapterNumber: 2, title: '第二章', prose: '赵船夫靠岸。钱掌柜迎上。', withSummarySnapshot: true },
      ],
    })
    const r1 = await f.runFinalizedExtraction(f.chapters[0]!, {
      updates: [
        { name: '王掌柜', currentState: { recentEvents: '点头' }, evidence: { text: '王掌柜点头。' } },
        { name: '李捕头', currentState: { recentEvents: '抱拳' }, evidence: { text: '李捕头抱拳。' } },
      ],
    })
    const r2 = await f.runFinalizedExtraction(f.chapters[1]!, {
      updates: [
        { name: '赵船夫', currentState: { recentEvents: '靠岸' }, evidence: { text: '赵船夫靠岸。' } },
        { name: '钱掌柜', currentState: { recentEvents: '迎上' }, evidence: { text: '钱掌柜迎上。' } },
      ],
    })

    const service = f.owner.characterProposals
    const wangGroup = service.listPendingFinalizedGroups().find(g => g.displayName === '王掌柜')!
    service.resolveFinalizedGroup({
      operationId: 'partial-before-refresh',
      expectedRevision: service.identitySnapshot().revision,
      items: wangGroup.occurrences.map(o => ({ proposalBatchId: o.proposalBatchId, selectionKey: o.selectionKey })),
      action: 'create',
      fields: { name: '王掌柜' },
    })
    expect(service.cancelPendingFinalizedForSource(f.chapters[0]!.finalizationId)).toBe(true)
    const refreshedBatch = service.readSealed(r1.proposalBatchId!)
    expect(refreshedBatch.status).toBe('approved')
    expect(refreshedBatch.itemDecisions?.[wangGroup.occurrences[0]!.selectionKey]?.status).toBe('approved')
    expect(Object.values(refreshedBatch.itemDecisions ?? {}).filter(d => d.status === 'rejected')).toHaveLength(1)

    const zhaoGroup = service.listPendingFinalizedGroups().find(g => g.displayName === '赵船夫')!
    service.resolveFinalizedGroup({
      operationId: 'partial-before-cancel',
      expectedRevision: service.identitySnapshot().revision,
      items: zhaoGroup.occurrences.map(o => ({ proposalBatchId: o.proposalBatchId, selectionKey: o.selectionKey })),
      action: 'create',
      fields: { name: '赵船夫' },
    })
    const ch2Batch = service.read(r2.proposalBatchId!)
    const cancelledBatch = service.cancel({ proposalBatchId: ch2Batch.proposalBatchId, expectedRevision: ch2Batch.revision })
    expect(cancelledBatch.status).toBe('approved')
    expect(() => service.readSealed(r2.proposalBatchId!)).not.toThrow()
  })

  it('respects author saveChapter protection window (effectiveChapter < k <= saveChapter) during historical backfill', async () => {
    const f = createCharacterProposalStateFixture(cleanup, {
      chapters: [
        { chapterNumber: 1, title: '第一章', prose: '王掌柜初到南街。', withSummarySnapshot: true },
        { chapterNumber: 3, title: '第三章', prose: '王掌柜经过北渡口。', withSummarySnapshot: true },
        { chapterNumber: 5, title: '第五章', prose: '王掌柜留在总号。', withSummarySnapshot: true },
      ],
      initialCharacters: [{ name: '王掌柜', role: 'supporting' }],
    })
    const wangId = f.seededIds.get('王掌柜')!
    f.db.transaction(() => {
      writeCharacterStateField(f.db, {
        characterId: wangId,
        characterName: '王掌柜',
        field: 'location',
        value: '作者第1章锁定地点',
        origin: { kind: 'author', operationId: 'author-save-window', effectiveChapter: 1, saveChapter: 5 },
      })
      f.db.prepare('UPDATE characters SET cs_provenance=?,cs_updated_at_chapter=5 WHERE character_id=?')
        .run(JSON.stringify({ location: { kind: 'author', chapterNumber: 5, revision: 1 } }), wangId)
      refreshCharacterIdentityProjection(f.db)
    })()

    await f.runFinalizedExtraction(f.chapters[1]!, {
      updates: [{ name: '王掌柜', currentState: { location: '北渡口' }, evidence: { text: '王掌柜经过北渡口。' } }],
    })

    const service = f.owner.characterProposals
    const [group] = service.listPendingFinalizedGroups()
    service.resolveFinalizedGroup({
      operationId: 'map-into-save-window',
      expectedRevision: service.identitySnapshot().revision,
      items: group!.occurrences.map(o => ({ proposalBatchId: o.proposalBatchId, selectionKey: o.selectionKey })),
      action: 'map',
      characterId: wangId,
    })

    const timeline = readCharacterContinuityTimeline(f.db, wangId)
    expect(timeline.nodes.filter(n => n.aspect === 'location').map(n => n.effectiveChapter)).toEqual([1])
    const projected = currentCharacterProjection(f.db, 'project').find(row => row.character_id === wangId)!
    expect(projected.cs_location).toBe('作者第1章锁定地点')
    const candidates = SummaryRepository.listPendingFinalizedCharacterStateCandidates(f.db)
    const candidateSummary = candidates.find(c => c.characterId === wangId && c.field === 'location')
    expect(candidateSummary).toBeTruthy()
    const fullCandidate = SummaryRepository.readPendingFinalizedCharacterStateCandidate(
      candidateSummary!.draftId,
      candidateSummary!.candidateKey,
      f.db,
    )
    expect(fullCandidate.value).toBe('北渡口')
  })

  it('parses optional newCharacterProfile within 100 chars only for new characters and omits it on legacy payloads', () => {
    const prose = '林岚站在甲板上。陌生老者递来铜牌。'
    const context: FinalizedCharacterContext = {
      projectId: 'project',
      epoch: 'epoch',
      source: { draftId: 1, finalizationId: 'f-1', chapterNumber: 1, contentHash: textHash(prose) },
      content: prose,
      projectionGeneration: 0,
      identityRevision: 1,
      identityStatus: 'bound',
      sourceOrder: { continuityEpoch: 'project:0', chapterNumber: 1, authoritativeFinalizationRevision: 1 },
      characters: [{ characterId: 'char-lin', displayNameSnapshot: '林岚', aliases: [], fields: [] }],
    }

    const legacyParsed = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [
        { characterId: 'char-lin', currentState: { recentEvents: '站在甲板' }, evidence: { text: '林岚站在甲板上。' } },
        { name: '陌生老者', currentState: { recentEvents: '递来铜牌' }, evidence: { text: '陌生老者递来铜牌。' } },
      ],
    }), context)
    expect(Object.hasOwn(legacyParsed.unresolved[0]!, 'newCharacterProfile')).toBe(false)

    const longText = '甲'.repeat(120)
    const withProfile = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [
        {
          characterId: 'char-lin',
          currentState: { recentEvents: '站在甲板' },
          evidence: { text: '林岚站在甲板上。' },
          newCharacterProfile: { background: '不应保留给已入库角色' },
        },
        {
          name: '陌生老者',
          currentState: { recentEvents: '递来铜牌' },
          evidence: { text: '陌生老者递来铜牌。' },
          newCharacterProfile: {
            role: 'supporting',
            gender: '男',
            age: null,
            appearance: '未知',
            personality: '寡言',
            background: longText,
          },
        },
      ],
    }), context)

    expect(Object.hasOwn(withProfile.updates[0]!, 'newCharacterProfile')).toBe(false)
    const profile = withProfile.unresolved[0]!.newCharacterProfile!
    expect(profile.role).toBe('supporting')
    expect(profile.gender).toBe('男')
    expect(profile.age).toBeUndefined()
    expect(profile.appearance).toBeUndefined()
    expect(profile.personality).toBe('寡言')
    const textTotal = [profile.gender, profile.age, profile.appearance, profile.personality, profile.background]
      .filter((v): v is string => typeof v === 'string')
      .join('').length
    expect(textTotal).toBeLessThanOrEqual(100)

    const ambiguousContext: FinalizedCharacterContext = {
      ...context,
      characters: [
        { characterId: 'char-lin-1', displayNameSnapshot: '林岚', aliases: [], fields: [] },
        { characterId: 'char-lin-2', displayNameSnapshot: '林岚', aliases: [], fields: [] },
      ],
    }
    const ambiguousParsed = parseFinalizedCharacterStateResponse(JSON.stringify({
      updates: [{
        characterId: 'char-lin-1',
        currentState: { recentEvents: '站在甲板' },
        evidence: { text: '林岚站在甲板上。' },
        newCharacterProfile: { background: '已有重名角色不应携带新角色初稿' },
      }],
    }), ambiguousContext)
    expect(ambiguousParsed.unresolved).toHaveLength(1)
    expect(ambiguousParsed.unresolved[0]!.reason).toBe('ambiguous')
    expect(Object.hasOwn(ambiguousParsed.unresolved[0]!, 'newCharacterProfile')).toBe(false)
  })

  it('forwards keyItemsRecheckNotices on both single-proposal approve and grouped resolve when a legacy full snapshot stops replay', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const f = createCharacterProposalStateFixture(cleanup, {
        chapters: [
          { chapterNumber: 1, title: '第一章', prose: '阿晚在渡口收下一百两银票。', withSummarySnapshot: true },
          { chapterNumber: 2, title: '第二章', prose: '林客在茶馆换来一百两银票。阿晚花去二十两银票。', withSummarySnapshot: true },
          { chapterNumber: 3, title: '第三章', prose: '林舟翻出古籍与八十两银票。苏晚收妥古玉与五十两银票。', withSummarySnapshot: true },
        ],
        initialCharacters: [
          { name: '林舟', role: 'protagonist' },
          { name: '苏晚', role: 'supporting' },
        ],
      })
      const linId = f.seededIds.get('林舟')!
      const suId = f.seededIds.get('苏晚')!

      await f.runFinalizedExtraction(f.chapters[2]!, {
        updates: [
          {
            characterId: linId,
            currentState: { keyItems: '古籍、银票（80两）', recentEvents: '翻出古籍与银票' },
            evidence: { text: '林舟翻出古籍与八十两银票。' },
          },
          {
            characterId: suId,
            currentState: { keyItems: '古玉、银票（50两）', recentEvents: '收妥古玉与银票' },
            evidence: { text: '苏晚收妥古玉与五十两银票。' },
          },
        ],
      })

      await f.runFinalizedExtraction(f.chapters[0]!, {
        updates: [{
          name: '阿晚',
          currentState: { recentEvents: '在渡口收下银票' },
          keyItemsDelta: [{ op: 'acquire', item: '银票', quantity: 100, unit: '两' }],
          evidence: { text: '阿晚在渡口收下一百两银票。' },
        }],
      })
      const ch2Receipt = await f.runFinalizedExtraction(f.chapters[1]!, {
        updates: [
          {
            name: '林客',
            currentState: { recentEvents: '在茶馆换来银票' },
            keyItemsDelta: [{ op: 'acquire', item: '银票', quantity: 100, unit: '两' }],
            evidence: { text: '林客在茶馆换来一百两银票。' },
          },
          {
            name: '阿晚',
            currentState: { recentEvents: '花去二十两银票' },
            keyItemsDelta: [{ op: 'update', item: '银票', delta: -20 }],
            evidence: { text: '阿晚花去二十两银票。' },
          },
        ],
      })

      const service = f.owner.characterProposals
      const ch2Batch = service.read(ch2Receipt.proposalBatchId!)
      const linItem = ch2Batch.items.find(item => item.fields.name === '林客')!
      const awanCh2Item = ch2Batch.items.find(item => item.fields.name === '阿晚')!
      const singleApproveReq = {
        proposalBatchId: ch2Batch.proposalBatchId,
        expectedRevision: ch2Batch.revision,
        operationId: 'approve-single-recheck-notice',
        selections: [
          { selectionKey: linItem.selectionKey, action: 'map' as const, characterId: linId },
          { selectionKey: awanCh2Item.selectionKey, action: 'keep-unresolved' as const },
        ],
      }
      const singleReceipt = f.owner.approveCharacterProposal(singleApproveReq)
      expect(singleReceipt.keyItemsRecheckNotices).toEqual([
        {
          characterId: linId,
          characterName: '林舟',
          stoppedAtChapter: 3,
          stopReason: 'legacy-full-snapshot',
          needsRecheckFromChapter: 3,
        },
      ])
      expect(f.owner.approveCharacterProposal(singleApproveReq).keyItemsRecheckNotices).toEqual(
        singleReceipt.keyItemsRecheckNotices,
      )

      const awanGroup = service.listPendingFinalizedGroups().find(group => group.displayName === '阿晚')!
      expect(awanGroup.occurrences).toHaveLength(2)
      const groupReq = {
        operationId: 'resolve-group-recheck-notice',
        expectedRevision: service.identitySnapshot().revision,
        items: awanGroup.occurrences.map(occ => ({
          proposalBatchId: occ.proposalBatchId,
          selectionKey: occ.selectionKey,
        })),
        action: 'map' as const,
        characterId: suId,
      }
      const groupReceipt = f.owner.resolveFinalizedCharacterGroup(groupReq)
      expect(groupReceipt.keyItemsRecheckNotices).toContainEqual({
        characterId: suId,
        characterName: '苏晚',
        stoppedAtChapter: 3,
        stopReason: 'legacy-full-snapshot',
        needsRecheckFromChapter: 3,
      })
      expect(f.owner.resolveFinalizedCharacterGroup(groupReq)).toEqual(groupReceipt)
    } finally {
      warn.mockRestore()
    }
  })
})
