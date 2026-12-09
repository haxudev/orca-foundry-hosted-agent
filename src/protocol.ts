// Shared worker <-> components panel contract.
// Imported by src/worker.ts and src/panel.tsx; keep strictly type-only and free of Node/npm deps.

export type AuthStateKind = 'unconfigured' | 'authenticated' | 'auth-required' | 'error'

export interface PanelAgentSummary {
  name: string
  version: string
  protocols: string[]
  recommendedTransport: 'acp-ws' | 'http-invocations' | 'http-responses' | 'unsupported'
  idleTimeoutSeconds?: number
}

export interface PanelSessionSummary {
  sessionKey: string
  agentName: string
  foundrySessionId: string
  acpSessionId?: string
  transport: string
  turnCount: number
  lastActiveAt: number
  idleTimeoutSeconds: number
}

export interface PanelAuthStatus {
  state: AuthStateKind
  message: string
  remediation?: string
  tenantId?: string
  expiresOnMs?: number
  /** Which connection stage produced the state: settings, Entra credential acquisition, or agent listing. */
  stage?: 'settings' | 'credential' | 'discovery'
  /** HTTP status from Foundry when the failure is a 401 (authentication) or 403 (authorization). */
  httpStatus?: number
}

export interface PanelAcpSetupInfo {
  agentName: string
  command: string
  args: string[]
  envVars: Record<string, string>
  snippet: string
  capabilityPolicy: 'remote-only' | 'scoped-local'
}

export interface PanelSnapshot {
  configured: boolean
  endpoint: string
  tenantId: string
  defaultAgent: string
  transportPreference: 'auto' | 'acp-ws' | 'http-invocations' | 'http-responses'
  capabilityPolicy: 'remote-only' | 'scoped-local'
  auth: PanelAuthStatus
  agents: PanelAgentSummary[]
  sessions: PanelSessionSummary[]
  lastRefreshedAt: number | null
  acpSetup: PanelAcpSetupInfo
}

export interface TestPromptInput {
  agentName: string
  prompt: string
  sessionKey?: string
}

export interface TestPromptOutput {
  agentName: string
  transport: string
  sessionKey: string
  foundrySessionId: string
  text: string
  durationMs: number
}

declare module 'orca' {
  interface PluginRequests {
    'foundry.getState': {
      output: PanelSnapshot
    }
    'foundry.refresh': {
      output: PanelSnapshot
    }
    'foundry.setDefaultAgent': {
      input: { agentName: string }
      output: PanelSnapshot
    }
    'foundry.testPrompt': {
      input: TestPromptInput
      output: TestPromptOutput
    }
    'foundry.resetSession': {
      input: { sessionKey?: string }
      output: { removedCount: number; sessions: PanelSessionSummary[] }
    }
  }

  interface PluginPanelEvents {
    'foundry.stateChanged': PanelSnapshot
    'foundry.promptChunk': {
      agentName: string
      sessionKey: string
      chunk: string
    }
  }
}

export {}
