import assert from 'node:assert/strict'
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'
import { parseBridgeArgs } from '../src/bridge/cli.ts'
import type { TokenProvider } from '../src/core/auth.ts'
import { assertTrustedEndpointOverride, normalizeConfig } from '../src/core/config.ts'
import { invokeHttpAgent } from '../src/core/http-acp.ts'
import { runAcpWsPrompt } from '../src/core/ws-acp.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = fs.existsSync(path.resolve(__dirname, '..', 'orca-plugin.json'))
  ? path.resolve(__dirname, '..')
  : path.resolve(__dirname, '..', '..')
const BRIDGE_BIN = path.join(ROOT_DIR, 'dist', 'acp-bridge.mjs')

const STATIC_AUTH: TokenProvider = {
  async getToken() {
    return { token: 'reg-token', expiresOnMs: Date.now() + 3600_000, source: 'env' }
  },
  async inspect() {
    return { authenticated: true, source: 'env', expiresInSec: 3600 }
  },
  clearCache() {}
}

function sseResponse(events: string[]): typeof fetch {
  return (async () =>
    new Response(events.join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })) as typeof fetch
}

test('SSE: only visible output text is streamed, whitespace is preserved, and failures surface', async () => {
  const config = normalizeConfig({ endpoint: 'https://acct.services.ai.azure.com/api/projects/p' })
  const chunks: string[] = []
  const result = await invokeHttpAgent({
    config,
    agentName: 'a',
    protocol: 'responses',
    auth: STATIC_AUTH,
    prompt: 'x',
    onChunk: (c) => chunks.push(c),
    fetchImpl: sseResponse([
      'data: {"type":"response.created","response":{"id":"resp_1"}}\n\n',
      'data: {"type":"response.reasoning_summary_text.delta","delta":"SECRET THINKING"}\n\n',
      'data: {"type":"response.output_text.delta","item_id":"i1","content_index":0,"delta":"Hello"}\n\n',
      'data: {"type":"response.output_text.delta","item_id":"i1","content_index":0,"delta":" world"}\n\n',
      'data: {"type":"response.output_text.done","item_id":"i1","content_index":0,"text":"Hello world"}\n\n',
      'data: {"type":"response.output_text.done","item_id":"i2","content_index":0,"text":"!"}\n\n',
      'data: [DONE]\n\n'
    ])
  })
  assert.equal(result.text, 'Hello world!')
  assert.deepEqual(chunks, ['Hello', ' world', '!'])
  assert.equal(result.responseId, 'resp_1')

  const plain = await invokeHttpAgent({
    config,
    agentName: 'a',
    protocol: 'invocations',
    auth: STATIC_AUTH,
    prompt: 'x',
    fetchImpl: sseResponse(['data: foo\n\n', 'data:  bar \n\n'])
  })
  assert.equal(plain.text, 'foo bar ')

  await assert.rejects(
    invokeHttpAgent({
      config,
      agentName: 'a',
      protocol: 'responses',
      auth: STATIC_AUTH,
      prompt: 'x',
      fetchImpl: sseResponse([
        'data: {"type":"response.output_text.delta","delta":"partial"}\n\n',
        'data: {"type":"response.failed","response":{"error":{"message":"model exploded"}}}\n\n'
      ])
    }),
    /model exploded/
  )
})

test('token resource and per-call endpoint overrides cannot redirect or inject into credential flows', () => {
  const base = { endpoint: 'https://acct.services.ai.azure.com/api/projects/p' }
  assert.throws(() => normalizeConfig({ ...base, tokenResource: 'https://x.example.com/&calc' }), /token resource/)
  assert.throws(() => normalizeConfig({ ...base, tokenResource: 'https://x.example.com/"&whoami' }), /token resource/)
  assert.equal(normalizeConfig({ ...base, tokenResource: 'https://ai.azure.com' }).tokenResource, 'https://ai.azure.com')

  const configured = 'https://custom.example.org/api/projects/p'
  assert.doesNotThrow(() => assertTrustedEndpointOverride('https://other.services.ai.azure.com/api/projects/q', configured))
  assert.doesNotThrow(() => assertTrustedEndpointOverride('https://custom.example.org/api/projects/z', configured))
  assert.doesNotThrow(() => assertTrustedEndpointOverride('http://127.0.0.1:9/api/projects/z', undefined))
  assert.throws(() => assertTrustedEndpointOverride('https://evil.example.net/api/projects/q', configured), /refusing/)
  assert.throws(() => assertTrustedEndpointOverride('https://x.azure.com.evil.net/p', undefined), /refusing/)
})

