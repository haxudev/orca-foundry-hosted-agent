import { diagnoseHttpAuthError, type TokenProvider } from './auth.ts'
import {
  DEFAULT_IDLE_TIMEOUT_SECONDS,
  type FoundryConfig,
  type TransportPreference,
  toAgentsListUrl
} from './config.ts'

export interface AgentProtocolVersion {
  protocol: string
  version: string
}

export type ResolvedTransport = 'acp-ws' | 'http-invocations' | 'http-responses' | 'unsupported'

export interface FoundryAgentSummary {
  id: string
  name: string
  version: string
  kind: string
  state?: string
  status?: string
  description?: string
  protocols: AgentProtocolVersion[]
  supportsAcpWs: boolean
  supportsHttpInvocations: boolean
  supportsHttpResponses: boolean
  recommendedTransport: ResolvedTransport
  idleTimeoutSeconds: number
  createdAt?: number
}

interface RawAgentItem {
  id?: string
  name?: string
  state?: string
  versions?: {
    latest?: {
      id?: string
      name?: string
      version?: string
      description?: string
      status?: string
      created_at?: number
      definition?: {
        kind?: string
        protocol_versions?: Array<{ protocol?: string; version?: string }>
        container_protocol_versions?: Array<{ protocol?: string; version?: string }>
        idle_timeout_seconds?: number
        session_configuration?: {
          idle_timeout_seconds?: number
        }
      }
    }
  }
}

export function selectTransport(
  agent: Pick<FoundryAgentSummary, 'supportsAcpWs' | 'supportsHttpInvocations' | 'supportsHttpResponses'>,
  preference: TransportPreference = 'auto'
): ResolvedTransport {
  if (preference === 'acp-ws') {
    return agent.supportsAcpWs ? 'acp-ws' : 'unsupported'
  }
  if (preference === 'http-invocations') {
    return agent.supportsHttpInvocations ? 'http-invocations' : 'unsupported'
  }
  if (preference === 'http-responses') {
    return agent.supportsHttpResponses ? 'http-responses' : 'unsupported'
  }
  if (agent.supportsAcpWs) return 'acp-ws'
  if (agent.supportsHttpInvocations) return 'http-invocations'
  if (agent.supportsHttpResponses) return 'http-responses'
  return 'unsupported'
}

export function parseAgentItem(raw: RawAgentItem): FoundryAgentSummary | null {
  const latest = raw.versions?.latest
  const name = raw.name || latest?.name || raw.id
  if (!name) return null

  const def = latest?.definition
  const rawProtocols = def?.protocol_versions ?? def?.container_protocol_versions ?? []
  const protocols: AgentProtocolVersion[] = rawProtocols
    .filter((p): p is { protocol: string; version: string } => typeof p?.protocol === 'string')
    .map((p) => ({
      protocol: p.protocol,
      version: typeof p.version === 'string' ? p.version : '1.0.0'
    }))

  const names = new Set(protocols.map((p) => p.protocol.toLowerCase()))
  const supportsAcpWs = names.has('invocations_ws')
  const supportsHttpInvocations = names.has('invocations')
  const supportsHttpResponses = names.has('responses')

  const idleRaw = def?.session_configuration?.idle_timeout_seconds ?? def?.idle_timeout_seconds
  const idleTimeoutSeconds =
    typeof idleRaw === 'number' && Number.isFinite(idleRaw) && idleRaw > 0
      ? idleRaw
      : DEFAULT_IDLE_TIMEOUT_SECONDS

  return {
    id: raw.id || name,
    name,
    version: latest?.version || 'latest',
    kind: def?.kind || 'unknown',
    state: raw.state,
    status: latest?.status,
    description: latest?.description || undefined,
    protocols,
    supportsAcpWs,
    supportsHttpInvocations,
    supportsHttpResponses,
    recommendedTransport: selectTransport(
      { supportsAcpWs, supportsHttpInvocations, supportsHttpResponses },
      'auto'
    ),
    idleTimeoutSeconds,
    createdAt: typeof latest?.created_at === 'number' ? latest.created_at : undefined
  }
}

export async function discoverAgents(
  config: FoundryConfig,
  auth: TokenProvider,
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal } = {}
): Promise<FoundryAgentSummary[]> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch
  const token = await auth.getToken({ signal: options.signal })
  const url = toAgentsListUrl(config.endpoint, config.apiVersion)

  const response = await fetchFn(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token.token}`,
      Accept: 'application/json'
    },
    signal: options.signal
  })

  if (!response.ok) {
    const body = await response.text().catch(() => '')
    const diag = diagnoseHttpAuthError(response.status, body, config.tenantId)
    const err = new Error(diag.message) as Error & {
      status?: number
      remediation?: string
    }
    err.status = response.status
    err.remediation = diag.remediation
    throw err
  }

  const json = (await response.json()) as { data?: RawAgentItem[] } | RawAgentItem[]
  const items = Array.isArray(json) ? json : Array.isArray(json?.data) ? json.data : []

  const parsed: FoundryAgentSummary[] = []
  for (const item of items) {
    const summary = parseAgentItem(item)
    if (summary) parsed.push(summary)
  }

  // Sort hosted/ACP agents first, then alphabetically for stable UI ordering.
  parsed.sort((a, b) => {
    const rank = (x: FoundryAgentSummary): number =>
      x.supportsAcpWs ? 0 : x.supportsHttpInvocations ? 1 : x.supportsHttpResponses ? 2 : 3
    const diff = rank(a) - rank(b)
    return diff !== 0 ? diff : a.name.localeCompare(b.name)
  })
  return parsed
}
