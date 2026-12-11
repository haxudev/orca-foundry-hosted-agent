import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { type TokenProvider, redactSecret } from './auth.ts'
import { type FoundryConfig, toSessionFilesUrl } from './config.ts'

export const MAX_ARTIFACT_BYTES = 256 * 1024 * 1024
export const MAX_ARTIFACTS_PER_TURN = 25

const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/
const WORKSPACE_ABS_RE = /^\/(?:[^/]+\/)*?workspaces\/([^/]+)\/(.+)$/
const WORKSPACE_HINT_RE = /\/workspaces\/([A-Za-z0-9._-]+)\//g
const HOME_ABS_RE = /^\/home\/[^/]+\/(.+)$/
const FILE_EXT_RE = /\.[A-Za-z0-9]{1,10}$/

const MARKDOWN_LINK_RE = /\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g
const BARE_ABS_RE = /(?:^|[\s(])(\/(?:home|workspaces)\/[^\s`"'<>()]+\.[A-Za-z0-9]{1,10})/g

export interface ArtifactRef {
  /** Path relative to the local session cwd where the file is materialized. */
  localRel: string
  /** Candidate remote paths (relative to the sandbox home), tried in order. */
  remoteCandidates: string[]
}

function looksLikePath(raw: string): boolean {
  if (!raw || raw.length > 512 || /[\r\n\t*?<>|"]/.test(raw)) return false
  return FILE_EXT_RE.test(raw.split(/[?#]/)[0] ?? raw)
}

/** Extracts candidate file references (markdown link targets and bare absolute sandbox paths) from agent text. */
export function extractArtifactRefs(text: string): string[] {
  const found = new Set<string>()
  const add = (raw: string): void => {
    let ref = raw.trim()
    ref = ref.replace(/[?#].*$/, '')
    try {
      ref = decodeURIComponent(ref)
    } catch {
      // keep as-is
    }
    if (looksLikePath(ref)) found.add(ref)
  }
  for (const m of text.matchAll(MARKDOWN_LINK_RE)) if (m[1]) add(m[1])
  for (const m of text.matchAll(BARE_ABS_RE)) if (m[1]) add(m[1])
  return [...found]
}

/** Collects remote workspace directory names (e.g. "foo-1a2b3c4d") mentioned anywhere in the given text. */
export function extractWorkspaceHints(text: string): string[] {
  const dirs = new Set<string>()
  for (const m of text.matchAll(WORKSPACE_HINT_RE)) if (m[1]) dirs.add(m[1])
  return [...dirs]
}

function cleanRelative(raw: string): string | null {
  const segments = raw.replace(/\\/g, '/').split('/')
  const out: string[] = []
  for (const seg of segments) {
    if (seg === '' || seg === '.') continue
    if (seg === '..' || seg.includes('\0') || seg.includes(':')) return null
    out.push(seg)
  }
  return out.length > 0 ? out.join('/') : null
}

/**
 * Maps a reference found in agent output to a safe local relative path and remote lookup candidates.
 * Returns null for anything that is not a plain file path inside the sandbox (URLs, traversal, drive letters, ...).
 */
export function mapArtifactRef(rawRef: string, workspaceDirs: readonly string[]): ArtifactRef | null {
  let ref = rawRef.trim().replace(/\\/g, '/')
  if (!ref || ref.includes('\0')) return null
  if (ref.startsWith('//') || ref.startsWith('~')) return null

  if (ref.startsWith('/')) {
    const ws = WORKSPACE_ABS_RE.exec(ref)
    if (ws?.[1] && ws[2]) {
      const rel = cleanRelative(ws[2])
      if (!rel) return null
      return { localRel: rel, remoteCandidates: [`workspaces/${ws[1]}/${rel}`] }
    }
    const home = HOME_ABS_RE.exec(ref)
    if (home?.[1]) {
      const rel = cleanRelative(home[1])
      if (!rel) return null
      return { localRel: path.posix.basename(rel), remoteCandidates: [rel] }
    }
    return null
  }

  if (SCHEME_RE.test(ref)) return null
  if (ref.startsWith('./')) ref = ref.slice(2)
  const rel = cleanRelative(ref)
  if (!rel || !FILE_EXT_RE.test(rel)) return null
  const candidates = workspaceDirs.map((d) => `workspaces/${d}/${rel}`)
  candidates.push(rel)
  return { localRel: rel, remoteCandidates: candidates }
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function nearestExistingRealpath(p: string): string {
  let cur = p
  for (;;) {
    try {
      return fs.realpathSync(cur)
    } catch {
      const parent = path.dirname(cur)
      if (parent === cur) return cur
      cur = parent
    }
  }
}

/** Resolves `localRel` under `cwd`, refusing anything that escapes it (including via symlinks). */
export function resolveLocalTarget(cwd: string, localRel: string): string | null {
  if (!path.isAbsolute(cwd) || path.parse(cwd).root === path.resolve(cwd)) return null
  let rootReal: string
  try {
    rootReal = fs.realpathSync(cwd)
  } catch {
    return null
  }
  const target = path.resolve(rootReal, ...localRel.split('/'))
  if (!isInside(rootReal, target)) return null
  if (!isInside(rootReal, path.join(nearestExistingRealpath(path.dirname(target)), path.basename(target)))) {
    return null
  }
  try {
    if (fs.lstatSync(target).isSymbolicLink()) return null
  } catch {
    // does not exist yet
  }
  return target
}

export interface ArtifactSyncOptions {
  config: FoundryConfig
  agentName: string
  auth: TokenProvider
  foundrySessionId: string
  cwd: string
  /** Agent-visible text of the turn (message chunks); file references are extracted from it. */
  text: string
  /** Extra text (tool calls/results) searched only for remote workspace directory hints. */
  hintText?: string
  /** Additional relative file references to sync (checked first), e.g. handoff `bodyFile` paths. */
  extraRefs?: readonly string[]
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  log?: (message: string) => void
}

export interface ArtifactSyncResult {
  synced: Array<{ localPath: string; remotePath: string; bytes: number }>
  skipped: Array<{ ref: string; reason: string }>
}

async function authedFetch(
  opts: ArtifactSyncOptions,
  url: string,
  token: string
): Promise<Response> {
  const doFetch = opts.fetchImpl ?? fetch
  return doFetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: opts.signal ?? AbortSignal.timeout(Math.max(opts.config.requestTimeoutMs, 30_000))
  })
}

async function discoverWorkspaceDirs(opts: ArtifactSyncOptions, token: string): Promise<string[]> {
  const base = path.basename(opts.cwd.replace(/[\\/]+$/, ''))
  if (!base) return []
  const prefix = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-[0-9a-f]{6,}$`)
  const url = toSessionFilesUrl(
    opts.config.endpoint,
    opts.agentName,
    opts.foundrySessionId,
    'list',
    'workspaces',
    opts.config.apiVersion
  )
  try {
    const res = await authedFetch(opts, url, token)
    if (!res.ok) return []
    const body = (await res.json()) as { entries?: Array<{ name?: string; is_directory?: boolean }> }
    return (body.entries ?? []).filter((e) => e.is_directory && e.name && prefix.test(e.name)).map((e) => e.name as string)
  } catch {
    return []
  }
}

async function downloadRemoteFile(
  opts: ArtifactSyncOptions,
  token: string,
  remotePath: string
): Promise<Buffer | null> {
  const url = toSessionFilesUrl(
    opts.config.endpoint,
    opts.agentName,
    opts.foundrySessionId,
    'content',
    remotePath,
    opts.config.apiVersion
  )
  const res = await authedFetch(opts, url, token)
  if (res.status === 404 || res.status === 400) {
    await res.body?.cancel().catch(() => undefined)
    return null
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined)
    throw new Error(`HTTP ${res.status} downloading "${remotePath}"`)
  }
  const declared = Number(res.headers.get('content-length') ?? '0')
  if (declared > MAX_ARTIFACT_BYTES) {
    await res.body?.cancel().catch(() => undefined)
    throw new Error(`"${remotePath}" is ${declared} bytes, above the ${MAX_ARTIFACT_BYTES} byte limit`)
  }
  const data = Buffer.from(await res.arrayBuffer())
  if (data.length > MAX_ARTIFACT_BYTES) throw new Error(`"${remotePath}" exceeds the ${MAX_ARTIFACT_BYTES} byte limit`)
  return data
}

