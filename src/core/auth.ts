import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { DEFAULT_TOKEN_RESOURCE, validateTenantId } from './config.ts'

const execFileAsync = promisify(execFile)

export interface AccessToken {
  token: string
  expiresOnMs: number
  tenantId?: string
  source: 'env' | 'az-cli'
}

export interface AuthStatus {
  authenticated: boolean
  source?: 'env' | 'az-cli'
  tenantId?: string
  expiresAt?: string
  expiresInSec?: number
  warning?: string
  error?: string
  remediation?: string
}

export interface TokenProvider {
  getToken(options?: { forceRefresh?: boolean; signal?: AbortSignal }): Promise<AccessToken>
  inspect(signal?: AbortSignal): Promise<AuthStatus>
  clearCache(): void
}

export interface AzCommandRunner {
  run(args: string[], signal?: AbortSignal): Promise<{ stdout: string; stderr: string }>
}

const REFRESH_BUFFER_MS = 5 * 60 * 1000
const BEARER_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{12,}/gi
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g

export function redactSecret(input: string): string {
  return input.replace(BEARER_RE, '$1 [REDACTED]').replace(JWT_RE, '[REDACTED_JWT]')
}

export function parseExpiryMs(payload: { expires_on?: number | string; expiresOn?: string }): number {
  if (typeof payload.expires_on === 'number' && Number.isFinite(payload.expires_on)) {
    return payload.expires_on > 1e12 ? payload.expires_on : payload.expires_on * 1000
  }
  if (typeof payload.expires_on === 'string' && /^\d+$/.test(payload.expires_on.trim())) {
    const num = Number.parseInt(payload.expires_on.trim(), 10)
    return num > 1e12 ? num : num * 1000
  }
  if (typeof payload.expiresOn === 'string') {
    const parsed = Date.parse(payload.expiresOn)
    if (Number.isFinite(parsed)) return parsed
  }
  return Date.now() + 45 * 60 * 1000
}

export function diagnoseAzCliFailure(
  safeMessage: string,
  resource: string,
  tenantId?: string
): { remediation: string; kind: 'missing-cli' | 'login-required' | 'managed-identity-tenant' | 'tenant-mismatch' | 'other' } {
  const scope = `${resource}/.default`
  const login = tenantId ? `az login --tenant ${tenantId} --scope ${scope}` : `az login --scope ${scope}`
  if (/ENOENT|not recognized|command not found/i.test(safeMessage)) {
    return { kind: 'missing-cli', remediation: `Install Azure CLI (\`az\`) and run: ${login}` }
  }
  if (/managed identity/i.test(safeMessage) && /tenant/i.test(safeMessage)) {
    return {
      kind: 'managed-identity-tenant',
      remediation:
        'Azure CLI rejects --tenant while signed in with a managed identity (az login --identity). Clear the plugin tenantId setting and rely on the identity\'s own tenant.'
    }
  }
  if (/AADSTS(?:900144|90002|700016|50020|50034|50128|50059)|tenant .*not found|does not exist in tenant/i.test(safeMessage)) {
    return {
      kind: 'tenant-mismatch',
      remediation: `The tenant or account does not match the Foundry project. Sign in against the project tenant: ${login}`
    }
  }
  if (/az login|AADSTS(?:50076|50079|50173|70043|70008|700082|65001|160021)|interaction_required|refresh token|expired|not logged in|no subscription|Please run/i.test(safeMessage)) {
    return { kind: 'login-required', remediation: `Azure CLI session needs sign-in or re-authentication: ${login}` }
  }
  return { kind: 'other', remediation: `Run: ${login}` }
}

export function diagnoseHttpAuthError(
  status: number,
  bodyText: string,
  tenantId?: string
): { message: string; remediation: string } {
  const safeBody = redactSecret(bodyText).slice(0, 320)
  const tenantHint = tenantId
    ? `az login --tenant ${tenantId} --scope ${DEFAULT_TOKEN_RESOURCE}/.default`
    : `az login --scope ${DEFAULT_TOKEN_RESOURCE}/.default`

  if (status === 401) {
    return {
      message: `Entra ID authentication failed (HTTP 401, token rejected): ${safeBody || 'Unauthorized'}`,
      remediation: `The token was missing, expired, or for the wrong audience/tenant. Sign in for the Foundry tenant and audience ${DEFAULT_TOKEN_RESOURCE}: ${tenantHint}`
    }
  }
  if (status === 403) {
    const action = /Microsoft\.[A-Za-z]+\/[A-Za-z0-9/._*-]+\/(?:read|write|action)\b/.exec(bodyText)?.[0]
    return {
      message: `Foundry access denied (HTTP 403, authenticated but not authorized): ${safeBody || 'Forbidden'}`,
      remediation:
        `Your Entra token was accepted, but the identity lacks data-plane permission${action ? ` ${action}` : ''}. ` +
        `Ask a project/account Owner to assign "Azure AI User" (least privilege) on the Foundry account or project, ` +
        `allow a few minutes for propagation, then Refresh. Re-login will not fix this; only check the tenant (${tenantHint}) if you expect a different account.`
    }
  }
  return {
    message: `Foundry request failed (HTTP ${status}): ${safeBody || 'Unexpected response'}`,
    remediation: 'Verify the Foundry project endpoint URL and network reachability.'
  }
}

