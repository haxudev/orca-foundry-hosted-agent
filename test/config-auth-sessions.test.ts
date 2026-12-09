import assert from 'node:assert/strict'
import test from 'node:test'
import { diagnoseHttpAuthError, redactSecret } from '../src/core/auth.ts'
import {
  normalizeConfig,
  normalizeEndpoint,
  resolveConfigFromEnv,
  toAgentsListUrl,
  toHttpProtocolUrl,
  toWebSocketUrl,
  validateAgentName,
  validateTenantId
} from '../src/core/config.ts'
import { MemorySessionStorage, SessionManager } from '../src/core/sessions.ts'

test('endpoint, tenant, and agent name validation rejects unsafe inputs', () => {
  assert.equal(
    normalizeEndpoint('https://contoso.services.ai.azure.com/api/projects/demo///'),
    'https://contoso.services.ai.azure.com/api/projects/demo'
  )
  assert.equal(normalizeEndpoint('http://127.0.0.1:8787/api/projects/local'), 'http://127.0.0.1:8787/api/projects/local')
  assert.throws(() => normalizeEndpoint('http://contoso.services.ai.azure.com/api/projects/demo'), /https:\/\//)
  assert.throws(() => normalizeEndpoint('https://user:pass@contoso.services.ai.azure.com/api/projects/demo'), /credentials/)

  assert.equal(validateTenantId('00000000-0000-4000-8000-000000000001'), '00000000-0000-4000-8000-000000000001')
  assert.equal(validateTenantId('contoso.onmicrosoft.com'), 'contoso.onmicrosoft.com')
  assert.throws(() => validateTenantId('bad tenant; rm -rf /'), /Invalid Entra tenant/)

  assert.equal(validateAgentName('contoso-acp-agent'), 'contoso-acp-agent')
  assert.throws(() => validateAgentName('../escape'), /Invalid Foundry agent name/)
})

test('URL builders produce exact Foundry v1 paths and session query parameters', () => {
  const endpoint = 'https://contoso.services.ai.azure.com/api/projects/demo'
  assert.equal(
    toAgentsListUrl(endpoint, 'v1'),
    'https://contoso.services.ai.azure.com/api/projects/demo/agents?api-version=v1'
  )
  assert.equal(
    toWebSocketUrl(endpoint, 'contoso-acp', 'v1', 'sess-123'),
    'wss://contoso.services.ai.azure.com/api/projects/demo/agents/contoso-acp/endpoint/protocols/invocations_ws?api-version=v1&agent_session_id=sess-123'
  )
  assert.equal(
    toHttpProtocolUrl(endpoint, 'contoso-http', 'invocations', 'v1', 'sess-123'),
    'https://contoso.services.ai.azure.com/api/projects/demo/agents/contoso-http/endpoint/protocols/invocations?api-version=v1&agent_session_id=sess-123'
  )
  assert.equal(
    toHttpProtocolUrl(endpoint, 'contoso-http', 'responses', 'v1', 'sess-123'),
    'https://contoso.services.ai.azure.com/api/projects/demo/agents/contoso-http/endpoint/protocols/responses?api-version=v1'
  )
})

test('resolveConfigFromEnv defaults to remote-only policy and auto transport', () => {
  const cfg = resolveConfigFromEnv({
    FOUNDRY_PROJECT_ENDPOINT: 'https://contoso.services.ai.azure.com/api/projects/demo',
    FOUNDRY_AGENT_NAME: 'contoso-acp'
  })
  assert.equal(cfg.capabilityPolicy, 'remote-only')
  assert.equal(cfg.transportPreference, 'auto')
  assert.equal(cfg.apiVersion, 'v1')
  assert.equal(cfg.tokenResource, 'https://ai.azure.com')

  const custom = normalizeConfig({
    endpoint: cfg.endpoint,
    capabilityPolicy: 'scoped-local',
    transportPreference: 'http-responses'
  })
  assert.equal(custom.capabilityPolicy, 'scoped-local')
  assert.equal(custom.transportPreference, 'http-responses')
})

test('token redaction and HTTP 401/403 cross-tenant auth diagnostics', () => {
  const fakeJwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature1234567890'
  const redacted = redactSecret(`Authorization: Bearer ${fakeJwt}`)
  assert.ok(!redacted.includes('eyJhbGciOiJSUzI1NiJ9'))
  assert.ok(redacted.includes('[REDACTED]'))

  const d401 = diagnoseHttpAuthError(401, 'Unauthorized', 'contoso-tenant')
  assert.ok(d401.remediation.includes('--tenant contoso-tenant'))

  const d403 = diagnoseHttpAuthError(403, 'Forbidden', 'contoso-tenant')
  assert.ok(d403.message.includes('403'))
  assert.ok(d403.remediation.includes('Azure AI User'))
})

test('SessionManager keeps sticky agent_session_id, increments turns, and rotates after idle TTL', async () => {
  let now = 1_700_000_000_000
  const storage = new MemorySessionStorage()
  const mgr = new SessionManager(storage, { now: () => now, safetyMarginMs: 0 })

  const first = await mgr.getOrCreate({
    sessionKey: 'chat:1',
    agentName: 'contoso-acp',
    protocol: 'acp-ws',
    idleTimeoutSeconds: 60
  })
  assert.equal(first.rotated, true)
  assert.equal(first.reason, 'new')
  assert.equal(first.record.turnCount, 0)

  await mgr.touch('chat:1', 'acp-remote-1')

  now += 30_000 // within 60s TTL
  const second = await mgr.getOrCreate({
    sessionKey: 'chat:1',
    agentName: 'contoso-acp',
    protocol: 'acp-ws',
    idleTimeoutSeconds: 60
  })
  assert.equal(second.rotated, false)
  assert.equal(second.record.foundrySessionId, first.record.foundrySessionId)
  assert.equal(second.record.acpSessionId, 'acp-remote-1')
  assert.equal(second.record.turnCount, 1)

  now += 120_000 // past 60s TTL -> must rotate
  const third = await mgr.getOrCreate({
    sessionKey: 'chat:1',
    agentName: 'contoso-acp',
    protocol: 'acp-ws',
    idleTimeoutSeconds: 60
  })
  assert.equal(third.rotated, true)
  assert.equal(third.reason, 'expired')
  assert.notEqual(third.record.foundrySessionId, first.record.foundrySessionId)

  const removed = await mgr.reset('chat:1')
  assert.equal(removed, true)
  assert.equal((await mgr.list()).length, 0)
})

test('toWireJson strips undefined, rejects non-JSON, and clampText bounds tooltips', async () => {
  const { toWireJson, clampText } = await import('../src/core/json.ts')
  assert.deepEqual(toWireJson({ a: 1, b: undefined, c: [undefined, { d: undefined, e: 'x' }] }), { a: 1, c: [null, { e: 'x' }] })
  assert.throws(() => toWireJson({ n: Number.NaN }), /\$\.n/)
  assert.throws(() => toWireJson({ f: () => 1 }), /function/)
  const cyc: Record<string, unknown> = {}
  cyc.self = cyc
  assert.throws(() => toWireJson(cyc), /Circular/)
  assert.equal(clampText('a'.repeat(1000), 256).length, 256)
  assert.equal(clampText('  short \n text ', 256), 'short text')
})

test('az CLI failures and 403/401 get distinct actionable remediation', async () => {
  const { diagnoseAzCliFailure } = await import('../src/core/auth.ts')
  assert.equal(diagnoseAzCliFailure("'az' is not recognized", 'https://ai.azure.com').kind, 'missing-cli')
  assert.equal(diagnoseAzCliFailure("Please run 'az login' to setup account.", 'https://ai.azure.com').kind, 'login-required')
  assert.equal(diagnoseAzCliFailure('AADSTS90002: Tenant not found', 'https://ai.azure.com', 'contoso').kind, 'tenant-mismatch')
  assert.equal(
    diagnoseAzCliFailure("Tenant shouldn't be specified for managed identity account", 'https://ai.azure.com', 'contoso').kind,
    'managed-identity-tenant'
  )
  const d403 = diagnoseHttpAuthError(403, 'Microsoft.CognitiveServices/accounts/AIServices/agents/read denied')
  assert.match(d403.message, /not authorized/)
  assert.match(d403.remediation, /AIServices\/agents\/read/)
  assert.match(diagnoseHttpAuthError(401, 'x').message, /token rejected/)
})
