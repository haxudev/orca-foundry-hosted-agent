# Foundry Hosted Agents (Unofficial) — Orca Plugin

> **Independent, unofficial community plugin** maintained by [haxudev](https://github.com/haxudev). It is **not affiliated with, endorsed by, or sponsored by Microsoft Corporation**. *Microsoft* and *Microsoft Foundry* are trademarks of Microsoft Corporation, used here strictly to describe compatibility.

![Foundry Hosted Agents cover](assets/cover.png)

## Screenshots

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/panel-dark.png">
  <img alt="Foundry Hosted Agents sidebar panel: agent discovery, Native ACP setup and auth diagnostics (sample Contoso data)" src="assets/screenshots/panel-light.png">
</picture>

*Rendered from the plugin's real panel component tree with synthetic Contoso data; regenerate with `node scripts/render-screenshots.mjs` (needs the `orca` CLI and Edge/Chrome).*

A lowest-intrusion, open-source **Orca Plugin (Manifest v2)** that connects [Orca](https://www.onorca.dev) to **Microsoft Foundry Hosted Agents** over:

- **Native ACP (`invocations_ws`)** — bidirectional JSON-RPC 2.0 over WebSocket with zero third-party runtime dependencies
- **HTTP (`invocations` / `responses`)** — streaming SSE and JSON turns translated seamlessly into ACP-compatible streaming chunks
- **Optional standalone MCP server (stdio)** — delegation tools (`foundry_list_agents`, `foundry_invoke_agent`, `foundry_reset_session`) for existing Orca agents and bots

---

## Design Principles

- **Lowest intrusion, zero host mutation**: Never edits Orca settings behind your back, never overwrites another vendor's agent slot, and registers zero `hooks` or `replaces`.
- **Minimum-privilege capabilities**: Requests only `settings:own` and `storage:own`. No `terminal:*`, `workspace:write`, `agent:launch`, or `secrets:own`.
- **Zero runtime npm dependencies**: Pre-bundled ESM artifacts (`dist/worker.mjs`, `dist/acp-bridge.mjs`, `dist/mcp-server.mjs`) use Node.js built-ins only — including a dedicated RFC 6455 WebSocket client (`src/core/rfc6455-client.ts`).
- **Safe default security boundary (`remote-only`)**: In ACP mode, local `fs/*` and `terminal/*` capabilities are stripped by default during `initialize`, keeping cloud-hosted Foundry agents strictly inside their Foundry sandbox.
- **Zero plaintext secrets**: Delegates authentication to your local Microsoft Entra ID session (`az account get-access-token --resource https://ai.azure.com`), caches tokens strictly in memory, and redacts bearer tokens in all logs and error messages.

---

## Four-Level Progressive Adoption

| Level | Surface | What you get | Intrusion |
| --- | --- | --- | --- |
| **Level 0** | Sidebar Panel (`ui: "components"`) + Status Bar + Commands | Cross-tenant Entra ID check, dynamic `/agents?api-version=v1` discovery, protocol badges, live quick-prompt test, and sticky `agent_session_id` management. Reads the plugin settings below. | None — install & configure in Settings |
| **Level 1** | Standalone MCP server (`dist/mcp-server.mjs`) | Register it yourself in any MCP-capable agent so it can list/invoke Foundry hosted agents. Runs as a separate process: **it does not see the plugin settings** (see [Configuration](#configuration)). Not auto-registered by the manifest (see below). | Explicit user choice |
| **Level 2** | Bundled ACP stdio bridge (`dist/acp-bridge.mjs`) | Dual-upstream ACP client proxy (`invocations_ws` passthrough + HTTP/SSE synthesizer) you register yourself in an ACP-compatible client or agent slot. Separate process; configured by flags/env only. | Explicit user choice; panel shows a read-only copyable snippet |
| **Level 3** | Upstream RFC (`docs/orca-agent-harnesses-rfc.md`) | **Proposal only.** Native `contributes.agentHarnesses` does not exist in Orca (the manifest field is reserved and must stay empty), so this plugin cannot register a first-class bot/agent harness. | Not available |

---

## Prerequisites

1. **Orca** `>= 1.4.248`
2. **Node.js** `>= 22` (the bundles target Node 22; the MCP server and ACP bridge run under the `node` on your `PATH`)
3. **Azure CLI (`az`)** signed in with access to your Microsoft Foundry project:
   ```bash
   az login
   # For cross-tenant Foundry projects:
   az login --tenant <your-tenant-id>
   ```
4. Required RBAC role on the target Microsoft Foundry project (typically **Azure AI User** or equivalent data-plane role permitting `https://ai.azure.com` agent invocations).

---

## Installation

The plugin is not yet published. Once the repository is public, tagged `vX.Y.Z` and carries the `orca-plugin` topic, it is listed through the [community directory](https://orca.dev/plugins/add). Until then, side-load it:

```bash
git clone <repository-url>
cd orca-foundry-hosted-agent
orca plugin dev load .
```

> Production ESM bundles (`dist/worker.mjs`, `dist/acp-bridge.mjs`, `dist/mcp-server.mjs`) are pre-built and tracked in Git, so end users do not need `npm install`. Contributors must run `npm run build` and commit `dist/` after changing `src/`.

---

## Configuration

Open **Orca Settings → Plugins → Foundry Hosted Agents (Unofficial)** and configure (applies to the **panel/worker only**):

| Setting | Required | Default | Description |
| --- | --- | --- | --- |
| `projectEndpoint` | Yes | `""` | Foundry project endpoint URL (`https://<account>.services.ai.azure.com/api/projects/<project>`). |
| `tenantId` | No | `""` | Optional Entra ID tenant GUID or domain for cross-tenant token acquisition (`az account get-access-token --tenant`). |
| `defaultAgent` | No | `""` | Default hosted agent name used for quick tests and ACP setup snippets. |
| `transportPreference` | No | `"auto"` | `auto` (prefers native `invocations_ws` when advertised), `acp-ws`, `http-invocations`, or `http-responses`. |
| `capabilityPolicy` | No | `"remote-only"` | `remote-only` (default; strips `fs/*` & `terminal/*`) or `scoped-local`. **Only the standalone ACP bridge honors `scoped-local`**; the panel quick test and MCP tools always send empty client capabilities (effectively remote-only). |
| `sessionIdleTimeoutSeconds` | No | `3600` | Fallback idle window for cached `agent_session_id` mappings; the idle timeout advertised by the discovered agent takes precedence. |

**The MCP server and ACP bridge are separate stdio processes and cannot read these settings.** They are configured only through environment variables or CLI flags (below), plus your local `az` login. Make `FOUNDRY_PROJECT_ENDPOINT` available in the environment of whichever process launches them.

---

## Using Level 1 — Optional Standalone MCP Server

> The manifest intentionally does **not** declare `contributes.mcpServers`: Orca forwards manifest `args` verbatim without resolving them against the installed plugin directory, so a relative `dist/mcp-server.mjs` would fail with `MODULE_NOT_FOUND`. Declarative registration is tracked as an upstream Orca enhancement. Until then, register the bundled server manually with an absolute path.

1. Register a stdio MCP server in your agent/client (name it `foundry-agents`):
   ```bash
   node <absolute-path-to-plugin>/dist/mcp-server.mjs
   ```
2. Provide environment variables to the server process:
   - `FOUNDRY_PROJECT_ENDPOINT` (required)
   - `FOUNDRY_TENANT_ID` (optional)
   - `FOUNDRY_AGENT_NAME` (optional default agent; tools also accept `agentName`)
   - `FOUNDRY_TRANSPORT` (`auto` | `acp-ws` | `http-invocations` | `http-responses`)
   - `FOUNDRY_TOKEN_RESOURCE`, `FOUNDRY_API_VERSION`, `FOUNDRY_TIMEOUT_MS`, `FOUNDRY_ACCESS_TOKEN` (advanced; the latter is a pre-acquired bearer token for testing)

The `endpoint` argument of the tools may only point at the configured endpoint host, an Azure host (`*.azure.com`, `*.azure.us`, `*.azure.cn`) or loopback, so a tool call cannot redirect your Entra token elsewhere.

Exposed MCP tools:
- `foundry_list_agents` — Discover hosted agents and advertised protocol versions (`invocations_ws`, `invocations`, `responses`).
- `foundry_invoke_agent` — Send a prompt to a hosted agent with automatic transport selection and `agent_session_id` reuse. Session mappings are held in memory only and are lost when the server process exits. The `http-responses` protocol has no server-side session continuity (each turn is independent).
- `foundry_reset_session` — Clear a specific session key or all cached session mappings.

---

## Using Level 2 — Standalone ACP Stdio Bridge

`dist/acp-bridge.mjs` speaks newline-delimited JSON-RPC 2.0 ACP over `stdin`/`stdout` (diagnostics strictly on `stderr`):

```bash
FOUNDRY_PROJECT_ENDPOINT="https://contoso-ai.services.ai.azure.com/api/projects/demo-project" \
FOUNDRY_AGENT_NAME="contoso-acp-agent" \
node dist/acp-bridge.mjs
```

Supported flags (unknown flags and invalid values are rejected with a non-zero exit):
- `--endpoint <url>`
- `--tenant <tenant-id>`
- `--agent <agent-name>`
- `--transport <auto|acp-ws|http-invocations|http-responses>`
- `--policy <remote-only|scoped-local>`
- `--session-id <id>` (Foundry `agent_session_id` for the first ACP session)
- `--artifact-sync <on|off>` (default `on`; env `FOUNDRY_ARTIFACT_SYNC=off` disables)
- `--orca-handoff <off|allowlist>` (default `off`; env `FOUNDRY_ORCA_HANDOFF`) — opt-in [Orca bot handoff](#orca-bot-handoff-opt-in)
- `--handoff-allow <csv>` (env `FOUNDRY_HANDOFF_ALLOW`) — exact local bot names the remote agent may address; omitted or `*` means any non-self, unpaused local bot
- `--check` (auth + agent discovery probe, prints JSON), `--version`, `--help`
- `auth login [--force]` (alias `login`), `auth status`, `auth logout` — Entra ID sign-in delegated to Azure CLI for `https://ai.azure.com`; flags may come before or after the subcommand. `login` skips `az login` when already signed in unless `--force`; `logout` only explains `az logout`; tokens are never printed.
- `--profile <value>` / `--acp` are accepted and ignored for ACP host-probe compatibility.

Behavior guarantees:
- **Artifact sync**: Hosted agents run in a remote Linux sandbox, so a file they create (e.g. a `.pptx`) never exists on the local machine by itself. When a turn ends, the bridge looks for file references in the agent's answer (markdown links such as `[deck](deck.pptx)` and absolute sandbox paths such as `/home/session/workspaces/<dir>/deck.pptx`) and downloads them from the session sandbox via the Foundry session files API (`GET .../agents/<agent>/endpoint/sessions/<agent_session_id>/files/content`) into the ACP session's `cwd`, before the prompt result is returned. Downloads are binary-safe and atomic; paths are confined to the `cwd` (no `..`, drive letters, URLs or symlink escapes), capped at 256 MiB per file and 25 files per turn, and failures are logged to stderr without failing the turn. Existing local files with the same name are overwritten. Disable with `--artifact-sync off` or `FOUNDRY_ARTIFACT_SYNC=off`.
- Requests are handled in order, but `session/cancel` and client replies to server requests are processed immediately, even while a prompt is running. HTTP cancels return `stopReason: "cancelled"`.
- Each ACP `session/new` over HTTP gets its own Foundry `agent_session_id` (the first one uses `--session-id` if given).
- Closing stdin aborts in-flight work and exits; the bridge does not wait for a running prompt.
- With `--transport auto`, a discovered agent that is missing or exposes no supported protocol is an error; only a failed discovery call (e.g. no list permission) falls back to `acp-ws`.
- ACP session state is not replayed after the upstream WebSocket drops; start a new session.

### Orca bot handoff (opt-in)

A hosted agent runs in a cloud sandbox where the local `orca` CLI does not exist, and `remote-only` keeps it away from your shell and files. With `--orca-handoff allowlist` the bridge itself can still pass work from the remote agent to your **local** Orca bots, without loosening that boundary:

```bash
node dist/acp-bridge.mjs --endpoint <url> --agent contoso-agent \
  --orca-handoff allowlist --handoff-allow "Engineering Bot,QA Bot"
```

1. **Discovery (read-only)**: on the first prompt of a session the bridge runs `orca bot list --json` and drops the bot running this chat (`self`), paused bots, bots on paired servers/computers and, when `--handoff-allow` is set, every bot not on that list (exact, case-sensitive names). Only each remaining bot's name and a one-line specialty (max 160 characters) are kept. If `orca` is missing or fails, a warning goes to stderr and the session continues without handoff.
2. **Context**: when at least one bot is eligible, a delimited `<orca-handoff-context>` block listing those bots and the block format below is prepended to the outbound prompt (once per session; every turn for `http-responses`, which keeps no conversation state). It tells the agent to emit a block **only** when the user explicitly asks to hand off, delegate to, or message one of the listed bots. Bot names and specialties are therefore shared with the remote agent.
3. **Execution**: after the turn ends, and after artifact sync has fetched any `bodyFile`, the bridge validates each block and runs `orca orchestration send|reply ... --json` locally. A receipt listing every delivered, refused, failed or skipped block is streamed to the chat as an agent message before the prompt result.

The remote agent ends its reply with one fenced block per message:

````markdown
```orca-handoff
{"to": "Engineering Bot", "type": "handoff", "subject": "Implement the login page", "bodyFile": "handoff-spec.txt", "chat": "new"}
```
````

| Field | Rules |
| --- | --- |
| `action` | `send` (default) or `reply` |
| `to` (send) | Exact name of an eligible local bot (`bot:` prefix optional); re-checked against a fresh `orca bot list --json` |
| `type` (send) | `handoff` (default; the bot takes the work over) or `question` (the bot answers by mail). Nothing else |
| `subject` (send) | Required, single line (line breaks collapse to spaces), max 200 characters, must not start with `-` |
| `chat` (send) | Optional; only `new` (start a new chat on the bot). Omit for its Home Chat |
| `id` (reply) | Orca message id, `^[A-Za-z0-9_.:-]{1,128}$`, not starting with `-` |
| `body` / `bodyFile` | Exactly one. `body`: 1 byte to 256 KiB of text. `bodyFile`: relative path of a file the agent wrote in its workspace (max 256 KiB) |

Equivalent commands (the body always travels through a private temp file that is deleted afterwards):

```text
orca orchestration send --to bot:<name> --type <handoff|question> --subject <subject> --body-file <tmp> [--chat new] --json
orca orchestration reply --id <id> --body-file <tmp> --json
```

Security model:
- **`remote-only` is preserved.** Handoff adds no ACP capability: `fs/*` and `terminal/*` stay stripped and denied, and the remote agent cannot run commands or read local files. It can only write text that the bridge interprets with a fixed schema.
- **Allowlist only, local bots only.** Targets must be in the live `orca bot list --json` roster, not `self`, not paused, not on a paired server, and on `--handoff-allow` when given. `type` is limited to `handoff`/`question`; `chat` to `new`.
- **No shell.** The Orca CLI is resolved from `ORCA_CLI_COMMAND`, else `orca` (`orca.exe` on Windows; `orca-ide` on Linux when it is on `PATH`, since a bare `orca` there is usually the GNOME screen reader) and run with an argv array, `shell: false` and timeouts (10 s for `bot list`, 20 s per send/reply). A Windows `.cmd`/`.bat` value is swapped for the native `.exe` beside it, or refused.
- **`bodyFile` cannot read your files.** It must be a relative path (no absolute, drive, UNC, `~`, `:` or `..`), its real path (after symlinks) must be a regular file strictly inside the session `cwd`, and it must be a file the bridge synced from the remote workspace **in the same turn**. Handoff `bodyFile` therefore needs artifact sync (on by default); otherwise use `body`.
- **Bounded.** At most 3 blocks per turn (the rest are reported as skipped); a per-session SHA-256 key of action, target, type, subject and body bytes suppresses duplicate sends (failed sends may be retried). Errors never fail the turn; they appear in the receipt and on stderr with tokens redacted.
- **Trust.** A handoff lets the remote agent's text instruct a local bot that runs with your privileges, so a prompt-injected agent could try to misuse it. Keep the mode `off` unless you need it, allowlist only bots you would let that agent instruct, and read the receipts.

### Transport Routing

1. **Native ACP WebSocket (`invocations_ws`)**:
   - Connects to `wss://<host>/api/projects/<project>/agents/<name>/endpoint/protocols/invocations_ws?api-version=v1&agent_session_id=<id>` with `Authorization: Bearer <token>`.
   - Maintains RFC 6455 ping/pong keep-alive and refreshes the token only on reconnect while idle (never mid-prompt).
   - Applies the configured `capabilityPolicy` to both outbound `initialize` capabilities and any inbound server-to-client requests.
2. **HTTP Invocations / Responses (`invocations` / `responses`)**:
   - Connects to `https://<host>/api/projects/<project>/agents/<name>/endpoint/protocols/{invocations|responses}?api-version=v1[&agent_session_id=<id>]` (the session id is sent for `invocations` only).
   - Parses Server-Sent Events and JSON payloads, emitting ACP `session/update` notifications (`agent_message_chunk`). For Responses-style events only `response.output_text.*` text is surfaced; `error` / `response.failed` events fail the turn.

---

## Security & Trust Model

- **Local-machine isolation by default**: Under `remote-only` (the default), `initialize` strips `clientCapabilities.fs` and `clientCapabilities.terminal`, and any server-initiated `fs/*` or `terminal/*` RPC request is rejected with JSON-RPC error `-32601`. The opt-in [Orca bot handoff](#orca-bot-handoff-opt-in) keeps this boundary: it only interprets validated `orca-handoff` blocks for allowlisted local bots.
- **Endpoint validation**: Endpoints must be `https://` (plain `http://` only for loopback testing), without embedded credentials; query strings and fragments are stripped. The configured endpoint is trusted as the token audience's destination: the bearer token is sent to whatever endpoint **you** configure, so only configure hosts you trust. Per-call MCP endpoint overrides are restricted as described above, and `FOUNDRY_TOKEN_RESOURCE` is limited to a conservative `https://` URL character set.
- **No stored credentials**: Tokens are fetched on demand via Azure CLI (`https://ai.azure.com`), cached solely in process memory with a pre-expiry refresh margin, and never written to disk or `storage:own`. HTTP proxies are not supported by the built-in WebSocket client.

---

## Authentication Modes (Orca consent vs. Azure auth)

Orca plugin consent (`settings:own`, `storage:own`) only lets the worker run; it grants nothing in Azure. The Agents service supports **Microsoft Entra ID only** (API keys are not supported; token audience `https://ai.azure.com/.default`, see the [feature support matrix](https://learn.microsoft.com/azure/foundry/concepts/authentication-authorization-foundry#feature-support-matrix)).

| Mode | Status | Notes |
| --- | --- | --- |
| Developer Azure CLI (Entra user) | **Implemented** | `az account get-access-token --resource https://ai.azure.com`. Optional `tenantId` → `--tenant`. Needs **Azure AI User** (least privilege) on the Foundry account/project. |
| Managed identity (system/user-assigned) on an Azure host | Future, caller-side | Works only where the process itself runs on an eligible Azure host (VM, App Service, Container Apps, AKS, …), e.g. `az login --identity` or a managed-identity credential, with the same role. Azure CLI refuses `--tenant` for a managed-identity login, so leave `tenantId` empty there (diagnosed as `managed-identity-tenant`). Not usable from a developer laptop, and not implemented as a built-in credential yet. |
| API key | **Unsupported** | No direct key header and no automatic fallback. Compatibility would need a separate, explicitly trusted gateway that holds the key boundary and exchanges it for its own managed-identity call to Foundry; that is a design option only (no gateway shipped, no shared secrets in this plugin). |

Failure stages are reported separately in the panel (`auth.stage` = `settings` / `credential` / `discovery`). **HTTP 401** = token missing/expired/wrong audience or tenant (re-login). **HTTP 403** = token accepted but the identity lacks the data-plane permission (for example `Microsoft.CognitiveServices/accounts/AIServices/agents/read`); an owner must assign the role, re-login does not help.

---

## Troubleshooting

| Symptom | Likely Cause | Fix |
| --- | --- | --- |
| `401 Unauthorized` / `AADSTS` | Not signed in, expired token, or wrong tenant | Run `az login --tenant <tenant-id>` and verify `tenantId` in plugin settings. |
| `403 Forbidden` | Signed-in principal lacks Foundry data-plane RBAC | Request **Azure AI User** role on the Foundry project resource. |
| `404 Not Found` on agent or discovery | Endpoint URL missing `/api/projects/<project>` or wrong agent name | Copy the exact project endpoint from Microsoft Foundry Portal → Overview. |
| Session resets unexpectedly | Foundry idle container timeout (~3600s) | Expected; start a new session / reset the MCP session key to get a fresh `agent_session_id`. |

---

## Development & Verification

```bash
npm ci
npm run verify
```

`npm run verify` needs the Orca CLI on `PATH` and runs:
1. `npm run build` — Bundles `dist/worker.mjs`, `dist/acp-bridge.mjs`, `dist/mcp-server.mjs`, and test targets via `esbuild`.
2. `npm run typecheck:core` — typecheck core, bridge, MCP server and tests (what CI runs).
3. `npm run types` — `orca plugin types .` writes the gitignored `.orca/types` that `tsconfig.json` extends; required once per clean checkout before step 4.
4. `npm run typecheck` — full TypeScript check including the panel and worker.
5. `npm run test:core` — core tests (mock WS/HTTP Foundry servers on loopback, spawned ACP bridge & MCP server E2E).
6. `npm run test:orca` — `orca plugin test .`.
7. `npm run validate` / `npm run check` — `orca plugin validate|check . --json`.

CI (GitHub Actions) runs steps 1, 2, `test:core` and a bundle-freshness check on Node 22 (ubuntu/macOS/Windows); it does not run the Orca CLI steps.

Screenshots are optional for community listing. Scenarios use only synthetic sample data. To capture them, minimize or hide Orca's window first, then use `orca plugin shot . --scenario ready --theme dark --out <file>` (none are shipped yet).

---

## License

[MIT](LICENSE)
