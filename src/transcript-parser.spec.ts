import { describe, expect, it } from 'vitest'

import {
  buildAntigravityTimelineItem,
  extractUserPromptText,
  getLocalDateKey,
  groupStepsIntoSessions,
  parseTranscriptSteps,
} from './transcript-parser'

describe('transcript-parser', () => {
  it('extrai texto limpo de USER_REQUEST ignorando metadados adicionais', () => {
    const raw =
      '<USER_REQUEST>\ncorrigir webhook do stripe\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>'

    expect(extractUserPromptText(raw)).toBe('corrigir webhook do stripe')
  })

  it('agrupa passos próximos em sessões e separa blocos quando excede o intervalo máximo', () => {
    const t1 = Date.parse('2026-12-13T13:00:00.000Z')
    const t2 = Date.parse('2026-12-13T13:04:00.000Z')
    const t3 = Date.parse('2026-12-13T13:25:00.000Z')

    const jsonl = [
      JSON.stringify({
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: new Date(t1).toISOString(),
        content: '<USER_REQUEST>\ncriar addon antigravity\n</USER_REQUEST>',
      }),
      JSON.stringify({
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: new Date(t2).toISOString(),
        model: 'gemini-4-hydrogen-medium',
        tool_calls: [
          {
            name: 'write_file',
            args: { Path: 'c:\\repo\\src\\index.ts' },
          },
        ],
      }),
      JSON.stringify({
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: new Date(t3).toISOString(),
        content: '<USER_REQUEST>\nrevisar testes\n</USER_REQUEST>',
      }),
    ].join('\n')

    const steps = parseTranscriptSteps(jsonl)
    const targetDate = getLocalDateKey(t1)
    const blocks = groupStepsIntoSessions({
      conversationId: 'conv-12345678',
      steps,
      targetDate,
      sessionGapMs: 10 * 60_000,
    })

    expect(blocks).toHaveLength(2)
    expect(blocks[0]?.prompts).toEqual(['criar addon antigravity'])
    expect(blocks[0]?.touchedFiles).toEqual(['index.ts'])
    expect(blocks[0]?.projects).toEqual(['repo'])
    expect(blocks[0]?.actions.edits).toBe(1)
    expect(blocks[0]?.model).toBe('gemini-4-hydrogen-medium')
    expect(blocks[0]?.conversationTitle).toBe(blocks[1]?.conversationTitle)
    expect(blocks[1]?.prompts).toEqual(['revisar testes'])

    const systemOnlySteps = parseTranscriptSteps(
      JSON.stringify({
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        created_at: new Date(t1).toISOString(),
        content: 'internal subagent log',
      }),
    )
    expect(
      groupStepsIntoSessions({
        conversationId: 'subagent-1',
        steps: systemOnlySteps,
        targetDate,
        sessionGapMs: 10 * 60_000,
      }),
    ).toEqual([])

    const liveItem = buildAntigravityTimelineItem({
      block: blocks[0],
      isLive: true,
      nowMs: t2 + 60_000,
    })

    expect(liveItem.itemId).toBe(`live-${blocks[0]?.id}`)
    expect(liveItem.metadata?.['isLive']).toBe(true)
    expect(liveItem.title).toContain('criar addon antigravity')
    expect(liveItem.subtitle).toContain('Ao vivo')
    expect(liveItem.subtitle).toContain('repo')
    expect(liveItem.subtitle).toContain('1 edição')
  })
})
