import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import type { TokenProvider } from '../src/core/auth.ts'
import { normalizeConfig } from '../src/core/config.ts'
import { discoverAgents, selectTransport } from '../src/core/discovery.ts'
import { invokeHttpAgent } from '../src/core/http-acp.ts'

const STATIC_AUTH: TokenProvider = {
  async getToken() {
    return {
      token: 'test-entra-token',
      expiresOnMs: Date.now() + 3600_000,
      source: 'env'
    }
  },
  async inspect() {
    return { authenticated: true, source: 'env', expiresInSec: 3600 }
  },
  clearCache() {}
}

test('discovers Foundry hosted agents, selects best transport, and invokes HTTP invocations & responses (JSON + SSE)', async () => {
  const seenAuthHeaders: string[] = []
  const seenSessionIds: string[] = []

  const server = http.createServer((req, res) => {
    seenAuthHeaders.push(req.headers.authorization ?? '')
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1')

    if (parsed.pathname === '/api/projects/demo/agents' && parsed.searchParams.get('api-version') === 'v1') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          data: [
            {
              id: 'a1',
              name: 'contoso-acp',
              versions: {
                latest: {
                  version: '3',
                  definition: {
                    kind: 'hosted',
                    container_protocol_versions: [
                      { protocol: 'invocations_ws', version: 'v1' },
                      { protocol: 'invocations', version: 'v1' }
                    ],
                    idle_timeout_seconds: 3600
                  }
                }
              }
            },
            {
              id: 'a2',
              name: 'contoso-http',
              versions: {
                latest: {
                  version: '1',
                  definition: {
                    kind: 'hosted',
                    container_protocol_versions: [
                      { protocol: 'invocations', version: 'v1' },
                      { protocol: 'responses', version: 'v1' }
                    ],
                    idle_timeout_seconds: 1800
                  }
                }
              }
            }
          ]
        })
      )
      return
    }

    if (parsed.pathname === '/api/projects/demo/agents/contoso-http/endpoint/protocols/invocations') {
      seenSessionIds.push(parsed.searchParams.get('agent_session_id') ?? '')
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: {"delta":"Hello "}\n\n')
      res.write('data: {"delta":"from SSE!"}\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }

    if (parsed.pathname === '/api/projects/demo/agents/contoso-http/endpoint/protocols/responses') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          output_text: 'Hello from responses JSON!'
        })
      )
      return
    }

    res.writeHead(404)
    res.end('not found')
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  try {
    const config = normalizeConfig({
      endpoint: `http://127.0.0.1:${port}/api/projects/demo`
    })

    const agents = await discoverAgents(config, STATIC_AUTH)
    assert.equal(agents.length, 2)
    assert.equal(agents[0]?.name, 'contoso-acp')
    assert.equal(agents[0]?.recommendedTransport, 'acp-ws')
    assert.equal(agents[1]?.name, 'contoso-http')
    assert.equal(agents[1]?.recommendedTransport, 'http-invocations')

    assert.equal(selectTransport(agents[0]!, 'auto'), 'acp-ws')
    assert.equal(selectTransport(agents[0]!, 'http-invocations'), 'http-invocations')
    assert.equal(selectTransport(agents[1]!, 'http-responses'), 'http-responses')

    const sseChunks: string[] = []
    const sseResult = await invokeHttpAgent({
      config,
      auth: STATIC_AUTH,
      agentName: 'contoso-http',
      protocol: 'invocations',
      prompt: 'hi sse',
      foundrySessionId: 'sticky-session-42',
      onChunk: (c) => sseChunks.push(c)
    })
    assert.equal(sseResult.text, 'Hello from SSE!')
    assert.deepEqual(sseChunks, ['Hello ', 'from SSE!'])
    assert.equal(seenSessionIds[0], 'sticky-session-42')

    const jsonResult = await invokeHttpAgent({
      config,
      auth: STATIC_AUTH,
      agentName: 'contoso-http',
      protocol: 'responses',
      prompt: 'hi json',
      foundrySessionId: 'sticky-session-42'
    })
    assert.equal(jsonResult.text, 'Hello from responses JSON!')

    assert.ok(seenAuthHeaders.every((h) => h === 'Bearer test-entra-token'))
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
