import type {
  AddonContext,
  AddonObserverSnapshot,
  AddonObserverTimelineItem,
  AddonObserverTimelineResponse,
  AddonSettingsSchema,
  AddonSettingsValues,
  IAddon,
} from '@rastrokit/sdk'
import { AppError, Either } from '@rastrokit/sdk'

import {
  type AntigravitySessionBlock,
  buildAntigravityTimelineItem,
  getLocalDateKey,
} from './transcript-parser'
import {
  getDefaultAntigravityBrainPath,
  scanAntigravitySessionsForDate,
} from './transcript-scanner'

const ADDON_ID = 'rastrokit-antigravity'
const POLL_INTERVAL_MS = 15_000
const LIVE_ACTIVE_WINDOW_MS = 3 * 60_000
const DEFAULT_SESSION_GAP_MINUTES = 15

interface WorkspaceObserverSettings {
  readonly enabled: boolean
  readonly sessionGapMs: number
  readonly brainDir: string
}

interface PendingTimelineWrite {
  readonly date: string
  readonly item: AddonObserverTimelineItem
  readonly workspaceIds: ReadonlySet<string>
}

function createDefaultSettings(): WorkspaceObserverSettings {
  return {
    enabled: true,
    sessionGapMs: DEFAULT_SESSION_GAP_MINUTES * 60_000,
    brainDir: getDefaultAntigravityBrainPath(),
  }
}

function parseWorkspaceSettings(
  values: AddonSettingsValues,
): WorkspaceObserverSettings {
  const enabled = values['enableAntigravityObserver'] !== false

  const rawGap = values['sessionGapMinutes']
  const gapMinutes =
    typeof rawGap === 'number' && rawGap >= 1 && rawGap <= 120
      ? rawGap
      : DEFAULT_SESSION_GAP_MINUTES

  const rawPath = values['antigravityBrainPath']
  const brainDir =
    typeof rawPath === 'string' && rawPath.trim().length > 0
      ? rawPath.trim()
      : getDefaultAntigravityBrainPath()

  return {
    enabled,
    sessionGapMs: gapMinutes * 60_000,
    brainDir,
  }
}

export class AntigravityAddon implements IAddon {
  private context: AddonContext | null = null
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private isPolling = false
  private readonly settingsByWorkspace = new Map<
    string,
    WorkspaceObserverSettings
  >()
  private readonly persistedSessionIdsByWorkspace = new Map<
    string,
    Set<string>
  >()
  private readonly pendingWrites = new Map<string, PendingTimelineWrite>()

  async activate(context: AddonContext): Promise<void> {
    this.context = context

    context.contributions.settings.register(
      (): AddonSettingsSchema => [
        {
          id: 'antigravity-observer',
          label: 'Antigravity',
          description:
            'Observa sessões locais do Antigravity e organiza blocos por tarefa e inatividade.',
          groups: [
            {
              id: 'observer-settings',
              label: 'Monitoramento Antigravity',
              description:
                'Lê localmente os históricos de conversa do Antigravity sem enviar dados para fora da máquina.',
              fields: [
                {
                  id: 'enableAntigravityObserver',
                  label: 'Rastrear sessões do Antigravity no Observar',
                  description:
                    'Inclui sessões antigas do dia e sessões em andamento na linha do tempo.',
                  type: 'boolean',
                  scope: 'configuration',
                  defaultValue: true,
                },
                {
                  id: 'sessionGapMinutes',
                  label: 'Intervalo máximo entre interações (minutos)',
                  description:
                    'Pausas maiores encerram o bloco atual e iniciam um novo bloco ao retornar.',
                  type: 'number',
                  scope: 'configuration',
                  defaultValue: DEFAULT_SESSION_GAP_MINUTES,
                },
                {
                  id: 'antigravityBrainPath',
                  label: 'Pasta de sessões (opcional)',
                  description: `Padrão: ${getDefaultAntigravityBrainPath()}`,
                  type: 'directory',
                  scope: 'configuration',
                  defaultValue: getDefaultAntigravityBrainPath(),
                },
              ],
            },
            {
              id: 'antigravity-guide',
              label: 'O que é capturado',
              description: [
                '• Histórico passado: sessões do dia iniciadas antes de o Rastro abrir também aparecem na timeline.',
                '• Ao vivo: conversas com atividade nos últimos 3 minutos aparecem como em andamento.',
                '• Contexto: prompts enviados, contagem de passos, modelo e arquivos manipulados.',
              ].join('\n'),
              fields: [],
            },
          ],
        },
      ],
      {
        observerSnapshotProvider: async ({ scope }) => {
          if (scope.kind !== 'workspace') return this.resolveObserverSnapshot()
          return this.resolveObserverSnapshot(scope.workspaceId)
        },
        observerTimelineProvider: async ({ date, scope }) => {
          if (scope.kind !== 'workspace') return Either.success({ items: [] })
          return this.resolveObserverTimeline(scope.workspaceId, date)
        },
        onApply: async ({ scope, values }) => {
          if (scope.kind === 'workspace') {
            this.settingsByWorkspace.set(
              scope.workspaceId,
              parseWorkspaceSettings(values),
            )
          }
          return Either.success(undefined)
        },
      },
    )

    this.pollTimer = setInterval(() => {
      void this.pollLiveSessions()
    }, POLL_INTERVAL_MS)

    void this.pollLiveSessions()
  }

