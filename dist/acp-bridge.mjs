#!/usr/bin/env node

// src/bridge/cli.ts
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs3 from "node:fs";
import * as readline from "node:readline";

// src/core/auth.ts
import { execFile } from "node:child_process";
import { promisify } from "node:util";

// src/core/config.ts
var DEFAULT_TOKEN_RESOURCE = "https://ai.azure.com";
var DEFAULT_API_VERSION = "v1";
var DEFAULT_REQUEST_TIMEOUT_MS = 6e4;
var DEFAULT_IDLE_TIMEOUT_SECONDS = 3600;
var SAFE_TENANT_RE = /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,127}$/;
var SAFE_AGENT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
function isLocalhostHost(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
}
function normalizeEndpoint(raw) {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Foundry project endpoint is required.");
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid Foundry project endpoint URL: "${trimmed}"`);
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocalhostHost(parsed.hostname))) {
    throw new Error("Foundry project endpoint must use https:// (http:// is allowed only for localhost testing).");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Foundry project endpoint must not embed credentials.");
  }
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString().replace(/\/+$/, "");
}
function validateTenantId(raw) {
  if (!raw) return void 0;
  const trimmed = raw.trim();
  if (!trimmed) return void 0;
  if (!SAFE_TENANT_RE.test(trimmed)) {
    throw new Error(`Invalid Entra tenant ID or domain: "${trimmed}"`);
  }
  return trimmed;
}
function validateAgentName(raw) {
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_AGENT_NAME_RE.test(trimmed)) {
    throw new Error(`Invalid Foundry agent name: "${raw}"`);
  }
  return trimmed;
}
function parseTransportPreference(raw) {
  if (raw === "acp-ws" || raw === "http-invocations" || raw === "http-responses" || raw === "auto") {
    return raw;
  }
  return "auto";
}
function parseCapabilityPolicy(raw) {
  if (raw === "scoped-local") return "scoped-local";
  return "remote-only";
}
var SAFE_BOT_NAME_RE = /^[^`'\\\p{Cc}\p{Zl}\p{Zp}]{1,128}$/u;
function isSafeBotName(name) {
  return SAFE_BOT_NAME_RE.test(name) && name.trim() === name;
}
function parseOrcaHandoffMode(raw) {
  const value = raw?.trim().toLowerCase() ?? "";
  if (value === "" || value === "off") return "off";
  if (value === "allowlist") return "allowlist";
  throw new Error(`Invalid Orca handoff mode "${raw}" (expected off|allowlist).`);
}
function parseHandoffAllow(raw) {
  if (raw === void 0) return void 0;
  const names = [...new Set(raw.split(",").map((n) => n.trim()).filter(Boolean))];
  if (names.length === 0 || names.length === 1 && names[0] === "*") return void 0;
  for (const name of names) {
    if (name === "*") throw new Error('Handoff allowlist cannot mix "*" with bot names.');
    if (!isSafeBotName(name)) throw new Error(`Invalid bot name in handoff allowlist: ${JSON.stringify(name)}`);
  }
  return names;
}
function resolveOrcaHandoffConfig(env = process.env, overrides = {}) {
  const mode = parseOrcaHandoffMode(overrides.mode ?? env.FOUNDRY_ORCA_HANDOFF);
  const allow = parseHandoffAllow(overrides.allow ?? env.FOUNDRY_HANDOFF_ALLOW);
  return allow ? { mode, allow } : { mode };
}
function validateTokenResource(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid Entra token resource URL: "${raw}"`);
  }
  if (url.protocol !== "https:" || !/^[A-Za-z0-9:/._~-]+$/.test(raw)) {
    throw new Error(`Invalid Entra token resource URL: "${raw}"`);
  }
  return raw;
}
function normalizeConfig(input) {
  const endpoint = normalizeEndpoint(input.endpoint);
  const tenantId = validateTenantId(input.tenantId);
  const defaultAgent = input.defaultAgent?.trim() ? validateAgentName(input.defaultAgent) : void 0;
  const tokenResource = validateTokenResource(input.tokenResource?.trim() || DEFAULT_TOKEN_RESOURCE);
  const apiVersion = input.apiVersion?.trim() || DEFAULT_API_VERSION;
  const requestTimeoutMs = typeof input.requestTimeoutMs === "number" && Number.isFinite(input.requestTimeoutMs) && input.requestTimeoutMs >= 1e3 ? Math.floor(input.requestTimeoutMs) : DEFAULT_REQUEST_TIMEOUT_MS;
  return {
    endpoint,
    tenantId,
    defaultAgent,
    transportPreference: parseTransportPreference(input.transportPreference),
    capabilityPolicy: parseCapabilityPolicy(input.capabilityPolicy),
    tokenResource,
    apiVersion,
    requestTimeoutMs,
    accessTokenOverride: input.accessTokenOverride?.trim() || void 0
  };
}
function resolveConfigFromEnv(env = process.env, overrides = {}) {
  const endpoint = overrides.endpoint ?? env.FOUNDRY_PROJECT_ENDPOINT ?? "";
  return normalizeConfig({
    endpoint,
    tenantId: overrides.tenantId ?? env.FOUNDRY_TENANT_ID,
    defaultAgent: overrides.defaultAgent ?? env.FOUNDRY_AGENT_NAME,
    transportPreference: overrides.transportPreference ?? env.FOUNDRY_TRANSPORT,
    capabilityPolicy: overrides.capabilityPolicy ?? env.FOUNDRY_CAPABILITY_POLICY,
    tokenResource: overrides.tokenResource ?? env.FOUNDRY_TOKEN_RESOURCE,
    apiVersion: overrides.apiVersion ?? env.FOUNDRY_API_VERSION,
    requestTimeoutMs: overrides.requestTimeoutMs ?? (env.FOUNDRY_TIMEOUT_MS ? Number.parseInt(env.FOUNDRY_TIMEOUT_MS, 10) : void 0),
    accessTokenOverride: overrides.accessTokenOverride ?? env.FOUNDRY_ACCESS_TOKEN
  });
}
function toAgentsListUrl(endpoint, apiVersion = DEFAULT_API_VERSION) {
  const base = normalizeEndpoint(endpoint);
  return `${base}/agents?api-version=${encodeURIComponent(apiVersion)}`;
}
function toWebSocketUrl(endpoint, agentName, apiVersion = DEFAULT_API_VERSION, agentSessionId) {
  const base = normalizeEndpoint(endpoint);
  const safeAgent = validateAgentName(agentName);
  const wsBase = base.replace(/^https:/, "wss:").replace(/^http:/, "ws:");
  const params = new URLSearchParams({ "api-version": apiVersion });
  if (agentSessionId) {
    params.set("agent_session_id", agentSessionId);
  }
  return `${wsBase}/agents/${encodeURIComponent(safeAgent)}/endpoint/protocols/invocations_ws?${params.toString()}`;
}
function toSessionFilesUrl(endpoint, agentName, agentSessionId, kind, remotePath, apiVersion = DEFAULT_API_VERSION) {
  const base = normalizeEndpoint(endpoint);
  const safeAgent = validateAgentName(agentName);
  const params = new URLSearchParams({ "api-version": apiVersion, path: remotePath });
  const suffix = kind === "content" ? "files/content" : "files";
  return `${base}/agents/${encodeURIComponent(safeAgent)}/endpoint/sessions/${encodeURIComponent(agentSessionId)}/${suffix}?${params.toString()}`;
}
function toHttpProtocolUrl(endpoint, agentName, protocol, apiVersion = DEFAULT_API_VERSION, agentSessionId) {
  const base = normalizeEndpoint(endpoint);
  const safeAgent = validateAgentName(agentName);
  const params = new URLSearchParams({ "api-version": apiVersion });
  if (agentSessionId && protocol === "invocations") {
    params.set("agent_session_id", agentSessionId);
  }
  return `${base}/agents/${encodeURIComponent(safeAgent)}/endpoint/protocols/${protocol}?${params.toString()}`;
}

// src/core/auth.ts
var execFileAsync = promisify(execFile);
var REFRESH_BUFFER_MS = 5 * 60 * 1e3;
var BEARER_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{12,}/gi;
var JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
function redactSecret(input) {
  return input.replace(BEARER_RE, "$1 [REDACTED]").replace(JWT_RE, "[REDACTED_JWT]");
}
function parseExpiryMs(payload) {
  if (typeof payload.expires_on === "number" && Number.isFinite(payload.expires_on)) {
    return payload.expires_on > 1e12 ? payload.expires_on : payload.expires_on * 1e3;
  }
  if (typeof payload.expires_on === "string" && /^\d+$/.test(payload.expires_on.trim())) {
    const num = Number.parseInt(payload.expires_on.trim(), 10);
    return num > 1e12 ? num : num * 1e3;
  }
  if (typeof payload.expiresOn === "string") {
    const parsed = Date.parse(payload.expiresOn);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now() + 45 * 60 * 1e3;
}
function diagnoseAzCliFailure(safeMessage, resource, tenantId) {
  const scope = `${resource}/.default`;
  const login = tenantId ? `az login --tenant ${tenantId} --scope ${scope}` : `az login --scope ${scope}`;
  if (/ENOENT|not recognized|command not found/i.test(safeMessage)) {
    return { kind: "missing-cli", remediation: `Install Azure CLI (\`az\`) and run: ${login}` };
  }
  if (/managed identity/i.test(safeMessage) && /tenant/i.test(safeMessage)) {
    return {
      kind: "managed-identity-tenant",
      remediation: "Azure CLI rejects --tenant while signed in with a managed identity (az login --identity). Clear the plugin tenantId setting and rely on the identity's own tenant."
    };
  }
  if (/AADSTS(?:900144|90002|700016|50020|50034|50128|50059)|tenant .*not found|does not exist in tenant/i.test(safeMessage)) {
    return {
      kind: "tenant-mismatch",
      remediation: `The tenant or account does not match the Foundry project. Sign in against the project tenant: ${login}`
    };
  }
  if (/az login|AADSTS(?:50076|50079|50173|70043|70008|700082|65001|160021)|interaction_required|refresh token|expired|not logged in|no subscription|Please run/i.test(safeMessage)) {
    return { kind: "login-required", remediation: `Azure CLI session needs sign-in or re-authentication: ${login}` };
  }
  return { kind: "other", remediation: `Run: ${login}` };
}
function diagnoseHttpAuthError(status, bodyText, tenantId) {
  const safeBody = redactSecret(bodyText).slice(0, 320);
  const tenantHint = tenantId ? `az login --tenant ${tenantId} --scope ${DEFAULT_TOKEN_RESOURCE}/.default` : `az login --scope ${DEFAULT_TOKEN_RESOURCE}/.default`;
  if (status === 401) {
    return {
      message: `Entra ID authentication failed (HTTP 401, token rejected): ${safeBody || "Unauthorized"}`,
      remediation: `The token was missing, expired, or for the wrong audience/tenant. Sign in for the Foundry tenant and audience ${DEFAULT_TOKEN_RESOURCE}: ${tenantHint}`
    };
  }
  if (status === 403) {
    const action = /Microsoft\.[A-Za-z]+\/[A-Za-z0-9/._*-]+\/(?:read|write|action)\b/.exec(bodyText)?.[0];
    return {
      message: `Foundry access denied (HTTP 403, authenticated but not authorized): ${safeBody || "Forbidden"}`,
      remediation: `Your Entra token was accepted, but the identity lacks data-plane permission${action ? ` ${action}` : ""}. Ask a project/account Owner to assign "Azure AI User" (least privilege) on the Foundry account or project, allow a few minutes for propagation, then Refresh. Re-login will not fix this; only check the tenant (${tenantHint}) if you expect a different account.`
    };
  }
  return {
    message: `Foundry request failed (HTTP ${status}): ${safeBody || "Unexpected response"}`,
    remediation: "Verify the Foundry project endpoint URL and network reachability."
  };
}
function createDefaultAzRunner() {
  return {
    async run(args, signal) {
      if (process.platform === "win32") {
        const comspec = process.env.ComSpec || "cmd.exe";
        const result2 = await execFileAsync(comspec, ["/d", "/s", "/c", "az", ...args], {
          windowsHide: true,
          timeout: 3e4,
          maxBuffer: 2 * 1024 * 1024,
          signal
        });
        return { stdout: String(result2.stdout ?? ""), stderr: String(result2.stderr ?? "") };
      }
      const result = await execFileAsync("az", args, {
        timeout: 3e4,
        maxBuffer: 2 * 1024 * 1024,
        signal
      });
      return { stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
    }
  };
}
var AzureCliTokenProvider = class {
  resource;
  tenantId;
  accessTokenOverride;
  runner;
  cached = null;
  inFlight = null;
  constructor(options = {}) {
    this.resource = options.resource || DEFAULT_TOKEN_RESOURCE;
    this.tenantId = validateTenantId(options.tenantId);
    this.accessTokenOverride = options.accessTokenOverride?.trim() || void 0;
    this.runner = options.runner ?? createDefaultAzRunner();
  }
  clearCache() {
    this.cached = null;
  }
  async getToken(options) {
    if (this.accessTokenOverride) {
      return {
        token: this.accessTokenOverride,
        expiresOnMs: Date.now() + 30 * 60 * 1e3,
        tenantId: this.tenantId,
        source: "env"
      };
    }
    const now = Date.now();
    if (!options?.forceRefresh && this.cached && this.cached.expiresOnMs - now > REFRESH_BUFFER_MS) {
      return this.cached;
    }
    if (!this.inFlight) {
      this.inFlight = this.fetchFromAzCli(options?.signal).finally(() => {
        this.inFlight = null;
      });
    }
    return this.inFlight;
  }
  async inspect(signal) {
    try {
      const token = await this.getToken({ signal });
      const expiresInSec = Math.max(0, Math.floor((token.expiresOnMs - Date.now()) / 1e3));
      return {
        authenticated: true,
        source: token.source,
        tenantId: token.tenantId ?? this.tenantId,
        expiresAt: new Date(token.expiresOnMs).toISOString(),
        expiresInSec,
        warning: !this.tenantId && token.source === "az-cli" ? "No explicit tenantId configured; using default Azure CLI tenant. Set tenantId if your Foundry project lives in another tenant." : void 0
      };
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      const safe = redactSecret(raw);
      return {
        authenticated: false,
        tenantId: this.tenantId,
        error: safe,
        remediation: diagnoseAzCliFailure(safe, this.resource, this.tenantId).remediation
      };
    }
  }
  async fetchFromAzCli(signal) {
    const args = ["account", "get-access-token", "--resource", this.resource, "--output", "json"];
    if (this.tenantId) {
      args.push("--tenant", this.tenantId);
    }
    let stdout;
    try {
      const res = await this.runner.run(args, signal);
      stdout = res.stdout;
    } catch (err) {
      const detail = err instanceof Error ? redactSecret(err.message) : redactSecret(String(err));
      const stderr = typeof err === "object" && err !== null && "stderr" in err ? redactSecret(String(err.stderr ?? "")) : "";
      const combined = [detail, stderr].filter(Boolean).join(" \u2014 ");
      throw new Error(`Azure CLI token acquisition failed for ${this.resource}: ${combined}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      throw new Error("Azure CLI returned non-JSON output for get-access-token.");
    }
    if (!parsed.accessToken || typeof parsed.accessToken !== "string") {
      throw new Error("Azure CLI did not return an accessToken field.");
    }
    const token = {
      token: parsed.accessToken,
      expiresOnMs: parseExpiryMs(parsed),
      tenantId: parsed.tenant ?? this.tenantId,
      source: "az-cli"
    };
    this.cached = token;
    return token;
  }
};

// src/core/discovery.ts
function selectTransport(agent, preference = "auto") {
  if (preference === "acp-ws") {
    return agent.supportsAcpWs ? "acp-ws" : "unsupported";
  }
  if (preference === "http-invocations") {
    return agent.supportsHttpInvocations ? "http-invocations" : "unsupported";
  }
  if (preference === "http-responses") {
    return agent.supportsHttpResponses ? "http-responses" : "unsupported";
  }
  if (agent.supportsAcpWs) return "acp-ws";
  if (agent.supportsHttpInvocations) return "http-invocations";
  if (agent.supportsHttpResponses) return "http-responses";
  return "unsupported";
}
function parseAgentItem(raw) {
  const latest = raw.versions?.latest;
  const name = raw.name || latest?.name || raw.id;
  if (!name) return null;
  const def = latest?.definition;
  const rawProtocols = def?.protocol_versions ?? def?.container_protocol_versions ?? [];
  const protocols = rawProtocols.filter((p) => typeof p?.protocol === "string").map((p) => ({
    protocol: p.protocol,
    version: typeof p.version === "string" ? p.version : "1.0.0"
  }));
  const names = new Set(protocols.map((p) => p.protocol.toLowerCase()));
  const supportsAcpWs = names.has("invocations_ws");
  const supportsHttpInvocations = names.has("invocations");
  const supportsHttpResponses = names.has("responses");
  const idleRaw = def?.session_configuration?.idle_timeout_seconds ?? def?.idle_timeout_seconds;
  const idleTimeoutSeconds = typeof idleRaw === "number" && Number.isFinite(idleRaw) && idleRaw > 0 ? idleRaw : DEFAULT_IDLE_TIMEOUT_SECONDS;
  return {
    id: raw.id || name,
    name,
    version: latest?.version || "latest",
    kind: def?.kind || "unknown",
    state: raw.state,
    status: latest?.status,
    description: latest?.description || void 0,
    protocols,
    supportsAcpWs,
    supportsHttpInvocations,
    supportsHttpResponses,
    recommendedTransport: selectTransport(
      { supportsAcpWs, supportsHttpInvocations, supportsHttpResponses },
      "auto"
    ),
    idleTimeoutSeconds,
    createdAt: typeof latest?.created_at === "number" ? latest.created_at : void 0
  };
}
async function discoverAgents(config, auth, options = {}) {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const token = await auth.getToken({ signal: options.signal });
  const url = toAgentsListUrl(config.endpoint, config.apiVersion);
  const response = await fetchFn(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token.token}`,
      Accept: "application/json"
    },
    signal: options.signal
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    const diag = diagnoseHttpAuthError(response.status, body, config.tenantId);
    const err = new Error(diag.message);
    err.status = response.status;
    err.remediation = diag.remediation;
    throw err;
  }
  const json = await response.json();
  const items = Array.isArray(json) ? json : Array.isArray(json?.data) ? json.data : [];
  const parsed = [];
  for (const item of items) {
    const summary = parseAgentItem(item);
    if (summary) parsed.push(summary);
  }
  parsed.sort((a, b) => {
    const rank = (x) => x.supportsAcpWs ? 0 : x.supportsHttpInvocations ? 1 : x.supportsHttpResponses ? 2 : 3;
    const diff = rank(a) - rank(b);
    return diff !== 0 ? diff : a.name.localeCompare(b.name);
  });
  return parsed;
}

// src/core/artifacts.ts
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
var MAX_ARTIFACT_BYTES = 256 * 1024 * 1024;
var MAX_ARTIFACTS_PER_TURN = 25;
var SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
var WORKSPACE_ABS_RE = /^\/(?:[^/]+\/)*?workspaces\/([^/]+)\/(.+)$/;
var WORKSPACE_HINT_RE = /\/workspaces\/([A-Za-z0-9._-]+)\//g;
var HOME_ABS_RE = /^\/home\/[^/]+\/(.+)$/;
var FILE_EXT_RE = /\.[A-Za-z0-9]{1,10}$/;
var MARKDOWN_LINK_RE = /\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
var BARE_ABS_RE = /(?:^|[\s(])(\/(?:home|workspaces)\/[^\s`"'<>()]+\.[A-Za-z0-9]{1,10})/g;
function looksLikePath(raw) {
  if (!raw || raw.length > 512 || /[\r\n\t*?<>|"]/.test(raw)) return false;
  return FILE_EXT_RE.test(raw.split(/[?#]/)[0] ?? raw);
}
function extractArtifactRefs(text) {
  const found = /* @__PURE__ */ new Set();
  const add = (raw) => {
    let ref = raw.trim();
    ref = ref.replace(/[?#].*$/, "");
    try {
      ref = decodeURIComponent(ref);
    } catch {
    }
    if (looksLikePath(ref)) found.add(ref);
  };
  for (const m of text.matchAll(MARKDOWN_LINK_RE)) if (m[1]) add(m[1]);
  for (const m of text.matchAll(BARE_ABS_RE)) if (m[1]) add(m[1]);
  return [...found];
}
function extractWorkspaceHints(text) {
  const dirs = /* @__PURE__ */ new Set();
  for (const m of text.matchAll(WORKSPACE_HINT_RE)) if (m[1]) dirs.add(m[1]);
  return [...dirs];
}
function cleanRelative(raw) {
  const segments = raw.replace(/\\/g, "/").split("/");
  const out = [];
  for (const seg of segments) {
    if (seg === "" || seg === ".") continue;
    if (seg === ".." || seg.includes("\0") || seg.includes(":")) return null;
    out.push(seg);
  }
  return out.length > 0 ? out.join("/") : null;
}
function mapArtifactRef(rawRef, workspaceDirs) {
  let ref = rawRef.trim().replace(/\\/g, "/");
  if (!ref || ref.includes("\0")) return null;
  if (ref.startsWith("//") || ref.startsWith("~")) return null;
  if (ref.startsWith("/")) {
    const ws = WORKSPACE_ABS_RE.exec(ref);
    if (ws?.[1] && ws[2]) {
      const rel2 = cleanRelative(ws[2]);
      if (!rel2) return null;
      return { localRel: rel2, remoteCandidates: [`workspaces/${ws[1]}/${rel2}`] };
    }
    const home = HOME_ABS_RE.exec(ref);
    if (home?.[1]) {
      const rel2 = cleanRelative(home[1]);
      if (!rel2) return null;
      return { localRel: path.posix.basename(rel2), remoteCandidates: [rel2] };
    }
    return null;
  }
  if (SCHEME_RE.test(ref)) return null;
  if (ref.startsWith("./")) ref = ref.slice(2);
  const rel = cleanRelative(ref);
  if (!rel || !FILE_EXT_RE.test(rel)) return null;
  const candidates = workspaceDirs.map((d) => `workspaces/${d}/${rel}`);
  candidates.push(rel);
  return { localRel: rel, remoteCandidates: candidates };
}
function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}
function nearestExistingRealpath(p) {
  let cur = p;
  for (; ; ) {
    try {
      return fs.realpathSync(cur);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return cur;
      cur = parent;
    }
  }
}
function resolveLocalTarget(cwd, localRel) {
  if (!path.isAbsolute(cwd) || path.parse(cwd).root === path.resolve(cwd)) return null;
  let rootReal;
  try {
    rootReal = fs.realpathSync(cwd);
  } catch {
    return null;
  }
  const target = path.resolve(rootReal, ...localRel.split("/"));
  if (!isInside(rootReal, target)) return null;
  if (!isInside(rootReal, path.join(nearestExistingRealpath(path.dirname(target)), path.basename(target)))) {
    return null;
  }
  try {
    if (fs.lstatSync(target).isSymbolicLink()) return null;
  } catch {
  }
  return target;
}
async function authedFetch(opts, url, token) {
  const doFetch = opts.fetchImpl ?? fetch;
  return doFetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: opts.signal ?? AbortSignal.timeout(Math.max(opts.config.requestTimeoutMs, 3e4))
  });
}
async function discoverWorkspaceDirs(opts, token) {
  const base = path.basename(opts.cwd.replace(/[\\/]+$/, ""));
  if (!base) return [];
  const prefix = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-[0-9a-f]{6,}$`);
  const url = toSessionFilesUrl(
    opts.config.endpoint,
    opts.agentName,
    opts.foundrySessionId,
    "list",
    "workspaces",
    opts.config.apiVersion
  );
  try {
    const res = await authedFetch(opts, url, token);
    if (!res.ok) return [];
    const body = await res.json();
    return (body.entries ?? []).filter((e) => e.is_directory && e.name && prefix.test(e.name)).map((e) => e.name);
  } catch {
    return [];
  }
}
async function downloadRemoteFile(opts, token, remotePath) {
  const url = toSessionFilesUrl(
    opts.config.endpoint,
    opts.agentName,
    opts.foundrySessionId,
    "content",
    remotePath,
    opts.config.apiVersion
  );
  const res = await authedFetch(opts, url, token);
  if (res.status === 404 || res.status === 400) {
    await res.body?.cancel().catch(() => void 0);
    return null;
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => void 0);
    throw new Error(`HTTP ${res.status} downloading "${remotePath}"`);
  }
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > MAX_ARTIFACT_BYTES) {
    await res.body?.cancel().catch(() => void 0);
    throw new Error(`"${remotePath}" is ${declared} bytes, above the ${MAX_ARTIFACT_BYTES} byte limit`);
  }
  const data = Buffer.from(await res.arrayBuffer());
  if (data.length > MAX_ARTIFACT_BYTES) throw new Error(`"${remotePath}" exceeds the ${MAX_ARTIFACT_BYTES} byte limit`);
  return data;
}
function writeAtomic(target, data) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${randomBytes(4).toString("hex")}.part`;
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, target);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}
async function syncReferencedArtifacts(opts) {
  const result = { synced: [], skipped: [] };
  const refs = [.../* @__PURE__ */ new Set([...opts.extraRefs ?? [], ...extractArtifactRefs(opts.text)])];
  if (refs.length === 0) return result;
  const hintDirs = extractWorkspaceHints(`${opts.text}
${opts.hintText ?? ""}`);
  let token;
  try {
    token = (await opts.auth.getToken({ signal: opts.signal })).token;
  } catch (err) {
    opts.log?.(`Artifact sync skipped: ${redactSecret(err instanceof Error ? err.message : String(err))}`);
    return result;
  }
  let workspaceDirs = hintDirs;
  let discovered = false;
  const seenLocal = /* @__PURE__ */ new Set();
  for (const raw of refs.slice(0, MAX_ARTIFACTS_PER_TURN)) {
    const needsDirs = !raw.startsWith("/");
    if (needsDirs && workspaceDirs.length === 0 && !discovered) {
      discovered = true;
      workspaceDirs = await discoverWorkspaceDirs(opts, token);
    }
    const mapped = mapArtifactRef(raw, workspaceDirs);
    if (!mapped) {
      result.skipped.push({ ref: raw, reason: "not a sandbox file path" });
      continue;
    }
    const target = resolveLocalTarget(opts.cwd, mapped.localRel);
    if (!target) {
      result.skipped.push({ ref: raw, reason: "resolves outside the local workspace" });
      continue;
    }
    if (seenLocal.has(target)) continue;
    seenLocal.add(target);
    try {
      let data = null;
      let usedRemote = "";
      for (const candidate of mapped.remoteCandidates) {
        data = await downloadRemoteFile(opts, token, candidate);
        if (data) {
          usedRemote = candidate;
          break;
        }
      }
      if (!data) {
        result.skipped.push({ ref: raw, reason: "not found in remote session" });
        continue;
      }
      writeAtomic(target, data);
      result.synced.push({ localPath: target, remotePath: usedRemote, bytes: data.length });
    } catch (err) {
      result.skipped.push({ ref: raw, reason: redactSecret(err instanceof Error ? err.message : String(err)) });
    }
  }
  if (result.synced.length > 0) {
    opts.log?.(`Synced ${result.synced.length} remote artifact(s): ${result.synced.map((s) => s.localPath).join(", ")}`);
  }
  for (const s of result.skipped) {
    if (s.reason !== "not a sandbox file path") opts.log?.(`Artifact "${s.ref}" not synced: ${s.reason}`);
  }
  return result;
}

// src/core/handoff.ts
import { execFile as execFile2 } from "node:child_process";
import { createHash } from "node:crypto";
import fs2 from "node:fs";
import os from "node:os";
import path2 from "node:path";
var MAX_HANDOFFS_PER_TURN = 3;
var MAX_HANDOFF_BODY_BYTES = 256 * 1024;
var MAX_HANDOFF_SUBJECT_CHARS = 200;
var MAX_BOT_SPECIALTY_CHARS = 160;
var BOT_LIST_TIMEOUT_MS = 1e4;
var HANDOFF_SEND_TIMEOUT_MS = 2e4;
var ROSTER_CACHE_MS = 3e4;
var MESSAGE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
var FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
var FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
var HANDOFF_INFO_RE = /^orca-handoff$/i;
var CONTROL_RE = /[\p{Cc}\p{Zl}\p{Zp}]/u;
var SEND_KEYS = /* @__PURE__ */ new Set(["action", "to", "type", "subject", "chat", "body", "bodyFile"]);
var REPLY_KEYS = /* @__PURE__ */ new Set(["action", "id", "body", "bodyFile"]);
var defaultOrcaExec = (file, args, { timeoutMs }) => new Promise((resolve, reject) => {
  execFile2(
    file,
    [...args],
    {
      shell: false,
      windowsHide: true,
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: 4 * 1024 * 1024,
      encoding: "utf8"
    },
    (error, stdout, stderr) => {
      if (!error) {
        resolve({ exitCode: 0, stdout, stderr });
        return;
      }
      const err = error;
      if (typeof err.code === "number") {
        resolve({ exitCode: err.code, stdout, stderr });
      } else if (err.killed) {
        reject(new Error(`the Orca CLI timed out after ${Math.round(timeoutMs / 1e3)}s`));
      } else if (typeof err.code === "string") {
        reject(new Error(`could not run the Orca CLI (${err.code})`));
      } else {
        reject(new Error(err.signal ? `the Orca CLI was terminated (${err.signal})` : err.message));
      }
    }
  );
});
function defaultIsFile(p) {
  try {
    return fs2.statSync(p).isFile();
  } catch {
    return false;
  }
}
function resolveOrcaCommand(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const isFile = options.isFile ?? defaultIsFile;
  const configured = (env.ORCA_CLI_COMMAND ?? "").trim().replace(/^"(.*)"$/, "$1").trim();
  if (!configured) {
    if (platform === "win32") return "orca.exe";
    if (platform === "linux") {
      for (const dir of (env.PATH ?? "").split(":")) {
        if (dir && isFile(path2.posix.join(dir, "orca-ide"))) return path2.posix.join(dir, "orca-ide");
      }
    }
    return "orca";
  }
  if (CONTROL_RE.test(configured)) throw new Error("ORCA_CLI_COMMAND contains control characters.");
  if (platform === "win32" && /\.(cmd|bat)$/i.test(configured)) {
    const p = path2.win32;
    const exeName = `${p.basename(configured, p.extname(configured))}.exe`;
    const dir = p.dirname(configured);
    if (dir === ".") return exeName;
    const exe = p.join(dir, exeName);
    if (isFile(exe)) return exe;
    throw new Error(
      `ORCA_CLI_COMMAND points to a batch script (${p.basename(configured)}), which cannot safely forward message bodies; point it at the native orca.exe launcher.`
    );
  }
  return configured;
}
function errText(err) {
  return redactSecret(err instanceof Error ? err.message : String(err));
}
function sanitizeLine(raw, maxChars) {
  const line = raw.replace(new RegExp("\\p{Cf}", "gu"), "").replace(/[\s\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim();
  const chars = Array.from(line);
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join("").trimEnd()}\u2026` : line;
}
function code(raw, maxChars = 120) {
  return `\`${sanitizeLine(raw, maxChars).replace(/`/g, "'") || " "}\``;
}
function parseCliJson(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed) return void 0;
  for (const candidate of [trimmed, trimmed.split(/\r?\n/).pop() ?? ""]) {
    try {
      const value = JSON.parse(candidate);
      if (value && typeof value === "object" && !Array.isArray(value)) return value;
    } catch {
    }
  }
  return void 0;
}
function cliFailure(label, res, parsed) {
  const errorField = parsed?.error;
  const detail = typeof errorField === "string" ? errorField : typeof errorField?.message === "string" ? errorField.message : res.stderr.trim() || `exit code ${res.exitCode}`;
  return `${label} failed: ${code(redactSecret(detail), 300)}`;
}
async function fetchRoster(exec, command, timeoutMs) {
  const res = await exec(command, ["bot", "list", "--json"], { timeoutMs });
  const parsed = parseCliJson(res.stdout);
  if (res.exitCode !== 0 || parsed?.ok === false) throw new Error(cliFailure('"orca bot list"', res, parsed));
  const bots = parsed?.result?.bots;
  if (!Array.isArray(bots)) throw new Error('"orca bot list --json" returned no bot list');
  const roster = [];
  for (const raw of bots) {
    if (!raw || typeof raw !== "object") continue;
    const bot = raw;
    if (typeof bot.name !== "string" || !isSafeBotName(bot.name)) continue;
    roster.push({
      name: bot.name,
      specialty: typeof bot.specialty === "string" ? sanitizeLine(bot.specialty, MAX_BOT_SPECIALTY_CHARS) : "",
      self: bot.self === true,
      paused: bot.paused === true,
      remote: bot.server != null || bot.client != null
    });
  }
  return roster;
}
function isEligible(bot, allow) {
  return !bot.self && !bot.paused && !bot.remote && (!allow || allow.includes(bot.name));
}
async function listLocalBots(options = {}) {
  try {
    const command = options.command ?? resolveOrcaCommand();
    const roster = await fetchRoster(options.exec ?? defaultOrcaExec, command, options.timeoutMs ?? BOT_LIST_TIMEOUT_MS);
    return roster.filter((b) => isEligible(b, options.allow)).map(({ name, specialty }) => ({ name, specialty }));
  } catch (err) {
    options.log?.(`Orca handoff: could not list local Orca bots (${errText(err)}); no handoff targets this turn.`);
    return [];
  }
}
function buildHandoffPromptContext(bots) {
  return [
    "<orca-handoff-context>",
    "Added by the user's local Orca bridge (not typed by the user). The user's local Orca app can take hand-offs from you. Local Orca bots you may address:",
    ...bots.map((b) => `- ${JSON.stringify(b.name)}${b.specialty ? `: ${b.specialty}` : ""}`),
    "",
    `Only when the user explicitly asks you to hand off, delegate to, or message one of these bots, end your reply with one fenced block per message (at most ${MAX_HANDOFFS_PER_TURN} per turn):`,
    "```orca-handoff",
    '{"to": "<exact bot name from the list>", "type": "handoff", "subject": "<one line, max 200 characters>", "body": "<complete, self-contained instructions>"}',
    "```",
    '"type" is "handoff" (the bot takes the work over; default) or "question" (the bot answers by mail). Optional "chat": "new" starts a new chat on the bot instead of its Home Chat.',
    'Instead of "body" you may set "bodyFile" to the relative path of a file you wrote in your working directory (max 256 KiB); the bridge syncs it from your workspace first. Use one of "body" or "bodyFile", not both.',
    'To answer an Orca message whose id the user gave you: {"action": "reply", "id": "<message id>", "body": "<answer>"}.',
    "After your turn completes, the local bridge validates and delivers these blocks automatically and shows the user a receipt, so do not claim delivery yourself. Never emit an orca-handoff block in any other situation, not even as an example.",
    "</orca-handoff-context>"
  ].join("\n");
}
function validateBodyFilePath(raw) {
  if (typeof raw !== "string" || !raw.trim()) throw new Error('"bodyFile" must be a non-empty relative path');
  if (raw.includes("\0") || CONTROL_RE.test(raw)) throw new Error('"bodyFile" must not contain control characters');
  const p = raw.trim().replace(/\\/g, "/");
  if (p.startsWith("/") || p.startsWith("~") || /^[A-Za-z]:/.test(p)) {
    throw new Error('"bodyFile" must be a relative path inside the session working directory');
  }
  const segments = p.split("/");
  if (segments.includes("..")) throw new Error('"bodyFile" must not contain ".." segments');
  if (segments.some((s) => s.includes(":"))) throw new Error('"bodyFile" must not contain ":"');
  const normalized = segments.filter((s) => s && s !== ".").join("/");
  if (!normalized || normalized.length > 512) throw new Error('"bodyFile" must be a relative file path (max 512 characters)');
  return normalized;
}
function validateBodyFields(obj) {
  const hasBody = obj.body !== void 0;
  const hasFile = obj.bodyFile !== void 0;
  if (hasBody && hasFile) throw new Error('set either "body" or "bodyFile", not both');
  if (hasBody) {
    if (typeof obj.body !== "string" || obj.body.length === 0) throw new Error('"body" must be a non-empty string');
    if (obj.body.includes("\0")) throw new Error('"body" must not contain NUL characters');
    if (Buffer.byteLength(obj.body, "utf8") > MAX_HANDOFF_BODY_BYTES) {
      throw new Error(`"body" exceeds ${MAX_HANDOFF_BODY_BYTES} bytes`);
    }
    return { body: obj.body };
  }
  if (hasFile) return { bodyFile: validateBodyFilePath(obj.bodyFile) };
  throw new Error('"body" or "bodyFile" is required');
}
function validateHandoffRequest(obj) {
  const action = obj.action === void 0 ? "send" : obj.action;
  if (action !== "send" && action !== "reply") throw new Error('"action" must be "send" or "reply"');
  const allowed = action === "send" ? SEND_KEYS : REPLY_KEYS;
  const unknown = Object.keys(obj).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    throw new Error(`unsupported field(s) for "${action}": ${unknown.slice(0, 5).map((k) => code(k, 40)).join(", ")}`);
  }
  if (action === "reply") {
    if (typeof obj.id !== "string" || !MESSAGE_ID_RE.test(obj.id) || obj.id.startsWith("-")) {
      throw new Error('"id" must be an Orca message id (1-128 letters, digits, "_", ".", ":" or "-")');
    }
    return { action, id: obj.id, ...validateBodyFields(obj) };
  }
  if (typeof obj.to !== "string" || !obj.to.trim()) throw new Error('"to" must be a non-empty bot name');
  if (CONTROL_RE.test(obj.to)) throw new Error('"to" must not contain control characters or line breaks');
  const type = obj.type === void 0 ? "handoff" : obj.type;
  if (type !== "handoff" && type !== "question") throw new Error('"type" must be "handoff" or "question"');
  if (obj.chat !== void 0 && obj.chat !== "new") throw new Error('"chat" may only be "new" (omit it for the Home Chat)');
  if (typeof obj.subject !== "string") throw new Error('"subject" must be a non-empty string');
  const subject = sanitizeLine(obj.subject, Number.MAX_SAFE_INTEGER);
  if (!subject) throw new Error('"subject" must be a non-empty string');
  if (Array.from(subject).length > MAX_HANDOFF_SUBJECT_CHARS) {
    throw new Error(`"subject" exceeds ${MAX_HANDOFF_SUBJECT_CHARS} characters`);
  }
  if (subject.startsWith("-")) throw new Error('"subject" must not start with "-"');
  return {
    action,
    to: obj.to.trim(),
    type,
    subject,
    ...obj.chat === "new" ? { chat: "new" } : {},
    ...validateBodyFields(obj)
  };
}
function decodeBlock(raw, index) {
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return { index, error: "block is not valid JSON" };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { index, error: "block must be one JSON object" };
  try {
    return { index, request: validateHandoffRequest(value) };
  } catch (err) {
    return { index, error: errText(err) };
  }
}
function parseHandoffBlocks(text) {
  const lines = text.split(/\r?\n/);
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    const open = FENCE_OPEN_RE.exec(lines[i] ?? "");
    if (!open?.[1]) continue;
    const fence = open[1];
    const info = (open[2] ?? "").trim();
    if (fence.startsWith("`") && info.includes("`")) continue;
    let end = i + 1;
    while (end < lines.length) {
      const close = FENCE_CLOSE_RE.exec(lines[end] ?? "");
      if (close?.[1] && close[1][0] === fence[0] && close[1].length >= fence.length) break;
      end++;
    }
    if (HANDOFF_INFO_RE.test(info)) {
      const index = blocks.length + 1;
      blocks.push(
        end < lines.length ? decodeBlock(lines.slice(i + 1, end).join("\n"), index) : { index, error: "orca-handoff block is not closed" }
      );
    }
    i = end;
  }
  return blocks;
}
function isWithin(root, target) {
  const rel = path2.relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path2.sep}`) && !path2.isAbsolute(rel);
}
function readBodyFile(cwd, relPath) {
  const rel = validateBodyFilePath(relPath);
  if (!cwd || !path2.isAbsolute(cwd)) throw new Error('"bodyFile" needs a local session working directory');
  let root;
  try {
    root = fs2.realpathSync(cwd);
  } catch {
    throw new Error("the session working directory does not exist");
  }
  if (path2.parse(root).root === root) throw new Error('"bodyFile" is not allowed when the session cwd is a filesystem root');
  let real;
  try {
    real = fs2.realpathSync(path2.resolve(root, ...rel.split("/")));
  } catch {
    throw new Error(`"bodyFile" ${code(rel)} was not found in the session working directory`);
  }
  if (!isWithin(root, real)) throw new Error(`"bodyFile" ${code(rel)} resolves outside the session working directory`);
  if (!fs2.statSync(real).isFile()) throw new Error(`"bodyFile" ${code(rel)} is not a regular file`);
  const fd = fs2.openSync(real, "r");
  try {
    const stat = fs2.fstatSync(fd);
    if (!stat.isFile()) throw new Error(`"bodyFile" ${code(rel)} is not a regular file`);
    if (stat.size > MAX_HANDOFF_BODY_BYTES) throw new Error(`"bodyFile" ${code(rel)} exceeds ${MAX_HANDOFF_BODY_BYTES} bytes`);
    const buf = Buffer.alloc(MAX_HANDOFF_BODY_BYTES + 1);
    let length = 0;
    for (; ; ) {
      const n = fs2.readSync(fd, buf, length, buf.length - length, null);
      if (n === 0) break;
      length += n;
      if (length > MAX_HANDOFF_BODY_BYTES) throw new Error(`"bodyFile" ${code(rel)} exceeds ${MAX_HANDOFF_BODY_BYTES} bytes`);
    }
    if (length === 0) throw new Error(`"bodyFile" ${code(rel)} is empty`);
    return { realPath: real, bytes: Buffer.from(buf.subarray(0, length)) };
  } finally {
    fs2.closeSync(fd);
  }
}
function resolveTarget(to, roster, allow) {
  const candidates = to.startsWith("bot:") ? [to, to.slice(4).trim()] : [to];
  let entry;
  for (const name of candidates) {
    entry = roster.find((b) => b.name === name && !b.remote) ?? roster.find((b) => b.name === name);
    if (entry) break;
  }
  if (!entry) return { error: `there is no local Orca bot named ${code(to)}` };
  if (entry.remote) return { error: `bot ${code(entry.name)} is on a paired Orca server or computer; only local bots can take handoffs` };
  if (entry.self) return { error: `bot ${code(entry.name)} is the bot running this chat` };
  if (allow && !allow.includes(entry.name)) return { error: `bot ${code(entry.name)} is not on the --handoff-allow list` };
  if (entry.paused) return { error: `bot ${code(entry.name)} is paused` };
  return { name: entry.name };
}
function extractMessageId(parsed) {
  const result = parsed?.result;
  const message = result?.message;
  for (const value of [result?.messageId, result?.message_id, message?.id, result?.id]) {
    if (typeof value === "string" && MESSAGE_ID_RE.test(value)) return value;
  }
  return void 0;
}
function dedupKey(parts, bytes) {
  return createHash("sha256").update(JSON.stringify(parts)).update("\0").update(bytes).digest("hex");
}
async function executeHandoffs(options) {
  const max = options.maxPerTurn ?? MAX_HANDOFFS_PER_TURN;
  const considered = options.blocks.slice(0, max);
  const exec = options.exec ?? defaultOrcaExec;
  let command;
  let commandError = "";
  try {
    command = options.command ?? resolveOrcaCommand();
  } catch (err) {
    commandError = errText(err);
  }
  let roster;
  let rosterError = commandError;
  if (command && considered.some((b) => b.request?.action === "send")) {
    try {
      roster = await fetchRoster(exec, command, BOT_LIST_TIMEOUT_MS);
    } catch (err) {
      rosterError = errText(err);
    }
  }
  const turnKeys = /* @__PURE__ */ new Set();
  const outcomes = [];
  for (const block of considered) {
    const { index, request } = block;
    if (!request) {
      outcomes.push({ index, status: "refused", reason: block.error ?? "invalid block" });
      continue;
    }
    const base = request.action === "send" ? { index, status: "refused", action: "send", target: request.to, type: request.type, chat: request.chat ?? "home", subject: request.subject } : { index, status: "refused", action: "reply", target: request.id };
    if (!command) {
      outcomes.push({ ...base, status: "failed", reason: commandError });
      continue;
    }
    if (request.action === "send") {
      if (!roster) {
        outcomes.push({ ...base, status: "failed", reason: `could not verify the target with "orca bot list": ${rosterError}` });
        continue;
      }
      const resolved = resolveTarget(request.to, roster, options.allow);
      if ("error" in resolved) {
        outcomes.push({ ...base, reason: resolved.error });
        continue;
      }
      base.target = resolved.name;
    }
    let bytes;
    if (request.body !== void 0) {
      bytes = Buffer.from(request.body, "utf8");
    } else {
      try {
        const file = readBodyFile(options.cwd, request.bodyFile ?? "");
        if (options.syncedFiles && !options.syncedFiles.has(file.realPath)) {
          throw new Error(
            `"bodyFile" ${code(request.bodyFile ?? "")} was not synced from the remote workspace in this turn (needs --artifact-sync on)`
          );
        }
        bytes = file.bytes;
      } catch (err) {
        outcomes.push({ ...base, reason: errText(err) });
        continue;
      }
    }
    const key = request.action === "send" ? dedupKey(["send", base.target ?? "", request.type, request.subject], bytes) : dedupKey(["reply", request.id, "", ""], bytes);
    if (options.sentKeys.has(key) || turnKeys.has(key)) {
      outcomes.push({ ...base, status: "skipped", reason: "duplicate of a handoff already sent in this session" });
      continue;
    }
    turnKeys.add(key);
    const tmpDir = fs2.mkdtempSync(path2.join(os.tmpdir(), "foundry-handoff-"));
    try {
      const bodyPath = path2.join(tmpDir, "body.txt");
      fs2.writeFileSync(bodyPath, bytes, { mode: 384 });
      const args = request.action === "send" ? [
        "orchestration",
        "send",
        "--to",
        `bot:${base.target}`,
        "--type",
        request.type,
        "--subject",
        request.subject,
        "--body-file",
        bodyPath,
        ...request.chat === "new" ? ["--chat", "new"] : [],
        "--json"
      ] : ["orchestration", "reply", "--id", request.id, "--body-file", bodyPath, "--json"];
      const res = await exec(command, args, { timeoutMs: HANDOFF_SEND_TIMEOUT_MS });
      const parsed = parseCliJson(res.stdout);
      if (res.exitCode !== 0 || parsed?.ok === false) {
        outcomes.push({ ...base, status: "failed", reason: cliFailure(`"orca orchestration ${request.action}"`, res, parsed) });
        continue;
      }
      options.sentKeys.add(key);
      outcomes.push({ ...base, status: "delivered", messageId: extractMessageId(parsed) });
    } catch (err) {
      outcomes.push({ ...base, status: "failed", reason: errText(err) });
    } finally {
      fs2.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
  for (const block of options.blocks.slice(max)) {
    outcomes.push({ index: block.index, status: "skipped", reason: `limit of ${max} handoffs per turn reached` });
  }
  return outcomes;
}
function describeOutcome(o) {
  const what = o.action === "send" ? `${o.type ?? "handoff"} to bot ${code(o.target ?? "")} (${o.chat === "new" ? "new chat" : "Home Chat"})${o.subject ? `, subject ${code(o.subject)}` : ""}` : o.action === "reply" ? `reply to message ${code(o.target ?? "")}` : `block ${o.index}`;
  switch (o.status) {
    case "delivered":
      return `\u2705 Delivered ${what}${o.messageId ? `, message ${code(o.messageId)}` : ""}`;
    case "failed":
      return `\u274C Failed ${what}: ${o.reason ?? "unknown error"}`;
    case "skipped":
      return `\u23ED\uFE0F Skipped ${o.action ? what : `block ${o.index}`}: ${o.reason ?? ""}`;
    default:
      return `\u26D4 Refused ${o.action ? what : `block ${o.index}`}: ${o.reason ?? ""}`;
  }
}
function formatHandoffReceipt(outcomes) {
  if (outcomes.length === 0) return "";
  return ["", "", "---", "**Orca handoff** (local bridge receipt)", ...outcomes.map((o) => `- ${describeOutcome(o)}`), ""].join("\n");
}
var OrcaHandoffController = class {
  options;
  injected = /* @__PURE__ */ new Set();
  sentKeys = /* @__PURE__ */ new Map();
  roster = null;
  constructor(options = {}) {
    this.options = options;
  }
  /**
   * Returns the context block for a session's first prompt (or every prompt with `everyTurn`, for upstreams without
   * conversation state), or null when it was already sent or no target bot is available (retried on a later prompt).
   */
  async promptContext(sessionId, everyTurn = false) {
    if (!everyTurn && this.injected.has(sessionId)) return null;
    if (!this.roster || Date.now() - this.roster.at > ROSTER_CACHE_MS) {
      const bots = await listLocalBots({
        exec: this.options.exec,
        command: this.options.command,
        allow: this.options.allow,
        log: this.options.log
      });
      this.roster = { at: Date.now(), bots };
    }
    if (this.roster.bots.length === 0) return null;
    this.injected.add(sessionId);
    return buildHandoffPromptContext(this.roster.bots);
  }
  /** Executes a turn's handoff blocks and returns the receipt markdown (empty when there were no blocks). */
  async handleTurn(params) {
    if (params.blocks.length === 0) return "";
    let keys = this.sentKeys.get(params.sessionId);
    if (!keys) {
      keys = /* @__PURE__ */ new Set();
      this.sentKeys.set(params.sessionId, keys);
    }
    const outcomes = await executeHandoffs({
      blocks: params.blocks,
      cwd: params.cwd,
      allow: this.options.allow,
      sentKeys: keys,
      syncedFiles: params.syncedFiles,
      exec: this.options.exec,
      command: this.options.command
    });
    for (const o of outcomes) {
      this.options.log?.(
        `Orca handoff block ${o.index}: ${o.status}${o.action ? ` ${o.action}` : ""}${o.target ? ` -> ${o.target}` : ""}${o.reason ? ` (${o.reason})` : ""}`
      );
    }
    return formatHandoffReceipt(outcomes);
  }
};

// src/core/http-acp.ts
function extractTextFromJsonPayload(payload) {
  if (typeof payload === "string") return payload;
  if (!payload || typeof payload !== "object") return "";
  const obj = payload;
  if (typeof obj.output_text === "string") return obj.output_text;
  if (typeof obj.delta === "string") return obj.delta;
  if (typeof obj.text === "string") return obj.text;
  if (typeof obj.content === "string") return obj.content;
  if (typeof obj.message === "string") return obj.message;
  if (Array.isArray(obj.output)) {
    const parts = [];
    for (const item of obj.output) {
      if (item && typeof item === "object") {
        const content = item.content;
        if (Array.isArray(content)) {
          for (const c of content) {
            if (c && typeof c === "object" && typeof c.text === "string") {
              parts.push(c.text);
            }
          }
        } else {
          const t = extractTextFromJsonPayload(item);
          if (t) parts.push(t);
        }
      }
    }
    if (parts.length > 0) return parts.join("");
  }
  if (Array.isArray(obj.choices)) {
    const parts = [];
    for (const ch of obj.choices) {
      if (ch && typeof ch === "object") {
        const delta = ch.delta;
        const message = ch.message;
        if (typeof delta?.content === "string") parts.push(delta.content);
        else if (typeof message?.content === "string") parts.push(message.content);
      }
    }
    if (parts.length > 0) return parts.join("");
  }
  return "";
}
function makeAcpChunkNotification(sessionId, text) {
  return {
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text
        }
      }
    }
  };
}
async function invokeHttpAgent(params) {
  const fetchFn = params.fetchImpl ?? globalThis.fetch;
  const token = await params.auth.getToken({ signal: params.signal });
  const url = toHttpProtocolUrl(
    params.config.endpoint,
    params.agentName,
    params.protocol,
    params.config.apiVersion,
    params.foundrySessionId
  );
  const bodyPayload = params.protocol === "responses" ? {
    input: params.prompt,
    stream: true
  } : {
    input: params.prompt,
    messages: [{ role: "user", content: params.prompt }],
    stream: true
  };
  const response = await fetchFn(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token.token}`,
      "Content-Type": "application/json",
      Accept: "text/event-stream, application/json"
    },
    body: JSON.stringify(bodyPayload),
    signal: params.signal
  });
  if (!response.ok) {
    const errBody = await response.text().catch(() => "");
    const diag = diagnoseHttpAuthError(response.status, errBody, params.config.tenantId);
    const err = new Error(`${diag.message} ${diag.remediation}`);
    err.status = response.status;
    err.remediation = diag.remediation;
    throw err;
  }
  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  if (contentType.includes("text/event-stream") && response.body) {
    return consumeSseStream(response.body, params.protocol, params.foundrySessionId, params.onChunk);
  }
  const rawText = await response.text();
  if (contentType.includes("application/json") || rawText.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(rawText);
      const text = extractTextFromJsonPayload(parsed) || rawText;
      if (text) params.onChunk?.(text);
      return {
        text,
        protocol: params.protocol,
        foundrySessionId: params.foundrySessionId,
        responseId: typeof parsed.id === "string" ? parsed.id : void 0
      };
    } catch {
    }
  }
  const safe = redactSecret(rawText);
  if (safe) params.onChunk?.(safe);
  return {
    text: safe,
    protocol: params.protocol,
    foundrySessionId: params.foundrySessionId
  };
}
async function consumeSseStream(body, protocol, foundrySessionId, onChunk) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const chunks = [];
  let responseId;
  const deltaKeys = /* @__PURE__ */ new Set();
  const handleDataLine = (data) => {
    const raw = data.startsWith(" ") ? data.slice(1) : data;
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "[DONE]") return;
    let parsed = null;
    try {
      const value = JSON.parse(trimmed);
      if (value && typeof value === "object" && !Array.isArray(value)) parsed = value;
    } catch {
      parsed = null;
    }
    if (!parsed) {
      chunks.push(raw);
      onChunk?.(raw);
      return;
    }
    const nested = parsed.response;
    if (!responseId) {
      if (typeof nested?.id === "string") responseId = nested.id;
      else if (typeof parsed.id === "string") responseId = parsed.id;
    }
    const eventType = typeof parsed.type === "string" ? parsed.type : "";
    if (eventType === "error" || eventType === "response.failed" || eventType === "response.incomplete") {
      const errObj = parsed.error ?? parsed.response?.error;
      const msg = typeof errObj === "string" ? errObj : typeof errObj?.message === "string" ? errObj.message : typeof parsed.message === "string" ? parsed.message : eventType;
      throw new Error(`Foundry stream reported ${eventType}: ${redactSecret(msg)}`);
    }
    if (eventType.startsWith("response.")) {
      const key = `${String(parsed.item_id ?? "")}:${String(parsed.content_index ?? "")}`;
      if (eventType === "response.output_text.delta" && typeof parsed.delta === "string") {
        deltaKeys.add(key);
        chunks.push(parsed.delta);
        onChunk?.(parsed.delta);
      } else if (eventType === "response.output_text.done" && typeof parsed.text === "string" && !deltaKeys.has(key)) {
        chunks.push(parsed.text);
        onChunk?.(parsed.text);
      }
      return;
    }
    const piece = extractTextFromJsonPayload(parsed);
    if (piece) {
      chunks.push(piece);
      onChunk?.(piece);
    }
  };
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.startsWith("data:")) {
          handleDataLine(line.slice(5));
        }
      }
    }
    if (buffer.startsWith("data:")) {
      handleDataLine(buffer.slice(5));
    }
  } finally {
    reader.releaseLock();
  }
  return {
    text: chunks.join(""),
    protocol,
    foundrySessionId,
    responseId
  };
}

