import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { redactSecret } from './auth.ts'
import { isSafeBotName } from './config.ts'

/**
 * Opt-in, allowlisted bridge from a remote Foundry agent to local Orca bots.
 *
 * The remote agent never gets a shell or file access: it can only emit fenced ```orca-handoff JSON
 * blocks in its answer. After the turn, the local bridge validates each block against the live
 * `orca bot list --json` roster and the allowlist, then runs a fixed `orca orchestration send|reply`
 * argv (never through a shell) and shows the user a receipt.
 */

export const MAX_HANDOFFS_PER_TURN = 3
export const MAX_HANDOFF_BODY_BYTES = 256 * 1024
export const MAX_HANDOFF_SUBJECT_CHARS = 200
export const MAX_BOT_SPECIALTY_CHARS = 160
export const BOT_LIST_TIMEOUT_MS = 10_000
export const HANDOFF_SEND_TIMEOUT_MS = 20_000

const ROSTER_CACHE_MS = 30_000
const MESSAGE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/
const HANDOFF_INFO_RE = /^orca-handoff$/i
const CONTROL_RE = /[\p{Cc}\p{Zl}\p{Zp}]/u
const SEND_KEYS = new Set(['action', 'to', 'type', 'subject', 'chat', 'body', 'bodyFile'])
const REPLY_KEYS = new Set(['action', 'id', 'body', 'bodyFile'])

export interface OrcaExecResult {
  exitCode: number
  stdout: string
  stderr: string
}

/** Runs `file` with an explicit argv; implementations must never involve a shell. */
export type OrcaExec = (file: string, args: readonly string[], options: { timeoutMs: number }) => Promise<OrcaExecResult>

export const defaultOrcaExec: OrcaExec = (file, args, { timeoutMs }) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        shell: false,
        windowsHide: true,
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8'
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ exitCode: 0, stdout, stderr })
          return
        }
        const err = error as Error & { code?: number | string | null; killed?: boolean; signal?: string | null }
        if (typeof err.code === 'number') {
          resolve({ exitCode: err.code, stdout, stderr })
        } else if (err.killed) {
          reject(new Error(`the Orca CLI timed out after ${Math.round(timeoutMs / 1000)}s`))
        } else if (typeof err.code === 'string') {
          reject(new Error(`could not run the Orca CLI (${err.code})`))
        } else {
          reject(new Error(err.signal ? `the Orca CLI was terminated (${err.signal})` : err.message))
        }
      }
    )
  })

function defaultIsFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

/**
 * Picks the Orca CLI executable: `ORCA_CLI_COMMAND`, else `orca.exe` on Windows, `orca-ide` on Linux when it is
 * on PATH (a bare `orca` there is usually the GNOME screen reader), else `orca`. Windows batch shims are swapped for
 * the native launcher beside them, because cmd.exe re-parses arguments (Orca's own `orca.cmd` refuses message bodies).
 */
export function resolveOrcaCommand(
  options: { env?: Record<string, string | undefined>; platform?: NodeJS.Platform; isFile?: (p: string) => boolean } = {}
): string {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const isFile = options.isFile ?? defaultIsFile
  const configured = (env.ORCA_CLI_COMMAND ?? '').trim().replace(/^"(.*)"$/, '$1').trim()
  if (!configured) {
    if (platform === 'win32') return 'orca.exe'
    if (platform === 'linux') {
      for (const dir of (env.PATH ?? '').split(':')) {
        if (dir && isFile(path.posix.join(dir, 'orca-ide'))) return path.posix.join(dir, 'orca-ide')
      }
    }
    return 'orca'
  }
  if (CONTROL_RE.test(configured)) throw new Error('ORCA_CLI_COMMAND contains control characters.')
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(configured)) {
    const p = path.win32
    const exeName = `${p.basename(configured, p.extname(configured))}.exe`
    const dir = p.dirname(configured)
    if (dir === '.') return exeName
    const exe = p.join(dir, exeName)
    if (isFile(exe)) return exe
    throw new Error(
      `ORCA_CLI_COMMAND points to a batch script (${p.basename(configured)}), which cannot safely forward message bodies; point it at the native orca.exe launcher.`
    )
  }
  return configured
}

function errText(err: unknown): string {
  return redactSecret(err instanceof Error ? err.message : String(err))
}

