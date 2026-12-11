import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import * as readline from 'node:readline'
import { type AuthStatus, AzureCliTokenProvider, redactSecret } from '../core/auth.ts'
import {
  type CapabilityPolicyMode,
  DEFAULT_TOKEN_RESOURCE,
  type FoundryConfig,
  type OrcaHandoffMode,
  type TransportPreference,
  parseHandoffAllow,
  resolveConfigFromEnv,
  resolveOrcaHandoffConfig,
  validateAgentName,
  validateTenantId
} from '../core/config.ts'
import { discoverAgents, type ResolvedTransport, selectTransport } from '../core/discovery.ts'
import { extractWorkspaceHints, syncReferencedArtifacts } from '../core/artifacts.ts'
import { type OrcaExec, OrcaHandoffController, parseHandoffBlocks } from '../core/handoff.ts'
import { invokeHttpAgent, makeAcpChunkNotification } from '../core/http-acp.ts'
import {
  FoundryWsAcpClient,
  type JsonRpcMessage,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
  extractUpdateText,
  isJsonRpcNotification,
  isJsonRpcRequest,
  isJsonRpcResponse
} from '../core/ws-acp.ts'
import { evaluateServerRequest, sanitizeInitializeParams } from './policy.ts'

const BRIDGE_VERSION = '0.2.0'

export interface BridgeCliArgs {
  mode: 'serve' | 'version' | 'help' | 'check' | 'auth-login' | 'auth-status' | 'auth-logout'
  force?: boolean
  endpoint?: string
  tenantId?: string
  agentName?: string
  transport?: TransportPreference
  policy?: CapabilityPolicyMode
  sessionId?: string
  artifactSync?: boolean
  orcaHandoff?: OrcaHandoffMode
  handoffAllow?: string
}

export function parseBridgeArgs(argv: string[]): BridgeCliArgs {
  const result: BridgeCliArgs = { mode: 'serve' }
  const value = (flag: string, i: number): string => {
    const v = argv[i + 1]
    if (v === undefined || v.startsWith('--')) throw new Error(`Flag ${flag} requires a value.`)
    return v
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--version' || arg === '-v' || arg === 'version') {
      result.mode = 'version'
      return result
    }
    if (arg === '--help' || arg === '-h' || arg === 'help') {
      result.mode = 'help'
      return result
    }
    if (arg === '--check' || arg === 'check') {
      result.mode = 'check'
    } else if (arg === 'login') {
      result.mode = 'auth-login'
    } else if (arg === 'auth') {
      const sub = argv[++i]
      if (sub === 'login' || sub === 'status' || sub === 'logout') {
        result.mode = `auth-${sub}`
      } else {
        throw new Error(`Unknown auth subcommand "${sub ?? ''}" (expected login|status|logout). Run with --help for usage.`)
      }
    } else if (arg === '--force') {
      result.force = true
    } else if (arg === '--endpoint') {
      result.endpoint = value(arg, i++)
    } else if (arg === '--tenant') {
      result.tenantId = value(arg, i++)
    } else if (arg === '--agent') {
      result.agentName = value(arg, i++)
    } else if (arg === '--transport') {
      const t = value(arg, i++)
      if (t !== 'auto' && t !== 'acp-ws' && t !== 'http-invocations' && t !== 'http-responses') {
        throw new Error(`Invalid --transport "${t}" (expected auto|acp-ws|http-invocations|http-responses).`)
      }
      result.transport = t
    } else if (arg === '--policy') {
      const p = value(arg, i++)
      if (p !== 'remote-only' && p !== 'scoped-local') {
        throw new Error(`Invalid --policy "${p}" (expected remote-only|scoped-local).`)
      }
      result.policy = p
    } else if (arg === '--session-id') {
      result.sessionId = value(arg, i++)
    } else if (arg === '--artifact-sync') {
      const v = value(arg, i++)
      if (v !== 'on' && v !== 'off') throw new Error(`Invalid --artifact-sync "${v}" (expected on|off).`)
      result.artifactSync = v === 'on'
    } else if (arg === '--orca-handoff') {
      const v = value(arg, i++)
      if (v !== 'off' && v !== 'allowlist') throw new Error(`Invalid --orca-handoff "${v}" (expected off|allowlist).`)
      result.orcaHandoff = v
    } else if (arg === '--handoff-allow') {
      const v = value(arg, i++)
      parseHandoffAllow(v)
      result.handoffAllow = v
    } else if (arg === '--profile') {
      value(arg, i++) // ACP host probe flag, e.g. `--profile acp`; accepted and ignored.
    } else if (arg === '--acp' || arg === 'acp') {
      // accepted and ignored
    } else {
      throw new Error(`Unknown argument "${arg}". Run with --help for usage.`)
    }
  }
  return result
}

