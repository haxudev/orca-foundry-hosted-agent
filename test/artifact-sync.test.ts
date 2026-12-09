import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { WebSocketServer } from 'ws'
import { FoundryAcpStdioBridge } from '../src/bridge/cli.ts'
import {
  extractArtifactRefs,
  extractWorkspaceHints,
  mapArtifactRef,
  resolveLocalTarget,
  syncReferencedArtifacts
} from '../src/core/artifacts.ts'
import type { TokenProvider } from '../src/core/auth.ts'
import { normalizeConfig } from '../src/core/config.ts'
import type { JsonRpcMessage } from '../src/core/ws-acp.ts'

const AUTH: TokenProvider = {
  async getToken() {
    return { token: 'artifact-test-token', expiresOnMs: Date.now() + 3600_000, source: 'env' }
  },
  async inspect() {
    return { authenticated: true, source: 'env', expiresInSec: 3600 }
  },
  clearCache() {}
}

// Bytes 0..255 twice plus a ZIP local-file-header magic: corrupts if treated as UTF-8 text.
const BINARY = Buffer.concat([
  Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  Buffer.from(Array.from({ length: 512 }, (_, i) => i % 256))
])

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'foundry-artifacts-'))
}

interface FakeSession {
  files: Map<string, Buffer>
  dirs: string[]
}

function fakeFetch(session: FakeSession, seen: string[] = []): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
    const remote = url.searchParams.get('path') ?? ''
    seen.push(`${url.pathname.endsWith('/files/content') ? 'GET' : 'LIST'} ${remote}`)
    if (url.pathname.endsWith('/files/content')) {
      const data = session.files.get(remote)
      if (!data) return new Response('{"error":{"code":"not_found"}}', { status: 404 })
      return new Response(new Uint8Array(data), { status: 200, headers: { 'content-type': 'application/octet-stream' } })
    }
    return Response.json({
      path: remote,
      entries: session.dirs.map((name) => ({ name, size: 4096, is_directory: true, modified_time: 0 })),
      has_more: false
    })
  }) as typeof fetch
}

const config = normalizeConfig({ endpoint: 'https://example.services.ai.azure.com/api/projects/demo' })

test('extractArtifactRefs finds markdown links and sandbox paths but not urls prose', () => {
  const refs = extractArtifactRefs(
    [
      '[下载PPT](report_sample.pptx) and ![chart](out/chart.png)',
      '[site](https://example.com/page.html) [enc](My%20Deck.pptx) [anchor](#top)',
      'Saved /home/session/workspaces/bot-1a2b3c4d/report.pdf done.'
    ].join('\n')
  )
  assert.ok(refs.includes('report_sample.pptx'))
  assert.ok(refs.includes('out/chart.png'))
  assert.ok(refs.includes('My Deck.pptx'))
  assert.ok(refs.includes('/home/session/workspaces/bot-1a2b3c4d/report.pdf'))
  assert.ok(refs.includes('https://example.com/page.html'))
  assert.equal(mapArtifactRef('https://example.com/page.html', []), null)
  assert.deepEqual(extractWorkspaceHints('x /home/session/workspaces/bot-1a2b3c4d/a.txt'), ['bot-1a2b3c4d'])
})

test('mapArtifactRef maps relative and absolute sandbox paths and rejects unsafe ones', () => {
  assert.deepEqual(mapArtifactRef('deck.pptx', ['bot-1']), {
    localRel: 'deck.pptx',
    remoteCandidates: ['workspaces/bot-1/deck.pptx', 'deck.pptx']
  })
  assert.deepEqual(mapArtifactRef('./out\\a.xlsx', []), { localRel: 'out/a.xlsx', remoteCandidates: ['out/a.xlsx'] })
  assert.deepEqual(mapArtifactRef('/home/session/workspaces/bot-1/out/a.docx', []), {
    localRel: 'out/a.docx',
    remoteCandidates: ['workspaces/bot-1/out/a.docx']
  })
  assert.deepEqual(mapArtifactRef('/home/session/notes.md', []), { localRel: 'notes.md', remoteCandidates: ['notes.md'] })
  for (const bad of [
    '../secret.txt',
    'a/../../secret.txt',
    '/home/session/workspaces/bot-1/../../../etc/passwd.txt',
    '/etc/passwd.conf',
    'C:\\Windows\\win.ini',
    'C:/Windows/win.ini',
    '~/id_rsa.pub',
    '//server/share/f.txt',
    'file:///etc/hosts.txt',
    'a\0b.txt',
    'noext'
  ]) {
    assert.equal(mapArtifactRef(bad, ['bot-1']), null, `expected rejection of ${JSON.stringify(bad)}`)
  }
})