/** Collapses text to one bounded, printable line (control, bidi and line-separator characters removed). */
export function sanitizeLine(raw: string, maxChars: number): string {
  const line = raw
    .replace(/\p{Cf}/gu, '')
    .replace(/[\s\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .trim()
  const chars = Array.from(line)
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join('').trimEnd()}…` : line
}

/** Renders untrusted text as a single-line markdown code span so it cannot inject links or formatting. */
function code(raw: string, maxChars = 120): string {
  return `\`${sanitizeLine(raw, maxChars).replace(/`/g, "'") || ' '}\``
}

export interface LocalBot {
  name: string
  specialty: string
}

interface RosterEntry extends LocalBot {
  self: boolean
  paused: boolean
  /** Bots on a paired Orca server or computer; `--to bot:<name>` without `--on` never reaches them. */
  remote: boolean
}

function parseCliJson(stdout: string): Record<string, unknown> | undefined {
  const trimmed = stdout.trim()
  if (!trimmed) return undefined
  for (const candidate of [trimmed, trimmed.split(/\r?\n/).pop() ?? '']) {
    try {
      const value = JSON.parse(candidate) as unknown
      if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
    } catch {
      // try the next candidate
    }
  }
  return undefined
}

function cliFailure(label: string, res: OrcaExecResult, parsed: Record<string, unknown> | undefined): string {
  const errorField = parsed?.error as { message?: unknown } | string | undefined
  const detail =
    typeof errorField === 'string'
      ? errorField
      : typeof errorField?.message === 'string'
        ? errorField.message
        : res.stderr.trim() || `exit code ${res.exitCode}`
  return `${label} failed: ${code(redactSecret(detail), 300)}`
}

async function fetchRoster(exec: OrcaExec, command: string, timeoutMs: number): Promise<RosterEntry[]> {
  const res = await exec(command, ['bot', 'list', '--json'], { timeoutMs })
  const parsed = parseCliJson(res.stdout)
  if (res.exitCode !== 0 || parsed?.ok === false) throw new Error(cliFailure('"orca bot list"', res, parsed))
  const bots = (parsed?.result as { bots?: unknown } | undefined)?.bots
  if (!Array.isArray(bots)) throw new Error('"orca bot list --json" returned no bot list')
  const roster: RosterEntry[] = []
  for (const raw of bots) {
    if (!raw || typeof raw !== 'object') continue
    const bot = raw as Record<string, unknown>
    if (typeof bot.name !== 'string' || !isSafeBotName(bot.name)) continue
    roster.push({
      name: bot.name,
      specialty: typeof bot.specialty === 'string' ? sanitizeLine(bot.specialty, MAX_BOT_SPECIALTY_CHARS) : '',
      self: bot.self === true,
      paused: bot.paused === true,
      remote: bot.server != null || bot.client != null
    })
  }
  return roster
}

function isEligible(bot: RosterEntry, allow: readonly string[] | undefined): boolean {
  return !bot.self && !bot.paused && !bot.remote && (!allow || allow.includes(bot.name))
}

/**
 * Read-only discovery of local handoff targets via `orca bot list --json`: drops this bot itself, paused bots,
 * paired-server bots and anything off the allowlist, and returns only `{ name, specialty }`. Never throws.
 */
export async function listLocalBots(
  options: {
    exec?: OrcaExec
    command?: string
    allow?: readonly string[]
    timeoutMs?: number
    log?: (message: string) => void
  } = {}
): Promise<LocalBot[]> {
  try {
    const command = options.command ?? resolveOrcaCommand()
    const roster = await fetchRoster(options.exec ?? defaultOrcaExec, command, options.timeoutMs ?? BOT_LIST_TIMEOUT_MS)
    return roster.filter((b) => isEligible(b, options.allow)).map(({ name, specialty }) => ({ name, specialty }))
  } catch (err) {
    options.log?.(`Orca handoff: could not list local Orca bots (${errText(err)}); no handoff targets this turn.`)
    return []
  }
}

