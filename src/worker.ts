import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import { type AuthStatus, AzureCliTokenProvider, redactSecret, type TokenProvider } from './core/auth.ts'
import {
  type CapabilityPolicyMode,
  DEFAULT_API_VERSION,
  DEFAULT_IDLE_TIMEOUT_SECONDS,
  DEFAULT_TOKEN_RESOURCE,
  type FoundryConfig,
  normalizeEndpoint,
  type TransportPreference,
  validateTenantId
} from './core/config.ts'
import { clampText, STATUS_TOOLTIP_MAX, toWireJson } from './core/json.ts'
import { discoverAgents, type FoundryAgentSummary, selectTransport } from './core/discovery.ts'
import { invokeHttpAgent } from './core/http-acp.ts'
import { SessionManager, type SessionRecord, type SessionStorageAdapter } from './core/sessions.ts'
import { runAcpWsPrompt } from './core/ws-acp.ts'
import type {
  PanelAcpSetupInfo,
  PanelAgentSummary,
  PanelAuthStatus,
  PanelSessionSummary,
  PanelSnapshot,
  TestPromptInput,
  TestPromptOutput
} from './protocol.ts'

const STORAGE_SESSIONS_KEY = 'foundry.sessions.v1'
const STORAGE_CACHE_KEY = 'foundry.discoveryCache.v1'
const STATUS_BAR_ID = 'foundry-status'

export interface WorkerDependencies {
  createAuthProvider?: (config: FoundryConfig) => TokenProvider
  discoverAgents?: (config: FoundryConfig, auth: TokenProvider) => Promise<FoundryAgentSummary[]>
  runWsPrompt?: typeof runAcpWsPrompt
  runHttpPrompt?: typeof invokeHttpAgent
}

interface RawPluginSettings {
  projectEndpoint: string
  tenantId: string
  defaultAgent: string
  transportPreference: TransportPreference
  capabilityPolicy: CapabilityPolicyMode
  sessionIdleTimeoutSeconds: number
}

interface DiscoveryCache {
  endpoint: string
  refreshedAt: number
  agents: PanelAgentSummary[]
}

function parseRawSettings(raw: Record<string, JsonValue>): RawPluginSettings {
  const projectEndpoint = typeof raw.projectEndpoint === 'string' ? raw.projectEndpoint.trim() : ''
  const tenantId = typeof raw.tenantId === 'string' ? raw.tenantId.trim() : ''
  const defaultAgent = typeof raw.defaultAgent === 'string' ? raw.defaultAgent.trim() : ''
  const tp = raw.transportPreference
  const transportPreference: TransportPreference =
    tp === 'acp-ws' || tp === 'http-invocations' || tp === 'http-responses' ? tp : 'auto'
  const cp = raw.capabilityPolicy
  const capabilityPolicy: CapabilityPolicyMode = cp === 'scoped-local' ? 'scoped-local' : 'remote-only'
  const idle =
    typeof raw.sessionIdleTimeoutSeconds === 'number' && Number.isFinite(raw.sessionIdleTimeoutSeconds)
      ? Math.max(60, Math.floor(raw.sessionIdleTimeoutSeconds))
      : DEFAULT_IDLE_TIMEOUT_SECONDS

  return {
    projectEndpoint,
    tenantId,
    defaultAgent,
    transportPreference,
    capabilityPolicy,
    sessionIdleTimeoutSeconds: idle
  }
}