function writeAtomic(target: string, data: Buffer): void {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const tmp = `${target}.${randomBytes(4).toString('hex')}.part`
  try {
    fs.writeFileSync(tmp, data)
    fs.renameSync(tmp, target)
  } catch (err) {
    fs.rmSync(tmp, { force: true })
    throw err
  }
}

/**
 * Downloads files the remote agent referenced in its answer from the Foundry session sandbox
 * (`GET .../sessions/{id}/files/content`) into the local session cwd. Binary-safe; never throws for
 * per-file problems (they are reported in `skipped`).
 */
export async function syncReferencedArtifacts(opts: ArtifactSyncOptions): Promise<ArtifactSyncResult> {
  const result: ArtifactSyncResult = { synced: [], skipped: [] }
  const refs = [...new Set([...(opts.extraRefs ?? []), ...extractArtifactRefs(opts.text)])]
  if (refs.length === 0) return result

  const hintDirs = extractWorkspaceHints(`${opts.text}\n${opts.hintText ?? ''}`)
  let token: string
  try {
    token = (await opts.auth.getToken({ signal: opts.signal })).token
  } catch (err) {
    opts.log?.(`Artifact sync skipped: ${redactSecret(err instanceof Error ? err.message : String(err))}`)
    return result
  }

  let workspaceDirs = hintDirs
  let discovered = false
  const seenLocal = new Set<string>()

  for (const raw of refs.slice(0, MAX_ARTIFACTS_PER_TURN)) {
    const needsDirs = !raw.startsWith('/')
    if (needsDirs && workspaceDirs.length === 0 && !discovered) {
      discovered = true
      workspaceDirs = await discoverWorkspaceDirs(opts, token)
    }
    const mapped = mapArtifactRef(raw, workspaceDirs)
    if (!mapped) {
      result.skipped.push({ ref: raw, reason: 'not a sandbox file path' })
      continue
    }
    const target = resolveLocalTarget(opts.cwd, mapped.localRel)
    if (!target) {
      result.skipped.push({ ref: raw, reason: 'resolves outside the local workspace' })
      continue
    }
    if (seenLocal.has(target)) continue
    seenLocal.add(target)

    try {
      let data: Buffer | null = null
      let usedRemote = ''
      for (const candidate of mapped.remoteCandidates) {
        data = await downloadRemoteFile(opts, token, candidate)
        if (data) {
          usedRemote = candidate
          break
        }
      }
      if (!data) {
        result.skipped.push({ ref: raw, reason: 'not found in remote session' })
        continue
      }
      writeAtomic(target, data)
      result.synced.push({ localPath: target, remotePath: usedRemote, bytes: data.length })
    } catch (err) {
      result.skipped.push({ ref: raw, reason: redactSecret(err instanceof Error ? err.message : String(err)) })
    }
  }

  if (result.synced.length > 0) {
    opts.log?.(`Synced ${result.synced.length} remote artifact(s): ${result.synced.map((s) => s.localPath).join(', ')}`)
  }
  for (const s of result.skipped) {
    if (s.reason !== 'not a sandbox file path') opts.log?.(`Artifact "${s.ref}" not synced: ${s.reason}`)
  }
  return result
}
