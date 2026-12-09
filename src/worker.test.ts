import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { diagnoseHttpAuthError, type TokenProvider } from './core/auth.ts'
import type { FoundryAgentSummary } from './core/discovery.ts'
import type { PanelSnapshot } from './protocol.ts'
import { createFoundryWorker } from './worker.ts'

const CONTOSO_ENDPOINT = 'https://contoso-ai.services.ai.azure.com/api/projects/demo-project'
const CONTOSO_TENANT = '00000000-0000-4000-8000-000000000001'

function createMockAuth(authenticated: boolean): TokenProvider {
  return {
    async getToken() {
      return {
        token: 'mock-access-token',
        expiresOnMs: Date.now() + 3600_000,
        tenantId: CONTOSO_TENANT,
        source: 'az-cli'
      }
    },
    async inspect() {
      if (!authenticated) {
        return {
          authenticated: false,
          tenantId: CONTOSO_TENANT,
          error: 'Azure CLI session not signed in.',
          remediation: `az login --tenant ${CONTOSO_TENANT} --scope https://ai.azure.com/.default`
        }
      }
      return {
        authenticated: true,
        source: 'az-cli',
        tenantId: CONTOSO_TENANT,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        expiresInSec: 3600
      }
    },
    clearCache() {}
  }
}

const MOCK_AGENTS: FoundryAgentSummary[] = [
  {
    id: 'agent-1',
    name: 'contoso-acp-agent',
    version: '1',
    kind: 'hosted',
    protocols: [
      { protocol: 'invocations_ws', version: 'v1' },
      { protocol: 'invocations', version: 'v1' }
    ],
    supportsAcpWs: true,
    supportsHttpInvocations: true,
    supportsHttpResponses: false,
    recommendedTransport: 'acp-ws',
    idleTimeoutSeconds: 3600
  },
  {
    id: 'agent-2',
    name: 'contoso-http-agent',
    version: '2',
    kind: 'hosted',
    protocols: [{ protocol: 'responses', version: 'v1' }],
    supportsAcpWs: false,
    supportsHttpInvocations: false,
    supportsHttpResponses: true,
    recommendedTransport: 'http-responses',
    idleTimeoutSeconds: 1800
  }
]

test('reports unconfigured state cleanly with zero capability refusals', async () => {
  const host = mockHost({ settings: {} })
  const worker = await mountWorker({ default: createFoundryWorker() }, { host })

  const state = (await worker.request('foundry.getState')) as PanelSnapshot
  assert.equal(state.configured, false)
  assert.equal(state.auth.state, 'unconfigured')
  assert.equal(state.agents.length, 0)
  assert.deepEqual(worker.refusals, [])

  await worker.deactivate()
})

test('discovers agents, sets default agent, streams ACP prompt, and resets session', async () => {
  const host = mockHost({
    settings: {
      projectEndpoint: CONTOSO_ENDPOINT,
      tenantId: CONTOSO_TENANT,
      transportPreference: 'auto',
      capabilityPolicy: 'remote-only',
      sessionIdleTimeoutSeconds: 3600
    }
  })

  const seenFoundrySessionIds: string[] = []
  const activate = createFoundryWorker({
    createAuthProvider: () => createMockAuth(true),
    discoverAgents: async () => MOCK_AGENTS,
    runWsPrompt: async (params) => {
      seenFoundrySessionIds.push(params.foundrySessionId)
      params.onChunk?.('Hello ')
      params.onChunk?.('from Foundry ACP!')
      return {
        text: 'Hello from Foundry ACP!',
        acpSessionId: 'acp-session-1',
        stopReason: 'end_turn'
      }
    }
  })

  const worker = await mountWorker({ default: activate }, { host })

  const refreshed = (await worker.request('foundry.refresh')) as PanelSnapshot
  assert.equal(refreshed.configured, true)
  assert.equal(refreshed.auth.state, 'authenticated')
  assert.equal(refreshed.agents.length, 2)
  assert.equal(refreshed.agents[0]?.name, 'contoso-acp-agent')
  assert.equal(refreshed.agents[0]?.recommendedTransport, 'acp-ws')
  assert.equal(refreshed.agents[1]?.recommendedTransport, 'http-responses')

  const afterDefault = (await worker.request('foundry.setDefaultAgent', {
    agentName: 'contoso-acp-agent'
  })) as PanelSnapshot
  assert.equal(afterDefault.defaultAgent, 'contoso-acp-agent')
  assert.equal(host.data().settings.defaultAgent, 'contoso-acp-agent')

  const turn1 = (await worker.request('foundry.testPrompt', {
    agentName: 'contoso-acp-agent',
    prompt: 'Say hello'
  })) as { text: string; foundrySessionId: string; transport: string }
  assert.equal(turn1.text, 'Hello from Foundry ACP!')
  assert.equal(turn1.transport, 'acp-ws')

  const turn2 = (await worker.request('foundry.testPrompt', {
    agentName: 'contoso-acp-agent',
    prompt: 'Second turn'
  })) as { text: string; foundrySessionId: string }
  assert.equal(turn2.foundrySessionId, turn1.foundrySessionId)
  assert.equal(seenFoundrySessionIds.length, 2)
  assert.equal(seenFoundrySessionIds[0], seenFoundrySessionIds[1])

  const chunkPosts = worker.posts.filter((p) => p.event === 'foundry.promptChunk')
  assert.equal(chunkPosts.length, 4)

  const resetResult = (await worker.request('foundry.resetSession', {})) as {
    removedCount: number
    sessions: unknown[]
  }
  assert.equal(resetResult.removedCount, 1)
  assert.equal(resetResult.sessions.length, 0)
  assert.deepEqual(worker.refusals, [])

  await worker.deactivate()
})