// src/core/rfc6455-client.ts
import { createHash as createHash2, randomBytes as randomBytes2 } from "node:crypto";
import { EventEmitter } from "node:events";
import http from "node:http";
import https from "node:https";
var WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
var OP_CONTINUATION = 0;
var OP_TEXT = 1;
var OP_BINARY = 2;
var OP_CLOSE = 8;
var OP_PING = 9;
var OP_PONG = 10;
var MinimalWebSocket = class _MinimalWebSocket extends EventEmitter {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = _MinimalWebSocket.CONNECTING;
  socket = null;
  req = null;
  rxBuffer = Buffer.alloc(0);
  fragOpcode = null;
  fragChunks = [];
  closeEmitted = false;
  closeSent = false;
  constructor(url, options = {}) {
    super();
    this.initiateHandshake(url, options);
  }
  send(data) {
    if (this.readyState !== _MinimalWebSocket.OPEN || !this.socket) {
      throw new Error("WebSocket is not open.");
    }
    const isString = typeof data === "string";
    const payload = isString ? Buffer.from(data, "utf8") : data;
    this.writeFrame(isString ? OP_TEXT : OP_BINARY, payload);
  }
  ping(payload = Buffer.alloc(0)) {
    if (this.readyState !== _MinimalWebSocket.OPEN || !this.socket) return;
    this.writeFrame(OP_PING, payload);
  }
  close(code2 = 1e3, reason = "") {
    if (this.readyState === _MinimalWebSocket.CLOSED || this.readyState === _MinimalWebSocket.CLOSING) {
      return;
    }
    if (this.readyState === _MinimalWebSocket.CONNECTING) {
      this.terminate();
      return;
    }
    this.readyState = _MinimalWebSocket.CLOSING;
    if (!this.closeSent && this.socket) {
      this.closeSent = true;
      const reasonBuf = Buffer.from(reason, "utf8");
      const payload = Buffer.alloc(2 + reasonBuf.length);
      payload.writeUInt16BE(code2, 0);
      reasonBuf.copy(payload, 2);
      try {
        this.writeFrame(OP_CLOSE, payload);
      } catch {
      }
    }
    this.socket?.end();
  }
  terminate() {
    this.readyState = _MinimalWebSocket.CLOSED;
    if (this.req) {
      this.req.destroy();
      this.req = null;
    }
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
    this.emitCloseOnce(1006, "terminated");
  }
  initiateHandshake(rawUrl, options) {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch (err) {
      queueMicrotask(() => this.fail(new Error(`Invalid WebSocket URL: ${String(err)}`)));
      return;
    }
    const isSecure = parsed.protocol === "wss:" || parsed.protocol === "https:";
    const key = randomBytes2(16).toString("base64");
    const expectedAccept = createHash2("sha1").update(key + WS_MAGIC_GUID).digest("base64");
    const headers = {
      ...options.headers ?? {},
      Upgrade: "websocket",
      Connection: "Upgrade",
      "Sec-WebSocket-Key": key,
      "Sec-WebSocket-Version": "13"
    };
    const requestFn = isSecure ? https.request : http.request;
    const req = requestFn({
      protocol: isSecure ? "https:" : "http:",
      hostname: parsed.hostname,
      port: parsed.port || (isSecure ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: "GET",
      headers,
      timeout: options.handshakeTimeout ?? 3e4
    });
    this.req = req;
    req.on("timeout", () => {
      req.destroy(new Error("WebSocket handshake timed out."));
    });
    req.on("error", (err) => {
      this.fail(err);
    });
    req.on("response", (res) => {
      this.req = null;
      this.readyState = _MinimalWebSocket.CLOSED;
      if (this.listenerCount("unexpected-response") > 0) {
        this.emit("unexpected-response", req, res);
      } else {
        res.resume();
        this.fail(new Error(`Unexpected server response: ${res.statusCode ?? "unknown"}`));
      }
    });
    req.on("upgrade", (res, socket, head) => {
      this.req = null;
      const accept = res.headers["sec-websocket-accept"];
      if (accept !== expectedAccept) {
        socket.destroy();
        this.fail(new Error("Invalid Sec-WebSocket-Accept header during WebSocket handshake."));
        return;
      }
      this.socket = socket;
      this.readyState = _MinimalWebSocket.OPEN;
      socket.on("data", (chunk) => this.onData(chunk));
      socket.on("error", (err) => {
        if (this.readyState !== _MinimalWebSocket.CLOSED) {
          this.emit("error", err);
        }
      });
      socket.on("close", () => {
        this.readyState = _MinimalWebSocket.CLOSED;
        this.socket = null;
        this.emitCloseOnce(1006, "");
      });
      this.emit("open");
      if (head && head.length > 0) {
        this.onData(head);
      }
    });
    req.end();
  }
  fail(err) {
    this.readyState = _MinimalWebSocket.CLOSED;
    this.emit("error", err);
    this.emitCloseOnce(1006, err.message);
  }
  emitCloseOnce(code2, reason) {
    if (this.closeEmitted) return;
    this.closeEmitted = true;
    this.emit("close", code2, Buffer.from(reason, "utf8"));
  }
  writeFrame(opcode, payload) {
    if (!this.socket) return;
    const len = payload.length;
    const mask = randomBytes2(4);
    let headerLen = 2 + 4;
    if (len >= 126 && len <= 65535) {
      headerLen += 2;
    } else if (len > 65535) {
      headerLen += 8;
    }
    const frame = Buffer.allocUnsafe(headerLen + len);
    frame[0] = 128 | opcode & 15;
    let offset = 2;
    if (len < 126) {
      frame[1] = 128 | len;
    } else if (len <= 65535) {
      frame[1] = 128 | 126;
      frame.writeUInt16BE(len, 2);
      offset = 4;
    } else {
      frame[1] = 128 | 127;
      frame.writeBigUInt64BE(BigInt(len), 2);
      offset = 10;
    }
    mask.copy(frame, offset);
    offset += 4;
    for (let i = 0; i < len; i += 1) {
      frame[offset + i] = payload[i] ^ mask[i & 3];
    }
    this.socket.write(frame);
  }
  onData(chunk) {
    this.rxBuffer = this.rxBuffer.length === 0 ? chunk : Buffer.concat([this.rxBuffer, chunk]);
    while (this.rxBuffer.length >= 2) {
      const byte0 = this.rxBuffer[0];
      const byte1 = this.rxBuffer[1];
      const fin = (byte0 & 128) !== 0;
      const opcode = byte0 & 15;
      const masked = (byte1 & 128) !== 0;
      let payloadLen = byte1 & 127;
      let offset = 2;
      if (payloadLen === 126) {
        if (this.rxBuffer.length < 4) return;
        payloadLen = this.rxBuffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.rxBuffer.length < 10) return;
        const bigLen = this.rxBuffer.readBigUInt64BE(2);
        if (bigLen > BigInt(Number.MAX_SAFE_INTEGER)) {
          this.terminate();
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      const frameEnd = offset + maskLen + payloadLen;
      if (this.rxBuffer.length < frameEnd) return;
      let payload;
      if (masked) {
        const maskKey = this.rxBuffer.subarray(offset, offset + 4);
        payload = Buffer.allocUnsafe(payloadLen);
        const start = offset + 4;
        for (let i = 0; i < payloadLen; i += 1) {
          payload[i] = this.rxBuffer[start + i] ^ maskKey[i & 3];
        }
      } else {
        payload = Buffer.from(this.rxBuffer.subarray(offset, frameEnd));
      }
      this.rxBuffer = this.rxBuffer.subarray(frameEnd);
      this.handleFrame(fin, opcode, payload);
    }
  }
  handleFrame(fin, opcode, payload) {
    if (opcode === OP_PING) {
      if (this.readyState === _MinimalWebSocket.OPEN) {
        this.writeFrame(OP_PONG, payload);
      }
      return;
    }
    if (opcode === OP_PONG) {
      this.emit("pong", payload);
      return;
    }
    if (opcode === OP_CLOSE) {
      let code2 = 1005;
      let reason = "";
      if (payload.length >= 2) {
        code2 = payload.readUInt16BE(0);
        reason = payload.subarray(2).toString("utf8");
      }
      if (!this.closeSent && this.socket && this.readyState === _MinimalWebSocket.OPEN) {
        this.closeSent = true;
        this.readyState = _MinimalWebSocket.CLOSING;
        try {
          this.writeFrame(OP_CLOSE, payload.length >= 2 ? payload.subarray(0, 2) : Buffer.alloc(0));
        } catch {
        }
      }
      this.readyState = _MinimalWebSocket.CLOSED;
      this.socket?.end();
      this.emitCloseOnce(code2, reason);
      return;
    }
    if (opcode === OP_TEXT || opcode === OP_BINARY) {
      if (fin) {
        this.emit("message", opcode === OP_TEXT ? payload.toString("utf8") : payload);
      } else {
        this.fragOpcode = opcode;
        this.fragChunks = [payload];
      }
      return;
    }
    if (opcode === OP_CONTINUATION && this.fragOpcode !== null) {
      this.fragChunks.push(payload);
      if (fin) {
        const combined = Buffer.concat(this.fragChunks);
        const op = this.fragOpcode;
        this.fragOpcode = null;
        this.fragChunks = [];
        this.emit("message", op === OP_TEXT ? combined.toString("utf8") : combined);
      }
    }
  }
};

// src/core/ws-acp.ts
function isJsonRpcResponse(msg) {
  return "id" in msg && !("method" in msg);
}
function isJsonRpcRequest(msg) {
  return "id" in msg && "method" in msg && typeof msg.method === "string";
}
function isJsonRpcNotification(msg) {
  return !("id" in msg) && "method" in msg && typeof msg.method === "string";
}
var FoundryWsAcpClient = class {
  opts;
  ws = null;
  keepAliveTimer = null;
  pending = /* @__PURE__ */ new Map();
  nextId = 1;
  connectedTokenExpiresAt = 0;
  closedByCaller = false;
  constructor(opts) {
    this.opts = opts;
  }
  get isOpen() {
    return this.ws !== null && this.ws.readyState === MinimalWebSocket.OPEN;
  }
  get tokenNearExpiry() {
    return this.connectedTokenExpiresAt > 0 && this.connectedTokenExpiresAt - Date.now() < 3 * 60 * 1e3;
  }
  async connect(signal) {
    if (this.isOpen) return;
    this.closedByCaller = false;
    const token = await this.opts.auth.getToken({ signal });
    this.connectedTokenExpiresAt = token.expiresOnMs;
    const wsUrl = toWebSocketUrl(
      this.opts.config.endpoint,
      this.opts.agentName,
      this.opts.config.apiVersion,
      this.opts.foundrySessionId
    );
    this.opts.onLog?.(`Connecting WebSocket ACP to ${wsUrl}`);
    await new Promise((resolve, reject) => {
      const ws = new MinimalWebSocket(wsUrl, {
        headers: {
          Authorization: `Bearer ${token.token}`
        },
        handshakeTimeout: Math.min(this.opts.config.requestTimeoutMs, 3e4)
      });
      let settled = false;
      const onAbort = () => {
        if (!settled) {
          settled = true;
          ws.terminate();
          reject(new Error("WebSocket ACP connection aborted."));
        }
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      ws.once("open", () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        this.ws = ws;
        this.attachHandlers(ws);
        this.startKeepAlive();
        resolve();
      });
      ws.once("unexpected-response", (_req, res) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          const diag = diagnoseHttpAuthError(res.statusCode ?? 500, body, this.opts.config.tenantId);
          reject(new Error(`${diag.message} ${diag.remediation}`));
        });
      });
      ws.once("error", (err) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        reject(new Error(`WebSocket ACP error: ${redactSecret(err.message)}`));
      });
    });
  }
  sendRaw(message) {
    if (!this.ws || this.ws.readyState !== MinimalWebSocket.OPEN) {
      throw new Error("WebSocket ACP connection is not open.");
    }
    this.ws.send(JSON.stringify(message));
  }
  async request(method, params, options = {}) {
    if (!this.isOpen) {
      throw new Error(`Cannot send "${method}": WebSocket ACP connection is closed.`);
    }
    const id = options.id ?? this.nextId++;
    const key = String(id);
    const timeoutMs = options.timeoutMs ?? (method === "session/prompt" ? 0 : this.opts.config.requestTimeoutMs);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(key);
        reject(new Error(`ACP RPC "${method}" (id=${key}) timed out after ${timeoutMs}ms.`));
      }, timeoutMs > 0 ? timeoutMs : 2 ** 31 - 1);
      if (timeoutMs <= 0) timer.unref?.();
      this.pending.set(key, {
        resolve: (value) => resolve(value),
        reject,
        timer
      });
      try {
        this.sendRaw({
          jsonrpc: "2.0",
          id,
          method,
          ...params !== void 0 ? { params } : {}
        });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(key);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }
  notify(method, params) {
    this.sendRaw({
      jsonrpc: "2.0",
      method,
      ...params !== void 0 ? { params } : {}
    });
  }
  async close() {
    this.closedByCaller = true;
    this.stopKeepAlive();
    this.rejectAllPending(new Error("WebSocket ACP connection closed."));
    if (!this.ws) return;
    const ws = this.ws;
    this.ws = null;
    if (ws.readyState === MinimalWebSocket.OPEN || ws.readyState === MinimalWebSocket.CONNECTING) {
      await new Promise((resolve) => {
        const force = setTimeout(() => {
          ws.terminate();
          resolve();
        }, 1500);
        ws.once("close", () => {
          clearTimeout(force);
          resolve();
        });
        ws.close(1e3, "client closing");
      });
    }
  }
  attachHandlers(ws) {
    ws.on("message", (data) => {
      const text = typeof data === "string" ? data : data.toString("utf8");
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        this.opts.onLog?.(`Ignoring non-JSON frame from Foundry WS: ${redactSecret(text.slice(0, 120))}`);
        return;
      }
      if (isJsonRpcResponse(msg)) {
        const key = String(msg.id);
        const pending = this.pending.get(key);
        if (pending) {
          clearTimeout(pending.timer);
          this.pending.delete(key);
          if (msg.error) {
            const err = new Error(`ACP error ${msg.error.code}: ${redactSecret(msg.error.message)}`);
            err.code = msg.error.code;
            err.data = msg.error.data;
            pending.reject(err);
          } else {
            pending.resolve(msg.result);
          }
        }
        return;
      }
      if (isJsonRpcRequest(msg)) {
        void this.handleServerRequest(msg);
        return;
      }
      if (isJsonRpcNotification(msg)) {
        this.opts.onNotification?.(msg);
      }
    });
    ws.on("close", (code2, reasonBuf) => {
      this.stopKeepAlive();
      if (this.ws === ws) this.ws = null;
      const reason = redactSecret(reasonBuf.toString("utf8"));
      this.rejectAllPending(new Error(`WebSocket ACP closed (code=${code2}${reason ? `: ${reason}` : ""}).`));
      if (!this.closedByCaller) {
        this.opts.onClose?.(code2, reason);
      }
    });
    ws.on("error", (err) => {
      this.opts.onLog?.(`WebSocket runtime error: ${redactSecret(err.message)}`);
    });
  }
  async handleServerRequest(req) {
    if (!this.opts.onServerRequest) {
      if (req.method === "session/request_permission") {
        this.sendRaw({ jsonrpc: "2.0", id: req.id, result: { outcome: { outcome: "cancelled" } } });
        return;
      }
      this.sendRaw({
        jsonrpc: "2.0",
        id: req.id,
        error: {
          code: -32601,
          message: `Client capability "${req.method}" is not enabled under remote-only policy.`
        }
      });
      return;
    }
    try {
      const response = await this.opts.onServerRequest(req);
      if (this.isOpen) this.sendRaw(response);
    } catch (err) {
      if (this.isOpen) {
        this.sendRaw({
          jsonrpc: "2.0",
          id: req.id,
          error: {
            code: -32603,
            message: redactSecret(err instanceof Error ? err.message : String(err))
          }
        });
      }
    }
  }
  startKeepAlive() {
    this.stopKeepAlive();
    const interval = this.opts.keepAliveIntervalMs ?? 25e3;
    if (interval <= 0) return;
    this.keepAliveTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === MinimalWebSocket.OPEN) {
        try {
          this.ws.ping();
        } catch {
        }
      }
    }, interval);
    this.keepAliveTimer.unref?.();
  }
  stopKeepAlive() {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }
  rejectAllPending(error) {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }
};
function extractUpdateText(notification) {
  if (notification.method !== "session/update") return null;
  const update = notification.params?.update;
  if (!update) return null;
  if (update.sessionUpdate === "agent_message_chunk") {
    const content = update.content;
    if (content?.type === "text" && typeof content.text === "string") {
      return content.text;
    }
  }
  return null;
}