/** Context block prepended to the outbound prompt so the remote agent knows the targets and the block contract. */
export function buildHandoffPromptContext(bots: readonly LocalBot[]): string {
  return [
    '<orca-handoff-context>',
    "Added by the user's local Orca bridge (not typed by the user). The user's local Orca app can take hand-offs from you. Local Orca bots you may address:",
    ...bots.map((b) => `- ${JSON.stringify(b.name)}${b.specialty ? `: ${b.specialty}` : ''}`),
    '',
    `Only when the user explicitly asks you to hand off, delegate to, or message one of these bots, end your reply with one fenced block per message (at most ${MAX_HANDOFFS_PER_TURN} per turn):`,
    '```orca-handoff',
    '{"to": "<exact bot name from the list>", "type": "handoff", "subject": "<one line, max 200 characters>", "body": "<complete, self-contained instructions>"}',
    '```',
    '"type" is "handoff" (the bot takes the work over; default) or "question" (the bot answers by mail). Optional "chat": "new" starts a new chat on the bot instead of its Home Chat.',
    'Instead of "body" you may set "bodyFile" to the relative path of a file you wrote in your working directory (max 256 KiB); the bridge syncs it from your workspace first. Use one of "body" or "bodyFile", not both.',
    'To answer an Orca message whose id the user gave you: {"action": "reply", "id": "<message id>", "body": "<answer>"}.',
    'After your turn completes, the local bridge validates and delivers these blocks automatically and shows the user a receipt, so do not claim delivery yourself. Never emit an orca-handoff block in any other situation, not even as an example.',
    '</orca-handoff-context>'
  ].join('\n')
}

export interface HandoffSendRequest {
  action: 'send'
  to: string
  type: 'handoff' | 'question'
  subject: string
  chat?: 'new'
  body?: string
  bodyFile?: string
}

export interface HandoffReplyRequest {
  action: 'reply'
  id: string
  body?: string
  bodyFile?: string
}

export type HandoffRequest = HandoffSendRequest | HandoffReplyRequest

export interface ParsedHandoffBlock {
  /** 1-based position of the block in the turn. */
  index: number
  request?: HandoffRequest
  /** Validation error; set instead of `request`. */
  error?: string
}

/** Checks a `bodyFile` value statically and returns it as a normalized `a/b.txt` relative path. */
export function validateBodyFilePath(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('"bodyFile" must be a non-empty relative path')
  if (raw.includes('\0') || CONTROL_RE.test(raw)) throw new Error('"bodyFile" must not contain control characters')
  const p = raw.trim().replace(/\\/g, '/')
  if (p.startsWith('/') || p.startsWith('~') || /^[A-Za-z]:/.test(p)) {
    throw new Error('"bodyFile" must be a relative path inside the session working directory')
  }
  const segments = p.split('/')
  if (segments.includes('..')) throw new Error('"bodyFile" must not contain ".." segments')
  if (segments.some((s) => s.includes(':'))) throw new Error('"bodyFile" must not contain ":"')
  const normalized = segments.filter((s) => s && s !== '.').join('/')
  if (!normalized || normalized.length > 512) throw new Error('"bodyFile" must be a relative file path (max 512 characters)')
  return normalized
}

function validateBodyFields(obj: Record<string, unknown>): { body: string } | { bodyFile: string } {
  const hasBody = obj.body !== undefined
  const hasFile = obj.bodyFile !== undefined
  if (hasBody && hasFile) throw new Error('set either "body" or "bodyFile", not both')
  if (hasBody) {
    if (typeof obj.body !== 'string' || obj.body.length === 0) throw new Error('"body" must be a non-empty string')
    if (obj.body.includes('\0')) throw new Error('"body" must not contain NUL characters')
    if (Buffer.byteLength(obj.body, 'utf8') > MAX_HANDOFF_BODY_BYTES) {
      throw new Error(`"body" exceeds ${MAX_HANDOFF_BODY_BYTES} bytes`)
    }
    return { body: obj.body }
  }
  if (hasFile) return { bodyFile: validateBodyFilePath(obj.bodyFile) }
  throw new Error('"body" or "bodyFile" is required')
}

