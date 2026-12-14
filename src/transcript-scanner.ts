import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import {
  type AntigravitySessionBlock,
  groupStepsIntoSessions,
  parseTranscriptSteps,
} from './transcript-parser'

export function getDefaultAntigravityBrainPath(): string {
  return join(homedir(), '.gemini', 'antigravity', 'brain')
}

function getDateStartMs(dateKey: string): number {
  const parts = dateKey.split('-').map(Number)
  if (parts.length !== 3 || parts.some((part) => Number.isNaN(part))) return 0

  return new Date(parts[0], parts[1] - 1, parts[2], 0, 0, 0, 0).getTime()
}

export async function scanAntigravitySessionsForDate(params: {
  readonly brainDir: string
  readonly targetDate: string
  readonly sessionGapMs: number
}): Promise<readonly AntigravitySessionBlock[]> {
  const { brainDir, targetDate, sessionGapMs } = params
  const dateStartMs = getDateStartMs(targetDate)
  const sessions: AntigravitySessionBlock[] = []

  let entries: readonly string[] = []
  try {
    entries = await readdir(brainDir)
  } catch {
    return []
  }

  await Promise.all(
    entries.map(async (conversationId) => {
      if (conversationId.startsWith('.')) return

      const transcriptPath = join(
        brainDir,
        conversationId,
        '.system_generated',
        'logs',
        'transcript.jsonl',
      )

      try {
        const fileStat = await stat(transcriptPath)
        if (dateStartMs > 0 && fileStat.mtimeMs < dateStartMs) return

        const rawJsonl = await readFile(transcriptPath, 'utf-8')
        const steps = parseTranscriptSteps(rawJsonl)
        const blocks = groupStepsIntoSessions({
          conversationId,
          steps,
          targetDate,
          sessionGapMs,
        })
        sessions.push(...blocks)
      } catch {
        return
      }
    }),
  )

  sessions.sort((a, b) => a.startedAt - b.startedAt)
  return sessions
}