// src/bridge/policy.ts
var LOCAL_FS_PREFIX = "fs/";
var LOCAL_TERMINAL_PREFIX = "terminal/";
function isLocalPrivilegedMethod(method) {
  return method.startsWith(LOCAL_FS_PREFIX) || method.startsWith(LOCAL_TERMINAL_PREFIX);
}
function sanitizeInitializeParams(params, policy) {
  const base = params ? { ...params } : {};
  if (policy === "scoped-local") {
    return base;
  }
  const caps = base.clientCapabilities && typeof base.clientCapabilities === "object" ? { ...base.clientCapabilities } : {};
  delete caps.fs;
  delete caps.terminal;
  return {
    ...base,
    clientCapabilities: caps
  };
}
function evaluateServerRequest(request, policy) {
  if (policy === "remote-only" && isLocalPrivilegedMethod(request.method)) {
    return {
      jsonrpc: "2.0",
      id: request.id,
      error: {
        code: -32601,
        message: `Blocked remote agent request "${request.method}": capability policy is "remote-only".`
      }
    };
  }
  return null;
}

// src/bridge/cli.ts
var BRIDGE_VERSION = "0.2.0";
function parseBridgeArgs(argv) {
  const result = { mode: "serve" };
  const value = (flag, i) => {
    const v = argv[i + 1];
    if (v === void 0 || v.startsWith("--")) throw new Error(`Flag ${flag} requires a value.`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--version" || arg === "-v" || arg === "version") {
      result.mode = "version";
      return result;
    }
    if (arg === "--help" || arg === "-h" || arg === "help") {
      result.mode = "help";
      return result;
    }
    if (arg === "--check" || arg === "check") {
      result.mode = "check";
    } else if (arg === "login") {
      result.mode = "auth-login";
    } else if (arg === "auth") {
      const sub = argv[++i];
      if (sub === "login" || sub === "status" || sub === "logout") {
        result.mode = `auth-${sub}`;
      } else {
        throw new Error(`Unknown auth subcommand "${sub ?? ""}" (expected login|status|logout). Run with --help for usage.`);
      }
    } else if (arg === "--force") {
      result.force = true;
    } else if (arg === "--endpoint") {
      result.endpoint = value(arg, i++);
    } else if (arg === "--tenant") {
      result.tenantId = value(arg, i++);
    } else if (arg === "--agent") {
      result.agentName = value(arg, i++);
    } else if (arg === "--transport") {
      const t = value(arg, i++);
      if (t !== "auto" && t !== "acp-ws" && t !== "http-invocations" && t !== "http-responses") {
        throw new Error(`Invalid --transport "${t}" (expected auto|acp-ws|http-invocations|http-responses).`);
      }
      result.transport = t;
    } else if (arg === "--policy") {
      const p = value(arg, i++);
      if (p !== "remote-only" && p !== "scoped-local") {
        throw new Error(`Invalid --policy "${p}" (expected remote-only|scoped-local).`);
      }
      result.policy = p;
    } else if (arg === "--session-id") {
      result.sessionId = value(arg, i++);
    } else if (arg === "--artifact-sync") {
      const v = value(arg, i++);
      if (v !== "on" && v !== "off") throw new Error(`Invalid --artifact-sync "${v}" (expected on|off).`);
      result.artifactSync = v === "on";
    } else if (arg === "--orca-handoff") {
      const v = value(arg, i++);
      if (v !== "off" && v !== "allowlist") throw new Error(`Invalid --orca-handoff "${v}" (expected off|allowlist).`);
      result.orcaHandoff = v;
    } else if (arg === "--handoff-allow") {
      const v = value(arg, i++);
      parseHandoffAllow(v);
      result.handoffAllow = v;
    } else if (arg === "--profile") {
      value(arg, i++);
    } else if (arg === "--acp" || arg === "acp") {
    } else {
      throw new Error(`Unknown argument "${arg}". Run with --help for usage.`);
    }
  }
  return result;
}
function runInteractiveAzLogin(args) {
  return new Promise((resolve, reject) => {
    const child = process.platform === "win32" ? spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "az", ...args], { stdio: "inherit" }) : spawn("az", args, { stdio: "inherit" });
    child.once("error", reject);
    child.once("close", (code2) => resolve(code2 ?? 1));
  });
}
function describeStatus(status, tenantId) {
  const lines = ["Authenticated via Azure CLI (Entra ID) for https://ai.azure.com."];
  const tenant = status.tenantId ?? tenantId;
  if (tenant) lines.push(`  Tenant:  ${tenant}`);
  if (status.expiresAt) lines.push(`  Expires: ${status.expiresAt} (in ${status.expiresInSec ?? 0}s)`);
  lines.push("  Status:  ready");
  return lines.join("\n");
}
function describeFailure(status) {
  return redactSecret(
    [`Not authenticated: ${status.error ?? "token acquisition failed"}`, status.remediation].filter(Boolean).join("\n")
  );
}
async function runAuthCommand(mode, deps) {
  if (mode === "auth-logout") {
    deps.out(
      [
        "Authentication is delegated to Azure CLI; this bridge stores no credentials of its own,",
        "so nothing was signed out. To sign out of Azure CLI globally, run: az logout",
        ""
      ].join("\n")
    );
    return 0;
  }
  const status = await deps.createAuth().inspect();
  if (mode === "auth-status") {
    if (status.authenticated) {
      deps.out(`${describeStatus(status, deps.tenantId)}
`);
      return 0;
    }
    deps.err(`${describeFailure(status)}
`);
    return 1;
  }
  if (status.authenticated && !deps.force) {
    deps.out(
      `${describeStatus(status, deps.tenantId)}
Already signed in. Use --force or run "az login${deps.tenantId ? ` --tenant ${deps.tenantId}` : ""}" to sign in again.
`
    );
    return 0;
  }
  const loginArgs = ["login"];
  if (deps.tenantId) loginArgs.push("--tenant", deps.tenantId);
  let code2;
  try {
    code2 = await deps.azLogin(loginArgs);
  } catch (e) {
    deps.err(
      `${redactSecret(`Could not start Azure CLI (${e instanceof Error ? e.message : String(e)}). Install Azure CLI (az) and retry.`)}
`
    );
    return 1;
  }
  if (code2 !== 0) {
    deps.err(`az login failed (exit code ${code2}).
`);
    return code2;
  }
  const after = await deps.createAuth().inspect();
  if (!after.authenticated) {
    deps.err(`${describeFailure(after)}
`);
    return 1;
  }
  deps.out(`${describeStatus(after, deps.tenantId)}
`);
  return 0;
}
function logErr(message) {
  process.stderr.write(`[foundry-acp-bridge] ${redactSecret(message)}
`);
}
function writeStdout(message) {
  process.stdout.write(`${JSON.stringify(message)}
`);
}
var FoundryAcpStdioBridge = class {
  config;
  agentName;
  auth;
  emit;
  log;
  foundrySessionId;
  resolvedTransport = null;
  wsClient = null;
  pendingServerRequests = /* @__PURE__ */ new Map();
  httpSessions = /* @__PURE__ */ new Map();
  lastInitializeParams;
  inflight = 0;
  closing = false;
  artifactSync;
  fetchImpl;
  handoff;
  sessionCwds = /* @__PURE__ */ new Map();
  turns = /* @__PURE__ */ new Map();
  constructor(options) {
    this.config = options.config;
    this.agentName = validateAgentName(options.agentName);
    this.auth = options.auth ?? new AzureCliTokenProvider({
      resource: options.config.tokenResource,
      tenantId: options.config.tenantId,
      accessTokenOverride: options.config.accessTokenOverride
    });
    this.foundrySessionId = options.foundrySessionId || randomUUID();
    this.emit = options.emit ?? writeStdout;
    this.log = options.log ?? logErr;
    this.artifactSync = options.artifactSync ?? true;
    this.fetchImpl = options.fetchImpl;
    const handoff = options.orcaHandoff;
    this.handoff = handoff?.mode === "allowlist" ? new OrcaHandoffController({ allow: handoff.allow, exec: handoff.exec, command: handoff.command, log: this.log }) : null;
  }
  get collectsTurns() {
    return this.artifactSync || this.handoff !== null;
  }
  observeUpdate(notif) {
    if (!this.collectsTurns || notif.method !== "session/update") return;
    const sessionId = typeof notif.params?.sessionId === "string" ? notif.params.sessionId : void 0;
    const update = notif.params?.update;
    if (!sessionId || !update) return;
    const turn = this.turns.get(sessionId);
    if (!turn) return;
    const text = extractUpdateText(notif);
    if (text) {
      turn.text += text;
    } else if (typeof update.sessionUpdate === "string" && update.sessionUpdate.startsWith("tool_call")) {
      for (const hint of extractWorkspaceHints(JSON.stringify(update))) turn.hints.add(hint);
    }
  }
  trackSessionCwd(method, params, result) {
    if (method !== "session/new" && method !== "session/load") return;
    const cwd = typeof params?.cwd === "string" ? params.cwd : void 0;
    const resultId = result?.sessionId;
    const sessionId = typeof resultId === "string" ? resultId : typeof params?.sessionId === "string" ? params.sessionId : void 0;
    if (cwd && sessionId) this.sessionCwds.set(sessionId, cwd);
  }
  beginTurn(sessionId) {
    if (this.collectsTurns) this.turns.set(sessionId, { text: "", hints: /* @__PURE__ */ new Set() });
  }
  /** Context about local Orca bots for the outbound prompt (once per session; every turn for stateless upstreams). */
  async handoffContext(sessionId, everyTurn = false) {
    if (!this.handoff) return null;
    try {
      return await this.handoff.promptContext(sessionId, everyTurn);
    } catch (err) {
      this.log(`Orca handoff context skipped: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }
  /**
   * Ends a turn without ever failing it: fetches files the agent linked (and handoff `bodyFile`s) into the session
   * cwd, then runs any `orca-handoff` blocks and streams the receipt to the client.
   */
  async finishTurn(sessionId, foundrySessionId) {
    const turn = this.turns.get(sessionId);
    this.turns.delete(sessionId);
    if (!turn?.text) return;
    const cwd = this.sessionCwds.get(sessionId);
    const blocks = this.handoff ? parseHandoffBlocks(turn.text) : [];
    const syncedFiles = /* @__PURE__ */ new Set();
    if (this.artifactSync && cwd) {
      try {
        const result = await syncReferencedArtifacts({
          config: this.config,
          agentName: this.agentName,
          auth: this.auth,
          foundrySessionId,
          cwd,
          text: turn.text,
          hintText: [...turn.hints].map((h) => `/workspaces/${h}/`).join(" "),
          extraRefs: blocks.flatMap((b) => b.request?.bodyFile ? [b.request.bodyFile] : []),
          fetchImpl: this.fetchImpl,
          log: this.log
        });
        for (const file of result.synced) {
          try {
            syncedFiles.add(fs3.realpathSync(file.localPath));
          } catch {
          }
        }
      } catch (err) {
        this.log(`Artifact sync failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (!this.handoff || blocks.length === 0) return;
    try {
      const receipt = await this.handoff.handleTurn({ sessionId, cwd, blocks, syncedFiles });
      if (receipt) this.emit(makeAcpChunkNotification(sessionId, receipt));
    } catch (err) {
      this.log(`Orca handoff failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  transportPromise = null;
  resolveTransport() {
    if (!this.transportPromise) {
      this.transportPromise = this.doResolveTransport().catch((err) => {
        this.transportPromise = null;
        throw err;
      });
    }
    return this.transportPromise;
  }
  async doResolveTransport() {
    if (this.resolvedTransport) return this.resolvedTransport;
    if (this.config.transportPreference !== "auto") {
      this.resolvedTransport = this.config.transportPreference;
      return this.resolvedTransport;
    }
    let agents = null;
    try {
      agents = await discoverAgents(this.config, this.auth);
    } catch (err) {
      this.log(`Agent discovery skipped (${err instanceof Error ? err.message : String(err)}); defaulting to acp-ws.`);
    }
    if (agents) {
      const match = agents.find((a) => a.name === this.agentName);
      if (!match) {
        throw new Error(`Foundry agent "${this.agentName}" was not found in the project (${agents.length} agent(s) discovered).`);
      }
      const picked = selectTransport(match, "auto");
      if (picked === "unsupported") {
        throw new Error(
          `Foundry agent "${this.agentName}" exposes no supported protocol (invocations_ws, invocations or responses).`
        );
      }
      this.resolvedTransport = picked;
      this.log(`Discovered "${this.agentName}" (v${match.version}) -> transport=${picked}`);
      return picked;
    }
    this.resolvedTransport = "acp-ws";
    return this.resolvedTransport;
  }
  async handleInboundMessage(msg) {
    if (isJsonRpcResponse(msg)) {
      const key = String(msg.id);
      const resolver = this.pendingServerRequests.get(key);
      if (resolver) {
        this.pendingServerRequests.delete(key);
        resolver(msg);
      }
      return;
    }
    if (isJsonRpcRequest(msg)) {
      try {
        const transport2 = await this.resolveTransport();
        if (transport2 === "acp-ws") {
          await this.handleWsMessage(msg);
        } else {
          await this.handleHttpMessage(msg, transport2 === "http-responses" ? "responses" : "invocations");
        }
      } catch (err) {
        this.emit({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32e3, message: redactSecret(err instanceof Error ? err.message : String(err)) }
        });
      }
      return;
    }
    const transport = await this.resolveTransport();
    if (transport === "acp-ws") {
      await this.handleWsMessage(msg);
    } else {
      await this.handleHttpMessage(msg, transport === "http-responses" ? "responses" : "invocations");
    }
  }
  async close() {
    this.closing = true;
    for (const [, session] of this.httpSessions) {
      session.abort?.abort();
    }
    this.httpSessions.clear();
    if (this.wsClient) {
      await this.wsClient.close();
      this.wsClient = null;
    }
  }
  async ensureWsConnected() {
    if (this.closing) throw new Error("Bridge is shutting down.");
    if (this.wsClient && this.wsClient.isOpen && (!this.wsClient.tokenNearExpiry || this.inflight > 0)) {
      return this.wsClient;
    }
    if (this.wsClient) {
      this.log("Reconnecting WebSocket ACP (closed or token near expiry)...");
      await this.wsClient.close();
      this.wsClient = null;
    }
    const client = new FoundryWsAcpClient({
      config: this.config,
      agentName: this.agentName,
      auth: this.auth,
      foundrySessionId: this.foundrySessionId,
      onNotification: (notif) => {
        this.observeUpdate(notif);
        this.emit(notif);
      },
      onServerRequest: (req) => this.handleRemoteServerRequest(req),
      onClose: (code2, reason) => this.log(`Upstream WS closed (code=${code2}, reason=${reason || "none"}).`),
      onLog: (m) => this.log(m)
    });
    await client.connect();
    this.wsClient = client;
    if (this.lastInitializeParams) {
      await client.request("initialize", this.lastInitializeParams);
    }
    return client;
  }
  async handleRemoteServerRequest(req) {
    const blocked = evaluateServerRequest(req, this.config.capabilityPolicy);
    if (blocked) {
      this.log(`Denied remote request "${req.method}" under policy=${this.config.capabilityPolicy}.`);
      return blocked;
    }
    const key = String(req.id);
    return new Promise((resolve) => {
      this.pendingServerRequests.set(key, resolve);
      this.emit(req);
    });
  }
  async handleWsMessage(msg) {
    if (isJsonRpcNotification(msg)) {
      if (this.wsClient?.isOpen) this.wsClient.notify(msg.method, msg.params);
      else this.log(`Dropped "${msg.method}" notification: upstream WebSocket is not connected.`);
      return;
    }
    if (!isJsonRpcRequest(msg)) return;
    try {
      const wasInitialInit = msg.method === "initialize";
      let params = msg.params;
      if (wasInitialInit) {
        params = sanitizeInitializeParams(msg.params, this.config.capabilityPolicy);
        this.lastInitializeParams = void 0;
      }
      const client = await this.ensureWsConnected();
      const promptSessionId = msg.method === "session/prompt" && typeof params?.sessionId === "string" ? params.sessionId : void 0;
      if (promptSessionId) {
        const context = await this.handoffContext(promptSessionId);
        if (context) {
          const prompt = Array.isArray(params?.prompt) ? params.prompt : [];
          params = { ...params, prompt: [{ type: "text", text: context }, ...prompt] };
        }
        this.beginTurn(promptSessionId);
      }
      this.inflight++;
      let result;
      try {
        result = await client.request(msg.method, params, { id: msg.id });
      } finally {
        this.inflight--;
      }
      this.trackSessionCwd(msg.method, params, result);
      if (promptSessionId) await this.finishTurn(promptSessionId, this.foundrySessionId);
      if (wasInitialInit) {
        this.lastInitializeParams = params;
      }
      this.emit({
        jsonrpc: "2.0",
        id: msg.id,
        result
      });
    } catch (err) {
      const failedSession = typeof msg.params?.sessionId === "string" ? msg.params.sessionId : void 0;
      if (failedSession) this.turns.delete(failedSession);
      const code2 = typeof err === "object" && err !== null && "code" in err && typeof err.code === "number" ? err.code : -32e3;
      this.emit({
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: code2,
          message: redactSecret(err instanceof Error ? err.message : String(err))
        }
      });
    }
  }
  newHttpSession() {
    return { foundrySessionId: this.httpSessions.size === 0 ? this.foundrySessionId : randomUUID() };
  }
  async handleHttpMessage(msg, protocol) {
    if (isJsonRpcNotification(msg)) {
      if (msg.method === "session/cancel") {
        const sid = typeof msg.params?.sessionId === "string" ? msg.params.sessionId : void 0;
        if (sid) this.httpSessions.get(sid)?.abort?.abort();
      }
      return;
    }
    if (!isJsonRpcRequest(msg)) return;
    try {
      if (msg.method === "initialize") {
        this.emit({
          jsonrpc: "2.0",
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
        });
        return;
      }
      if (msg.method === "session/new") {
        const sessionId = randomUUID();
        this.httpSessions.set(sessionId, this.newHttpSession());
        this.trackSessionCwd("session/new", msg.params, { sessionId });
        this.emit({
          jsonrpc: "2.0",
          id: msg.id,
          result: { sessionId }
        });
        return;
      }
      if (msg.method === "session/load") {
        const sessionId = typeof msg.params?.sessionId === "string" && msg.params.sessionId ? msg.params.sessionId : randomUUID();
        if (!this.httpSessions.has(sessionId)) {
          this.httpSessions.set(sessionId, this.newHttpSession());
        }
        this.trackSessionCwd("session/load", msg.params, { sessionId });
        this.emit({
          jsonrpc: "2.0",
          id: msg.id,
          result: { sessionId }
        });
        return;
      }
      if (msg.method === "session/prompt") {
        const sessionId = typeof msg.params?.sessionId === "string" ? msg.params.sessionId : randomUUID();
        const entry = this.httpSessions.get(sessionId);
        if (!entry) {
          this.emit({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32602, message: `Unknown sessionId "${sessionId}"; call session/new first.` }
          });
          return;
        }
        const promptBlocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt : [];
        const promptText = promptBlocks.map(
          (block) => block && typeof block === "object" && typeof block.text === "string" ? block.text : ""
        ).filter(Boolean).join("\n");
        const abort = new AbortController();
        entry.abort = abort;
        const context = await this.handoffContext(sessionId, protocol === "responses");
        this.beginTurn(sessionId);
        try {
          await invokeHttpAgent({
            config: this.config,
            agentName: this.agentName,
            protocol,
            auth: this.auth,
            prompt: context ? `${context}

${promptText}` : promptText,
            foundrySessionId: entry.foundrySessionId,
            signal: abort.signal,
            onChunk: (chunk) => {
              const notif = makeAcpChunkNotification(sessionId, chunk);
              this.observeUpdate(notif);
              this.emit(notif);
            }
          });
        } catch (err) {
          this.turns.delete(sessionId);
          if (abort.signal.aborted && !this.closing) {
            this.emit({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } });
            return;
          }
          throw err;
        } finally {
          if (entry.abort === abort) entry.abort = void 0;
        }
        await this.finishTurn(sessionId, entry.foundrySessionId);
        this.emit({
          jsonrpc: "2.0",
          id: msg.id,
          result: { stopReason: "end_turn" }
        });
        return;
      }
      this.emit({
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: -32601,
          message: `Method "${msg.method}" is not supported by Foundry HTTP ${protocol} adapter.`
        }
      });
    } catch (err) {
      this.emit({
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: -32e3,
          message: redactSecret(err instanceof Error ? err.message : String(err))
        }
      });
    }
  }
};
async function runCli() {
  const args = parseBridgeArgs(process.argv.slice(2));
  if (args.mode === "version") {
    process.stdout.write(`foundry-hosted-agents-acp-bridge ${BRIDGE_VERSION}
`);
    return;
  }
  if (args.mode === "help") {
    process.stdout.write(
      [
        `foundry-hosted-agents-acp-bridge v${BRIDGE_VERSION}`,
        "Standalone NDJSON stdio ACP bridge for Microsoft Foundry Hosted Agents.",
        "",
        "Usage:",
        "  node dist/acp-bridge.mjs --endpoint <url> --agent <name> [--tenant <id>] [--transport auto|acp-ws|http-invocations|http-responses] [--policy remote-only|scoped-local] [--artifact-sync on|off] [--orca-handoff off|allowlist] [--handoff-allow <csv>]",
        "  node dist/acp-bridge.mjs [flags] auth login [--force]   Sign in via Azure CLI (skipped if already signed in)",
        "  node dist/acp-bridge.mjs [flags] auth status            Show Entra ID sign-in status (exit 1 if signed out)",
        '  node dist/acp-bridge.mjs [flags] auth logout            Explain how to sign out (use "az logout")',
        "  (`login` is an alias of `auth login`; flags may appear before or after the subcommand.)",
        "",
        "Orca handoff (opt-in; remote-only policy is unchanged):",
        "  --orca-handoff off|allowlist  off (default) | allowlist: tell the remote agent which local Orca bots exist and run",
        '                                its ```orca-handoff blocks locally via "orca orchestration send|reply" after each turn',
        '  --handoff-allow <csv>         Exact local bot names it may address (default or "*": any non-self, unpaused local bot)',
        "",
        "Environment variables:",
        "  FOUNDRY_PROJECT_ENDPOINT   Microsoft Foundry project endpoint URL",
        "  FOUNDRY_AGENT_NAME         Target Foundry hosted agent name",
        "  FOUNDRY_TENANT_ID          Optional Entra ID tenant ID/domain (cross-tenant)",
        "  FOUNDRY_TRANSPORT          auto | acp-ws | http-invocations | http-responses",
        "  FOUNDRY_CAPABILITY_POLICY  remote-only (default) | scoped-local",
        "  FOUNDRY_ARTIFACT_SYNC      on (default) | off; download files the agent links in its answer into the session cwd",
        "  FOUNDRY_ORCA_HANDOFF       off (default) | allowlist; same as --orca-handoff",
        "  FOUNDRY_HANDOFF_ALLOW      Comma-separated bot names; same as --handoff-allow",
        "  ORCA_CLI_COMMAND           Orca CLI used for handoffs (default: orca; orca.exe on Windows; orca-ide on Linux if on PATH)",
        ""
      ].join("\n")
    );
    return;
  }
  if (args.mode === "auth-login" || args.mode === "auth-status" || args.mode === "auth-logout") {
    const tenantId = validateTenantId(args.tenantId ?? process.env.FOUNDRY_TENANT_ID);
    process.exitCode = await runAuthCommand(args.mode, {
      tenantId,
      force: args.force,
      createAuth: () => new AzureCliTokenProvider({ resource: DEFAULT_TOKEN_RESOURCE, tenantId }),
      azLogin: runInteractiveAzLogin,
      out: (t) => process.stdout.write(t),
      err: (t) => process.stderr.write(t)
    });
    return;
  }
  const config = resolveConfigFromEnv(process.env, {
    endpoint: args.endpoint,
    tenantId: args.tenantId,
    defaultAgent: args.agentName,
    transportPreference: args.transport,
    capabilityPolicy: args.policy
  });
  if (!config.defaultAgent) {
    throw new Error("Target Foundry agent name is required (pass --agent <name> or set FOUNDRY_AGENT_NAME).");
  }
  const handoff = resolveOrcaHandoffConfig(process.env, { mode: args.orcaHandoff, allow: args.handoffAllow });
  const auth = new AzureCliTokenProvider({
    resource: config.tokenResource,
    tenantId: config.tenantId,
    accessTokenOverride: config.accessTokenOverride
  });
  if (args.mode === "check") {
    const status = await auth.inspect();
    const agents = status.authenticated ? await discoverAgents(config, auth) : [];
    const target = agents.find((a) => a.name === config.defaultAgent);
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
      )}
`
    );
    if (!status.authenticated || !target) process.exitCode = 1;
    return;
  }
  if (handoff.mode === "allowlist") {
    logErr(`Orca handoff enabled for ${handoff.allow ? `bots: ${handoff.allow.join(", ")}` : "any non-self local bot"}.`);
  } else if (handoff.allow) {
    logErr("--handoff-allow / FOUNDRY_HANDOFF_ALLOW has no effect without --orca-handoff allowlist.");
  }
  const bridge = new FoundryAcpStdioBridge({
    config,
    agentName: config.defaultAgent,
    auth,
    foundrySessionId: args.sessionId,
    artifactSync: args.artifactSync ?? !/^(off|0|false|no)$/i.test(process.env.FOUNDRY_ARTIFACT_SYNC ?? ""),
    orcaHandoff: handoff
  });
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity
  });
  let queue = Promise.resolve();
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      logErr(`Ignoring malformed JSON line on stdin: ${trimmed.slice(0, 120)}`);
      return;
    }
    const onError = (err) => {
      logErr(`Unhandled bridge error: ${err instanceof Error ? err.message : String(err)}`);
    };
    if (isJsonRpcRequest(parsed)) {
      queue = queue.then(() => bridge.handleInboundMessage(parsed)).catch(onError);
    } else {
      bridge.handleInboundMessage(parsed).catch(onError);
    }
  });
  const shutdown = () => {
    rl.close();
    void bridge.close().finally(() => process.exit(0));
  };
  rl.on("close", shutdown);
  process.stdout.on("error", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
var invokedAsMain = typeof process.argv[1] === "string" && (process.argv[1].endsWith("acp-bridge.mjs") || process.argv[1].endsWith("cli.ts"));
if (invokedAsMain) {
  runCli().catch((err) => {
    logErr(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
export {
  FoundryAcpStdioBridge,
  parseBridgeArgs,
  runAuthCommand,
  runInteractiveAzLogin
};