function buildAcpSetupInfo(settings: RawPluginSettings, selectedAgent: string): PanelAcpSetupInfo {
  const agentName = selectedAgent || settings.defaultAgent || '<agent-name>'
  const endpoint = settings.projectEndpoint || 'https://<account>.services.ai.azure.com/api/projects/<project>'
  const command = 'node'
  const args = [
    '<plugin-dir>/dist/acp-bridge.mjs',
    '--endpoint',
    endpoint,
    '--agent',
    agentName,
    ...(settings.tenantId ? ['--tenant', settings.tenantId] : []),
    '--transport',
    settings.transportPreference,
    '--policy',
    settings.capabilityPolicy
  ]

  const envVars: Record<string, string> = {
    FOUNDRY_PROJECT_ENDPOINT: endpoint,
    FOUNDRY_AGENT_NAME: agentName,
    ...(settings.tenantId ? { FOUNDRY_TENANT_ID: settings.tenantId } : {}),
    FOUNDRY_TRANSPORT: settings.transportPreference,
    FOUNDRY_CAPABILITY_POLICY: settings.capabilityPolicy
  }

  const cliLines = [
    '# Verify authentication and agent discovery:',
    `node dist/acp-bridge.mjs --check --endpoint "${endpoint}" --agent "${agentName}"${settings.tenantId ? ` --tenant "${settings.tenantId}"` : ''}`,
    '',
    '# Start standalone NDJSON ACP stdio bridge (for any ACP client):',
    `node dist/acp-bridge.mjs --endpoint "${endpoint}" --agent "${agentName}"${settings.tenantId ? ` --tenant "${settings.tenantId}"` : ''} --policy ${settings.capabilityPolicy}`
  ]

  return {
    agentName,
    command,
    args,
    envVars,
    snippet: cliLines.join('\n'),
    capabilityPolicy: settings.capabilityPolicy
  }
}

function createOrcaSessionStorage(orca: OrcaWorkerApi): SessionStorageAdapter {
  return {
    async load(): Promise<Record<string, SessionRecord>> {
      const value = await orca.storage.get(STORAGE_SESSIONS_KEY)
      if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
      return value as unknown as Record<string, SessionRecord>
    },
    async save(records: Record<string, SessionRecord>): Promise<void> {
      await orca.storage.set(STORAGE_SESSIONS_KEY, toWireJson<JsonValue>(records))
    }
  }
}

async function updateStatusBarSafe(
  orca: OrcaWorkerApi,
  payload: {
    text: string
    icon?: 'cloud' | 'warning' | 'error' | 'bot'
    tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
    tooltip?: string
  }
): Promise<void> {
  if (!orca.host.has('statusBar.update')) return
  try {
    await orca.host.call('statusBar.update', {
      id: STATUS_BAR_ID,
      visible: true,
      ...payload,
      ...(payload.tooltip === undefined ? {} : { tooltip: clampText(redactSecret(payload.tooltip), STATUS_TOOLTIP_MAX) })
    })
  } catch (err) {
    orca.log(`statusBar.update skipped: ${err instanceof Error ? err.message : String(err)}`)
  }
}

