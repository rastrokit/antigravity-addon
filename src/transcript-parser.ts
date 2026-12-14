import { basename } from 'node:path'

import type { AddonObserverTimelineItem } from '@rastrokit/sdk'
import { z } from 'zod'

const toolCallArgsSchema = z
  .object({
    Path: z.string().optional(),
    path: z.string().optional(),
    TargetFile: z.string().optional(),
    AbsolutePath: z.string().optional(),
    CommandLine: z.string().optional(),
  })
  .passthrough()

const toolCallSchema = z.object({
  name: z.string(),
  args: toolCallArgsSchema.optional(),
})

const transcriptLineSchema = z.object({
  step_index: z.number().optional(),
  source: z.string().optional(),
  type: z.string().optional(),
  status: z.string().optional(),
  created_at: z.string().optional(),
  content: z.string().optional(),
  model: z.string().optional(),
  tool_calls: z.array(toolCallSchema).optional(),
})

export interface ToolActionCounts {
  readonly edits: number
  readonly commands: number
  readonly reads: number
}

export interface ParsedTranscriptStep {
  readonly timestampMs: number
  readonly isUserPrompt: boolean
  readonly promptText: string | null
  readonly model: string | null
  readonly touchedFiles: readonly string[]
  readonly projects: readonly string[]
  readonly actions: ToolActionCounts
}

export interface AntigravitySessionBlock {
  readonly id: string
  readonly conversationId: string
  readonly conversationTitle: string
  readonly startedAt: number
  readonly endedAt: number
  readonly prompts: readonly string[]
  readonly stepCount: number
  readonly model: string | null
  readonly touchedFiles: readonly string[]
  readonly projects: readonly string[]
  readonly actions: ToolActionCounts
}

const EDIT_TOOL_NAMES = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
])

const READ_TOOL_NAMES = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
])

const COMMAND_TOOL_NAMES = new Set(['run_command'])

const IGNORED_PATH_SEGMENTS = new Set([
  'src',
  'apps',
  'packages',
  'dist',
  'node_modules',
  'Users',
  'Gustavo',
  'myapps',
  'metric-context',
  'c:',
  'C:',
])

export function getLocalDateKey(timestampMs: number): string {
  const date = new Date(timestampMs)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function extractUserPromptText(rawContent: string): string | null {
  const userRequestMatch = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(
    rawContent,
  )
  const candidate = userRequestMatch ? userRequestMatch[1] : rawContent
  const cleaned = candidate
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '')
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, '')
    .replace(/\s+/g, ' ')
    .trim()

  if (!cleaned) return null

  return cleaned
}

function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text

  return `${text.slice(0, maxLength - 1).trimEnd()}…`
}

function extractProjectFromPath(rawPath: string): string | null {
  const normalized = rawPath.replace(/\\/g, '/')
  const segments = normalized.split('/').filter(Boolean)
  const srcIndex = segments.indexOf('src')

  if (srcIndex > 0) {
    const candidate = segments[srcIndex - 1]
    if (candidate && !IGNORED_PATH_SEGMENTS.has(candidate)) return candidate
  }

  for (const segment of segments.slice(0, -1)) {
    if (segment.includes(':') || IGNORED_PATH_SEGMENTS.has(segment)) continue
    if (segment.startsWith('.')) continue

    return segment
  }

  return null
}