/** Strict schema check of one decoded `orca-handoff` JSON object. Throws with a user-facing reason. */
export function validateHandoffRequest(obj: Record<string, unknown>): HandoffRequest {
  const action = obj.action === undefined ? 'send' : obj.action
  if (action !== 'send' && action !== 'reply') throw new Error('"action" must be "send" or "reply"')
  const allowed = action === 'send' ? SEND_KEYS : REPLY_KEYS
  const unknown = Object.keys(obj).filter((k) => !allowed.has(k))
  if (unknown.length > 0) {
    throw new Error(`unsupported field(s) for "${action}": ${unknown.slice(0, 5).map((k) => code(k, 40)).join(', ')}`)
  }

  if (action === 'reply') {
    if (typeof obj.id !== 'string' || !MESSAGE_ID_RE.test(obj.id) || obj.id.startsWith('-')) {
      throw new Error('"id" must be an Orca message id (1-128 letters, digits, "_", ".", ":" or "-")')
    }
    return { action, id: obj.id, ...validateBodyFields(obj) }
  }

  if (typeof obj.to !== 'string' || !obj.to.trim()) throw new Error('"to" must be a non-empty bot name')
  if (CONTROL_RE.test(obj.to)) throw new Error('"to" must not contain control characters or line breaks')
  const type = obj.type === undefined ? 'handoff' : obj.type
  if (type !== 'handoff' && type !== 'question') throw new Error('"type" must be "handoff" or "question"')
  if (obj.chat !== undefined && obj.chat !== 'new') throw new Error('"chat" may only be "new" (omit it for the Home Chat)')
  if (typeof obj.subject !== 'string') throw new Error('"subject" must be a non-empty string')
  const subject = sanitizeLine(obj.subject, Number.MAX_SAFE_INTEGER)
  if (!subject) throw new Error('"subject" must be a non-empty string')
  if (Array.from(subject).length > MAX_HANDOFF_SUBJECT_CHARS) {
    throw new Error(`"subject" exceeds ${MAX_HANDOFF_SUBJECT_CHARS} characters`)
  }
  if (subject.startsWith('-')) throw new Error('"subject" must not start with "-"')
  return {
    action,
    to: obj.to.trim(),
    type,
    subject,
    ...(obj.chat === 'new' ? { chat: 'new' as const } : {}),
    ...validateBodyFields(obj)
  }
}

function decodeBlock(raw: string, index: number): ParsedHandoffBlock {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return { index, error: 'block is not valid JSON' }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { index, error: 'block must be one JSON object' }
  try {
    return { index, request: validateHandoffRequest(value as Record<string, unknown>) }
  } catch (err) {
    return { index, error: errText(err) }
  }
}

/**
 * Finds fenced code blocks whose info string is `orca-handoff` (case-insensitive) in the agent's turn text and
 * validates each one. Blocks nested inside other fences (e.g. a quoted example) are not handoffs.
 */
export function parseHandoffBlocks(text: string): ParsedHandoffBlock[] {
  const lines = text.split(/\r?\n/)
  const blocks: ParsedHandoffBlock[] = []
  for (let i = 0; i < lines.length; i++) {
    const open = FENCE_OPEN_RE.exec(lines[i] ?? '')
    if (!open?.[1]) continue
    const fence = open[1]
    const info = (open[2] ?? '').trim()
    if (fence.startsWith('`') && info.includes('`')) continue
    let end = i + 1
    while (end < lines.length) {
      const close = FENCE_CLOSE_RE.exec(lines[end] ?? '')
      if (close?.[1] && close[1][0] === fence[0] && close[1].length >= fence.length) break
      end++
    }
    if (HANDOFF_INFO_RE.test(info)) {
      const index = blocks.length + 1
      blocks.push(
        end < lines.length
          ? decodeBlock(lines.slice(i + 1, end).join('\n'), index)
          : { index, error: 'orca-handoff block is not closed' }
      )
    }
    i = end
  }
  return blocks
}