export function createDefaultAzRunner(): AzCommandRunner {
  return {
    async run(args: string[], signal?: AbortSignal): Promise<{ stdout: string; stderr: string }> {
      if (process.platform === 'win32') {
        const comspec = process.env.ComSpec || 'cmd.exe'
        const result = await execFileAsync(comspec, ['/d', '/s', '/c', 'az', ...args], {
          windowsHide: true,
          timeout: 30_000,
          maxBuffer: 2 * 1024 * 1024,
          signal
        })
        return { stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? '') }
      }
      const result = await execFileAsync('az', args, {
        timeout: 30_000,
        maxBuffer: 2 * 1024 * 1024,
        signal
      })
      return { stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? '') }
    }
  }
}

export class AzureCliTokenProvider implements TokenProvider {
  private readonly resource: string
  private readonly tenantId?: string
  private readonly accessTokenOverride?: string
  private readonly runner: AzCommandRunner
  private cached: AccessToken | null = null
  private inFlight: Promise<AccessToken> | null = null

  constructor(options: {
    resource?: string
    tenantId?: string
    accessTokenOverride?: string
    runner?: AzCommandRunner
  } = {}) {
    this.resource = options.resource || DEFAULT_TOKEN_RESOURCE
    this.tenantId = validateTenantId(options.tenantId)
    this.accessTokenOverride = options.accessTokenOverride?.trim() || undefined
    this.runner = options.runner ?? createDefaultAzRunner()
  }

  clearCache(): void {
    this.cached = null
  }

  async getToken(options?: { forceRefresh?: boolean; signal?: AbortSignal }): Promise<AccessToken> {
    if (this.accessTokenOverride) {
      return {
        token: this.accessTokenOverride,
        expiresOnMs: Date.now() + 30 * 60 * 1000,
        tenantId: this.tenantId,
        source: 'env'
      }
    }

    const now = Date.now()
    if (!options?.forceRefresh && this.cached && this.cached.expiresOnMs - now > REFRESH_BUFFER_MS) {
      return this.cached
    }

    if (!this.inFlight) {
      this.inFlight = this.fetchFromAzCli(options?.signal).finally(() => {
        this.inFlight = null
      })
    }
    return this.inFlight
  }

  async inspect(signal?: AbortSignal): Promise<AuthStatus> {
    try {
      const token = await this.getToken({ signal })
      const expiresInSec = Math.max(0, Math.floor((token.expiresOnMs - Date.now()) / 1000))
      return {
        authenticated: true,
        source: token.source,
        tenantId: token.tenantId ?? this.tenantId,
        expiresAt: new Date(token.expiresOnMs).toISOString(),
        expiresInSec,
        warning:
          !this.tenantId && token.source === 'az-cli'
            ? 'No explicit tenantId configured; using default Azure CLI tenant. Set tenantId if your Foundry project lives in another tenant.'
            : undefined
      }
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err)
      const safe = redactSecret(raw)
      return {
        authenticated: false,
        tenantId: this.tenantId,
        error: safe,
        remediation: diagnoseAzCliFailure(safe, this.resource, this.tenantId).remediation
      }
    }
  }

  private async fetchFromAzCli(signal?: AbortSignal): Promise<AccessToken> {
    const args = ['account', 'get-access-token', '--resource', this.resource, '--output', 'json']
    if (this.tenantId) {
      args.push('--tenant', this.tenantId)
    }

    let stdout: string
    try {
      const res = await this.runner.run(args, signal)
      stdout = res.stdout
    } catch (err) {
      const detail = err instanceof Error ? redactSecret(err.message) : redactSecret(String(err))
      const stderr =
        typeof err === 'object' && err !== null && 'stderr' in err
          ? redactSecret(String((err as { stderr?: unknown }).stderr ?? ''))
          : ''
      const combined = [detail, stderr].filter(Boolean).join(' — ')
      throw new Error(`Azure CLI token acquisition failed for ${this.resource}: ${combined}`)
    }

    let parsed: { accessToken?: string; expires_on?: number | string; expiresOn?: string; tenant?: string }
    try {
      parsed = JSON.parse(stdout) as typeof parsed
    } catch {
      throw new Error('Azure CLI returned non-JSON output for get-access-token.')
    }

    if (!parsed.accessToken || typeof parsed.accessToken !== 'string') {
      throw new Error('Azure CLI did not return an accessToken field.')
    }

    const token: AccessToken = {
      token: parsed.accessToken,
      expiresOnMs: parseExpiryMs(parsed),
      tenantId: parsed.tenant ?? this.tenantId,
      source: 'az-cli'
    }
    this.cached = token
    return token
  }
}
