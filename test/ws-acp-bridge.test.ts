import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'
import { evaluateServerRequest, sanitizeInitializeParams } from '../src/bridge/policy.ts'
import type { TokenProvider } from '../src/core/auth.ts'
import { normalizeConfig } from '../src/core/config.ts'
import { runAcpWsPrompt } from '../src/core/ws-acp.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = fs.existsSync(path.resolve(__dirname, '..', 'orca-plugin.json'))
  ? path.resolve(__dirname, '..')
  : path.resolve(__dirname, '..', '..')
const BRIDGE_BIN = path.join(ROOT_DIR, 'dist', 'acp-bridge.mjs')

const STATIC_AUTH: TokenProvider = {
  async getToken() {
    return {
      token: 'ws-test-token',
      expiresOnMs: Date.now() + 3600_000,
      source: 'env'
    }
  },
  async inspect() {
    return { authenticated: true, source: 'env', expiresInSec: 3600 }
  },
  clearCache() {}
}

test('capability policy strips fs/terminal under remote-only and blocks privileged remote requests', () => {
  const sanitized = sanitizeInitializeParams(
    {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: true },
        terminal: true,
        customFlag: true
      }
    },
    'remote-only'
  )
  const caps = sanitized.clientCapabilities as Record<string, unknown>
  assert.equal('fs' in caps, false)
  assert.equal('terminal' in caps, false)
  assert.equal(caps.customFlag, true)

  const blocked = evaluateServerRequest(
    { jsonrpc: '2.0', id: 7, method: 'fs/read_text_file', params: { path: '/etc/passwd' } },
    'remote-only'
  )
  assert.ok(blocked?.error)
  assert.equal(blocked?.error?.code, -32601)

  const allowed = evaluateServerRequest(
    { jsonrpc: '2.0', id: 8, method: 'fs/read_text_file', params: { path: 'README.md' } },
    'scoped-local'
  )
  assert.equal(allowed, null)
})

test('zero-dependency RFC 6455 client speaks native ACP over invocations_ws and streams updates', async () => {
  let receivedAuth = ''
  let receivedSessionId = ''
  let receivedInitCaps: Record<string, unknown> = {}

  const httpServer = http.createServer()
  const wss = new WebSocketServer({ server: httpServer })

  wss.on('connection', (socket, req) => {
    receivedAuth = req.headers.authorization ?? ''
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    receivedSessionId = url.searchParams.get('agent_session_id') ?? ''

    socket.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as {
        id?: number | string
        method?: string
        params?: Record<string, unknown>
      }

      if (msg.method === 'initialize') {
        receivedInitCaps = (msg.params?.clientCapabilities as Record<string, unknown>) ?? {}
        socket.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: 1, agentCapabilities: { loadSession: true } }
          })
        )
      } else if (msg.method === 'session/new') {
        socket.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { sessionId: 'foundry-acp-session-99' }
          })
        )
      } else if (msg.method === 'session/prompt') {
        // Test server ping + streamed agent_message_chunk notifications
        socket.ping()
        socket.send(
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'foundry-acp-session-99',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Native ' }
              }
            }
          })
        )
        socket.send(
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'foundry-acp-session-99',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'ACP works!' }
              }
            }
          })
        )
        socket.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { stopReason: 'end_turn' }
          })
        )
      }
    })
  })

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  const { port } = httpServer.address() as AddressInfo

  try {
    const config = normalizeConfig({
      endpoint: `http://127.0.0.1:${port}/api/projects/demo`
    })
    const chunks: string[] = []
    const res = await runAcpWsPrompt({
      config,
      auth: STATIC_AUTH,
      agentName: 'contoso-acp',
      prompt: 'Ping ACP',
      foundrySessionId: 'sticky-ws-7',
      onChunk: (c) => chunks.push(c)
    })

    assert.equal(receivedAuth, 'Bearer ws-test-token')
    assert.equal(receivedSessionId, 'sticky-ws-7')
    assert.deepEqual(receivedInitCaps, {})
    assert.equal(res.text, 'Native ACP works!')
    assert.equal(res.acpSessionId, 'foundry-acp-session-99')
    assert.deepEqual(chunks, ['Native ', 'ACP works!'])
  } finally {
    for (const client of wss.clients) client.terminate()
    httpServer.closeAllConnections()
    await new Promise<void>((resolve) => wss.close(() => httpServer.close(() => resolve())))
  }
})

