import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = fs.existsSync(path.resolve(__dirname, '..', 'orca-plugin.json'))
  ? path.resolve(__dirname, '..')
  : path.resolve(__dirname, '..', '..')
const MCP_BIN = path.join(ROOT_DIR, 'dist', 'mcp-server.mjs')

test('bundled dist/mcp-server.mjs handles initialize, tools/list, foundry_list_agents, foundry_invoke_agent, and foundry_reset_session', async () => {
  const server = http.createServer((req, res) => {
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (parsed.pathname === '/api/projects/demo/agents') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          data: [
            {
              id: 'a1',
              name: 'contoso-http',
              versions: {
                latest: {
                  version: '1',
                  definition: {
                    kind: 'hosted',
                    container_protocol_versions: [{ protocol: 'invocations', version: 'v1' }]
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
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ text: 'MCP invoked Foundry agent successfully.' }))
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  try {
    const child = spawn(process.execPath, [MCP_BIN], {
      env: {
        ...process.env,
        FOUNDRY_PROJECT_ENDPOINT: `http://127.0.0.1:${port}/api/projects/demo`,
        FOUNDRY_AGENT_NAME: 'contoso-http',
        FOUNDRY_ACCESS_TOKEN: 'mcp-test-token'
      },
      stdio: ['pipe', 'pipe', 'pipe']
    })

    const replies = new Map<number, Record<string, unknown>>()
    let buf = ''
    let wake: (() => void) | null = null

    child.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      let idx: number
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (line) {
          const parsed = JSON.parse(line) as Record<string, unknown>
          if (typeof parsed.id === 'number') {
            replies.set(parsed.id, parsed)
            wake?.()
          }
        }
      }
    })

    const rpc = async (id: number, method: string, params?: Record<string, unknown>) => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      const deadline = Date.now() + 8000
      while (!replies.has(id)) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for MCP id=${id}`)
        await new Promise<void>((resolve) => {
          wake = resolve
          setTimeout(resolve, 100)
        })
      }
      return replies.get(id)!
    }

    const init = (await rpc(1, 'initialize', {})) as { result: { serverInfo: { name: string } } }
    assert.equal(init.result.serverInfo.name, 'foundry-hosted-agents')

    const listTools = (await rpc(2, 'tools/list', {})) as { result: { tools: Array<{ name: string }> } }
    assert.deepEqual(
      listTools.result.tools.map((t) => t.name),
      ['foundry_list_agents', 'foundry_invoke_agent', 'foundry_reset_session']
    )

    const listAgents = (await rpc(3, 'tools/call', { name: 'foundry_list_agents', arguments: {} })) as {
      result: { content: Array<{ text: string }> }
    }
    assert.ok(listAgents.result.content[0]?.text.includes('contoso-http'))

    const invoke = (await rpc(4, 'tools/call', {
      name: 'foundry_invoke_agent',
      arguments: { prompt: 'Run a test', sessionKey: 'mcp-test' }
    })) as { result: { content: Array<{ text: string }> } }
    assert.ok(invoke.result.content[0]?.text.includes('MCP invoked Foundry agent successfully.'))

    const reset = (await rpc(5, 'tools/call', {
      name: 'foundry_reset_session',
      arguments: { sessionKey: 'mcp-test' }
    })) as { result: { content: Array<{ text: string }> } }
    assert.ok(reset.result.content[0]?.text.includes('Reset Foundry session'))

    child.stdin.end()
    await new Promise<void>((resolve) => child.once('close', () => resolve()))
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