export interface AuthCommandDeps {
  tenantId?: string
  force?: boolean
  createAuth: () => { inspect(): Promise<AuthStatus> }
  azLogin: (args: string[]) => Promise<number>
  out: (text: string) => void
  err: (text: string) => void
}

/** Interactive `az login` with inherited stdio; args are passed as an argv array, never a shell string. */
export function runInteractiveAzLogin(args: string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const child =
      process.platform === 'win32'
        ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'az', ...args], { stdio: 'inherit' })
        : spawn('az', args, { stdio: 'inherit' })
    child.once('error', reject)
    child.once('close', (code) => resolve(code ?? 1))
  })
}

function describeStatus(status: AuthStatus, tenantId?: string): string {
  const lines = ['Authenticated via Azure CLI (Entra ID) for https://ai.azure.com.']
  const tenant = status.tenantId ?? tenantId
  if (tenant) lines.push(`  Tenant:  ${tenant}`)
  if (status.expiresAt) lines.push(`  Expires: ${status.expiresAt} (in ${status.expiresInSec ?? 0}s)`)
  lines.push('  Status:  ready')
  return lines.join('\n')
}

function describeFailure(status: AuthStatus): string {
  return redactSecret(
    [`Not authenticated: ${status.error ?? 'token acquisition failed'}`, status.remediation].filter(Boolean).join('\n')
  )
}

export async function runAuthCommand(
  mode: 'auth-login' | 'auth-status' | 'auth-logout',
  deps: AuthCommandDeps
): Promise<number> {
  if (mode === 'auth-logout') {
    deps.out(
      [
        'Authentication is delegated to Azure CLI; this bridge stores no credentials of its own,',
        'so nothing was signed out. To sign out of Azure CLI globally, run: az logout',
        ''
      ].join('\n')
    )
    return 0
  }

  const status = await deps.createAuth().inspect()
  if (mode === 'auth-status') {
    if (status.authenticated) {
      deps.out(`${describeStatus(status, deps.tenantId)}\n`)
      return 0
    }
    deps.err(`${describeFailure(status)}\n`)
    return 1
  }

  if (status.authenticated && !deps.force) {
    deps.out(
      `${describeStatus(status, deps.tenantId)}\nAlready signed in. Use --force or run "az login${
        deps.tenantId ? ` --tenant ${deps.tenantId}` : ''
      }" to sign in again.\n`
    )
    return 0
  }

  const loginArgs = ['login']
  if (deps.tenantId) loginArgs.push('--tenant', deps.tenantId)
  let code: number
  try {
    code = await deps.azLogin(loginArgs)
  } catch (e) {
    deps.err(
      `${redactSecret(`Could not start Azure CLI (${e instanceof Error ? e.message : String(e)}). Install Azure CLI (az) and retry.`)}\n`
    )
    return 1
  }
  if (code !== 0) {
    deps.err(`az login failed (exit code ${code}).\n`)
    return code
  }
  const after = await deps.createAuth().inspect()
  if (!after.authenticated) {
    deps.err(`${describeFailure(after)}\n`)
    return 1
  }
  deps.out(`${describeStatus(after, deps.tenantId)}\n`)
  return 0
}

function logErr(message: string): void {
  process.stderr.write(`[foundry-acp-bridge] ${redactSecret(message)}\n`)
}

