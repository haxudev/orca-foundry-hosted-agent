import { MinimalWebSocket as WebSocket } from './rfc6455-client.ts'
import { diagnoseHttpAuthError, redactSecret, type TokenProvider } from './auth.ts'
import { type FoundryConfig, toWebSocketUrl } from './config.ts'

export type JsonRpcId = string | number | null

export interface JsonRpcRequest {
  jsonrpc: '2.0'
  id: JsonRpcId
  method: string
  params?: Record<string, unknown>
}

export interface JsonRpcNotification {
  jsonrpc: '2.0'
  method: string
  params?: Record<string, unknown>
}

export interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: JsonRpcId
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse

export function isJsonRpcResponse(msg: JsonRpcMessage): msg is JsonRpcResponse {
  return 'id' in msg && !('method' in msg)
}

export function isJsonRpcRequest(msg: JsonRpcMessage): msg is JsonRpcRequest {
  return 'id' in msg && 'method' in msg && typeof msg.method === 'string'
}

export function isJsonRpcNotification(msg: JsonRpcMessage): msg is JsonRpcNotification {
  return !('id' in msg) && 'method' in msg && typeof msg.method === 'string'
}

export interface WsAcpClientOptions {
  config: FoundryConfig
  agentName: string
  auth: TokenProvider
  foundrySessionId?: string
  keepAliveIntervalMs?: number
  onNotification?: (notification: JsonRpcNotification) => void
  onServerRequest?: (request: JsonRpcRequest) => Promise<JsonRpcResponse> | JsonRpcResponse
  onClose?: (code: number, reason: string) => void
  onLog?: (message: string) => void
}

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export class FoundryWsAcpClient {
  private readonly opts: WsAcpClientOptions
  private ws: WebSocket | null = null
  private keepAliveTimer: ReturnType<typeof setInterval> | null = null
  private pending = new Map<string, PendingRpc>()
  private nextId = 1
  private connectedTokenExpiresAt = 0
  private closedByCaller = false

  constructor(opts: WsAcpClientOptions) {
    this.opts = opts
  }

  get isOpen(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN
  }

  get tokenNearExpiry(): boolean {
    return this.connectedTokenExpiresAt > 0 && this.connectedTokenExpiresAt - Date.now() < 3 * 60 * 1000
  }

  async connect(signal?: AbortSignal): Promise<void> {
    if (this.isOpen) return
    this.closedByCaller = false

    const token = await this.opts.auth.getToken({ signal })
    this.connectedTokenExpiresAt = token.expiresOnMs

    const wsUrl = toWebSocketUrl(
      this.opts.config.endpoint,
      this.opts.agentName,
      this.opts.config.apiVersion,
      this.opts.foundrySessionId
    )

    this.opts.onLog?.(`Connecting WebSocket ACP to ${wsUrl}`)

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl, {
        headers: {
          Authorization: `Bearer ${token.token}`
        },
        handshakeTimeout: Math.min(this.opts.config.requestTimeoutMs, 30_000)
      })

      let settled = false
      const onAbort = (): void => {
        if (!settled) {
          settled = true
          ws.terminate()
          reject(new Error('WebSocket ACP connection aborted.'))
        }
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      ws.once('open', () => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', onAbort)
        this.ws = ws
        this.attachHandlers(ws)
        this.startKeepAlive()
        resolve()
      })

      ws.once('unexpected-response', (_req, res) => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', onAbort)
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8')
          const diag = diagnoseHttpAuthError(res.statusCode ?? 500, body, this.opts.config.tenantId)
          reject(new Error(`${diag.message} ${diag.remediation}`))
        })
      })

      ws.once('error', (err) => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', onAbort)
        reject(new Error(`WebSocket ACP error: ${redactSecret(err.message)}`))
      })
    })
  }

  sendRaw(message: JsonRpcMessage): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('WebSocket ACP connection is not open.')
    }
    this.ws.send(JSON.stringify(message))
  }

  async request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options: { timeoutMs?: number; id?: JsonRpcId } = {}
  ): Promise<T> {
    if (!this.isOpen) {
      throw new Error(`Cannot send "${method}": WebSocket ACP connection is closed.`)
    }
    const id = options.id ?? this.nextId++
    const key = String(id)
    // A prompt turn may legitimately run for minutes; it ends via response, session/cancel or close.
    const timeoutMs = options.timeoutMs ?? (method === 'session/prompt' ? 0 : this.opts.config.requestTimeoutMs)

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(key)
        reject(new Error(`ACP RPC "${method}" (id=${key}) timed out after ${timeoutMs}ms.`))
      }, timeoutMs > 0 ? timeoutMs : 2 ** 31 - 1)
      if (timeoutMs <= 0) timer.unref?.()

      this.pending.set(key, {
        resolve: (value) => resolve(value as T),
        reject,
        timer
      })

      try {
        this.sendRaw({
          jsonrpc: '2.0',
          id,
          method,
          ...(params !== undefined ? { params } : {})
        })
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(key)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.sendRaw({
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {})
    })
  }

  async close(): Promise<void> {
    this.closedByCaller = true
    this.stopKeepAlive()
    this.rejectAllPending(new Error('WebSocket ACP connection closed.'))
    if (!this.ws) return
    const ws = this.ws
    this.ws = null
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      await new Promise<void>((resolve) => {
        const force = setTimeout(() => {
          ws.terminate()
          resolve()
        }, 1500)
        ws.once('close', () => {
          clearTimeout(force)
          resolve()
        })
        ws.close(1000, 'client closing')
      })
    }
  }

  private attachHandlers(ws: WebSocket): void {
    ws.on('message', (data) => {
      const text = typeof data === 'string' ? data : data.toString('utf8')
      let msg: JsonRpcMessage
      try {
        msg = JSON.parse(text) as JsonRpcMessage
      } catch {
        this.opts.onLog?.(`Ignoring non-JSON frame from Foundry WS: ${redactSecret(text.slice(0, 120))}`)
        return
      }

      if (isJsonRpcResponse(msg)) {
        const key = String(msg.id)
        const pending = this.pending.get(key)
        if (pending) {
          clearTimeout(pending.timer)
          this.pending.delete(key)
          if (msg.error) {
            const err = new Error(`ACP error ${msg.error.code}: ${redactSecret(msg.error.message)}`) as Error & {
              code?: number
              data?: unknown
            }
            err.code = msg.error.code
            err.data = msg.error.data
            pending.reject(err)
          } else {
            pending.resolve(msg.result)
          }
        }
        return
      }

      if (isJsonRpcRequest(msg)) {
        void this.handleServerRequest(msg)
        return
      }

      if (isJsonRpcNotification(msg)) {
        this.opts.onNotification?.(msg)
      }
    })

    ws.on('close', (code, reasonBuf) => {
      this.stopKeepAlive()
      if (this.ws === ws) this.ws = null
      const reason = redactSecret(reasonBuf.toString('utf8'))
      this.rejectAllPending(new Error(`WebSocket ACP closed (code=${code}${reason ? `: ${reason}` : ''}).`))
      if (!this.closedByCaller) {
        this.opts.onClose?.(code, reason)
      }
    })

    ws.on('error', (err) => {
      this.opts.onLog?.(`WebSocket runtime error: ${redactSecret(err.message)}`)
    })
  }

  private async handleServerRequest(req: JsonRpcRequest): Promise<void> {
    if (!this.opts.onServerRequest) {
      if (req.method === 'session/request_permission') {
        this.sendRaw({ jsonrpc: '2.0', id: req.id, result: { outcome: { outcome: 'cancelled' } } })
        return
      }
      this.sendRaw({
        jsonrpc: '2.0',
        id: req.id,
        error: {
          code: -32601,
          message: `Client capability "${req.method}" is not enabled under remote-only policy.`
        }
      })
      return
    }
    try {
      const response = await this.opts.onServerRequest(req)
      if (this.isOpen) this.sendRaw(response)
    } catch (err) {
      if (this.isOpen) {
        this.sendRaw({
          jsonrpc: '2.0',
          id: req.id,
          error: {
            code: -32603,
            message: redactSecret(err instanceof Error ? err.message : String(err))
          }
        })
      }
    }
  }

  private startKeepAlive(): void {
    this.stopKeepAlive()
    const interval = this.opts.keepAliveIntervalMs ?? 25_000
    if (interval <= 0) return
    this.keepAliveTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.ping()
        } catch {
          // Ignore ping errors; close handler will fire.
        }
      }
    }, interval)
    this.keepAliveTimer.unref?.()
  }

  private stopKeepAlive(): void {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer)
      this.keepAliveTimer = null
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
  }
}