test('bridge CLI rejects invalid or unknown flags instead of silently ignoring them', () => {
  assert.throws(() => parseBridgeArgs(['--transport', 'bogus']), /Invalid --transport/)
  assert.throws(() => parseBridgeArgs(['--policy', 'yolo']), /Invalid --policy/)
  assert.throws(() => parseBridgeArgs(['--idle-timeout', '5']), /Unknown argument/)
  assert.throws(() => parseBridgeArgs(['--agent']), /requires a value/)
  const ok = parseBridgeArgs(['--profile', 'acp', '--agent', 'a', '--policy', 'scoped-local'])
  assert.equal(ok.agentName, 'a')
  assert.equal(ok.policy, 'scoped-local')
})

function startBridge(args: string[]): {
  child: ChildProcessWithoutNullStreams
  lines: Array<Record<string, unknown>>
  send: (m: Record<string, unknown>) => void
  waitFor: (pred: () => boolean) => Promise<void>
  exited: Promise<number | null>
} {
  const child = spawn(process.execPath, [BRIDGE_BIN, ...args], {
    env: { ...process.env, FOUNDRY_ACCESS_TOKEN: 'reg-token' },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  const lines: Array<Record<string, unknown>> = []
  let buffer = ''
  child.stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8')
    let idx: number
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim()
      buffer = buffer.slice(idx + 1)
      if (line) lines.push(JSON.parse(line) as Record<string, unknown>)
    }
  })
  child.stderr.resume()
  const exited = new Promise<number | null>((resolve) => child.once('close', (code) => resolve(code)))
  return {
    child,
    lines,
    send: (m) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`),
    waitFor: async (pred) => {
      const deadline = Date.now() + 8000
      while (!pred()) {
        if (Date.now() > deadline) throw new Error(`timeout; got ${JSON.stringify(lines)}`)
        await new Promise((r) => setTimeout(r, 25))
      }
    },
    exited
  }
}

const agentList = (protocols: string[]): string =>
  JSON.stringify({
    data: [
      {
        id: 'a1',
        name: 'reg-agent',
        versions: {
          latest: {
            version: '1',
            definition: {
              kind: 'hosted',
              container_protocol_versions: protocols.map((protocol) => ({ protocol, version: 'v1' }))
            }
          }
        }
      }
    ]
  })

test('bridge over acp-ws: session/cancel bypasses the running prompt, and stdin EOF aborts a hung prompt', async () => {
  const httpServer = http.createServer((req, res) => {
    if (req.url?.includes('/agents?')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(agentList(['invocations_ws']))
      return
    }
    res.writeHead(404).end()
  })
  const wss = new WebSocketServer({ server: httpServer })
  const cancelled: string[] = []
  let heldPromptId: number | undefined
  wss.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as { id?: number; method?: string; params?: { sessionId?: string } }
      if (msg.method === 'initialize') socket.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }))
      else if (msg.method === 'session/new') socket.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's1' } }))
      else if (msg.method === 'session/prompt') heldPromptId = msg.id
      else if (msg.method === 'session/cancel') {
        cancelled.push(msg.params?.sessionId ?? '')
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: heldPromptId, result: { stopReason: 'cancelled' } }))
      }
    })
  })
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  const { port } = httpServer.address() as AddressInfo
  const endpoint = `http://127.0.0.1:${port}/api/projects/demo`

  try {
    const b = startBridge(['--endpoint', endpoint, '--agent', 'reg-agent'])
    b.send({ id: 1, method: 'initialize', params: { protocolVersion: 1 } })
    b.send({ id: 2, method: 'session/new', params: { cwd: '.' } })
    await b.waitFor(() => b.lines.some((m) => m.id === 2))
    b.send({ id: 3, method: 'session/prompt', params: { sessionId: 's1', prompt: [{ type: 'text', text: 'long' }] } })
    await b.waitFor(() => heldPromptId === 3)
    b.send({ method: 'session/cancel', params: { sessionId: 's1' } })
    await b.waitFor(() => b.lines.some((m) => m.id === 3))
    assert.deepEqual(cancelled, ['s1'])
    assert.equal((b.lines.find((m) => m.id === 3) as { result: { stopReason: string } }).result.stopReason, 'cancelled')

    // Hung prompt + EOF: the process must exit promptly instead of waiting for the prompt.
    heldPromptId = undefined
    b.send({ id: 4, method: 'session/prompt', params: { sessionId: 's1', prompt: [{ type: 'text', text: 'hang' }] } })
    await b.waitFor(() => heldPromptId === 4)
    b.child.stdin.end()
    const code = await Promise.race([
      b.exited,
      new Promise<string>((r) => setTimeout(() => r('hung'), 6000))
    ])
    if (code === 'hung') b.child.kill()
    assert.equal(code, 0)
  } finally {
    for (const c of wss.clients) c.terminate()
    httpServer.closeAllConnections()
    await new Promise<void>((resolve) => wss.close(() => httpServer.close(() => resolve())))
  }
})