function writeStdout(message: JsonRpcMessage): void {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

export class FoundryAcpStdioBridge {
  private readonly config: FoundryConfig
  private readonly agentName: string
  private readonly auth: AzureCliTokenProvider
  private readonly emit: (msg: JsonRpcMessage) => void
  private readonly log: (msg: string) => void
  private readonly foundrySessionId: string
  private resolvedTransport: Exclude<ResolvedTransport, 'unsupported'> | null = null
  private wsClient: FoundryWsAcpClient | null = null
  private pendingServerRequests = new Map<string, (resp: JsonRpcResponse) => void>()
  private httpSessions = new Map<string, { foundrySessionId: string; abort?: AbortController }>()
  private lastInitializeParams: Record<string, unknown> | undefined
  private inflight = 0
  private closing = false
  private readonly artifactSync: boolean
  private readonly fetchImpl: typeof fetch | undefined
  private readonly handoff: OrcaHandoffController | null
  private sessionCwds = new Map<string, string>()
  private turns = new Map<string, { text: string; hints: Set<string> }>()

  constructor(options: {
    config: FoundryConfig
    agentName: string
    auth?: AzureCliTokenProvider
    foundrySessionId?: string
    emit?: (msg: JsonRpcMessage) => void
    log?: (msg: string) => void
    /** Materialize files the remote agent links in its answer under the session cwd (default true). */
    artifactSync?: boolean
    fetchImpl?: typeof fetch
    /** Opt-in allowlisted handoff to local Orca bots (default off). Does not change the capability policy. */
    orcaHandoff?: { mode: OrcaHandoffMode; allow?: readonly string[]; exec?: OrcaExec; command?: string }
  }) {
    this.config = options.config
    this.agentName = validateAgentName(options.agentName)
    this.auth =
      options.auth ??
      new AzureCliTokenProvider({
        resource: options.config.tokenResource,
        tenantId: options.config.tenantId,
        accessTokenOverride: options.config.accessTokenOverride
      })
    this.foundrySessionId = options.foundrySessionId || randomUUID()
    this.emit = options.emit ?? writeStdout
    this.log = options.log ?? logErr
    this.artifactSync = options.artifactSync ?? true
    this.fetchImpl = options.fetchImpl
    const handoff = options.orcaHandoff
    this.handoff =
      handoff?.mode === 'allowlist'
        ? new OrcaHandoffController({ allow: handoff.allow, exec: handoff.exec, command: handoff.command, log: this.log })
        : null
  }

  private get collectsTurns(): boolean {
    return this.artifactSync || this.handoff !== null
  }

  private observeUpdate(notif: JsonRpcNotification): void {
    if (!this.collectsTurns || notif.method !== 'session/update') return
    const sessionId = typeof notif.params?.sessionId === 'string' ? notif.params.sessionId : undefined
    const update = notif.params?.update as Record<string, unknown> | undefined
    if (!sessionId || !update) return
    const turn = this.turns.get(sessionId)
    if (!turn) return
    const text = extractUpdateText(notif)
    if (text) {
      turn.text += text
    } else if (typeof update.sessionUpdate === 'string' && update.sessionUpdate.startsWith('tool_call')) {
      for (const hint of extractWorkspaceHints(JSON.stringify(update))) turn.hints.add(hint)
    }
  }

  private trackSessionCwd(method: string, params: Record<string, unknown> | undefined, result: unknown): void {
    if (method !== 'session/new' && method !== 'session/load') return
    const cwd = typeof params?.cwd === 'string' ? params.cwd : undefined
    const resultId = (result as { sessionId?: unknown } | null | undefined)?.sessionId
    const sessionId = typeof resultId === 'string' ? resultId : typeof params?.sessionId === 'string' ? params.sessionId : undefined
    if (cwd && sessionId) this.sessionCwds.set(sessionId, cwd)
  }

  private beginTurn(sessionId: string): void {
    if (this.collectsTurns) this.turns.set(sessionId, { text: '', hints: new Set() })
  }

  /** Context about local Orca bots for the outbound prompt (once per session; every turn for stateless upstreams). */
  private async handoffContext(sessionId: string, everyTurn = false): Promise<string | null> {
    if (!this.handoff) return null
    try {
      return await this.handoff.promptContext(sessionId, everyTurn)
    } catch (err) {
      this.log(`Orca handoff context skipped: ${err instanceof Error ? err.message : String(err)}`)
      return null
    }
  }

  /**
   * Ends a turn without ever failing it: fetches files the agent linked (and handoff `bodyFile`s) into the session
   * cwd, then runs any `orca-handoff` blocks and streams the receipt to the client.
   */
  private async finishTurn(sessionId: string, foundrySessionId: string): Promise<void> {
    const turn = this.turns.get(sessionId)
    this.turns.delete(sessionId)
    if (!turn?.text) return
    const cwd = this.sessionCwds.get(sessionId)
    const blocks = this.handoff ? parseHandoffBlocks(turn.text) : []
    const syncedFiles = new Set<string>()
    if (this.artifactSync && cwd) {
      try {
        const result = await syncReferencedArtifacts({
          config: this.config,
          agentName: this.agentName,
          auth: this.auth,
          foundrySessionId,
          cwd,
          text: turn.text,
          hintText: [...turn.hints].map((h) => `/workspaces/${h}/`).join(' '),
          extraRefs: blocks.flatMap((b) => (b.request?.bodyFile ? [b.request.bodyFile] : [])),
          fetchImpl: this.fetchImpl,
          log: this.log
        })
        for (const file of result.synced) {
          try {
            syncedFiles.add(fs.realpathSync(file.localPath))
          } catch {
            // removed since it was written; a bodyFile pointing at it is refused
          }
        }
      } catch (err) {
        this.log(`Artifact sync failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (!this.handoff || blocks.length === 0) return
    try {
      const receipt = await this.handoff.handleTurn({ sessionId, cwd, blocks, syncedFiles })
      if (receipt) this.emit(makeAcpChunkNotification(sessionId, receipt))
    } catch (err) {
      this.log(`Orca handoff failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  private transportPromise: Promise<Exclude<ResolvedTransport, 'unsupported'>> | null = null

  resolveTransport(): Promise<Exclude<ResolvedTransport, 'unsupported'>> {
    if (!this.transportPromise) {
      this.transportPromise = this.doResolveTransport().catch((err) => {
        this.transportPromise = null
        throw err
      })
    }
    return this.transportPromise
  }

  private async doResolveTransport(): Promise<Exclude<ResolvedTransport, 'unsupported'>> {
    if (this.resolvedTransport) return this.resolvedTransport
    if (this.config.transportPreference !== 'auto') {
      this.resolvedTransport = this.config.transportPreference
      return this.resolvedTransport
    }
    let agents: Awaited<ReturnType<typeof discoverAgents>> | null = null
    try {
      agents = await discoverAgents(this.config, this.auth)
    } catch (err) {
      // Listing can be denied for data-plane-only identities; fall back to the native ACP transport.
      this.log(`Agent discovery skipped (${err instanceof Error ? err.message : String(err)}); defaulting to acp-ws.`)
    }
    if (agents) {
      const match = agents.find((a) => a.name === this.agentName)
      if (!match) {
        throw new Error(`Foundry agent "${this.agentName}" was not found in the project (${agents.length} agent(s) discovered).`)
      }
      const picked = selectTransport(match, 'auto')
      if (picked === 'unsupported') {
        throw new Error(
          `Foundry agent "${this.agentName}" exposes no supported protocol (invocations_ws, invocations or responses).`
        )
      }
      this.resolvedTransport = picked
      this.log(`Discovered "${this.agentName}" (v${match.version}) -> transport=${picked}`)
      return picked
    }
    this.resolvedTransport = 'acp-ws'
    return this.resolvedTransport
  }

  async handleInboundMessage(msg: JsonRpcMessage): Promise<void> {
    // Client replying to a server-initiated JSON-RPC request (only possible under scoped-local)
    if (isJsonRpcResponse(msg)) {
      const key = String(msg.id)
      const resolver = this.pendingServerRequests.get(key)
      if (resolver) {
        this.pendingServerRequests.delete(key)
        resolver(msg)
      }
      return
    }

    if (isJsonRpcRequest(msg)) {
      try {
        const transport = await this.resolveTransport()
        if (transport === 'acp-ws') {
          await this.handleWsMessage(msg)
        } else {
          await this.handleHttpMessage(msg, transport === 'http-responses' ? 'responses' : 'invocations')
        }
      } catch (err) {
        this.emit({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32000, message: redactSecret(err instanceof Error ? err.message : String(err)) }
        })
      }
      return
    }

    const transport = await this.resolveTransport()
    if (transport === 'acp-ws') {
      await this.handleWsMessage(msg)
    } else {
      await this.handleHttpMessage(msg, transport === 'http-responses' ? 'responses' : 'invocations')
    }
  }

  async close(): Promise<void> {
    this.closing = true
    for (const [, session] of this.httpSessions) {
      session.abort?.abort()
    }
    this.httpSessions.clear()
    if (this.wsClient) {
      await this.wsClient.close()
      this.wsClient = null
    }
  }

  private async ensureWsConnected(): Promise<FoundryWsAcpClient> {
    if (this.closing) throw new Error('Bridge is shutting down.')
    if (this.wsClient && this.wsClient.isOpen && (!this.wsClient.tokenNearExpiry || this.inflight > 0)) {
      return this.wsClient
    }
    if (this.wsClient) {
      this.log('Reconnecting WebSocket ACP (closed or token near expiry)...')
      await this.wsClient.close()
      this.wsClient = null
    }

    const client = new FoundryWsAcpClient({
      config: this.config,
      agentName: this.agentName,
      auth: this.auth,
      foundrySessionId: this.foundrySessionId,
      onNotification: (notif: JsonRpcNotification) => {
        this.observeUpdate(notif)
        this.emit(notif)
      },
      onServerRequest: (req: JsonRpcRequest) => this.handleRemoteServerRequest(req),
      onClose: (code, reason) => this.log(`Upstream WS closed (code=${code}, reason=${reason || 'none'}).`),
      onLog: (m) => this.log(m)
    })
    await client.connect()
    this.wsClient = client

    // If we reconnected after an earlier initialize, replay initialize transparently.
    if (this.lastInitializeParams) {
      await client.request('initialize', this.lastInitializeParams)
    }
    return client
  }

  private async handleRemoteServerRequest(req: JsonRpcRequest): Promise<JsonRpcResponse> {
    const blocked = evaluateServerRequest(req, this.config.capabilityPolicy)
    if (blocked) {
      this.log(`Denied remote request "${req.method}" under policy=${this.config.capabilityPolicy}.`)
      return blocked
    }
    const key = String(req.id)
    return new Promise<JsonRpcResponse>((resolve) => {
      this.pendingServerRequests.set(key, resolve)
      this.emit(req)
    })
  }

  private async handleWsMessage(msg: JsonRpcMessage): Promise<void> {
    if (isJsonRpcNotification(msg)) {
      // Notifications (notably session/cancel) must reach the live socket, never trigger a reconnect.
      if (this.wsClient?.isOpen) this.wsClient.notify(msg.method, msg.params)
      else this.log(`Dropped "${msg.method}" notification: upstream WebSocket is not connected.`)
      return
    }
    if (!isJsonRpcRequest(msg)) return

    try {
      const wasInitialInit = msg.method === 'initialize'
      let params = msg.params
      if (wasInitialInit) {
        params = sanitizeInitializeParams(msg.params, this.config.capabilityPolicy)
        // Ensure reconnect doesn't replay initialize twice during the first handshake.
        this.lastInitializeParams = undefined
      }

      const client = await this.ensureWsConnected()
      const promptSessionId =
        msg.method === 'session/prompt' && typeof params?.sessionId === 'string' ? params.sessionId : undefined
      if (promptSessionId) {
        const context = await this.handoffContext(promptSessionId)
        if (context) {
          const prompt = Array.isArray(params?.prompt) ? (params.prompt as unknown[]) : []
          params = { ...params, prompt: [{ type: 'text', text: context }, ...prompt] }
        }
        this.beginTurn(promptSessionId)
      }
      this.inflight++
      let result: unknown
      try {
        result = await client.request(msg.method, params, { id: msg.id })
      } finally {
        this.inflight--
      }
      this.trackSessionCwd(msg.method, params, result)
      if (promptSessionId) await this.finishTurn(promptSessionId, this.foundrySessionId)
      if (wasInitialInit) {
        this.lastInitializeParams = params
      }
      this.emit({
        jsonrpc: '2.0',
        id: msg.id,
        result
      })
    } catch (err) {
      const failedSession = typeof msg.params?.sessionId === 'string' ? msg.params.sessionId : undefined
      if (failedSession) this.turns.delete(failedSession)
      const code =
        typeof err === 'object' && err !== null && 'code' in err && typeof (err as { code?: unknown }).code === 'number'
          ? (err as { code: number }).code
          : -32000
      this.emit({
        jsonrpc: '2.0',
        id: msg.id,
        error: {
          code,
          message: redactSecret(err instanceof Error ? err.message : String(err))
        }
      })
    }
  }

  private newHttpSession(): { foundrySessionId: string; abort?: AbortController } {
    // The first ACP session uses the configured/--session-id value; later ones get their own Foundry session.
    return { foundrySessionId: this.httpSessions.size === 0 ? this.foundrySessionId : randomUUID() }
  }

  private async handleHttpMessage(
    msg: JsonRpcMessage,
    protocol: 'invocations' | 'responses'
  ): Promise<void> {
    if (isJsonRpcNotification(msg)) {
      if (msg.method === 'session/cancel') {
        const sid = typeof msg.params?.sessionId === 'string' ? msg.params.sessionId : undefined
        if (sid) this.httpSessions.get(sid)?.abort?.abort()
      }
      return
    }
    if (!isJsonRpcRequest(msg)) return

    try {
      if (msg.method === 'initialize') {
        this.emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { image: false, audio: false, embeddedContext: false }
            },
            agentInfo: {
              name: this.agentName,
              title: `${this.agentName} (Foundry HTTP ${protocol})`,
              version: BRIDGE_VERSION
            },
            authMethods: []
          }
        })
        return
      }

      if (msg.method === 'session/new') {
        const sessionId = randomUUID()
        this.httpSessions.set(sessionId, this.newHttpSession())
        this.trackSessionCwd('session/new', msg.params, { sessionId })
        this.emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId }
        })
        return
      }

      if (msg.method === 'session/load') {
        const sessionId =
          typeof msg.params?.sessionId === 'string' && msg.params.sessionId
            ? msg.params.sessionId
            : randomUUID()
        if (!this.httpSessions.has(sessionId)) {
          this.httpSessions.set(sessionId, this.newHttpSession())
        }
        this.trackSessionCwd('session/load', msg.params, { sessionId })
        this.emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId }
        })
        return
      }

      if (msg.method === 'session/prompt') {
        const sessionId = typeof msg.params?.sessionId === 'string' ? msg.params.sessionId : randomUUID()
        const entry = this.httpSessions.get(sessionId)
        if (!entry) {
          this.emit({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32602, message: `Unknown sessionId "${sessionId}"; call session/new first.` }
          })
          return
        }

        const promptBlocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt : []
        const promptText = promptBlocks
          .map((block: unknown) =>
            block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string'
              ? (block as { text: string }).text
              : ''
          )
          .filter(Boolean)
          .join('\n')

        const abort = new AbortController()
        entry.abort = abort
        // http-responses keeps no conversation state, so its context must ride along on every turn.
        const context = await this.handoffContext(sessionId, protocol === 'responses')
        this.beginTurn(sessionId)

        try {
          await invokeHttpAgent({
            config: this.config,
            agentName: this.agentName,
            protocol,
            auth: this.auth,
            prompt: context ? `${context}\n\n${promptText}` : promptText,
            foundrySessionId: entry.foundrySessionId,
            signal: abort.signal,
            onChunk: (chunk) => {
              const notif = makeAcpChunkNotification(sessionId, chunk)
              this.observeUpdate(notif)
              this.emit(notif)
            }
          })
        } catch (err) {
          this.turns.delete(sessionId)
          if (abort.signal.aborted && !this.closing) {
            this.emit({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } })
            return
          }
          throw err
        } finally {
          if (entry.abort === abort) entry.abort = undefined
        }

        await this.finishTurn(sessionId, entry.foundrySessionId)
        this.emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: { stopReason: 'end_turn' }
        })
        return
      }

      this.emit({
        jsonrpc: '2.0',
        id: msg.id,
        error: {
          code: -32601,
          message: `Method "${msg.method}" is not supported by Foundry HTTP ${protocol} adapter.`
        }
      })
    } catch (err) {
      this.emit({
        jsonrpc: '2.0',
        id: msg.id,
        error: {
          code: -32000,
          message: redactSecret(err instanceof Error ? err.message : String(err))
        }
      })
    }
  }
}