test('bundled dist/acp-bridge.mjs supports --version probe and end-to-end NDJSON ACP stdio passthrough', async () => {
  // 1. CLI --version probe
  const verOut = await new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, [BRIDGE_BIN, '--version'], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (d) => (out += d.toString()))
    child.on('error', reject)
    child.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(`exit ${code}`))))
  })
  assert.ok(verOut.includes('foundry-hosted-agents-acp-bridge'))

  // 2. Live NDJSON stdio session against local mock Foundry discovery + WS server
  const httpServer = http.createServer((req, res) => {
    if (req.url?.includes('/agents?api-version=v1')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          data: [
            {
              id: 'a1',
              name: 'contoso-acp',
              versions: {
                latest: {
                  version: '1',
                  definition: {
                    kind: 'hosted',
                    container_protocol_versions: [{ protocol: 'invocations_ws', version: 'v1' }]
                  }
                }
              }
            }
          ]
        })
      )
      return
    }
    res.writeHead(404)
    res.end()
  })

  const wss = new WebSocketServer({ server: httpServer })
  wss.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as { id?: number; method?: string; params?: Record<string, unknown> }
      if (msg.method === 'initialize') {
        const caps = (msg.params?.clientCapabilities ?? {}) as Record<string, unknown>
        assert.equal('fs' in caps, false, 'remote-only must strip fs capability')
        assert.equal('terminal' in caps, false, 'remote-only must strip terminal capability')
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }))
      } else if (msg.method === 'session/new') {
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'bridge-sess-1' } }))
      } else if (msg.method === 'session/prompt') {
        socket.send(
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'bridge-sess-1',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Bridge E2E OK' } }
            }
          })
        )
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }))
      }
    })
  })

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  const { port } = httpServer.address() as AddressInfo

  try {
    const child = spawn(
      process.execPath,
      [BRIDGE_BIN, '--endpoint', `http://127.0.0.1:${port}/api/projects/demo`, '--agent', 'contoso-acp'],
      {
        env: { ...process.env, FOUNDRY_ACCESS_TOKEN: 'e2e-token' },
        stdio: ['pipe', 'pipe', 'pipe']
      }
    )

    const lines: Record<string, unknown>[] = []
    let buffer = ''
    let wake: (() => void) | null = null

    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      let idx: number
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (line) {
          lines.push(JSON.parse(line) as Record<string, unknown>)
          wake?.()
        }
      }
    })

    const waitFor = async (predicate: () => boolean): Promise<void> => {
      const deadline = Date.now() + 8000
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for bridge messages. Got: ${JSON.stringify(lines)}`)
        await new Promise<void>((resolve) => {
          wake = resolve
          setTimeout(resolve, 100)
        })
      }
    }

    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true }, terminal: true } }
      })}\n`
    )
    await waitFor(() => lines.some((m) => m.id === 1))

    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '.' } })}\n`)
    await waitFor(() => lines.some((m) => m.id === 2))

    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'session/prompt',
        params: { sessionId: 'bridge-sess-1', prompt: [{ type: 'text', text: 'hello' }] }
      })}\n`
    )
    await waitFor(() => lines.some((m) => m.id === 3))

    assert.ok(lines.some((m) => m.method === 'session/update'))
    const promptReply = lines.find((m) => m.id === 3) as { result?: { stopReason?: string } }
    assert.equal(promptReply.result?.stopReason, 'end_turn')

    child.stdin.end()
    await new Promise<void>((resolve) => child.once('close', () => resolve()))
  } finally {
    for (const client of wss.clients) client.terminate()
    httpServer.closeAllConnections()
    await new Promise<void>((resolve) => wss.close(() => httpServer.close(() => resolve())))
  }
})
