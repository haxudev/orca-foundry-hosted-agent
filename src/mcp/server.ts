import * as readline from 'node:readline'
import { AzureCliTokenProvider, redactSecret } from '../core/auth.ts'
import {
  DEFAULT_IDLE_TIMEOUT_SECONDS,
  assertTrustedEndpointOverride,
  type FoundryConfig,
  resolveConfigFromEnv,
  validateAgentName
} from '../core/config.ts'
import { discoverAgents, selectTransport } from '../core/discovery.ts'
import { invokeHttpAgent } from '../core/http-acp.ts'
import { MemorySessionStorage, SessionManager } from '../core/sessions.ts'
import { runAcpWsPrompt } from '../core/ws-acp.ts'

const SERVER_NAME = 'foundry-hosted-agents'
const SERVER_VERSION = '0.1.0'
const MCP_PROTOCOL_VERSION = '2024-11-05'

interface McpRequest {
  jsonrpc: '2.0'
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

interface McpResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

const TOOL_DEFINITIONS = [
  {
    name: 'foundry_list_agents',
    description:
      'Discover hosted agents in an Microsoft Foundry project and inspect their supported protocols (invocations_ws ACP, HTTP invocations, or responses).',
    inputSchema: {
      type: 'object',
      properties: {
        endpoint: {
          type: 'string',
          description: 'Optional Microsoft Foundry project endpoint override (defaults to FOUNDRY_PROJECT_ENDPOINT).'
        },
        tenantId: {
          type: 'string',
          description: 'Optional Microsoft Entra ID tenant ID or domain for cross-tenant authentication.'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'foundry_invoke_agent',
    description:
      'Send a prompt to an Microsoft Foundry hosted agent using its best available protocol (native ACP invocations_ws or HTTP invocations/responses) with sticky session continuity.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'The prompt or task to send to the hosted agent.'
        },
        agentName: {
          type: 'string',
          description: 'Target hosted agent name (defaults to FOUNDRY_AGENT_NAME).'
        },
        sessionKey: {
          type: 'string',
          description: 'Logical session key for multi-turn continuity (defaults to "default").'
        },
        endpoint: {
          type: 'string',
          description: 'Optional Microsoft Foundry project endpoint override.'
        },
        tenantId: {
          type: 'string',
          description: 'Optional Entra ID tenant ID override.'
        }
      },
      required: ['prompt'],
      additionalProperties: false
    }
  },
  {
    name: 'foundry_reset_session',
    description: 'Reset a cached Foundry hosted agent session mapping so the next prompt starts a fresh agent_session_id.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionKey: {
          type: 'string',
          description: 'Logical session key to reset (omit to reset all active MCP sessions).'
        }
      },
      additionalProperties: false
    }
  }
] as const

export class FoundryMcpServer {
  private readonly env: Record<string, string | undefined>
  private readonly sessions: SessionManager
  private readonly emit: (msg: McpResponse) => void
  private readonly log: (msg: string) => void

  constructor(options?: {
    env?: Record<string, string | undefined>
    sessions?: SessionManager
    emit?: (msg: McpResponse) => void
    log?: (msg: string) => void
  }) {
    this.env = options?.env ?? process.env
    this.sessions = options?.sessions ?? new SessionManager(new MemorySessionStorage())
    this.emit = options?.emit ?? ((msg) => process.stdout.write(`${JSON.stringify(msg)}\n`))
    this.log = options?.log ?? ((msg) => process.stderr.write(`[foundry-mcp] ${redactSecret(msg)}\n`))
  }