export function createFoundryWorker(deps: WorkerDependencies = {}) {
  return async function activate(orca: OrcaWorkerApi): Promise<void> {
    const sessions = new SessionManager(createOrcaSessionStorage(orca))

    let cachedAuth: PanelAuthStatus = {
      state: 'unconfigured',
      message: 'Configure your Microsoft Foundry project endpoint in Orca Settings → Plugins.'
    }
    let cachedAgents: PanelAgentSummary[] = []
    let lastRefreshedAt: number | null = null

    const loadDiscoveryCache = async (endpoint: string): Promise<void> => {
      const stored = (await orca.storage.get(STORAGE_CACHE_KEY)) as DiscoveryCache | null
      if (stored && typeof stored === 'object' && stored.endpoint === endpoint && Array.isArray(stored.agents)) {
        cachedAgents = stored.agents
        lastRefreshedAt = typeof stored.refreshedAt === 'number' ? stored.refreshedAt : null
      } else {
        cachedAgents = []
        lastRefreshedAt = null
      }
    }

    const readSettings = async (): Promise<RawPluginSettings> => {
      const raw = await orca.settings.get()
      return parseRawSettings(raw)
    }

    const toFoundryConfig = (settings: RawPluginSettings): FoundryConfig | null => {
      if (!settings.projectEndpoint) return null
      const endpoint = normalizeEndpoint(settings.projectEndpoint)
      return {
        endpoint,
        tenantId: validateTenantId(settings.tenantId),
        defaultAgent: settings.defaultAgent || undefined,
        transportPreference: settings.transportPreference,
        capabilityPolicy: settings.capabilityPolicy,
        tokenResource: DEFAULT_TOKEN_RESOURCE,
        apiVersion: DEFAULT_API_VERSION,
        requestTimeoutMs: 60_000
      }
    }

    const getAuthProvider = (config: FoundryConfig): TokenProvider => {
      if (deps.createAuthProvider) return deps.createAuthProvider(config)
      return new AzureCliTokenProvider({
        resource: config.tokenResource,
        tenantId: config.tenantId
      })
    }

    const buildSnapshot = async (settings?: RawPluginSettings): Promise<PanelSnapshot> => {
      const s = settings ?? (await readSettings())
      const sessionList = (await sessions.list()).map<PanelSessionSummary>((rec) => ({
        sessionKey: rec.sessionKey,
        agentName: rec.agentName,
        foundrySessionId: rec.foundrySessionId,
        acpSessionId: rec.acpSessionId,
        transport: rec.protocol,
        turnCount: rec.turnCount ?? 0,
        lastActiveAt: rec.lastUsedAt,
        idleTimeoutSeconds: rec.idleTimeoutSeconds
      }))

      const effectiveDefault = s.defaultAgent || cachedAgents[0]?.name || ''

      return toWireJson<PanelSnapshot>({
        configured: Boolean(s.projectEndpoint),
        endpoint: s.projectEndpoint,
        tenantId: s.tenantId,
        defaultAgent: effectiveDefault,
        transportPreference: s.transportPreference,
        capabilityPolicy: s.capabilityPolicy,
        auth: cachedAuth,
        agents: cachedAgents,
        sessions: sessionList,
        lastRefreshedAt,
        acpSetup: buildAcpSetupInfo(s, effectiveDefault)
      })
    }

    const refresh = async (): Promise<PanelSnapshot> => {
      const settings = await readSettings()
      if (!settings.projectEndpoint) {
        cachedAgents = []
        lastRefreshedAt = null
        cachedAuth = {
          state: 'unconfigured',
          message: 'Project endpoint not configured.',
          remediation:
            'Open Orca Settings → Plugins → Foundry Hosted Agents (Unofficial) and enter your Foundry project endpoint URL.'
        }
        await updateStatusBarSafe(orca, {
          text: 'Foundry: Setup',
          icon: 'cloud',
          tone: 'neutral',
          tooltip: 'Configure your Microsoft Foundry project endpoint in Plugin Settings.'
        })
        const snap = await buildSnapshot(settings)
        orca.panels.post('foundry.stateChanged', snap)
        return snap
      }

      let config: FoundryConfig
      try {
        const parsed = toFoundryConfig(settings)
        if (!parsed) throw new Error('Missing Foundry project endpoint.')
        config = parsed
      } catch (err) {
        cachedAuth = {
          state: 'error',
          message: err instanceof Error ? err.message : String(err),
          remediation: 'Verify the endpoint URL format: https://<account>.services.ai.azure.com/api/projects/<project>',
          stage: 'settings'
        }
        await updateStatusBarSafe(orca, {
          text: 'Foundry: Invalid URL',
          icon: 'error',
          tone: 'danger',
          tooltip: cachedAuth.message
        })
        const snap = await buildSnapshot(settings)
        orca.panels.post('foundry.stateChanged', snap)
        return snap
      }

      const auth = getAuthProvider(config)
      const diag: AuthStatus = await auth.inspect()
      if (!diag.authenticated) {
        cachedAuth = {
          state: 'auth-required',
          message: diag.error ?? 'Azure Entra ID sign-in required.',
          remediation: diag.remediation,
          tenantId: config.tenantId,
          stage: 'credential'
        }
        await updateStatusBarSafe(orca, {
          text: 'Foundry: Sign in',
          icon: 'warning',
          tone: 'warning',
          tooltip: diag.remediation ?? cachedAuth.message
        })
        const snap = await buildSnapshot(settings)
        orca.panels.post('foundry.stateChanged', snap)
        return snap
      }

      try {
        const discoverFn = deps.discoverAgents ?? discoverAgents
        const discovered = await discoverFn(config, auth)
        cachedAgents = discovered.map<PanelAgentSummary>((a) => ({
          name: a.name,
          version: a.version,
          protocols: a.protocols.map((p) => `${p.protocol}@${p.version}`),
          recommendedTransport: selectTransport(a, config.transportPreference),
          idleTimeoutSeconds: a.idleTimeoutSeconds
        }))
        lastRefreshedAt = Date.now()
        const parsedExp = diag.expiresAt ? Date.parse(diag.expiresAt) : Number.NaN
        cachedAuth = {
          state: 'authenticated',
          message: `Authenticated via Entra ID (${cachedAgents.length} hosted agent${cachedAgents.length === 1 ? '' : 's'} discovered).`,
          tenantId: diag.tenantId ?? config.tenantId,
          expiresOnMs: Number.isFinite(parsedExp) ? parsedExp : undefined
        }

        await orca.storage.set(
          STORAGE_CACHE_KEY,
          toWireJson<JsonValue>({ endpoint: config.endpoint, refreshedAt: lastRefreshedAt, agents: cachedAgents })
        )

        await updateStatusBarSafe(orca, {
          text: `Foundry · ${cachedAgents.length}`,
          icon: 'bot',
          tone: cachedAgents.length > 0 ? 'success' : 'neutral',
          tooltip: `${cachedAgents.length} hosted agent(s) ready in ${config.endpoint}`
        })
      } catch (err) {
        const msg = redactSecret(err instanceof Error ? err.message : String(err))
        const remediation =
          typeof err === 'object' && err !== null && 'remediation' in err
            ? String((err as { remediation?: unknown }).remediation ?? '')
            : undefined
        cachedAuth = {
          state: 'error',
          message: msg,
          remediation,
          tenantId: config.tenantId,
          stage: 'discovery',
          httpStatus: typeof (err as { status?: unknown })?.status === 'number' ? (err as { status: number }).status : undefined
        }
        await updateStatusBarSafe(orca, {
          text: 'Foundry: Error',
          icon: 'error',
          tone: 'danger',
          tooltip: msg
        })
      }

      const snap = await buildSnapshot(settings)
      orca.panels.post('foundry.stateChanged', snap)
      return snap
    }

    // Seed initial snapshot from cache/settings without blocking startup on network I/O.
    const initialSettings = await readSettings()
    if (initialSettings.projectEndpoint) {
      await loadDiscoveryCache(initialSettings.projectEndpoint)
      if (cachedAgents.length > 0) {
        cachedAuth = {
          state: 'authenticated',
          message: `Loaded ${cachedAgents.length} cached agent(s). Press Refresh to verify live connection.`,
          tenantId: initialSettings.tenantId || undefined
        }
        await updateStatusBarSafe(orca, {
          text: `Foundry · ${cachedAgents.length}`,
          icon: 'bot',
          tone: 'success',
          tooltip: `${cachedAgents.length} cached Foundry hosted agent(s)`
        })
      } else {
        cachedAuth = {
          state: 'auth-required',
          message: 'Ready to connect. Press Refresh to verify Entra ID auth and discover agents.',
          remediation: initialSettings.tenantId
            ? `Ensure you are signed in with: az login --tenant ${initialSettings.tenantId}`
            : 'Ensure you are signed in with: az login',
          tenantId: initialSettings.tenantId || undefined
        }
        await updateStatusBarSafe(orca, {
          text: 'Foundry: Ready',
          icon: 'cloud',
          tone: 'accent',
          tooltip: 'Open the Foundry Hosted Agents panel and press Refresh.'
        })
      }
    } else {
      await updateStatusBarSafe(orca, {
        text: 'Foundry: Setup',
        icon: 'cloud',
        tone: 'neutral',
        tooltip: 'Configure your Microsoft Foundry project endpoint in Plugin Settings.'
      })
    }

    // React cleanly when the user updates settings in Orca Settings UI.
    orca.settings.onDidChange(() => {
      refresh().catch((err) => {
        console.error(`[foundry-hosted-agents] settings refresh failed: ${err instanceof Error ? err.message : String(err)}`)
      })
    })

    // Panel RPC handlers
    orca.panels.handle('foundry.getState', async () => buildSnapshot())

    orca.panels.handle('foundry.refresh', async () => refresh())

    orca.panels.handle('foundry.setDefaultAgent', async (input) => {
      const name = typeof input?.agentName === 'string' ? input.agentName.trim() : ''
      if (!name) {
        const err = new Error('Agent name is required.') as Error & { code?: string }
        err.code = 'invalid_params'
        throw err
      }
      await orca.settings.set('defaultAgent', name)
      const snap = await buildSnapshot()
      orca.panels.post('foundry.stateChanged', snap)
      return snap
    })

    orca.panels.handle('foundry.resetSession', async (input) => {
      const key = typeof input?.sessionKey === 'string' && input.sessionKey.trim() ? input.sessionKey.trim() : undefined
      let removedCount = 0
      if (key) {
        removedCount = (await sessions.reset(key)) ? 1 : 0
      } else {
        removedCount = await sessions.resetAll()
      }
      const snap = await buildSnapshot()
      orca.panels.post('foundry.stateChanged', snap)
      return toWireJson({ removedCount, sessions: snap.sessions })
    })

    orca.panels.handle('foundry.testPrompt', async (input: TestPromptInput, ctx): Promise<TestPromptOutput> => {
      const settings = await readSettings()
      const config = toFoundryConfig(settings)
      if (!config) {
        const err = new Error('Configure your Foundry project endpoint in Plugin Settings first.') as Error & {
          code?: string
        }
        err.code = 'invalid_params'
        throw err
      }

      const agentName = (input.agentName || settings.defaultAgent || cachedAgents[0]?.name || '').trim()
      const prompt = (input.prompt || '').trim()
      if (!agentName || !prompt) {
        const err = new Error('Both agentName and prompt are required.') as Error & { code?: string }
        err.code = 'invalid_params'
        throw err
      }

      const auth = getAuthProvider(config)
      const matched = cachedAgents.find((a) => a.name === agentName)
      const transport =
        matched && matched.recommendedTransport !== 'unsupported'
          ? matched.recommendedTransport
          : config.transportPreference === 'auto'
            ? 'acp-ws'
            : config.transportPreference

      const sessionKey = (input.sessionKey || `panel:${agentName}`).trim()
      const { record } = await sessions.getOrCreate({
        sessionKey,
        agentName,
        protocol: transport,
        idleTimeoutSeconds: matched?.idleTimeoutSeconds ?? settings.sessionIdleTimeoutSeconds
      })

      const startedAt = Date.now()
      const onChunk = (chunk: string): void => {
        orca.panels.post(
          'foundry.promptChunk',
          toWireJson<{ agentName: string; sessionKey: string; chunk: string }>({ agentName, sessionKey, chunk }),
          { panel: ctx.panel.id }
        )
      }

      let finalText = ''
      if (transport === 'acp-ws') {
        const wsRunner = deps.runWsPrompt ?? runAcpWsPrompt
        const res = await wsRunner({
          config,
          agentName,
          auth,
          foundrySessionId: record.foundrySessionId,
          existingAcpSessionId: record.acpSessionId,
          prompt,
          onChunk,
          signal: ctx.signal
        })
        finalText = res.text
        await sessions.touch(sessionKey, res.acpSessionId)
      } else {
        const httpRunner = deps.runHttpPrompt ?? invokeHttpAgent
        const res = await httpRunner({
          config,
          agentName,
          protocol: transport === 'http-responses' ? 'responses' : 'invocations',
          auth,
          prompt,
          foundrySessionId: record.foundrySessionId,
          onChunk,
          signal: ctx.signal
        })
        finalText = res.text
        await sessions.touch(sessionKey)
      }

      const snap = await buildSnapshot(settings)
      orca.panels.post('foundry.stateChanged', snap)

      return toWireJson<TestPromptOutput>({
        agentName,
        transport,
        sessionKey,
        foundrySessionId: record.foundrySessionId,
        text: finalText,
        durationMs: Date.now() - startedAt
      })
    })

    // Command palette entries
    orca.commands.register('foundry-hosted-agents.refresh', async () => {
      const snap = await refresh()
      return `Microsoft Foundry: ${snap.auth.message}`
    })

    orca.commands.register('foundry-hosted-agents.check-auth', async () => {
      const snap = await refresh()
      return snap.auth.remediation ? `${snap.auth.message} — ${snap.auth.remediation}` : snap.auth.message
    })

    orca.commands.register('foundry-hosted-agents.reset-sessions', async () => {
      const count = await sessions.resetAll()
      const snap = await buildSnapshot()
      orca.panels.post('foundry.stateChanged', snap)
      return `Reset ${count} cached Microsoft Foundry session(s).`
    })
  }
}

export default createFoundryWorker()