function isWithin(root: string, target: string): boolean {
  const rel = path.relative(root, target)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

/**
 * Reads a validated `bodyFile` once: its real path (after symlinks) must be a regular file strictly inside the
 * real session cwd and at most 256 KiB.
 */
export function readBodyFile(cwd: string | undefined, relPath: string): { realPath: string; bytes: Buffer } {
  const rel = validateBodyFilePath(relPath)
  if (!cwd || !path.isAbsolute(cwd)) throw new Error('"bodyFile" needs a local session working directory')
  let root: string
  try {
    root = fs.realpathSync(cwd)
  } catch {
    throw new Error('the session working directory does not exist')
  }
  if (path.parse(root).root === root) throw new Error('"bodyFile" is not allowed when the session cwd is a filesystem root')
  let real: string
  try {
    real = fs.realpathSync(path.resolve(root, ...rel.split('/')))
  } catch {
    throw new Error(`"bodyFile" ${code(rel)} was not found in the session working directory`)
  }
  if (!isWithin(root, real)) throw new Error(`"bodyFile" ${code(rel)} resolves outside the session working directory`)
  if (!fs.statSync(real).isFile()) throw new Error(`"bodyFile" ${code(rel)} is not a regular file`)
  const fd = fs.openSync(real, 'r')
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) throw new Error(`"bodyFile" ${code(rel)} is not a regular file`)
    if (stat.size > MAX_HANDOFF_BODY_BYTES) throw new Error(`"bodyFile" ${code(rel)} exceeds ${MAX_HANDOFF_BODY_BYTES} bytes`)
    const buf = Buffer.alloc(MAX_HANDOFF_BODY_BYTES + 1)
    let length = 0
    for (;;) {
      const n = fs.readSync(fd, buf, length, buf.length - length, null)
      if (n === 0) break
      length += n
      if (length > MAX_HANDOFF_BODY_BYTES) throw new Error(`"bodyFile" ${code(rel)} exceeds ${MAX_HANDOFF_BODY_BYTES} bytes`)
    }
    if (length === 0) throw new Error(`"bodyFile" ${code(rel)} is empty`)
    return { realPath: real, bytes: Buffer.from(buf.subarray(0, length)) }
  } finally {
    fs.closeSync(fd)
  }
}

export type HandoffStatus = 'delivered' | 'refused' | 'failed' | 'skipped'

export interface HandoffOutcome {
  index: number
  status: HandoffStatus
  action?: 'send' | 'reply'
  /** Bot name (send) or replied-to message id (reply). */
  target?: string
  type?: 'handoff' | 'question'
  chat?: 'new' | 'home'
  subject?: string
  /** Message id reported by `orca ... --json`, when present. */
  messageId?: string
  reason?: string
}

export interface ExecuteHandoffsOptions {
  blocks: readonly ParsedHandoffBlock[]
  /** Session working directory; `bodyFile` paths resolve inside it. */
  cwd?: string
  /** Exact bot names allowed (from --handoff-allow); undefined allows any non-self local bot. */
  allow?: readonly string[]
  /** Per-session idempotency keys of already delivered handoffs; updated in place. */
  sentKeys: Set<string>
  /** Real paths synced from the remote workspace this turn; when set, `bodyFile` must be one of them. */
  syncedFiles?: ReadonlySet<string>
  exec?: OrcaExec
  command?: string
  maxPerTurn?: number
}

function resolveTarget(
  to: string,
  roster: readonly RosterEntry[],
  allow: readonly string[] | undefined
): { name: string } | { error: string } {
  const candidates = to.startsWith('bot:') ? [to, to.slice(4).trim()] : [to]
  let entry: RosterEntry | undefined
  for (const name of candidates) {
    entry = roster.find((b) => b.name === name && !b.remote) ?? roster.find((b) => b.name === name)
    if (entry) break
  }
  if (!entry) return { error: `there is no local Orca bot named ${code(to)}` }
  if (entry.remote) return { error: `bot ${code(entry.name)} is on a paired Orca server or computer; only local bots can take handoffs` }
  if (entry.self) return { error: `bot ${code(entry.name)} is the bot running this chat` }
  if (allow && !allow.includes(entry.name)) return { error: `bot ${code(entry.name)} is not on the --handoff-allow list` }
  if (entry.paused) return { error: `bot ${code(entry.name)} is paused` }
  return { name: entry.name }
}

function extractMessageId(parsed: Record<string, unknown> | undefined): string | undefined {
  const result = parsed?.result as Record<string, unknown> | undefined
  const message = result?.message as Record<string, unknown> | undefined
  for (const value of [result?.messageId, result?.message_id, message?.id, result?.id]) {
    if (typeof value === 'string' && MESSAGE_ID_RE.test(value)) return value
  }
  return undefined
}

function dedupKey(parts: readonly string[], bytes: Buffer): string {
  return createHash('sha256').update(JSON.stringify(parts)).update('\0').update(bytes).digest('hex')
}

