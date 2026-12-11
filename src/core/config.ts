export type TransportPreference = 'auto' | 'acp-ws' | 'http-invocations' | 'http-responses'
export type CapabilityPolicyMode = 'remote-only' | 'scoped-local'

export interface FoundryConfig {
  /** Microsoft Foundry project endpoint, e.g. https://<account>.services.ai.azure.com/api/projects/<project> */
  endpoint: string
  /** Optional Entra ID tenant GUID or verified domain for cross-tenant authentication. */
  tenantId?: string
  /** Optional default Foundry hosted agent name. */
  defaultAgent?: string
  /** Transport selection strategy when both invocations_ws and HTTP protocols exist. */
  transportPreference: TransportPreference
  /** Capability exposure boundary for ACP clients. Defaults to 'remote-only'. */
  capabilityPolicy: CapabilityPolicyMode
  /** Entra ID token audience for Microsoft Foundry. Defaults to https://ai.azure.com. */
  tokenResource: string
  /** Foundry data-plane API version. Defaults to v1. */
  apiVersion: string
  /** Default HTTP/RPC request timeout in milliseconds. */
  requestTimeoutMs: number
  /** Optional bearer token override (for CI / non-CLI environments). Never persisted. */
  accessTokenOverride?: string
}

export const DEFAULT_TOKEN_RESOURCE = 'https://ai.azure.com'
export const DEFAULT_API_VERSION = 'v1'
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000
export const DEFAULT_IDLE_TIMEOUT_SECONDS = 3600

const SAFE_TENANT_RE = /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,127}$/
const SAFE_AGENT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/

function isLocalhostHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]'
}

export function normalizeEndpoint(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error('Foundry project endpoint is required.')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`Invalid Foundry project endpoint URL: "${trimmed}"`)
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalhostHost(parsed.hostname))) {
    throw new Error('Foundry project endpoint must use https:// (http:// is allowed only for localhost testing).')
  }
  if (parsed.username || parsed.password) {
    throw new Error('Foundry project endpoint must not embed credentials.')
  }
  parsed.search = ''
  parsed.hash = ''
  return parsed.toString().replace(/\/+$/, '')
}

export function validateTenantId(raw?: string): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (!SAFE_TENANT_RE.test(trimmed)) {
    throw new Error(`Invalid Entra tenant ID or domain: "${trimmed}"`)
  }
  return trimmed
}

export function validateAgentName(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed || !SAFE_AGENT_NAME_RE.test(trimmed)) {
    throw new Error(`Invalid Foundry agent name: "${raw}"`)
  }
  return trimmed
}

export function parseTransportPreference(raw?: string): TransportPreference {
  if (raw === 'acp-ws' || raw === 'http-invocations' || raw === 'http-responses' || raw === 'auto') {
    return raw
  }
  return 'auto'
}

export function parseCapabilityPolicy(raw?: string): CapabilityPolicyMode {
  if (raw === 'scoped-local') return 'scoped-local'
  return 'remote-only'
}

export type OrcaHandoffMode = 'off' | 'allowlist'

export interface OrcaHandoffConfig {
  /** `off` (default) never injects bot context or executes `orca-handoff` blocks. */
  mode: OrcaHandoffMode
  /** Exact local bot names the remote agent may address; undefined means any non-self local bot. */
  allow?: string[]
}