async function runCli(): Promise<void> {
  const args = parseBridgeArgs(process.argv.slice(2))

  if (args.mode === 'version') {
    process.stdout.write(`foundry-hosted-agents-acp-bridge ${BRIDGE_VERSION}\n`)
    return
  }

  if (args.mode === 'help') {
    process.stdout.write(
      [
        `foundry-hosted-agents-acp-bridge v${BRIDGE_VERSION}`,
        'Standalone NDJSON stdio ACP bridge for Microsoft Foundry Hosted Agents.',
        '',
        'Usage:',
        '  node dist/acp-bridge.mjs --endpoint <url> --agent <name> [--tenant <id>] [--transport auto|acp-ws|http-invocations|http-responses] [--policy remote-only|scoped-local] [--artifact-sync on|off] [--orca-handoff off|allowlist] [--handoff-allow <csv>]',
        '  node dist/acp-bridge.mjs [flags] auth login [--force]   Sign in via Azure CLI (skipped if already signed in)',
        '  node dist/acp-bridge.mjs [flags] auth status            Show Entra ID sign-in status (exit 1 if signed out)',
        '  node dist/acp-bridge.mjs [flags] auth logout            Explain how to sign out (use "az logout")',
        '  (`login` is an alias of `auth login`; flags may appear before or after the subcommand.)',
        '',
        'Orca handoff (opt-in; remote-only policy is unchanged):',
        '  --orca-handoff off|allowlist  off (default) | allowlist: tell the remote agent which local Orca bots exist and run',
        '                                its ```orca-handoff blocks locally via "orca orchestration send|reply" after each turn',
        '  --handoff-allow <csv>         Exact local bot names it may address (default or "*": any non-self, unpaused local bot)',
        '',
        'Environment variables:',
        '  FOUNDRY_PROJECT_ENDPOINT   Microsoft Foundry project endpoint URL',
        '  FOUNDRY_AGENT_NAME         Target Foundry hosted agent name',
        '  FOUNDRY_TENANT_ID          Optional Entra ID tenant ID/domain (cross-tenant)',
        '  FOUNDRY_TRANSPORT          auto | acp-ws | http-invocations | http-responses',
        '  FOUNDRY_CAPABILITY_POLICY  remote-only (default) | scoped-local',
        '  FOUNDRY_ARTIFACT_SYNC      on (default) | off; download files the agent links in its answer into the session cwd',
        '  FOUNDRY_ORCA_HANDOFF       off (default) | allowlist; same as --orca-handoff',
        '  FOUNDRY_HANDOFF_ALLOW      Comma-separated bot names; same as --handoff-allow',
        '  ORCA_CLI_COMMAND           Orca CLI used for handoffs (default: orca; orca.exe on Windows; orca-ide on Linux if on PATH)',
        ''
      ].join('\n')
    )
    return
  }

  if (args.mode === 'auth-login' || args.mode === 'auth-status' || args.mode === 'auth-logout') {
    const tenantId = validateTenantId(args.tenantId ?? process.env.FOUNDRY_TENANT_ID)
    process.exitCode = await runAuthCommand(args.mode, {
      tenantId,
      force: args.force,
      createAuth: () => new AzureCliTokenProvider({ resource: DEFAULT_TOKEN_RESOURCE, tenantId }),
      azLogin: runInteractiveAzLogin,
      out: (t) => process.stdout.write(t),
      err: (t) => process.stderr.write(t)
    })
    return
  }

  const config = resolveConfigFromEnv(process.env, {
    endpoint: args.endpoint,
    tenantId: args.tenantId,
    defaultAgent: args.agentName,
    transportPreference: args.transport,
    capabilityPolicy: args.policy
  })

  if (!config.defaultAgent) {
    throw new Error('Target Foundry agent name is required (pass --agent <name> or set FOUNDRY_AGENT_NAME).')
  }

  const handoff = resolveOrcaHandoffConfig(process.env, { mode: args.orcaHandoff, allow: args.handoffAllow })

  const auth = new AzureCliTokenProvider({
    resource: config.tokenResource,
    tenantId: config.tenantId,
    accessTokenOverride: config.accessTokenOverride
  })

  if (args.mode === 'check') {
    const status = await auth.inspect()
    const agents = status.authenticated ? await discoverAgents(config, auth) : []
    const target = agents.find((a) => a.name === config.defaultAgent)
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: status.authenticated && Boolean(target),
          auth: status,
          agent: target ?? null,
          discoveredCount: agents.length
        },
        null,
        2
      )}\n`
    )
    if (!status.authenticated || !target) process.exitCode = 1
    return
  }

  if (handoff.mode === 'allowlist') {
    logErr(`Orca handoff enabled for ${handoff.allow ? `bots: ${handoff.allow.join(', ')}` : 'any non-self local bot'}.`)
  } else if (handoff.allow) {
    logErr('--handoff-allow / FOUNDRY_HANDOFF_ALLOW has no effect without --orca-handoff allowlist.')
  }

  const bridge = new FoundryAcpStdioBridge({
    config,
    agentName: config.defaultAgent,
    auth,
    foundrySessionId: args.sessionId,
    artifactSync: args.artifactSync ?? !/^(off|0|false|no)$/i.test(process.env.FOUNDRY_ARTIFACT_SYNC ?? ''),
    orcaHandoff: handoff
  })

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity
  })

  // Requests are serialized to preserve ACP ordering. Responses to server requests and notifications
  // (notably session/cancel) bypass the queue; otherwise they would wait behind the very prompt they target.
  let queue = Promise.resolve()
  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let parsed: JsonRpcMessage
    try {
      parsed = JSON.parse(trimmed) as JsonRpcMessage
    } catch {
      logErr(`Ignoring malformed JSON line on stdin: ${trimmed.slice(0, 120)}`)
      return
    }
    const onError = (err: unknown): void => {
      logErr(`Unhandled bridge error: ${err instanceof Error ? err.message : String(err)}`)
    }
    if (isJsonRpcRequest(parsed)) {
      queue = queue.then(() => bridge.handleInboundMessage(parsed)).catch(onError)
    } else {
      bridge.handleInboundMessage(parsed).catch(onError)
    }
  })

  const shutdown = (): void => {
    rl.close()
    void bridge.close().finally(() => process.exit(0))
  }

  // stdin EOF means the client is gone: abort in-flight work instead of waiting for it.
  rl.on('close', shutdown)
  process.stdout.on('error', shutdown)
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

// Only auto-start when executed directly as a CLI entry point (not when imported in tests).
const invokedAsMain =
  typeof process.argv[1] === 'string' &&
  (process.argv[1].endsWith('acp-bridge.mjs') || process.argv[1].endsWith('cli.ts'))

if (invokedAsMain) {
  runCli().catch((err) => {
    logErr(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
