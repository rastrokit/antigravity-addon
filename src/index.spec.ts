import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type {
  AddonContext,
  AddonSettingsRegisterOptions,
  AddonSettingsSchema,
} from '@rastrokit/sdk'
import { Either } from '@rastrokit/sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { AntigravityAddon } from './index'
import { getLocalDateKey } from './transcript-parser'

describe('AntigravityAddon', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    vi.useRealTimers()
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true })
    }
    tempDirs.length = 0
  })

  it('expõe sessões históricas do dia e marca sessões recentes como ao vivo', async () => {
    const fixedNow = Date.parse('2026-12-13T15:00:00.000Z')
    vi.useFakeTimers()
    vi.setSystemTime(fixedNow)

    const brainDir = mkdtempSync(join(tmpdir(), 'ag-addon-test-'))
    tempDirs.push(brainDir)

    const nowMs = Date.now()
    const pastStart = nowMs - 60 * 60_000
    const pastEnd = nowMs - 55 * 60_000
    const liveStart = nowMs - 60_000

    const logsDir = join(
      brainDir,
      'conv-abc12345',
      '.system_generated',
      'logs',
    )
    mkdirSync(logsDir, { recursive: true })
    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          created_at: new Date(pastStart).toISOString(),
          content: '<USER_REQUEST>\najustar deploy api\n</USER_REQUEST>',
        }),
        JSON.stringify({
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          created_at: new Date(pastEnd).toISOString(),
          model: 'gemini-4-hydrogen-medium',
        }),
        JSON.stringify({
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          created_at: new Date(liveStart).toISOString(),
          content: '<USER_REQUEST>\ncriar addon antigravity\n</USER_REQUEST>',
        }),
      ].join('\n'),
    )

    const handlersRef: { current: AddonSettingsRegisterOptions | null } = {
      current: null,
    }
    let schemaProvider: (() => AddonSettingsSchema) | null = null

    const mockContext = {
      contributions: {
        settings: {
          register: vi.fn(
            (
              provider: () => AddonSettingsSchema,
              handlers?: AddonSettingsRegisterOptions,
            ) => {
              schemaProvider = provider
              handlersRef.current = handlers ?? null
              return Either.success(undefined)
            },
          ),
        },
      },
      core: {
        workspaces: {
          list: vi.fn(async () => Either.success([])),
        },
        observer: {
          getTimeline: vi.fn(async () =>
            Either.success({
              workspaceId: 'ws-1',
              date: getLocalDateKey(nowMs),
              tracks: [],
            }),
          ),
          appendTimeline: vi.fn(async () => Either.success(undefined)),
        },
      },
    } as unknown as AddonContext

    const addon = new AntigravityAddon()
    await addon.activate(mockContext)
    expect(schemaProvider).not.toBeNull()
    const handlers = handlersRef.current
    expect(handlers?.observerTimelineProvider).toBeDefined()
    expect(handlers?.onApply).toBeDefined()

    await handlers!.onApply!({
      scope: { kind: 'workspace', workspaceId: 'ws-1' },
      values: {
        enableAntigravityObserver: true,
        sessionGapMinutes: 10,
        antigravityBrainPath: brainDir,
      },
    } as unknown as Parameters<NonNullable<AddonSettingsRegisterOptions['onApply']>>[0])

    const timelineRes = await handlers!.observerTimelineProvider!({
      date: getLocalDateKey(nowMs),
      scope: { kind: 'workspace', workspaceId: 'ws-1' },
    })
    expect(timelineRes.isSuccess()).toBe(true)

    if (timelineRes.isSuccess()) {
      expect(timelineRes.success.items).toHaveLength(2)
      expect(timelineRes.success.items[0]?.title).toContain(
        'ajustar deploy api',
      )
      expect(timelineRes.success.items[0]?.metadata?.['isLive']).toBeUndefined()
      expect(timelineRes.success.items[1]?.title).toContain(
        'ajustar deploy api',
      )
      expect(timelineRes.success.items[1]?.metadata?.['isLive']).toBe(true)
    }

    await addon.deactivate()
  })
})
