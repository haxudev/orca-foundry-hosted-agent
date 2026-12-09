import { diagnoseHttpAuthError, redactSecret, type TokenProvider } from './auth.ts'
import { type FoundryConfig, toHttpProtocolUrl } from './config.ts'
import type { JsonRpcNotification } from './ws-acp.ts'

export interface HttpInvokeParams {
  config: FoundryConfig
  agentName: string
  protocol: 'invocations' | 'responses'
  auth: TokenProvider
  prompt: string
  foundrySessionId?: string
  onChunk?: (text: string) => void
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}

export interface HttpInvokeResult {
  text: string
  protocol: 'invocations' | 'responses'
  foundrySessionId?: string
  responseId?: string
}

export function extractTextFromJsonPayload(payload: unknown): string {
  if (typeof payload === 'string') return payload
  if (!payload || typeof payload !== 'object') return ''
  const obj = payload as Record<string, unknown>

  if (typeof obj.output_text === 'string') return obj.output_text
  if (typeof obj.delta === 'string') return obj.delta
  if (typeof obj.text === 'string') return obj.text
  if (typeof obj.content === 'string') return obj.content
  if (typeof obj.message === 'string') return obj.message

  if (Array.isArray(obj.output)) {
    const parts: string[] = []
    for (const item of obj.output) {
      if (item && typeof item === 'object') {
        const content = (item as { content?: unknown }).content
        if (Array.isArray(content)) {
          for (const c of content) {
            if (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string') {
              parts.push((c as { text: string }).text)
            }
          }
        } else {
          const t = extractTextFromJsonPayload(item)
          if (t) parts.push(t)
        }
      }
    }
    if (parts.length > 0) return parts.join('')
  }

  if (Array.isArray(obj.choices)) {
    const parts: string[] = []
    for (const ch of obj.choices) {
      if (ch && typeof ch === 'object') {
        const delta = (ch as { delta?: { content?: string }; message?: { content?: string } }).delta
        const message = (ch as { message?: { content?: string } }).message
        if (typeof delta?.content === 'string') parts.push(delta.content)
        else if (typeof message?.content === 'string') parts.push(message.content)
      }
    }
    if (parts.length > 0) return parts.join('')
  }

  return ''
}

export function makeAcpChunkNotification(sessionId: string, text: string): JsonRpcNotification {
  return {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text
        }
      }
    }
  }
}

export async function invokeHttpAgent(params: HttpInvokeParams): Promise<HttpInvokeResult> {
  const fetchFn = params.fetchImpl ?? globalThis.fetch
  const token = await params.auth.getToken({ signal: params.signal })
  const url = toHttpProtocolUrl(
    params.config.endpoint,
    params.agentName,
    params.protocol,
    params.config.apiVersion,
    params.foundrySessionId
  )

  const bodyPayload =
    params.protocol === 'responses'
      ? {
          input: params.prompt,
          stream: true
        }
      : {
          input: params.prompt,
          messages: [{ role: 'user', content: params.prompt }],
          stream: true
        }

  const response = await fetchFn(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token.token}`,
      'Content-Type': 'application/json',
      Accept: 'text/event-stream, application/json'
    },
    body: JSON.stringify(bodyPayload),
    signal: params.signal
  })

  if (!response.ok) {
    const errBody = await response.text().catch(() => '')
    const diag = diagnoseHttpAuthError(response.status, errBody, params.config.tenantId)
    const err = new Error(`${diag.message} ${diag.remediation}`) as Error & {
      status?: number
      remediation?: string
    }
    err.status = response.status
    err.remediation = diag.remediation
    throw err
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase()

  if (contentType.includes('text/event-stream') && response.body) {
    return consumeSseStream(response.body, params.protocol, params.foundrySessionId, params.onChunk)
  }

  const rawText = await response.text()
  if (contentType.includes('application/json') || rawText.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(rawText) as Record<string, unknown>
      const text = extractTextFromJsonPayload(parsed) || rawText
      if (text) params.onChunk?.(text)
      return {
        text,
        protocol: params.protocol,
        foundrySessionId: params.foundrySessionId,
        responseId: typeof parsed.id === 'string' ? parsed.id : undefined
      }
    } catch {
      // Fall through to plain text.
    }
  }

  const safe = redactSecret(rawText)
  if (safe) params.onChunk?.(safe)
  return {
    text: safe,
    protocol: params.protocol,
    foundrySessionId: params.foundrySessionId
  }
}

async function consumeSseStream(
  body: ReadableStream<Uint8Array>,
  protocol: 'invocations' | 'responses',
  foundrySessionId: string | undefined,
  onChunk?: (text: string) => void
): Promise<HttpInvokeResult> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const chunks: string[] = []
  let responseId: string | undefined

  const deltaKeys = new Set<string>()

  const handleDataLine = (data: string): void => {
    // SSE: strip exactly one leading space so plain-text chunk whitespace survives.
    const raw = data.startsWith(' ') ? data.slice(1) : data
    const trimmed = raw.trim()
    if (!trimmed || trimmed === '[DONE]') return
    let parsed: Record<string, unknown> | null = null
    try {
      const value = JSON.parse(trimmed) as unknown
      if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>
    } catch {
      parsed = null
    }
    if (!parsed) {
      chunks.push(raw)
      onChunk?.(raw)
      return
    }

    const nested = parsed.response as { id?: unknown } | undefined
    if (!responseId) {
      if (typeof nested?.id === 'string') responseId = nested.id
      else if (typeof parsed.id === 'string') responseId = parsed.id
    }
    const eventType = typeof parsed.type === 'string' ? parsed.type : ''
    if (eventType === 'error' || eventType === 'response.failed' || eventType === 'response.incomplete') {
      const errObj = (parsed.error ?? (parsed.response as { error?: unknown } | undefined)?.error) as
        | { message?: unknown }
        | string
        | undefined
      const msg =
        typeof errObj === 'string'
          ? errObj
          : typeof errObj?.message === 'string'
            ? errObj.message
            : typeof parsed.message === 'string'
              ? parsed.message
              : eventType
      throw new Error(`Foundry stream reported ${eventType}: ${redactSecret(msg)}`)
    }
    if (eventType.startsWith('response.')) {
      // Only visible output text counts; reasoning, tool and lifecycle events are ignored.
      const key = `${String(parsed.item_id ?? '')}:${String(parsed.content_index ?? '')}`
      if (eventType === 'response.output_text.delta' && typeof parsed.delta === 'string') {
        deltaKeys.add(key)
        chunks.push(parsed.delta)
        onChunk?.(parsed.delta)
      } else if (
        eventType === 'response.output_text.done' &&
        typeof parsed.text === 'string' &&
        !deltaKeys.has(key)
      ) {
        chunks.push(parsed.text)
        onChunk?.(parsed.text)
      }
      return
    }
    const piece = extractTextFromJsonPayload(parsed)
    if (piece) {
      chunks.push(piece)
      onChunk?.(piece)
    }
  }

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (line.startsWith('data:')) {
          handleDataLine(line.slice(5))
        }
      }
    }
    if (buffer.startsWith('data:')) {
      handleDataLine(buffer.slice(5))
    }
  } finally {
    reader.releaseLock()
  }

  return {
    text: chunks.join(''),
    protocol,
    foundrySessionId,
    responseId
  }
}