  async deactivate(): Promise<void> {
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }

    this.context = null
    this.isPolling = false
    this.settingsByWorkspace.clear()
    this.persistedSessionIdsByWorkspace.clear()
    this.pendingWrites.clear()
  }

  private getWorkspaceSettings(
    workspaceId?: string,
  ): WorkspaceObserverSettings {
    if (!workspaceId) return createDefaultSettings()

    return this.settingsByWorkspace.get(workspaceId) ?? createDefaultSettings()
  }

  private async listTargetWorkspaceIds(): Promise<readonly string[]> {
    const context = this.context
    if (!context) return []

    const listRes = await context.core.workspaces.list()
    if (listRes.isSuccess())
      return listRes.success.map((workspace) => workspace.id)

    return []
  }

  private isSessionLive(
    block: AntigravitySessionBlock,
    nowMs: number,
  ): boolean {
    return nowMs - block.endedAt <= LIVE_ACTIVE_WINDOW_MS
  }

  private async flushPendingWrites(context: AddonContext): Promise<void> {
    if (this.pendingWrites.size === 0) return

    for (const [itemId, entry] of Array.from(this.pendingWrites.entries())) {
      const remainingWorkspaces = new Set<string>()

      for (const workspaceId of entry.workspaceIds) {
        const res = await context.core.observer.appendTimeline({
          workspaceId,
          date: entry.date,
          items: [entry.item],
        })

        if (res.isFailure()) {
          remainingWorkspaces.add(workspaceId)
          continue
        }

        const persisted =
          this.persistedSessionIdsByWorkspace.get(workspaceId) ??
          new Set<string>()
        persisted.add(itemId)
        this.persistedSessionIdsByWorkspace.set(workspaceId, persisted)
      }

      if (remainingWorkspaces.size === 0) {
        this.pendingWrites.delete(itemId)
        continue
      }

      this.pendingWrites.set(itemId, {
        ...entry,
        workspaceIds: remainingWorkspaces,
      })
    }
  }

  private async pollLiveSessions(): Promise<void> {
    const context = this.context
    if (this.isPolling || !context) return

    this.isPolling = true

    try {
      await this.flushPendingWrites(context)

      const workspaceIds = await this.listTargetWorkspaceIds()
      if (workspaceIds.length === 0) return

      const nowMs = Date.now()
      const todayKey = getLocalDateKey(nowMs)

      for (const workspaceId of workspaceIds) {
        const settings = this.getWorkspaceSettings(workspaceId)
        if (!settings.enabled) continue

        const sessions = await scanAntigravitySessionsForDate({
          brainDir: settings.brainDir,
          targetDate: todayKey,
          sessionGapMs: settings.sessionGapMs,
        })

        const persisted =
          this.persistedSessionIdsByWorkspace.get(workspaceId) ??
          new Set<string>()

        for (const block of sessions) {
          const isClosed = nowMs - block.endedAt > settings.sessionGapMs
          if (!isClosed || persisted.has(block.id)) continue

          const item = buildAntigravityTimelineItem({
            block,
            isLive: false,
            nowMs,
          })

          const existing = this.pendingWrites.get(block.id)
          const mergedWorkspaces = new Set(existing?.workspaceIds ?? [])
          mergedWorkspaces.add(workspaceId)

          this.pendingWrites.set(block.id, {
            date: todayKey,
            item,
            workspaceIds: mergedWorkspaces,
          })
        }
      }

      await this.flushPendingWrites(context)
    } finally {
      this.isPolling = false
    }
  }

  private async resolveObserverSnapshot(
    workspaceId?: string,
  ): Promise<Either<AppError, AddonObserverSnapshot>> {
    const settings = this.getWorkspaceSettings(workspaceId)
    if (!settings.enabled) {
      return Either.success({
        status: 'idle',
        statusLabel: 'Rastreamento Antigravity desativado',
        items: [],
      })
    }

    const nowMs = Date.now()
    const todayKey = getLocalDateKey(nowMs)
    const sessions = await scanAntigravitySessionsForDate({
      brainDir: settings.brainDir,
      targetDate: todayKey,
      sessionGapMs: settings.sessionGapMs,
    })

    const active = sessions.filter((block) => this.isSessionLive(block, nowMs))
    if (active.length === 0) {
      return Either.success({
        status: 'idle',
        statusLabel: `${sessions.length} sessão(ões) Antigravity hoje`,
        items: [],
      })
    }

    return Either.success({
      status: 'active',
      statusLabel: `${active.length} sessão(ões) Antigravity ao vivo`,
      items: active.map((block) => ({
        itemId: `live-${block.id}`,
        title:
          block.prompts[0] ??
          `Antigravity (${block.conversationId.slice(0, 8)})`,
        subtitle: `${block.prompts.length} prompts • ${block.stepCount} passos`,
        status: 'pending',
        timestamp: new Date(block.endedAt).toISOString(),
        data: {
          conversationId: block.conversationId,
          isLive: true,
        },
        availableActions: [],
      })),
    })
  }

  private async resolveObserverTimeline(
    workspaceId: string,
    date: string,
  ): Promise<Either<AppError, AddonObserverTimelineResponse>> {
    const context = this.context
    if (!context) return Either.success({ items: [] })

    const settings = this.getWorkspaceSettings(workspaceId)
    if (!settings.enabled) return Either.success({ items: [] })

    const local = await context.core.observer.getTimeline({
      workspaceId,
      date,
      addonId: ADDON_ID,
      localOnly: true,
    })
    if (local.isFailure()) return local.forwardFailure()

    const localItems = local.success.tracks.flatMap((track) => track.items)
    const seenBaseIds = new Set<string>()
    const items: AddonObserverTimelineItem[] = []

    for (const item of localItems) {
      const baseId = item.itemId.replace(/^live-/, '')
      if (seenBaseIds.has(baseId)) continue

      seenBaseIds.add(baseId)
      items.push(item)
    }

    const sessions = await scanAntigravitySessionsForDate({
      brainDir: settings.brainDir,
      targetDate: date,
      sessionGapMs: settings.sessionGapMs,
    })

    const nowMs = Date.now()

    for (const block of sessions) {
      if (seenBaseIds.has(block.id)) continue

      seenBaseIds.add(block.id)
      const isLive = this.isSessionLive(block, nowMs)
      items.push(
        buildAntigravityTimelineItem({
          block,
          isLive,
          nowMs,
        }),
      )
    }

    items.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))
    return Either.success({ items })
  }
}

export default new AntigravityAddon()