/**
 * Executes validated handoff blocks with a fixed argv (`orca orchestration send|reply ... --body-file <tmp> --json`).
 * The body (inline or the validated `bodyFile` bytes) is written to a private temp file that is always removed.
 * At most `maxPerTurn` blocks are considered; never throws.
 */
export async function executeHandoffs(options: ExecuteHandoffsOptions): Promise<HandoffOutcome[]> {
  const max = options.maxPerTurn ?? MAX_HANDOFFS_PER_TURN
  const considered = options.blocks.slice(0, max)
  const exec = options.exec ?? defaultOrcaExec
  let command: string | undefined
  let commandError = ''
  try {
    command = options.command ?? resolveOrcaCommand()
  } catch (err) {
    commandError = errText(err)
  }
  let roster: RosterEntry[] | undefined
  let rosterError = commandError
  if (command && considered.some((b) => b.request?.action === 'send')) {
    try {
      roster = await fetchRoster(exec, command, BOT_LIST_TIMEOUT_MS)
    } catch (err) {
      rosterError = errText(err)
    }
  }

  const turnKeys = new Set<string>()
  const outcomes: HandoffOutcome[] = []
  for (const block of considered) {
    const { index, request } = block
    if (!request) {
      outcomes.push({ index, status: 'refused', reason: block.error ?? 'invalid block' })
      continue
    }
    const base: HandoffOutcome =
      request.action === 'send'
        ? { index, status: 'refused', action: 'send', target: request.to, type: request.type, chat: request.chat ?? 'home', subject: request.subject }
        : { index, status: 'refused', action: 'reply', target: request.id }

    if (!command) {
      outcomes.push({ ...base, status: 'failed', reason: commandError })
      continue
    }
    if (request.action === 'send') {
      if (!roster) {
        outcomes.push({ ...base, status: 'failed', reason: `could not verify the target with "orca bot list": ${rosterError}` })
        continue
      }
      const resolved = resolveTarget(request.to, roster, options.allow)
      if ('error' in resolved) {
        outcomes.push({ ...base, reason: resolved.error })
        continue
      }
      base.target = resolved.name
    }

    let bytes: Buffer
    if (request.body !== undefined) {
      bytes = Buffer.from(request.body, 'utf8')
    } else {
      try {
        const file = readBodyFile(options.cwd, request.bodyFile ?? '')
        if (options.syncedFiles && !options.syncedFiles.has(file.realPath)) {
          throw new Error(
            `"bodyFile" ${code(request.bodyFile ?? '')} was not synced from the remote workspace in this turn (needs --artifact-sync on)`
          )
        }
        bytes = file.bytes
      } catch (err) {
        outcomes.push({ ...base, reason: errText(err) })
        continue
      }
    }

    const key =
      request.action === 'send'
        ? dedupKey(['send', base.target ?? '', request.type, request.subject], bytes)
        : dedupKey(['reply', request.id, '', ''], bytes)
    if (options.sentKeys.has(key) || turnKeys.has(key)) {
      outcomes.push({ ...base, status: 'skipped', reason: 'duplicate of a handoff already sent in this session' })
      continue
    }
    turnKeys.add(key)

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foundry-handoff-'))
    try {
      const bodyPath = path.join(tmpDir, 'body.txt')
      fs.writeFileSync(bodyPath, bytes, { mode: 0o600 })
      const args =
        request.action === 'send'
          ? [
              'orchestration',
              'send',
              '--to',
              `bot:${base.target}`,
              '--type',
              request.type,
              '--subject',
              request.subject,
              '--body-file',
              bodyPath,
              ...(request.chat === 'new' ? ['--chat', 'new'] : []),
              '--json'
            ]
          : ['orchestration', 'reply', '--id', request.id, '--body-file', bodyPath, '--json']
      const res = await exec(command, args, { timeoutMs: HANDOFF_SEND_TIMEOUT_MS })
      const parsed = parseCliJson(res.stdout)
      if (res.exitCode !== 0 || parsed?.ok === false) {
        outcomes.push({ ...base, status: 'failed', reason: cliFailure(`"orca orchestration ${request.action}"`, res, parsed) })
        continue
      }
      options.sentKeys.add(key)
      outcomes.push({ ...base, status: 'delivered', messageId: extractMessageId(parsed) })
    } catch (err) {
      outcomes.push({ ...base, status: 'failed', reason: errText(err) })
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  }

  for (const block of options.blocks.slice(max)) {
    outcomes.push({ index: block.index, status: 'skipped', reason: `limit of ${max} handoffs per turn reached` })
  }
  return outcomes
}

function describeOutcome(o: HandoffOutcome): string {
  const what =
    o.action === 'send'
      ? `${o.type ?? 'handoff'} to bot ${code(o.target ?? '')} (${o.chat === 'new' ? 'new chat' : 'Home Chat'})${o.subject ? `, subject ${code(o.subject)}` : ''}`
      : o.action === 'reply'
        ? `reply to message ${code(o.target ?? '')}`
        : `block ${o.index}`
  switch (o.status) {
    case 'delivered':
      return `✅ Delivered ${what}${o.messageId ? `, message ${code(o.messageId)}` : ''}`
    case 'failed':
      return `❌ Failed ${what}: ${o.reason ?? 'unknown error'}`
    case 'skipped':
      return `⏭️ Skipped ${o.action ? what : `block ${o.index}`}: ${o.reason ?? ''}`
    default:
      return `⛔ Refused ${o.action ? what : `block ${o.index}`}: ${o.reason ?? ''}`
  }
}

/** Markdown receipt shown to the user in the Orca chat after the turn. */
export function formatHandoffReceipt(outcomes: readonly HandoffOutcome[]): string {
  if (outcomes.length === 0) return ''
  return ['', '', '---', '**Orca handoff** (local bridge receipt)', ...outcomes.map((o) => `- ${describeOutcome(o)}`), ''].join('\n')
}

export interface OrcaHandoffControllerOptions {
  allow?: readonly string[]
  exec?: OrcaExec
  command?: string
  log?: (message: string) => void
}

/** Per-bridge handoff state: one-time prompt context per session, roster cache and per-session idempotency. */
export class OrcaHandoffController {
  private readonly options: OrcaHandoffControllerOptions
  private readonly injected = new Set<string>()
  private readonly sentKeys = new Map<string, Set<string>>()
  private roster: { at: number; bots: LocalBot[] } | null = null

  constructor(options: OrcaHandoffControllerOptions = {}) {
    this.options = options
  }

  /**
   * Returns the context block for a session's first prompt (or every prompt with `everyTurn`, for upstreams without
   * conversation state), or null when it was already sent or no target bot is available (retried on a later prompt).
   */
  async promptContext(sessionId: string, everyTurn = false): Promise<string | null> {
    if (!everyTurn && this.injected.has(sessionId)) return null
    if (!this.roster || Date.now() - this.roster.at > ROSTER_CACHE_MS) {
      const bots = await listLocalBots({
        exec: this.options.exec,
        command: this.options.command,
        allow: this.options.allow,
        log: this.options.log
      })
      this.roster = { at: Date.now(), bots }
    }
    if (this.roster.bots.length === 0) return null
    this.injected.add(sessionId)
    return buildHandoffPromptContext(this.roster.bots)
  }

  /** Executes a turn's handoff blocks and returns the receipt markdown (empty when there were no blocks). */
  async handleTurn(params: {
    sessionId: string
    cwd?: string
    blocks: readonly ParsedHandoffBlock[]
    syncedFiles?: ReadonlySet<string>
  }): Promise<string> {
    if (params.blocks.length === 0) return ''
    let keys = this.sentKeys.get(params.sessionId)
    if (!keys) {
      keys = new Set()
      this.sentKeys.set(params.sessionId, keys)
    }
    const outcomes = await executeHandoffs({
      blocks: params.blocks,
      cwd: params.cwd,
      allow: this.options.allow,
      sentKeys: keys,
      syncedFiles: params.syncedFiles,
      exec: this.options.exec,
      command: this.options.command
    })
    for (const o of outcomes) {
      this.options.log?.(
        `Orca handoff block ${o.index}: ${o.status}${o.action ? ` ${o.action}` : ''}${o.target ? ` -> ${o.target}` : ''}${o.reason ? ` (${o.reason})` : ''}`
      )
    }
    return formatHandoffReceipt(outcomes)
  }
}