test('resolveLocalTarget stays inside cwd, including through symlinks', (t) => {
  const cwd = tmpDir()
  const outside = tmpDir()
  t.after(() => {
    fs.rmSync(cwd, { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
  })
  const real = fs.realpathSync(cwd)
  assert.equal(resolveLocalTarget(cwd, 'sub/dir/a.pptx'), path.join(real, 'sub', 'dir', 'a.pptx'))
  assert.equal(resolveLocalTarget(cwd, '../x.txt'), null)
  assert.equal(resolveLocalTarget('relative/dir', 'a.txt'), null)
  assert.equal(resolveLocalTarget(path.parse(cwd).root, 'a.txt'), null)
  try {
    fs.symlinkSync(outside, path.join(cwd, 'link'), 'junction')
    assert.equal(resolveLocalTarget(cwd, 'link/evil.txt'), null)
  } catch {
    // symlink creation not permitted on this machine
  }
})

test('syncReferencedArtifacts downloads binary files byte-for-byte, nested and multiple, discovering the workspace dir', async (t) => {
  const cwd = tmpDir()
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  const base = path.basename(cwd)
  const session: FakeSession = {
    dirs: ['unrelated-12345678', `${base}-0a1b2c3d`],
    files: new Map([
      [`workspaces/${base}-0a1b2c3d/deck.pptx`, BINARY],
      [`workspaces/${base}-0a1b2c3d/out/notes.md`, Buffer.from('# 你好\n', 'utf8')]
    ])
  }
  const seen: string[] = []
  const logs: string[] = []
  const result = await syncReferencedArtifacts({
    config,
    agentName: 'test-agent',
    auth: AUTH,
    foundrySessionId: 'sess-1',
    cwd,
    text: '[PPT](deck.pptx) [notes](out/notes.md) [missing](gone.docx) [bad](../escape.txt) [web](https://x.test/a.pdf)',
    fetchImpl: fakeFetch(session, seen),
    log: (m) => logs.push(m)
  })
  assert.equal(result.synced.length, 2)
  assert.ok(fs.readFileSync(path.join(cwd, 'deck.pptx')).equals(BINARY))
  assert.equal(fs.readFileSync(path.join(cwd, 'out', 'notes.md'), 'utf8'), '# 你好\n')
  assert.equal(fs.existsSync(path.join(cwd, 'gone.docx')), false)
  assert.equal(fs.existsSync(path.join(path.dirname(cwd), 'escape.txt')), false)
  assert.ok(result.skipped.some((s) => s.ref === 'gone.docx' && /not found/.test(s.reason)))
  assert.ok(result.skipped.some((s) => s.ref === '../escape.txt'))
  assert.equal(fs.readdirSync(cwd).some((n) => n.endsWith('.part')), false)
  assert.equal(seen.filter((s) => s.startsWith('LIST')).length, 1)
})

test('syncReferencedArtifacts uses workspace hints, falls back to home path, and overwrites stale local copies', async (t) => {
  const cwd = tmpDir()
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  fs.writeFileSync(path.join(cwd, 'deck.pptx'), 'stale')
  const session: FakeSession = {
    dirs: [],
    files: new Map([
      ['workspaces/hinted-99/deck.pptx', BINARY],
      ['home-only.xlsx', Buffer.from([1, 2, 3, 0, 255])]
    ])
  }
  const seen: string[] = []
  const result = await syncReferencedArtifacts({
    config,
    agentName: 'test-agent',
    auth: AUTH,
    foundrySessionId: 'sess-2',
    cwd,
    text: '[a](deck.pptx) [b](home-only.xlsx) /home/session/workspaces/hinted-99/deck.pptx',
    hintText: '/workspaces/hinted-99/',
    fetchImpl: fakeFetch(session, seen)
  })
  assert.equal(result.synced.length, 2)
  assert.ok(fs.readFileSync(path.join(cwd, 'deck.pptx')).equals(BINARY))
  assert.ok(fs.readFileSync(path.join(cwd, 'home-only.xlsx')).equals(Buffer.from([1, 2, 3, 0, 255])))
  assert.equal(seen.some((s) => s.startsWith('LIST')), false)
})

test('syncReferencedArtifacts reports HTTP failures and oversized files without throwing or writing', async (t) => {
  const cwd = tmpDir()
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  const failing = (async (input: string | URL | Request) => {
    const url = String(input)
    if (url.includes('big.zip')) return new Response('x', { status: 200, headers: { 'content-length': String(1024 ** 4) } })
    return new Response('boom', { status: 500 })
  }) as typeof fetch
  const result = await syncReferencedArtifacts({
    config,
    agentName: 'test-agent',
    auth: AUTH,
    foundrySessionId: 's',
    cwd,
    text: '[x](workspaces/w-1/a.pdf) [y](big.zip)',
    hintText: '/workspaces/w-1/',
    fetchImpl: failing
  })
  assert.equal(result.synced.length, 0)
  assert.equal(result.skipped.length, 2)
  assert.deepEqual(fs.readdirSync(cwd), [])
})

test('bridge fetches linked artifacts into the session cwd before completing the prompt turn', async (t) => {
  const cwd = tmpDir()
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  const wsDir = `${path.basename(cwd)}-feedbeef`
  const filesAuth: string[] = []
  const filePaths: string[] = []

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    filesAuth.push(req.headers.authorization ?? '')
    const remote = url.searchParams.get('path') ?? ''
    filePaths.push(`${url.pathname} ${remote}`)
    if (url.pathname.includes('/sessions/fixed-session/files/content') && remote === `workspaces/${wsDir}/CN deck.pptx`) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(BINARY)
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{"error":{"code":"not_found"}}')
  })
  const wss = new WebSocketServer({ server })
  wss.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as { id?: number | string; method?: string }
      if (msg.method === 'initialize') {
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }))
      } else if (msg.method === 'session/new') {
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-1' } }))
      } else if (msg.method === 'session/prompt') {
        const update = (u: Record<string, unknown>): string =>
          JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-1', update: u } })
        socket.send(
          update({
            sessionUpdate: 'tool_call',
            toolCallId: 't1',
            rawInput: { command: `python /home/session/workspaces/${wsDir}/make.py` }
          })
        )
        socket.send(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '[下载](CN%20deck.pptx)' } }))
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }))
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    wss.close()
    server.close()
  })
  const port = (server.address() as AddressInfo).port

  const out: JsonRpcMessage[] = []
  let promptDoneSawFile: boolean | undefined
  const bridge = new FoundryAcpStdioBridge({
    config: normalizeConfig({ endpoint: `http://127.0.0.1:${port}/api/projects/demo`, transportPreference: 'acp-ws' }),
    agentName: 'test-agent',
    auth: AUTH as never,
    foundrySessionId: 'fixed-session',
    emit: (m) => {
      out.push(m)
      if ('result' in m && (m.result as { stopReason?: string } | undefined)?.stopReason === 'end_turn') {
        promptDoneSawFile = fs.existsSync(path.join(cwd, 'CN deck.pptx'))
      }
    },
    log: () => {}
  })
  t.after(() => bridge.close())

  await bridge.handleInboundMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } })
  await bridge.handleInboundMessage({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd, mcpServers: [] } })
  await bridge.handleInboundMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'session/prompt',
    params: { sessionId: 'acp-1', prompt: [{ type: 'text', text: 'make a deck' }] }
  })

  assert.equal(promptDoneSawFile, true)
  assert.ok(fs.readFileSync(path.join(cwd, 'CN deck.pptx')).equals(BINARY))
  assert.ok(filesAuth.every((h) => h === 'Bearer artifact-test-token'))
  assert.ok(filePaths.length > 0)
})

test('bridge with artifact sync disabled never calls the files API', async (t) => {
  const cwd = tmpDir()
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  let hits = 0
  const server = http.createServer((_req, res) => {
    hits++
    res.writeHead(404)
    res.end()
  })
  const wss = new WebSocketServer({ server })
  wss.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as { id?: number | string; method?: string }
      if (msg.method === 'session/new') {
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-1' } }))
      } else if (msg.method === 'session/prompt') {
        socket.send(
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: 'acp-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '[x](a.pptx)' } } }
          })
        )
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }))
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    wss.close()
    server.close()
  })
  const port = (server.address() as AddressInfo).port
  const bridge = new FoundryAcpStdioBridge({
    config: normalizeConfig({ endpoint: `http://127.0.0.1:${port}/api/projects/demo`, transportPreference: 'acp-ws' }),
    agentName: 'test-agent',
    auth: AUTH as never,
    artifactSync: false,
    emit: () => {},
    log: () => {}
  })
  t.after(() => bridge.close())
  await bridge.handleInboundMessage({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd, mcpServers: [] } })
  await bridge.handleInboundMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'session/prompt',
    params: { sessionId: 'acp-1', prompt: [{ type: 'text', text: 'hi' }] }
  })
  assert.equal(hits, 0)
})