  async handleRequest(req: McpRequest): Promise<void> {
    // Notifications have no id and expect no reply.
    if (req.id === undefined) {
      return
    }
    const id = req.id

    try {
      if (req.method === 'initialize') {
        this.emit({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: {
              name: SERVER_NAME,
              version: SERVER_VERSION
            }
          }
        })
        return
      }

      if (req.method === 'ping') {
        this.emit({ jsonrpc: '2.0', id, result: {} })
        return
      }

      if (req.method === 'tools/list') {
        this.emit({
          jsonrpc: '2.0',
          id,
          result: { tools: TOOL_DEFINITIONS }
        })
        return
      }

      if (req.method === 'tools/call') {
        const name = typeof req.params?.name === 'string' ? req.params.name : ''
        const args =
          req.params?.arguments && typeof req.params.arguments === 'object'
            ? (req.params.arguments as Record<string, unknown>)
            : {}
        const result = await this.executeTool(name, args)
        this.emit({ jsonrpc: '2.0', id, result })
        return
      }

      this.emit({
        jsonrpc: '2.0',
        id,
        error: {
          code: -32601,
          message: `Unknown MCP method: "${req.method}".`
        }
      })
    } catch (err) {
      const message = redactSecret(err instanceof Error ? err.message : String(err))
      this.log(`Error handling ${req.method}: ${message}`)
      this.emit({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: `Error: ${message}` }],
          isError: true
        }
      })
    }
  }

  private resolveRuntimeConfig(args: Record<string, unknown>): FoundryConfig {
    const endpointArg = typeof args.endpoint === 'string' && args.endpoint.trim() ? args.endpoint : undefined
    if (endpointArg) assertTrustedEndpointOverride(endpointArg, this.env.FOUNDRY_PROJECT_ENDPOINT)
    return resolveConfigFromEnv(this.env, {
      endpoint: endpointArg,
      tenantId: typeof args.tenantId === 'string' ? args.tenantId : undefined,
      defaultAgent: typeof args.agentName === 'string' ? args.agentName : undefined
    })
  }

  private async executeTool(
    name: string,
    args: Record<string, unknown>
  ): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
    if (name === 'foundry_reset_session') {
      const key = typeof args.sessionKey === 'string' && args.sessionKey.trim() ? args.sessionKey.trim() : undefined
      if (key) {
        const removed = await this.sessions.reset(key)
        return {
          content: [
            {
              type: 'text',
              text: removed
                ? `Reset Foundry session "${key}".`
                : `No active Foundry session found for key "${key}".`
            }
          ]
        }
      }
      const count = await this.sessions.resetAll()
      return {
        content: [{ type: 'text', text: `Reset ${count} active Foundry session(s).` }]
      }
    }

    const config = this.resolveRuntimeConfig(args)
    const auth = new AzureCliTokenProvider({
      resource: config.tokenResource,
      tenantId: config.tenantId,
      accessTokenOverride: config.accessTokenOverride
    })

    if (name === 'foundry_list_agents') {
      const agents = await discoverAgents(config, auth)
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                endpoint: config.endpoint,
                count: agents.length,
                agents: agents.map((a) => ({
                  name: a.name,
                  version: a.version,
                  protocols: a.protocols,
                  recommendedTransport: selectTransport(a, config.transportPreference),
                  idleTimeoutSeconds: a.idleTimeoutSeconds
                }))
              },
              null,
              2
            )
          }
        ]
      }
    }

    if (name === 'foundry_invoke_agent') {
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (!prompt) {
        return {
          content: [{ type: 'text', text: 'Error: "prompt" must be a non-empty string.' }],
          isError: true
        }
      }
      const agentName = validateAgentName(
        typeof args.agentName === 'string' && args.agentName.trim() ? args.agentName : config.defaultAgent || ''
      )
      const sessionKey =
        typeof args.sessionKey === 'string' && args.sessionKey.trim() ? args.sessionKey.trim() : `mcp:${agentName}`

      const agents = await discoverAgents(config, auth)
      const agentInfo = agents.find((a) => a.name === agentName)
      const transport = agentInfo
        ? selectTransport(agentInfo, config.transportPreference)
        : config.transportPreference === 'auto'
          ? 'acp-ws'
          : config.transportPreference

      if (transport === 'unsupported') {
        return {
          content: [
            {
              type: 'text',
              text: `Error: Agent "${agentName}" does not advertise a supported protocol (invocations_ws, invocations, or responses).`
            }
          ],
          isError: true
        }
      }

      const idleTimeoutSeconds = agentInfo?.idleTimeoutSeconds ?? DEFAULT_IDLE_TIMEOUT_SECONDS
      const { record } = await this.sessions.getOrCreate({
        sessionKey,
        agentName,
        protocol: transport,
        idleTimeoutSeconds
      })

      if (transport === 'acp-ws') {
        const result = await runAcpWsPrompt({
          config,
          agentName,
          auth,
          foundrySessionId: record.foundrySessionId,
          existingAcpSessionId: record.acpSessionId,
          prompt
        })
        await this.sessions.touch(sessionKey, result.acpSessionId)
        return {
          content: [{ type: 'text', text: result.text || '(Empty response from Foundry ACP agent)' }]
        }
      }

      const httpRes = await invokeHttpAgent({
        config,
        agentName,
        protocol: transport === 'http-responses' ? 'responses' : 'invocations',
        auth,
        prompt,
        foundrySessionId: record.foundrySessionId
      })
      await this.sessions.touch(sessionKey)
      return {
        content: [{ type: 'text', text: httpRes.text || '(Empty response from Foundry HTTP agent)' }]
      }
    }

    return {
      content: [{ type: 'text', text: `Unknown tool: "${name}".` }],
      isError: true
    }
  }
}

function startStdioServer(): void {
  const server = new FoundryMcpServer()
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  let queue = Promise.resolve()

  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let parsed: McpRequest
    try {
      parsed = JSON.parse(trimmed) as McpRequest
    } catch {
      process.stderr.write(`[foundry-mcp] Ignoring malformed JSON line.\n`)
      return
    }
    queue = queue.then(() => server.handleRequest(parsed))
  })
}

const invokedAsMain =
  typeof process.argv[1] === 'string' &&
  (process.argv[1].endsWith('mcp-server.mjs') || process.argv[1].endsWith('server.ts'))

if (invokedAsMain) {
  startStdioServer()
}