export interface AcpPromptResult {
  text: string
  acpSessionId: string
  stopReason?: string
  agentInfo?: { name?: string; title?: string; version?: string }
  modelId?: string
}

export function extractUpdateText(notification: JsonRpcNotification): string | null {
  if (notification.method !== 'session/update') return null
  const update = notification.params?.update as Record<string, unknown> | undefined
  if (!update) return null
  if (update.sessionUpdate === 'agent_message_chunk') {
    const content = update.content as { type?: string; text?: string } | undefined
    if (content?.type === 'text' && typeof content.text === 'string') {
      return content.text
    }
  }
  return null
}

/**
 * Convenience single-turn runner for the Control Plane Quick Test and MCP tools.
 * Opens a short-lived ACP WebSocket session pinned to `foundrySessionId`, streams
 * `agent_message_chunk` updates via `onChunk`, and closes cleanly.
 */
export async function runAcpWsPrompt(params: {
  config: FoundryConfig
  agentName: string
  auth: TokenProvider
  foundrySessionId: string
  prompt: string
  existingAcpSessionId?: string
  cwd?: string
  onChunk?: (chunk: string) => void
  signal?: AbortSignal
}): Promise<AcpPromptResult> {
  const chunks: string[] = []
  const client = new FoundryWsAcpClient({
    config: params.config,
    agentName: params.agentName,
    auth: params.auth,
    foundrySessionId: params.foundrySessionId,
    onNotification: (notif) => {
      const piece = extractUpdateText(notif)
      if (piece) {
        chunks.push(piece)
        params.onChunk?.(piece)
      }
    }
  })

  let acpSessionId = params.existingAcpSessionId
  const onAbort = (): void => {
    if (acpSessionId && client.isOpen) {
      try {
        client.notify('session/cancel', { sessionId: acpSessionId })
      } catch {
        // connection already gone
      }
    }
    // Give the agent a moment to answer with stopReason=cancelled, then force-close.
    setTimeout(() => void client.close(), 1500).unref?.()
  }
  params.signal?.addEventListener('abort', onAbort, { once: true })

  try {
    await client.connect(params.signal)

    const initResult = (await client.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: {
        name: 'foundry-hosted-agents',
        title: 'Foundry Hosted Agents (Orca Plugin)',
        version: '0.1.2'
      }
    })) as {
      agentInfo?: { name?: string; title?: string; version?: string }
    }

    let modelId: string | undefined

    if (acpSessionId) {
      try {
        await client.request('session/load', {
          sessionId: acpSessionId,
          cwd: params.cwd ?? '/',
          mcpServers: []
        })
      } catch {
        acpSessionId = undefined
      }
    }

    if (!acpSessionId) {
      const sessionRes = (await client.request('session/new', {
        cwd: params.cwd ?? '/',
        mcpServers: []
      })) as {
        sessionId?: string
        models?: { currentModelId?: string }
      }
      if (!sessionRes?.sessionId) {
        throw new Error('Foundry ACP agent did not return a sessionId from session/new.')
      }
      acpSessionId = sessionRes.sessionId
      modelId = sessionRes.models?.currentModelId
    }

    const promptRes = (await client.request('session/prompt', {
      sessionId: acpSessionId,
      prompt: [{ type: 'text', text: params.prompt }]
    })) as { stopReason?: string }

    return {
      text: chunks.join(''),
      acpSessionId,
      stopReason: promptRes?.stopReason,
      agentInfo: initResult?.agentInfo,
      modelId
    }
  } catch (err) {
    if (params.signal?.aborted && acpSessionId) {
      return { text: chunks.join(''), acpSessionId, stopReason: 'cancelled' }
    }
    throw err
  } finally {
    params.signal?.removeEventListener('abort', onAbort)
    await client.close()
  }
}