// Mirrors Orca's own bot-name rule: no backticks, quotes, backslashes, control or line/paragraph separators.
const SAFE_BOT_NAME_RE = /^[^`'\\\p{Cc}\p{Zl}\p{Zp}]{1,128}$/u

export function isSafeBotName(name: string): boolean {
  return SAFE_BOT_NAME_RE.test(name) && name.trim() === name
}

export function parseOrcaHandoffMode(raw?: string): OrcaHandoffMode {
  const value = raw?.trim().toLowerCase() ?? ''
  if (value === '' || value === 'off') return 'off'
  if (value === 'allowlist') return 'allowlist'
  throw new Error(`Invalid Orca handoff mode "${raw}" (expected off|allowlist).`)
}

/** Parses a comma-separated bot allowlist; omitted, empty or `*` means "any non-self local bot". */
export function parseHandoffAllow(raw?: string): string[] | undefined {
  if (raw === undefined) return undefined
  const names = [...new Set(raw.split(',').map((n) => n.trim()).filter(Boolean))]
  if (names.length === 0 || (names.length === 1 && names[0] === '*')) return undefined
  for (const name of names) {
    if (name === '*') throw new Error('Handoff allowlist cannot mix "*" with bot names.')
    if (!isSafeBotName(name)) throw new Error(`Invalid bot name in handoff allowlist: ${JSON.stringify(name)}`)
  }
  return names
}

export function resolveOrcaHandoffConfig(
  env: Record<string, string | undefined> = process.env,
  overrides: Partial<{ mode: string; allow: string }> = {}
): OrcaHandoffConfig {
  const mode = parseOrcaHandoffMode(overrides.mode ?? env.FOUNDRY_ORCA_HANDOFF)
  const allow = parseHandoffAllow(overrides.allow ?? env.FOUNDRY_HANDOFF_ALLOW)
  return allow ? { mode, allow } : { mode }
}

export function validateTokenResource(raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`Invalid Entra token resource URL: "${raw}"`)
  }
  // The value is passed to `az ... --resource`; keep it to a conservative URL character set (no shell metacharacters).
  if (url.protocol !== 'https:' || !/^[A-Za-z0-9:/._~-]+$/.test(raw)) {
    throw new Error(`Invalid Entra token resource URL: "${raw}"`)
  }
  return raw
}

const TRUSTED_ENDPOINT_SUFFIXES = ['.azure.com', '.azure.us', '.azure.cn']

/** Per-call endpoint overrides could redirect the Entra bearer token, so they must stay on a trusted host. */
export function assertTrustedEndpointOverride(override: string, configured?: string): void {
  const host = new URL(normalizeEndpoint(override)).hostname
  if (isLocalhostHost(host) || host === '[::1]') return
  if (configured?.trim()) {
    try {
      if (new URL(configured.trim()).hostname === host) return
    } catch {
      // fall through to suffix check
    }
  }
  if (TRUSTED_ENDPOINT_SUFFIXES.some((s) => host.endsWith(s))) return
  throw new Error(
    `Endpoint override host "${host}" is not an Azure host or the configured FOUNDRY_PROJECT_ENDPOINT host; refusing to send credentials there.`
  )
}

export function normalizeConfig(input: {
  endpoint: string
  tenantId?: string
  defaultAgent?: string
  transportPreference?: string
  capabilityPolicy?: string
  tokenResource?: string
  apiVersion?: string
  requestTimeoutMs?: number
  accessTokenOverride?: string
}): FoundryConfig {
  const endpoint = normalizeEndpoint(input.endpoint)
  const tenantId = validateTenantId(input.tenantId)
  const defaultAgent = input.defaultAgent?.trim() ? validateAgentName(input.defaultAgent) : undefined
  const tokenResource = validateTokenResource(input.tokenResource?.trim() || DEFAULT_TOKEN_RESOURCE)
  const apiVersion = input.apiVersion?.trim() || DEFAULT_API_VERSION
  const requestTimeoutMs =
    typeof input.requestTimeoutMs === 'number' && Number.isFinite(input.requestTimeoutMs) && input.requestTimeoutMs >= 1000
      ? Math.floor(input.requestTimeoutMs)
      : DEFAULT_REQUEST_TIMEOUT_MS

  return {
    endpoint,
    tenantId,
    defaultAgent,
    transportPreference: parseTransportPreference(input.transportPreference),
    capabilityPolicy: parseCapabilityPolicy(input.capabilityPolicy),
    tokenResource,
    apiVersion,
    requestTimeoutMs,
    accessTokenOverride: input.accessTokenOverride?.trim() || undefined
  }
}

export function resolveConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
  overrides: Partial<{
    endpoint: string
    tenantId: string
    defaultAgent: string
    transportPreference: string
    capabilityPolicy: string
    tokenResource: string
    apiVersion: string
    requestTimeoutMs: number
    accessTokenOverride: string
  }> = {}
): FoundryConfig {
  const endpoint = overrides.endpoint ?? env.FOUNDRY_PROJECT_ENDPOINT ?? ''
  return normalizeConfig({
    endpoint,
    tenantId: overrides.tenantId ?? env.FOUNDRY_TENANT_ID,
    defaultAgent: overrides.defaultAgent ?? env.FOUNDRY_AGENT_NAME,
    transportPreference: overrides.transportPreference ?? env.FOUNDRY_TRANSPORT,
    capabilityPolicy: overrides.capabilityPolicy ?? env.FOUNDRY_CAPABILITY_POLICY,
    tokenResource: overrides.tokenResource ?? env.FOUNDRY_TOKEN_RESOURCE,
    apiVersion: overrides.apiVersion ?? env.FOUNDRY_API_VERSION,
    requestTimeoutMs:
      overrides.requestTimeoutMs ??
      (env.FOUNDRY_TIMEOUT_MS ? Number.parseInt(env.FOUNDRY_TIMEOUT_MS, 10) : undefined),
    accessTokenOverride: overrides.accessTokenOverride ?? env.FOUNDRY_ACCESS_TOKEN
  })
}

export function toAgentsListUrl(endpoint: string, apiVersion: string = DEFAULT_API_VERSION): string {
  const base = normalizeEndpoint(endpoint)
  return `${base}/agents?api-version=${encodeURIComponent(apiVersion)}`
}

export function toWebSocketUrl(
  endpoint: string,
  agentName: string,
  apiVersion: string = DEFAULT_API_VERSION,
  agentSessionId?: string
): string {
  const base = normalizeEndpoint(endpoint)
  const safeAgent = validateAgentName(agentName)
  const wsBase = base.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:')
  const params = new URLSearchParams({ 'api-version': apiVersion })
  if (agentSessionId) {
    params.set('agent_session_id', agentSessionId)
  }
  return `${wsBase}/agents/${encodeURIComponent(safeAgent)}/endpoint/protocols/invocations_ws?${params.toString()}`
}

export function toSessionFilesUrl(
  endpoint: string,
  agentName: string,
  agentSessionId: string,
  kind: 'content' | 'list',
  remotePath: string,
  apiVersion: string = DEFAULT_API_VERSION
): string {
  const base = normalizeEndpoint(endpoint)
  const safeAgent = validateAgentName(agentName)
  const params = new URLSearchParams({ 'api-version': apiVersion, path: remotePath })
  const suffix = kind === 'content' ? 'files/content' : 'files'
  return `${base}/agents/${encodeURIComponent(safeAgent)}/endpoint/sessions/${encodeURIComponent(agentSessionId)}/${suffix}?${params.toString()}`
}

export function toHttpProtocolUrl(
  endpoint: string,
  agentName: string,
  protocol: 'invocations' | 'responses',
  apiVersion: string = DEFAULT_API_VERSION,
  agentSessionId?: string
): string {
  const base = normalizeEndpoint(endpoint)
  const safeAgent = validateAgentName(agentName)
  const params = new URLSearchParams({ 'api-version': apiVersion })
  if (agentSessionId && protocol === 'invocations') {
    params.set('agent_session_id', agentSessionId)
  }
  return `${base}/agents/${encodeURIComponent(safeAgent)}/endpoint/protocols/${protocol}?${params.toString()}`
}