function extractToolInfo(
  toolCalls: readonly z.infer<typeof toolCallSchema>[],
): {
  readonly files: readonly string[]
  readonly projects: readonly string[]
  readonly actions: ToolActionCounts
} {
  const files: string[] = []
  const seenFiles = new Set<string>()
  const projects: string[] = []
  const seenProjects = new Set<string>()
  let edits = 0
  let commands = 0
  let reads = 0

  for (const call of toolCalls) {
    if (EDIT_TOOL_NAMES.has(call.name)) edits += 1
    if (READ_TOOL_NAMES.has(call.name)) reads += 1
    if (COMMAND_TOOL_NAMES.has(call.name)) commands += 1

    if (!call.args) continue

    const candidates = [
      call.args.Path,
      call.args.TargetFile,
      call.args.AbsolutePath,
      call.args.path,
    ]

    for (const candidate of candidates) {
      if (!candidate) continue

      const trimmed = candidate.trim().replace(/^["']+|["']+$/g, '')
      if (!trimmed) continue

      const project = extractProjectFromPath(trimmed)
      if (project && !seenProjects.has(project)) {
        seenProjects.add(project)
        projects.push(project)
      }

      const name = basename(trimmed.replace(/\\/g, '/'))
      if (!name || seenFiles.has(name)) continue

      seenFiles.add(name)
      files.push(name)
    }
  }

  return {
    files,
    projects,
    actions: { edits, commands, reads },
  }
}

export function parseTranscriptSteps(
  rawJsonl: string,
): readonly ParsedTranscriptStep[] {
  const steps: ParsedTranscriptStep[] = []
  const lines = rawJsonl.split(/\r?\n/)

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue

    let parsedJson: object | string | number | boolean | null = null
    try {
      parsedJson = JSON.parse(trimmed)
    } catch {
      continue
    }

    const parsed = transcriptLineSchema.safeParse(parsedJson)
    if (!parsed.success) continue

    const createdAt = parsed.data.created_at
    if (!createdAt) continue

    const timestampMs = Date.parse(createdAt)
    if (Number.isNaN(timestampMs)) continue

    const isUserPrompt =
      parsed.data.source === 'USER_EXPLICIT' ||
      parsed.data.type === 'USER_INPUT'
    const promptText =
      isUserPrompt && parsed.data.content
        ? extractUserPromptText(parsed.data.content)
        : null
    const toolInfo = parsed.data.tool_calls
      ? extractToolInfo(parsed.data.tool_calls)
      : {
          files: [],
          projects: [],
          actions: { edits: 0, commands: 0, reads: 0 },
        }

    steps.push({
      timestampMs,
      isUserPrompt,
      promptText,
      model: parsed.data.model ?? null,
      touchedFiles: toolInfo.files,
      projects: toolInfo.projects,
      actions: toolInfo.actions,
    })
  }

  steps.sort((a, b) => a.timestampMs - b.timestampMs)
  return steps
}

export function groupStepsIntoSessions(params: {
  readonly conversationId: string
  readonly steps: readonly ParsedTranscriptStep[]
  readonly targetDate: string
  readonly sessionGapMs: number
}): readonly AntigravitySessionBlock[] {
  const { conversationId, steps, targetDate, sessionGapMs } = params

  const firstConversationPrompt = steps.find(
    (step) => step.promptText !== null,
  )?.promptText
  if (!firstConversationPrompt) return []

  const dateSteps = steps.filter(
    (step) => getLocalDateKey(step.timestampMs) === targetDate,
  )
  if (dateSteps.length === 0) return []

  const conversationTitle = `Antigravity: ${truncateText(firstConversationPrompt, 56)}`
  const blocks: AntigravitySessionBlock[] = []

  let startedAt = dateSteps[0].timestampMs
  let endedAt = dateSteps[0].timestampMs
  let stepCount = 0
  let prompts: string[] = []
  let files: string[] = []
  let seenFiles = new Set<string>()
  let projects: string[] = []
  let seenProjects = new Set<string>()
  let edits = 0
  let commands = 0
  let reads = 0
  let lastModel: string | null = null

  const flushBlock = () => {
    if (prompts.length === 0 && edits === 0 && commands === 0) return

    blocks.push({
      id: `ag-${conversationId}-${startedAt}`,
      conversationId,
      conversationTitle,
      startedAt,
      endedAt,
      prompts,
      stepCount,
      model: lastModel,
      touchedFiles: files,
      projects,
      actions: { edits, commands, reads },
    })
  }

  for (const step of dateSteps) {
    if (stepCount > 0 && step.timestampMs - endedAt > sessionGapMs) {
      flushBlock()
      startedAt = step.timestampMs
      endedAt = step.timestampMs
      stepCount = 0
      prompts = []
      files = []
      seenFiles = new Set<string>()
      projects = []
      seenProjects = new Set<string>()
      edits = 0
      commands = 0
      reads = 0
      lastModel = null
    }

    endedAt = step.timestampMs
    stepCount += 1
    edits += step.actions.edits
    commands += step.actions.commands
    reads += step.actions.reads

    if (step.model) lastModel = step.model

    if (step.promptText) prompts.push(step.promptText)

    for (const project of step.projects) {
      if (seenProjects.has(project)) continue

      seenProjects.add(project)
      projects.push(project)
    }

    for (const file of step.touchedFiles) {
      if (seenFiles.has(file)) continue

      seenFiles.add(file)
      files.push(file)
    }
  }

  if (stepCount > 0) flushBlock()

  return blocks
}

function formatActionSummary(actions: ToolActionCounts): string {
  const parts: string[] = []
  if (actions.edits > 0) {
    parts.push(`${actions.edits} ${actions.edits === 1 ? 'edição' : 'edições'}`)
  }
  if (actions.commands > 0) {
    parts.push(
      `${actions.commands} ${actions.commands === 1 ? 'comando' : 'comandos'}`,
    )
  }
  if (actions.reads > 0) {
    parts.push(
      `${actions.reads} ${actions.reads === 1 ? 'leitura' : 'leituras'}`,
    )
  }
  return parts.join(', ')
}

export function buildAntigravityTimelineItem(params: {
  readonly block: AntigravitySessionBlock
  readonly isLive: boolean
  readonly nowMs: number
}): AddonObserverTimelineItem {
  const { block, isLive, nowMs } = params
  const effectiveEndedAt =
    isLive && nowMs > block.endedAt ? nowMs : block.endedAt
  const durationSeconds = Math.max(
    1,
    Math.round((effectiveEndedAt - block.startedAt) / 1000),
  )

  const subtitleParts: string[] = []
  if (isLive) subtitleParts.push('Ao vivo')

  if (block.projects.length > 0) {
    subtitleParts.push(block.projects.slice(0, 2).join(', '))
  }

  const actionSummary = formatActionSummary(block.actions)
  if (actionSummary) subtitleParts.push(actionSummary)

  if (block.touchedFiles.length > 0) {
    const filePreview = block.touchedFiles.slice(0, 2).join(', ')
    const extra =
      block.touchedFiles.length > 2 ? ` +${block.touchedFiles.length - 2}` : ''
    subtitleParts.push(`${filePreview}${extra}`)
  }

  subtitleParts.push(
    `${block.prompts.length} ${block.prompts.length === 1 ? 'pedido' : 'pedidos'}`,
  )

  const visiblePrompts = block.prompts.slice(-10)
  const startIndex = Math.max(0, block.prompts.length - visiblePrompts.length)
  const promptPreview = visiblePrompts
    .map(
      (prompt, index) =>
        `${startIndex + index + 1}. ${truncateText(prompt, 120)}`,
    )
    .join('\n')

  return {
    itemId: isLive ? `live-${block.id}` : block.id,
    title: block.conversationTitle,
    subtitle: subtitleParts.join(' • '),
    startedAt: new Date(block.startedAt).toISOString(),
    endedAt: new Date(effectiveEndedAt).toISOString(),
    durationSeconds,
    availableActions: [],
    metadata: {
      source: 'antigravity_transcript',
      conversationId: block.conversationId,
      ...(isLive ? { isLive: true } : {}),
      ...(block.projects.length > 0
        ? { projetos: block.projects.join(', ') }
        : {}),
      ...(actionSummary ? { ações: actionSummary } : {}),
      ...(promptPreview ? { pedidos: promptPreview } : {}),
      ...(block.touchedFiles.length > 0
        ? { arquivos: block.touchedFiles.slice(0, 10).join(', ') }
        : {}),
      ...(block.model ? { modelo: block.model } : {}),
    },
  }
}