test('bridge over HTTP invocations: ACP sessions get distinct Foundry sessions and cancel yields stopReason=cancelled', async () => {
  const seen: Array<{ session: string | null; input: string }> = []
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname.endsWith('/agents')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(agentList(['invocations']))
      return
    }
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const input = (JSON.parse(body) as { input: string }).input
      seen.push({ session: url.searchParams.get('agent_session_id'), input })
      if (input === 'hang') return // held open until the client aborts
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ output_text: `echo ${input}` }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  try {
    const b = startBridge(['--endpoint', `http://127.0.0.1:${port}/api/projects/demo`, '--agent', 'reg-agent'])
    b.send({ id: 1, method: 'initialize', params: { protocolVersion: 1 } })
    b.send({ id: 2, method: 'session/new', params: { cwd: '.' } })
    b.send({ id: 3, method: 'session/new', params: { cwd: '.' } })
    await b.waitFor(() => b.lines.some((m) => m.id === 3))
    const sid = (id: number): string => (b.lines.find((m) => m.id === id) as { result: { sessionId: string } }).result.sessionId
    const [s1, s2] = [sid(2), sid(3)]
    b.send({ id: 4, method: 'session/prompt', params: { sessionId: s1, prompt: [{ type: 'text', text: 'one' }] } })
    b.send({ id: 5, method: 'session/prompt', params: { sessionId: s2, prompt: [{ type: 'text', text: 'two' }] } })
    await b.waitFor(() => b.lines.some((m) => m.id === 5))
    const one = seen.find((s) => s.input === 'one')
    const two = seen.find((s) => s.input === 'two')
    assert.ok(one?.session && two?.session)
    assert.notEqual(one.session, two.session)

    b.send({ id: 6, method: 'session/prompt', params: { sessionId: s1, prompt: [{ type: 'text', text: 'hang' }] } })
    await b.waitFor(() => seen.some((s) => s.input === 'hang'))
    b.send({ method: 'session/cancel', params: { sessionId: s1 } })
    await b.waitFor(() => b.lines.some((m) => m.id === 6))
    assert.equal((b.lines.find((m) => m.id === 6) as { result: { stopReason: string } }).result.stopReason, 'cancelled')

    b.send({ id: 7, method: 'session/prompt', params: { sessionId: 'nope', prompt: [] } })
    await b.waitFor(() => b.lines.some((m) => m.id === 7))
    assert.ok((b.lines.find((m) => m.id === 7) as { error?: unknown }).error)
    b.child.stdin.end()
    await b.exited
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('bridge reports an unsupported/missing agent as a JSON-RPC error instead of hanging or guessing acp-ws', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(agentList(['mcp']))
    void req
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  try {
    const b = startBridge(['--endpoint', `http://127.0.0.1:${port}/api/projects/demo`, '--agent', 'reg-agent'])
    b.send({ id: 1, method: 'initialize', params: { protocolVersion: 1 } })
    await b.waitFor(() => b.lines.some((m) => m.id === 1))
    assert.match(String((b.lines[0] as { error?: { message?: string } }).error?.message), /supported protocol/)
    b.child.stdin.end()
    await b.exited
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('runAcpWsPrompt: prompts outlive requestTimeoutMs, and abort sends session/cancel and returns cancelled', async () => {
  const httpServer = http.createServer()
  const wss = new WebSocketServer({ server: httpServer })
  const methods: string[] = []
  wss.on('connection', (socket) => {
    let promptId: number | undefined
    let mode = 'slow'
    socket.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as { id?: number; method?: string; params?: { prompt?: Array<{ text: string }> } }
      methods.push(String(msg.method))
      if (msg.method === 'initialize') socket.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }))
      else if (msg.method === 'session/new') socket.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's' } }))
      else if (msg.method === 'session/prompt') {
        promptId = msg.id
        mode = msg.params?.prompt?.[0]?.text ?? ''
        if (mode === 'slow') {
          setTimeout(() => {
            socket.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }))
          }, 1500)
        }
      } else if (msg.method === 'session/cancel') {
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'cancelled' } }))
      }
    })
  })
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  const { port } = httpServer.address() as AddressInfo
  const config = normalizeConfig({ endpoint: `http://127.0.0.1:${port}/api/projects/demo`, requestTimeoutMs: 1000 })
  const base = { config, agentName: 'reg-agent', auth: STATIC_AUTH, foundrySessionId: 'fs1' }
  try {
    const slow = await runAcpWsPrompt({ ...base, prompt: 'slow' })
    assert.equal(slow.stopReason, 'end_turn')

    const ac = new AbortController()
    const pending = runAcpWsPrompt({ ...base, prompt: 'hang', signal: ac.signal })
    while (!methods.includes('session/prompt') || methods.filter((m) => m === 'session/prompt').length < 2) {
      await new Promise((r) => setTimeout(r, 20))
    }
    ac.abort()
    const res = await pending
    assert.equal(res.stopReason, 'cancelled')
    assert.ok(methods.includes('session/cancel'))
  } finally {
    for (const c of wss.clients) c.terminate()
    httpServer.closeAllConnections()
    await new Promise<void>((resolve) => wss.close(() => httpServer.close(() => resolve())))
  }
})