test('surfaces Entra ID sign-in remediation when az CLI is not authenticated', async () => {
  const host = mockHost({
    settings: {
      projectEndpoint: CONTOSO_ENDPOINT,
      tenantId: CONTOSO_TENANT
    }
  })

  const activate = createFoundryWorker({
    createAuthProvider: () => createMockAuth(false)
  })
  const worker = await mountWorker({ default: activate }, { host })

  const refreshed = (await worker.request('foundry.refresh')) as PanelSnapshot
  assert.equal(refreshed.auth.state, 'auth-required')
  assert.ok(refreshed.auth.remediation?.includes(`az login --tenant ${CONTOSO_TENANT}`))
  assert.deepEqual(worker.refusals, [])

  await worker.deactivate()
})


function assertStrictJson(value: unknown, label: string, path = '$'): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number') return assert.ok(Number.isFinite(value), `${label} ${path} is a non-finite number`)
  if (Array.isArray(value)) return value.forEach((v, i) => assertStrictJson(v, label, `${path}[${i}]`))
  assert.ok(
    typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype,
    `${label} ${path} is not a plain JSON value`
  )
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    assert.ok(v !== undefined, `${label} ${path}.${k} is undefined (non-JSON on the Orca bridge)`)
    assertStrictJson(v, label, `${path}.${k}`)
  }
}

test('every panel reply and event is strict JSON, configured or not, with optional fields absent', async () => {
  const bare: FoundryAgentSummary = { ...MOCK_AGENTS[0]!, idleTimeoutSeconds: undefined as unknown as number }
  for (const [label, settings, auth, agents] of [
    ['unconfigured', {}, createMockAuth(true), MOCK_AGENTS],
    ['no-tenant sign-in required', { projectEndpoint: CONTOSO_ENDPOINT, defaultAgent: 'x' }, createMockAuth(false), MOCK_AGENTS],
    ['authenticated, optional agent fields missing', { projectEndpoint: CONTOSO_ENDPOINT }, createMockAuth(true), [bare]]
  ] as const) {
    const host = mockHost({ settings })
    const worker = await mountWorker(
      { default: createFoundryWorker({ createAuthProvider: () => auth, discoverAgents: async () => [...agents] }) },
      { host }
    )
    assertStrictJson(await worker.request('foundry.getState'), `${label} getState`)
    assertStrictJson(await worker.request('foundry.refresh'), `${label} refresh`)
    assertStrictJson(await worker.request('foundry.getState'), `${label} getState after refresh`)
    for (const post of worker.posts) assertStrictJson(post.payload, `${label} ${post.event}`)
    await worker.deactivate()
  }
})

test('HTTP 403 discovery failure is reported as authorization with structured status and bounded tooltip', async () => {
  const host = mockHost({ settings: { projectEndpoint: CONTOSO_ENDPOINT } })
  const body = `Identity does not have permissions for Microsoft.CognitiveServices/accounts/AIServices/agents/read actions. ${'x'.repeat(600)}`
  const worker = await mountWorker(
    {
      default: createFoundryWorker({
        createAuthProvider: () => createMockAuth(true),
        discoverAgents: async () => {
          const err = new Error(diagnoseHttpAuthError(403, body).message) as Error & { status: number; remediation: string }
          err.status = 403
          err.remediation = diagnoseHttpAuthError(403, body).remediation
          throw err
        }
      })
    },
    { host }
  )
  const snap = (await worker.request('foundry.refresh')) as PanelSnapshot
  assertStrictJson(snap, 'error refresh')
  assert.equal(snap.auth.state, 'error')
  assert.equal(snap.auth.stage, 'discovery')
  assert.equal(snap.auth.httpStatus, 403)
  assert.match(snap.auth.remediation ?? '', /Azure AI User/)
  for (const call of host.callsOf('statusBar.update') as Array<{ tooltip?: string }>) {
    assert.ok((call.tooltip ?? '').length <= 256, 'status bar tooltip must stay within host limit')
  }
  await worker.deactivate()
})
