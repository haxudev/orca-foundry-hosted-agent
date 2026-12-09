import { createHash, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import https from 'node:https'
import type { Duplex } from 'node:stream'

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

const OP_CONTINUATION = 0x0
const OP_TEXT = 0x1
const OP_BINARY = 0x2
const OP_CLOSE = 0x8
const OP_PING = 0x9
const OP_PONG = 0xa

export interface MinimalWebSocketOptions {
  headers?: Record<string, string>
  handshakeTimeout?: number
}

/**
 * Minimal, zero-dependency RFC 6455 WebSocket client over Node.js built-ins.
 * Supports wss:// and ws:// with custom HTTP headers (e.g. Authorization: Bearer),
 * ping/pong keep-alive, fragmented frames, and graceful close without external packages.
 */
export class MinimalWebSocket extends EventEmitter {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3

  readyState: number = MinimalWebSocket.CONNECTING
  private socket: Duplex | null = null
  private req: http.ClientRequest | null = null
  private rxBuffer: Buffer = Buffer.alloc(0)
  private fragOpcode: number | null = null
  private fragChunks: Buffer[] = []
  private closeEmitted = false
  private closeSent = false

  constructor(url: string, options: MinimalWebSocketOptions = {}) {
    super()
    this.initiateHandshake(url, options)
  }

  send(data: string | Buffer): void {
    if (this.readyState !== MinimalWebSocket.OPEN || !this.socket) {
      throw new Error('WebSocket is not open.')
    }
    const isString = typeof data === 'string'
    const payload = isString ? Buffer.from(data, 'utf8') : data
    this.writeFrame(isString ? OP_TEXT : OP_BINARY, payload)
  }

  ping(payload: Buffer = Buffer.alloc(0)): void {
    if (this.readyState !== MinimalWebSocket.OPEN || !this.socket) return
    this.writeFrame(OP_PING, payload)
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === MinimalWebSocket.CLOSED || this.readyState === MinimalWebSocket.CLOSING) {
      return
    }
    if (this.readyState === MinimalWebSocket.CONNECTING) {
      this.terminate()
      return
    }
    this.readyState = MinimalWebSocket.CLOSING
    if (!this.closeSent && this.socket) {
      this.closeSent = true
      const reasonBuf = Buffer.from(reason, 'utf8')
      const payload = Buffer.alloc(2 + reasonBuf.length)
      payload.writeUInt16BE(code, 0)
      reasonBuf.copy(payload, 2)
      try {
        this.writeFrame(OP_CLOSE, payload)
      } catch {
        // Ignore write failures during close.
      }
    }
    this.socket?.end()
  }

  terminate(): void {
    this.readyState = MinimalWebSocket.CLOSED
    if (this.req) {
      this.req.destroy()
      this.req = null
    }
    if (this.socket) {
      this.socket.destroy()
      this.socket = null
    }
    this.emitCloseOnce(1006, 'terminated')
  }

  private initiateHandshake(rawUrl: string, options: MinimalWebSocketOptions): void {
    let parsed: URL
    try {
      parsed = new URL(rawUrl)
    } catch (err) {
      queueMicrotask(() => this.fail(new Error(`Invalid WebSocket URL: ${String(err)}`)))
      return
    }

    const isSecure = parsed.protocol === 'wss:' || parsed.protocol === 'https:'
    const key = randomBytes(16).toString('base64')
    const expectedAccept = createHash('sha1')
      .update(key + WS_MAGIC_GUID)
      .digest('base64')

    const headers: Record<string, string> = {
      ...(options.headers ?? {}),
      Upgrade: 'websocket',
      Connection: 'Upgrade',
      'Sec-WebSocket-Key': key,
      'Sec-WebSocket-Version': '13'
    }

    const requestFn = isSecure ? https.request : http.request
    const req = requestFn({
      protocol: isSecure ? 'https:' : 'http:',
      hostname: parsed.hostname,
      port: parsed.port || (isSecure ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      headers,
      timeout: options.handshakeTimeout ?? 30_000
    })
    this.req = req

    req.on('timeout', () => {
      req.destroy(new Error('WebSocket handshake timed out.'))
    })

    req.on('error', (err) => {
      this.fail(err)
    })

    req.on('response', (res) => {
      this.req = null
      this.readyState = MinimalWebSocket.CLOSED
      if (this.listenerCount('unexpected-response') > 0) {
        this.emit('unexpected-response', req, res)
      } else {
        res.resume()
        this.fail(new Error(`Unexpected server response: ${res.statusCode ?? 'unknown'}`))
      }
    })

    req.on('upgrade', (res, socket, head) => {
      this.req = null
      const accept = res.headers['sec-websocket-accept']
      if (accept !== expectedAccept) {
        socket.destroy()
        this.fail(new Error('Invalid Sec-WebSocket-Accept header during WebSocket handshake.'))
        return
      }

      this.socket = socket
      this.readyState = MinimalWebSocket.OPEN
      socket.on('data', (chunk: Buffer) => this.onData(chunk))
      socket.on('error', (err) => {
        if (this.readyState !== MinimalWebSocket.CLOSED) {
          this.emit('error', err)
        }
      })
      socket.on('close', () => {
        this.readyState = MinimalWebSocket.CLOSED
        this.socket = null
        this.emitCloseOnce(1006, '')
      })

      this.emit('open')
      if (head && head.length > 0) {
        this.onData(head)
      }
    })

    req.end()
  }

  private fail(err: Error): void {
    this.readyState = MinimalWebSocket.CLOSED
    this.emit('error', err)
    this.emitCloseOnce(1006, err.message)
  }

  private emitCloseOnce(code: number, reason: string): void {
    if (this.closeEmitted) return
    this.closeEmitted = true
    this.emit('close', code, Buffer.from(reason, 'utf8'))
  }

  private writeFrame(opcode: number, payload: Buffer): void {
    if (!this.socket) return
    const len = payload.length
    const mask = randomBytes(4)

    let headerLen = 2 + 4
    if (len >= 126 && len <= 0xffff) {
      headerLen += 2
    } else if (len > 0xffff) {
      headerLen += 8
    }

    const frame = Buffer.allocUnsafe(headerLen + len)
    frame[0] = 0x80 | (opcode & 0x0f) // FIN=1

    let offset = 2
    if (len < 126) {
      frame[1] = 0x80 | len
    } else if (len <= 0xffff) {
      frame[1] = 0x80 | 126
      frame.writeUInt16BE(len, 2)
      offset = 4
    } else {
      frame[1] = 0x80 | 127
      frame.writeBigUInt64BE(BigInt(len), 2)
      offset = 10
    }

    mask.copy(frame, offset)
    offset += 4

    for (let i = 0; i < len; i += 1) {
      frame[offset + i] = payload[i]! ^ mask[i & 3]!
    }

    this.socket.write(frame)
  }

  private onData(chunk: Buffer): void {
    this.rxBuffer = this.rxBuffer.length === 0 ? chunk : Buffer.concat([this.rxBuffer, chunk])

    while (this.rxBuffer.length >= 2) {
      const byte0 = this.rxBuffer[0]!
      const byte1 = this.rxBuffer[1]!
      const fin = (byte0 & 0x80) !== 0
      const opcode = byte0 & 0x0f
      const masked = (byte1 & 0x80) !== 0
      let payloadLen = byte1 & 0x7f
      let offset = 2

      if (payloadLen === 126) {
        if (this.rxBuffer.length < 4) return
        payloadLen = this.rxBuffer.readUInt16BE(2)
        offset = 4
      } else if (payloadLen === 127) {
        if (this.rxBuffer.length < 10) return
        const bigLen = this.rxBuffer.readBigUInt64BE(2)
        if (bigLen > BigInt(Number.MAX_SAFE_INTEGER)) {
          this.terminate()
          return
        }
        payloadLen = Number(bigLen)
        offset = 10
      }

      const maskLen = masked ? 4 : 0
      const frameEnd = offset + maskLen + payloadLen
      if (this.rxBuffer.length < frameEnd) return

      let payload: Buffer
      if (masked) {
        const maskKey = this.rxBuffer.subarray(offset, offset + 4)
        payload = Buffer.allocUnsafe(payloadLen)
        const start = offset + 4
        for (let i = 0; i < payloadLen; i += 1) {
          payload[i] = this.rxBuffer[start + i]! ^ maskKey[i & 3]!
        }
      } else {
        payload = Buffer.from(this.rxBuffer.subarray(offset, frameEnd))
      }

      this.rxBuffer = this.rxBuffer.subarray(frameEnd)
      this.handleFrame(fin, opcode, payload)
    }
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode === OP_PING) {
      if (this.readyState === MinimalWebSocket.OPEN) {
        this.writeFrame(OP_PONG, payload)
      }
      return
    }

    if (opcode === OP_PONG) {
      this.emit('pong', payload)
      return
    }

    if (opcode === OP_CLOSE) {
      let code = 1005
      let reason = ''
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0)
        reason = payload.subarray(2).toString('utf8')
      }
      if (!this.closeSent && this.socket && this.readyState === MinimalWebSocket.OPEN) {
        this.closeSent = true
        this.readyState = MinimalWebSocket.CLOSING
        try {
          this.writeFrame(OP_CLOSE, payload.length >= 2 ? payload.subarray(0, 2) : Buffer.alloc(0))
        } catch {
          // Ignore write failures on close echo.
        }
      }
      this.readyState = MinimalWebSocket.CLOSED
      this.socket?.end()
      this.emitCloseOnce(code, reason)
      return
    }

    if (opcode === OP_TEXT || opcode === OP_BINARY) {
      if (fin) {
        this.emit('message', opcode === OP_TEXT ? payload.toString('utf8') : payload)
      } else {
        this.fragOpcode = opcode
        this.fragChunks = [payload]
      }
      return
    }

    if (opcode === OP_CONTINUATION && this.fragOpcode !== null) {
      this.fragChunks.push(payload)
      if (fin) {
        const combined = Buffer.concat(this.fragChunks)
        const op = this.fragOpcode
        this.fragOpcode = null
        this.fragChunks = []
        this.emit('message', op === OP_TEXT ? combined.toString('utf8') : combined)
      }
    }
  }
}
