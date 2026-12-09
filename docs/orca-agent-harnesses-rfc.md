# RFC: First-Class `contributes.agentHarnesses` (Stdio ACP Contract) for Orca Plugins

- **Status**: Proposal / Community RFC (not implemented in Orca; `agentHarnesses` is a reserved, empty manifest array today, and nothing below ships with this plugin)
- **Target**: Orca Plugin Manifest v2+
- **Companion Reference Implementation**: `foundry-hosted-agents` (`dist/acp-bridge.mjs`)

> **Disclaimer**: This RFC accompanies an independent, unofficial community plugin maintained by haxudev. It is not affiliated with, endorsed by, or sponsored by Microsoft Corporation. *Microsoft* and *Microsoft Foundry* are trademarks of Microsoft Corporation, used strictly for descriptive compatibility.

---

## 1. Motivation

Orca already provides clean, lowest-intrusion plugin contributions for UI panels (`contributes.panels`), commands (`contributes.commands`), status bar items (`contributes.statusBarItems`), and MCP servers (`contributes.mcpServers` since `1.4.276`; note that relative `args` paths are currently forwarded verbatim rather than resolved against the plugin directory).

However, connecting Orca to **external or cloud-hosted ACP-compatible agents** (such as Microsoft Foundry Hosted Agents speaking native ACP over `invocations_ws`, enterprise internal agent gateways, or custom remote ACP runtimes) currently requires one of two suboptimal workarounds:

1. **MCP delegation only**: Works cleanly via `contributes.mcpServers`, but the remote agent is invoked as a sub-tool of another local agent rather than appearing as a first-class chat/bot harness in Orca.
2. **Manual agent-slot overrides**: Users must manually point a built-in ACP agent slot's custom binary path to a local stdio wrapper — fragile, non-discoverable, and impossible for a plugin to expose cleanly without asking users to hand-edit settings.

Allowing plugins to declaratively register an ACP stdio harness via `contributes.agentHarnesses` enables any cloud or local ACP backend to integrate natively with Orca while preserving Orca's explicit capability approval and zero-intrusion guarantees.

---

## 2. Proposed Manifest Contribution

Add an optional `agentHarnesses` array under `contributes` in `orca-plugin.json`:

```json
{
  "contributes": {
    "agentHarnesses": [
      {
        "id": "foundry-acp",
        "name": "Microsoft Foundry (ACP)",
        "description": "Connect directly to Microsoft Foundry Hosted Agents over native ACP (invocations_ws) or HTTP/SSE.",
        "protocol": "acp-stdio",
        "command": "node",
        "args": ["dist/acp-bridge.mjs"],
        "envFromSettings": {
          "FOUNDRY_PROJECT_ENDPOINT": "projectEndpoint",
          "FOUNDRY_TENANT_ID": "tenantId",
          "FOUNDRY_AGENT_NAME": "defaultAgent",
          "FOUNDRY_TRANSPORT": "transportPreference",
          "FOUNDRY_CAPABILITY_POLICY": "capabilityPolicy"
        },
        "defaultCapabilities": {
          "fs": false,
          "terminal": false
        }
      }
    ]
  }
}
```

### Key Schema Properties

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | `string` | Yes | Unique kebab-case harness identifier scoped under the plugin ID (`<pluginId>.<id>`). |
| `name` | `string` | Yes | Human-readable label displayed in Orca's agent selector / bot creator. |
| `description` | `string` | No | Short summary shown in Settings → Agents and install approval. |
| `protocol` | `"acp-stdio"` | Yes | Transport wire protocol (`acp-stdio`: newline-delimited JSON-RPC 2.0 ACP over `stdin`/`stdout`, logs on `stderr`). |
| `command` | `string` | Yes | Executable to spawn (must follow the same validation constraints as `contributes.mcpServers`). |
| `args` | `string[]` | No | Arguments passed to `command` (relative paths resolved against the plugin install directory). |
| `envFromSettings` | `Record<string, string>` | No | Declarative mapping from plugin `settings:own` keys to child-process environment variables. |
| `defaultCapabilities` | `{ fs?: boolean; terminal?: boolean }` | No | Declares whether the harness expects local filesystem/terminal capabilities during ACP `initialize` (defaults to `{ fs: false, terminal: false }` for remote/cloud agents). |

---

## 3. Lifecycle & Wire Contract (`acp-stdio`)

1. **Discovery / Health Probe**:
   - Orca may verify harness readiness using `--version` or `--check` (returning exit code `0` and concise metadata on `stdout`).
2. **Session Start**:
   - Orca spawns `command` + `args` with `cwd` set to the active workspace (or plugin directory for workspace-less chats) and injects `envFromSettings`.
   - `stdin` and `stdout` carry exclusively **NDJSON JSON-RPC 2.0 ACP frames** (`initialize`, `session/new`, `session/prompt`, `session/update`, `session/cancel`).
   - All diagnostics go to `stderr` so framing is never corrupted.
3. **Session Identity & Persistence**:
   - The harness returns an opaque `sessionId` from `session/new` and maps it internally to upstream cloud session identifiers (for example, Foundry `agent_session_id`).
4. **Graceful Shutdown**:
   - Closing `stdin` or sending `SIGTERM` cleanly closes upstream WebSockets/HTTP streams and exits `0`.

---

## 4. Security & Approval Model

- **Explicit install-time visibility**: Just like `contributes.mcpServers`, `orca plugin validate` and Orca's install approval dialog list every `agentHarnesses` entry (`kind: "agentHarnesses"`, name, command, and default local-capability posture).
- **Opt-in activation**: Installing a plugin registers the harness as an *available* option under **Settings → Agents → From plugins**; it never replaces the user's default agent or modifies existing bots.
- **Least-privilege capability enforcement**: When `defaultCapabilities` specifies `{ fs: false, terminal: false }`, Orca itself can omit local `fs`/`terminal` capabilities from `initialize` and refuse any unexpected server-to-client local-access RPCs — providing defense-in-depth alongside the plugin's own `remote-only` policy.

---

## 5. Readiness of `foundry-hosted-agents`

The companion implementation in this repository (`src/core/*` and `src/bridge/*`, bundled to `dist/acp-bridge.mjs`) already adheres to this exact `acp-stdio` contract:

- Zero runtime dependencies (`node dist/acp-bridge.mjs`)
- Probe flags (`--version`, `--check`, `--profile acp`)
- Pure NDJSON JSON-RPC 2.0 on `stdin`/`stdout`, redacted diagnostics on `stderr`
- `remote-only` capability enforcement by default
- Zero code rewrite required in `src/core/` or `src/bridge/` once Orca enables `contributes.agentHarnesses`
