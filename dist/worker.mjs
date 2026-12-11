// src/core/auth.ts
import { execFile } from "node:child_process";
import { promisify } from "node:util";

// src/core/config.ts
var DEFAULT_TOKEN_RESOURCE = "https://ai.azure.com";
var DEFAULT_API_VERSION = "v1";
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

// src/core/json.ts
var STATUS_TOOLTIP_MAX = 256;
function toWireJson(value, path = "$", seen = /* @__PURE__ */ new Set()) {
  return convert(value, path, seen, false);
}
function convert(value, path, seen, inArray) {
  if (value === null) return null;
  switch (typeof value) {
    case "string":
    case "boolean":
      return value;
    case "number":
      if (!Number.isFinite(value)) throw new TypeError(`Non-JSON number at ${path}`);
      return value;
    case "undefined":
      return inArray ? null : void 0;
    case "object":
      break;
    default:
      throw new TypeError(`Non-JSON ${typeof value} at ${path}`);
  }
  const obj = value;
  if (seen.has(obj)) throw new TypeError(`Circular reference at ${path}`);
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      return obj.map((item, i) => convert(item, `${path}[${i}]`, seen, true) ?? null);
    }
    const proto = Object.getPrototypeOf(obj);
    if (proto !== Object.prototype && proto !== null) {
      if (obj instanceof Date) return obj.toISOString();
      throw new TypeError(`Non-plain object at ${path}`);
    }
    const out = {};
    for (const [key, item] of Object.entries(obj)) {
      const converted = convert(item, `${path}.${key}`, seen, false);
      if (converted !== void 0) out[key] = converted;
    }
    return out;
  } finally {
    seen.delete(obj);
  }
}
function clampText(text, max) {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  let cut = flat.slice(0, max - 1);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut}\u2026`;
}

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

// src/core/sessions.ts
import { randomUUID } from "node:crypto";
var MemorySessionStorage = class {
  data = {};
  async load() {
    return { ...this.data };
  }
  async save(records) {
    this.data = { ...records };
  }
};
var SessionManager = class {
  storage;
  now;
  safetyMarginMs;
  constructor(storage = new MemorySessionStorage(), options = {}) {
    this.storage = storage;
    this.now = options.now ?? (() => Date.now());
    this.safetyMarginMs = options.safetyMarginMs ?? 3e4;
  }
  isExpired(record) {
    const ttlMs = Math.max(6e4, record.idleTimeoutSeconds * 1e3 - this.safetyMarginMs);
    return this.now() - record.lastUsedAt >= ttlMs;
  }
  async list() {
    const map = await this.storage.load();
    return Object.values(map).sort((a, b) => b.lastUsedAt - a.lastUsedAt);
  }
  async get(sessionKey) {
    const map = await this.storage.load();
    return map[sessionKey] ?? null;
  }
  async getOrCreate(params) {
    const map = await this.storage.load();
    const existing = map[params.sessionKey];
    const now = this.now();
    if (existing && !params.forceNew && existing.agentName === params.agentName && existing.protocol === params.protocol && !this.isExpired(existing)) {
      const updated = { ...existing, lastUsedAt: now };
      map[params.sessionKey] = updated;
      await this.storage.save(map);
      return { record: updated, rotated: false };
    }
    const reason = !existing ? "new" : params.forceNew ? "forced" : existing.agentName !== params.agentName || existing.protocol !== params.protocol ? "agent-changed" : "expired";
    const fresh = {
      sessionKey: params.sessionKey,
      agentName: params.agentName,
      foundrySessionId: randomUUID(),
      protocol: params.protocol,
      createdAt: now,
      lastUsedAt: now,
      idleTimeoutSeconds: params.idleTimeoutSeconds ?? DEFAULT_IDLE_TIMEOUT_SECONDS,
      turnCount: 0
    };
    map[params.sessionKey] = fresh;
    await this.storage.save(map);
    return { record: fresh, rotated: true, reason };
  }
  async updateAcpSessionId(sessionKey, acpSessionId) {
    const map = await this.storage.load();
    const existing = map[sessionKey];
    if (!existing) return null;
    const updated = {
      ...existing,
      acpSessionId,
      lastUsedAt: this.now()
    };
    map[sessionKey] = updated;
    await this.storage.save(map);
    return updated;
  }
  async touch(sessionKey, acpSessionId) {
    const map = await this.storage.load();
    const existing = map[sessionKey];
    if (!existing) return;
    map[sessionKey] = {
      ...existing,
      ...acpSessionId ? { acpSessionId } : {},
      lastUsedAt: this.now(),
      turnCount: (existing.turnCount ?? 0) + 1
    };
    await this.storage.save(map);
  }
  async reset(sessionKey) {
    const map = await this.storage.load();
    if (!(sessionKey in map)) return false;
    delete map[sessionKey];
    await this.storage.save(map);
    return true;
  }
  async resetAll() {
    const map = await this.storage.load();
    const count = Object.keys(map).length;
    if (count > 0) {
      await this.storage.save({});
    }
    return count;
  }
};

// src/core/rfc6455-client.ts
import { createHash, randomBytes } from "node:crypto";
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
  close(code = 1e3, reason = "") {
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
      payload.writeUInt16BE(code, 0);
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
    const key = randomBytes(16).toString("base64");
    const expectedAccept = createHash("sha1").update(key + WS_MAGIC_GUID).digest("base64");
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
  emitCloseOnce(code, reason) {
    if (this.closeEmitted) return;
    this.closeEmitted = true;
    this.emit("close", code, Buffer.from(reason, "utf8"));
  }
  writeFrame(opcode, payload) {
    if (!this.socket) return;
    const len = payload.length;
    const mask = randomBytes(4);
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
      let code = 1005;
      let reason = "";
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0);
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
      this.emitCloseOnce(code, reason);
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
    ws.on("close", (code, reasonBuf) => {
      this.stopKeepAlive();
      if (this.ws === ws) this.ws = null;
      const reason = redactSecret(reasonBuf.toString("utf8"));
      this.rejectAllPending(new Error(`WebSocket ACP closed (code=${code}${reason ? `: ${reason}` : ""}).`));
      if (!this.closedByCaller) {
        this.opts.onClose?.(code, reason);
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
async function runAcpWsPrompt(params) {
  const chunks = [];
  const client = new FoundryWsAcpClient({
    config: params.config,
    agentName: params.agentName,
    auth: params.auth,
    foundrySessionId: params.foundrySessionId,
    onNotification: (notif) => {
      const piece = extractUpdateText(notif);
      if (piece) {
        chunks.push(piece);
        params.onChunk?.(piece);
      }
    }
  });
  let acpSessionId = params.existingAcpSessionId;
  const onAbort = () => {
    if (acpSessionId && client.isOpen) {
      try {
        client.notify("session/cancel", { sessionId: acpSessionId });
      } catch {
      }
    }
    setTimeout(() => void client.close(), 1500).unref?.();
  };
  params.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await client.connect(params.signal);
    const initResult = await client.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: {
        name: "foundry-hosted-agents",
        title: "Foundry Hosted Agents (Orca Plugin)",
        version: "0.2.0"
      }
    });
    let modelId;
    if (acpSessionId) {
      try {
        await client.request("session/load", {
          sessionId: acpSessionId,
          cwd: params.cwd ?? "/",
          mcpServers: []
        });
      } catch {
        acpSessionId = void 0;
      }
    }
    if (!acpSessionId) {
      const sessionRes = await client.request("session/new", {
        cwd: params.cwd ?? "/",
        mcpServers: []
      });
      if (!sessionRes?.sessionId) {
        throw new Error("Foundry ACP agent did not return a sessionId from session/new.");
      }
      acpSessionId = sessionRes.sessionId;
      modelId = sessionRes.models?.currentModelId;
    }
    const promptRes = await client.request("session/prompt", {
      sessionId: acpSessionId,
      prompt: [{ type: "text", text: params.prompt }]
    });
    return {
      text: chunks.join(""),
      acpSessionId,
      stopReason: promptRes?.stopReason,
      agentInfo: initResult?.agentInfo,
      modelId
    };
  } catch (err) {
    if (params.signal?.aborted && acpSessionId) {
      return { text: chunks.join(""), acpSessionId, stopReason: "cancelled" };
    }
    throw err;
  } finally {
    params.signal?.removeEventListener("abort", onAbort);
    await client.close();
  }
}

// src/worker.ts
var STORAGE_SESSIONS_KEY = "foundry.sessions.v1";
var STORAGE_CACHE_KEY = "foundry.discoveryCache.v1";
var STATUS_BAR_ID = "foundry-status";
function parseRawSettings(raw) {
  const projectEndpoint = typeof raw.projectEndpoint === "string" ? raw.projectEndpoint.trim() : "";
  const tenantId = typeof raw.tenantId === "string" ? raw.tenantId.trim() : "";
  const defaultAgent = typeof raw.defaultAgent === "string" ? raw.defaultAgent.trim() : "";
  const tp = raw.transportPreference;
  const transportPreference = tp === "acp-ws" || tp === "http-invocations" || tp === "http-responses" ? tp : "auto";
  const cp = raw.capabilityPolicy;
  const capabilityPolicy = cp === "scoped-local" ? "scoped-local" : "remote-only";
  const idle = typeof raw.sessionIdleTimeoutSeconds === "number" && Number.isFinite(raw.sessionIdleTimeoutSeconds) ? Math.max(60, Math.floor(raw.sessionIdleTimeoutSeconds)) : DEFAULT_IDLE_TIMEOUT_SECONDS;
  return {
    projectEndpoint,
    tenantId,
    defaultAgent,
    transportPreference,
    capabilityPolicy,
    sessionIdleTimeoutSeconds: idle
  };
}
function buildAcpSetupInfo(settings, selectedAgent) {
  const agentName = selectedAgent || settings.defaultAgent || "<agent-name>";
  const endpoint = settings.projectEndpoint || "https://<account>.services.ai.azure.com/api/projects/<project>";
  const command = "node";
  const args = [
    "<plugin-dir>/dist/acp-bridge.mjs",
    "--endpoint",
    endpoint,
    "--agent",
    agentName,
    ...settings.tenantId ? ["--tenant", settings.tenantId] : [],
    "--transport",
    settings.transportPreference,
    "--policy",
    settings.capabilityPolicy
  ];
  const envVars = {
    FOUNDRY_PROJECT_ENDPOINT: endpoint,
    FOUNDRY_AGENT_NAME: agentName,
    ...settings.tenantId ? { FOUNDRY_TENANT_ID: settings.tenantId } : {},
    FOUNDRY_TRANSPORT: settings.transportPreference,
    FOUNDRY_CAPABILITY_POLICY: settings.capabilityPolicy
  };
  const cliLines = [
    "# Verify authentication and agent discovery:",
    `node dist/acp-bridge.mjs --check --endpoint "${endpoint}" --agent "${agentName}"${settings.tenantId ? ` --tenant "${settings.tenantId}"` : ""}`,
    "",
    "# Start standalone NDJSON ACP stdio bridge (for any ACP client):",
    `node dist/acp-bridge.mjs --endpoint "${endpoint}" --agent "${agentName}"${settings.tenantId ? ` --tenant "${settings.tenantId}"` : ""} --policy ${settings.capabilityPolicy}`
  ];
  return {
    agentName,
    command,
    args,
    envVars,
    snippet: cliLines.join("\n"),
    capabilityPolicy: settings.capabilityPolicy
  };
}
function createOrcaSessionStorage(orca) {
  return {
    async load() {
      const value = await orca.storage.get(STORAGE_SESSIONS_KEY);
      if (!value || typeof value !== "object" || Array.isArray(value)) return {};
      return value;
    },
    async save(records) {
      await orca.storage.set(STORAGE_SESSIONS_KEY, toWireJson(records));
    }
  };
}
async function updateStatusBarSafe(orca, payload) {
  if (!orca.host.has("statusBar.update")) return;
  try {
    await orca.host.call("statusBar.update", {
      id: STATUS_BAR_ID,
      visible: true,
      ...payload,
      ...payload.tooltip === void 0 ? {} : { tooltip: clampText(redactSecret(payload.tooltip), STATUS_TOOLTIP_MAX) }
    });
  } catch (err) {
    orca.log(`statusBar.update skipped: ${err instanceof Error ? err.message : String(err)}`);
  }
}
function createFoundryWorker(deps = {}) {
  return async function activate(orca) {
    const sessions = new SessionManager(createOrcaSessionStorage(orca));
    let cachedAuth = {
      state: "unconfigured",
      message: "Configure your Microsoft Foundry project endpoint in Orca Settings \u2192 Plugins."
    };
    let cachedAgents = [];
    let lastRefreshedAt = null;
    const loadDiscoveryCache = async (endpoint) => {
      const stored = await orca.storage.get(STORAGE_CACHE_KEY);
      if (stored && typeof stored === "object" && stored.endpoint === endpoint && Array.isArray(stored.agents)) {
        cachedAgents = stored.agents;
        lastRefreshedAt = typeof stored.refreshedAt === "number" ? stored.refreshedAt : null;
      } else {
        cachedAgents = [];
        lastRefreshedAt = null;
      }
    };
    const readSettings = async () => {
      const raw = await orca.settings.get();
      return parseRawSettings(raw);
    };
    const toFoundryConfig = (settings) => {
      if (!settings.projectEndpoint) return null;
      const endpoint = normalizeEndpoint(settings.projectEndpoint);
      return {
        endpoint,
        tenantId: validateTenantId(settings.tenantId),
        defaultAgent: settings.defaultAgent || void 0,
        transportPreference: settings.transportPreference,
        capabilityPolicy: settings.capabilityPolicy,
        tokenResource: DEFAULT_TOKEN_RESOURCE,
        apiVersion: DEFAULT_API_VERSION,
        requestTimeoutMs: 6e4
      };
    };
    const getAuthProvider = (config) => {
      if (deps.createAuthProvider) return deps.createAuthProvider(config);
      return new AzureCliTokenProvider({
        resource: config.tokenResource,
        tenantId: config.tenantId
      });
    };
    const buildSnapshot = async (settings) => {
      const s = settings ?? await readSettings();
      const sessionList = (await sessions.list()).map((rec) => ({
        sessionKey: rec.sessionKey,
        agentName: rec.agentName,
        foundrySessionId: rec.foundrySessionId,
        acpSessionId: rec.acpSessionId,
        transport: rec.protocol,
        turnCount: rec.turnCount ?? 0,
        lastActiveAt: rec.lastUsedAt,
        idleTimeoutSeconds: rec.idleTimeoutSeconds
      }));
      const effectiveDefault = s.defaultAgent || cachedAgents[0]?.name || "";
      return toWireJson({
        configured: Boolean(s.projectEndpoint),
        endpoint: s.projectEndpoint,
        tenantId: s.tenantId,
        defaultAgent: effectiveDefault,
        transportPreference: s.transportPreference,
        capabilityPolicy: s.capabilityPolicy,
        auth: cachedAuth,
        agents: cachedAgents,
        sessions: sessionList,
        lastRefreshedAt,
        acpSetup: buildAcpSetupInfo(s, effectiveDefault)
      });
    };
    const refresh = async () => {
      const settings = await readSettings();
      if (!settings.projectEndpoint) {
        cachedAgents = [];
        lastRefreshedAt = null;
        cachedAuth = {
          state: "unconfigured",
          message: "Project endpoint not configured.",
          remediation: "Open Orca Settings \u2192 Plugins \u2192 Foundry Hosted Agents (Unofficial) and enter your Foundry project endpoint URL."
        };
        await updateStatusBarSafe(orca, {
          text: "Foundry: Setup",
          icon: "cloud",
          tone: "neutral",
          tooltip: "Configure your Microsoft Foundry project endpoint in Plugin Settings."
        });
        const snap2 = await buildSnapshot(settings);
        orca.panels.post("foundry.stateChanged", snap2);
        return snap2;
      }
      let config;
      try {
        const parsed = toFoundryConfig(settings);
        if (!parsed) throw new Error("Missing Foundry project endpoint.");
        config = parsed;
      } catch (err) {
        cachedAuth = {
          state: "error",
          message: err instanceof Error ? err.message : String(err),
          remediation: "Verify the endpoint URL format: https://<account>.services.ai.azure.com/api/projects/<project>",
          stage: "settings"
        };
        await updateStatusBarSafe(orca, {
          text: "Foundry: Invalid URL",
          icon: "error",
          tone: "danger",
          tooltip: cachedAuth.message
        });
        const snap2 = await buildSnapshot(settings);
        orca.panels.post("foundry.stateChanged", snap2);
        return snap2;
      }
      const auth = getAuthProvider(config);
      const diag = await auth.inspect();
      if (!diag.authenticated) {
        cachedAuth = {
          state: "auth-required",
          message: diag.error ?? "Azure Entra ID sign-in required.",
          remediation: diag.remediation,
          tenantId: config.tenantId,
          stage: "credential"
        };
        await updateStatusBarSafe(orca, {
          text: "Foundry: Sign in",
          icon: "warning",
          tone: "warning",
          tooltip: diag.remediation ?? cachedAuth.message
        });
        const snap2 = await buildSnapshot(settings);
        orca.panels.post("foundry.stateChanged", snap2);
        return snap2;
      }
      try {
        const discoverFn = deps.discoverAgents ?? discoverAgents;
        const discovered = await discoverFn(config, auth);
        cachedAgents = discovered.map((a) => ({
          name: a.name,
          version: a.version,
          protocols: a.protocols.map((p) => `${p.protocol}@${p.version}`),
          recommendedTransport: selectTransport(a, config.transportPreference),
          idleTimeoutSeconds: a.idleTimeoutSeconds
        }));
        lastRefreshedAt = Date.now();
        const parsedExp = diag.expiresAt ? Date.parse(diag.expiresAt) : Number.NaN;
        cachedAuth = {
          state: "authenticated",
          message: `Authenticated via Entra ID (${cachedAgents.length} hosted agent${cachedAgents.length === 1 ? "" : "s"} discovered).`,
          tenantId: diag.tenantId ?? config.tenantId,
          expiresOnMs: Number.isFinite(parsedExp) ? parsedExp : void 0
        };
        await orca.storage.set(
          STORAGE_CACHE_KEY,
          toWireJson({ endpoint: config.endpoint, refreshedAt: lastRefreshedAt, agents: cachedAgents })
        );
        await updateStatusBarSafe(orca, {
          text: `Foundry \xB7 ${cachedAgents.length}`,
          icon: "bot",
          tone: cachedAgents.length > 0 ? "success" : "neutral",
          tooltip: `${cachedAgents.length} hosted agent(s) ready in ${config.endpoint}`
        });
      } catch (err) {
        const msg = redactSecret(err instanceof Error ? err.message : String(err));
        const remediation = typeof err === "object" && err !== null && "remediation" in err ? String(err.remediation ?? "") : void 0;
        cachedAuth = {
          state: "error",
          message: msg,
          remediation,
          tenantId: config.tenantId,
          stage: "discovery",
          httpStatus: typeof err?.status === "number" ? err.status : void 0
        };
        await updateStatusBarSafe(orca, {
          text: "Foundry: Error",
          icon: "error",
          tone: "danger",
          tooltip: msg
        });
      }
      const snap = await buildSnapshot(settings);
      orca.panels.post("foundry.stateChanged", snap);
      return snap;
    };
    const initialSettings = await readSettings();
    if (initialSettings.projectEndpoint) {
      await loadDiscoveryCache(initialSettings.projectEndpoint);
      if (cachedAgents.length > 0) {
        cachedAuth = {
          state: "authenticated",
          message: `Loaded ${cachedAgents.length} cached agent(s). Press Refresh to verify live connection.`,
          tenantId: initialSettings.tenantId || void 0
        };
        await updateStatusBarSafe(orca, {
          text: `Foundry \xB7 ${cachedAgents.length}`,
          icon: "bot",
          tone: "success",
          tooltip: `${cachedAgents.length} cached Foundry hosted agent(s)`
        });
      } else {
        cachedAuth = {
          state: "auth-required",
          message: "Ready to connect. Press Refresh to verify Entra ID auth and discover agents.",
          remediation: initialSettings.tenantId ? `Ensure you are signed in with: az login --tenant ${initialSettings.tenantId}` : "Ensure you are signed in with: az login",
          tenantId: initialSettings.tenantId || void 0
        };
        await updateStatusBarSafe(orca, {
          text: "Foundry: Ready",
          icon: "cloud",
          tone: "accent",
          tooltip: "Open the Foundry Hosted Agents panel and press Refresh."
        });
      }
    } else {
      await updateStatusBarSafe(orca, {
        text: "Foundry: Setup",
        icon: "cloud",
        tone: "neutral",
        tooltip: "Configure your Microsoft Foundry project endpoint in Plugin Settings."
      });
    }
    orca.settings.onDidChange(() => {
      refresh().catch((err) => {
        console.error(`[foundry-hosted-agents] settings refresh failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    });
    orca.panels.handle("foundry.getState", async () => buildSnapshot());
    orca.panels.handle("foundry.refresh", async () => refresh());
    orca.panels.handle("foundry.setDefaultAgent", async (input) => {
      const name = typeof input?.agentName === "string" ? input.agentName.trim() : "";
      if (!name) {
        const err = new Error("Agent name is required.");
        err.code = "invalid_params";
        throw err;
      }
      await orca.settings.set("defaultAgent", name);
      const snap = await buildSnapshot();
      orca.panels.post("foundry.stateChanged", snap);
      return snap;
    });
    orca.panels.handle("foundry.resetSession", async (input) => {
      const key = typeof input?.sessionKey === "string" && input.sessionKey.trim() ? input.sessionKey.trim() : void 0;
      let removedCount = 0;
      if (key) {
        removedCount = await sessions.reset(key) ? 1 : 0;
      } else {
        removedCount = await sessions.resetAll();
      }
      const snap = await buildSnapshot();
      orca.panels.post("foundry.stateChanged", snap);
      return toWireJson({ removedCount, sessions: snap.sessions });
    });
    orca.panels.handle("foundry.testPrompt", async (input, ctx) => {
      const settings = await readSettings();
      const config = toFoundryConfig(settings);
      if (!config) {
        const err = new Error("Configure your Foundry project endpoint in Plugin Settings first.");
        err.code = "invalid_params";
        throw err;
      }
      const agentName = (input.agentName || settings.defaultAgent || cachedAgents[0]?.name || "").trim();
      const prompt = (input.prompt || "").trim();
      if (!agentName || !prompt) {
        const err = new Error("Both agentName and prompt are required.");
        err.code = "invalid_params";
        throw err;
      }
      const auth = getAuthProvider(config);
      const matched = cachedAgents.find((a) => a.name === agentName);
      const transport = matched && matched.recommendedTransport !== "unsupported" ? matched.recommendedTransport : config.transportPreference === "auto" ? "acp-ws" : config.transportPreference;
      const sessionKey = (input.sessionKey || `panel:${agentName}`).trim();
      const { record } = await sessions.getOrCreate({
        sessionKey,
        agentName,
        protocol: transport,
        idleTimeoutSeconds: matched?.idleTimeoutSeconds ?? settings.sessionIdleTimeoutSeconds
      });
      const startedAt = Date.now();
      const onChunk = (chunk) => {
        orca.panels.post(
          "foundry.promptChunk",
          toWireJson({ agentName, sessionKey, chunk }),
          { panel: ctx.panel.id }
        );
      };
      let finalText = "";
      if (transport === "acp-ws") {
        const wsRunner = deps.runWsPrompt ?? runAcpWsPrompt;
        const res = await wsRunner({
          config,
          agentName,
          auth,
          foundrySessionId: record.foundrySessionId,
          existingAcpSessionId: record.acpSessionId,
          prompt,
          onChunk,
          signal: ctx.signal
        });
        finalText = res.text;
        await sessions.touch(sessionKey, res.acpSessionId);
      } else {
        const httpRunner = deps.runHttpPrompt ?? invokeHttpAgent;
        const res = await httpRunner({
          config,
          agentName,
          protocol: transport === "http-responses" ? "responses" : "invocations",
          auth,
          prompt,
          foundrySessionId: record.foundrySessionId,
          onChunk,
          signal: ctx.signal
        });
        finalText = res.text;
        await sessions.touch(sessionKey);
      }
      const snap = await buildSnapshot(settings);
      orca.panels.post("foundry.stateChanged", snap);
      return toWireJson({
        agentName,
        transport,
        sessionKey,
        foundrySessionId: record.foundrySessionId,
        text: finalText,
        durationMs: Date.now() - startedAt
      });
    });
    orca.commands.register("foundry-hosted-agents.refresh", async () => {
      const snap = await refresh();
      return `Microsoft Foundry: ${snap.auth.message}`;
    });
    orca.commands.register("foundry-hosted-agents.check-auth", async () => {
      const snap = await refresh();
      return snap.auth.remediation ? `${snap.auth.message} \u2014 ${snap.auth.remediation}` : snap.auth.message;
    });
    orca.commands.register("foundry-hosted-agents.reset-sessions", async () => {
      const count = await sessions.resetAll();
      const snap = await buildSnapshot();
      orca.panels.post("foundry.stateChanged", snap);
      return `Reset ${count} cached Microsoft Foundry session(s).`;
    });
  };
}
var worker_default = createFoundryWorker();
export {
  createFoundryWorker,
  worker_default as default
};
