// Native Orca components panel (`ui: "components"`).
// Zero Node/npm dependencies — imports only `orca` and `./protocol`.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  CodeView,
  EmptyState,
  Heading,
  KeyValue,
  List,
  ListItem,
  Markdown,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  Textarea,
  type PanelContext,
  type Tone
} from 'orca'
import type { PanelAgentSummary, PanelSnapshot } from './protocol'

const snapshot = atom<PanelSnapshot | null>(null)
const loading = atom<boolean>(false)
const activeTab = atom<string>('foundry.tab', 'agents', { persist: 'plugin' })
const selectedAgent = atom<string>('')
const promptDraft = atom<string>('')
const testRunning = atom<boolean>(false)
const streamedOutput = atom<string>('')
const lastRunMeta = atom<string>('')
const panelError = atom<string>('')

function syncSelectedAgent(snap: PanelSnapshot): void {
  const current = read(selectedAgent)
  const exists = snap.agents.some((a) => a.name === current)
  if (!exists) {
    set(selectedAgent, snap.defaultAgent || snap.agents[0]?.name || '')
  }
}

async function loadInitial(): Promise<void> {
  set(loading, true)
  set(panelError, '')
  try {
    const snap = await plugin.request('foundry.getState')
    set(snapshot, snap)
    syncSelectedAgent(snap)
  } catch (err) {
    set(panelError, err instanceof Error ? err.message : String(err))
  } finally {
    set(loading, false)
  }
}

async function handleRefresh(): Promise<void> {
  set(loading, true)
  set(panelError, '')
  try {
    const snap = await plugin.request('foundry.refresh')
    set(snapshot, snap)
    syncSelectedAgent(snap)
  } catch (err) {
    set(panelError, err instanceof Error ? err.message : String(err))
  } finally {
    set(loading, false)
  }
}

async function handleSetDefault(agentName: string): Promise<void> {
  set(panelError, '')
  try {
    const snap = await plugin.request('foundry.setDefaultAgent', { agentName })
    set(snapshot, snap)
    set(selectedAgent, agentName)
  } catch (err) {
    set(panelError, err instanceof Error ? err.message : String(err))
  }
}

async function handleRunPrompt(): Promise<void> {
  const snap = read(snapshot)
  const agent = read(selectedAgent) || snap?.defaultAgent || ''
  const prompt = read(promptDraft).trim()
  if (!agent || !prompt) {
    set(panelError, 'Select a hosted agent and enter a prompt to test.')
    return
  }

  set(testRunning, true)
  set(panelError, '')
  set(streamedOutput, '')
  set(lastRunMeta, '')

  try {
    const result = await plugin.request(
      'foundry.testPrompt',
      { agentName: agent, prompt },
      { timeoutMs: 90_000 }
    )
    set(streamedOutput, result.text || '(Agent returned an empty response)')
    set(
      lastRunMeta,
      `${result.agentName} via ${result.transport} · ${result.durationMs}ms · session ${result.foundrySessionId.slice(0, 8)}`
    )
  } catch (err) {
    set(panelError, err instanceof Error ? err.message : String(err))
  } finally {
    set(testRunning, false)
  }
}

async function handleResetSession(sessionKey?: string): Promise<void> {
  set(panelError, '')
  try {
    const res = await plugin.request('foundry.resetSession', sessionKey ? { sessionKey } : {})
    const current = read(snapshot)
    if (current) {
      set(snapshot, { ...current, sessions: res.sessions })
    }
  } catch (err) {
    set(panelError, err instanceof Error ? err.message : String(err))
  }
}

function transportBadge(transport: PanelAgentSummary['recommendedTransport']): { label: string; tone: Tone } {
  switch (transport) {
    case 'acp-ws':
      return { label: 'ACP WebSocket', tone: 'success' }
    case 'http-invocations':
      return { label: 'HTTP Invocations', tone: 'accent' }
    case 'http-responses':
      return { label: 'HTTP Responses', tone: 'accent' }
    default:
      return { label: 'Unsupported', tone: 'warning' }
  }
}

function authTone(state: PanelSnapshot['auth']['state']): Tone {
  if (state === 'authenticated') return 'success'
  if (state === 'auth-required') return 'warning'
  if (state === 'error') return 'danger'
  return 'neutral'
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('foundry.stateChanged', (snap) => {
      set(snapshot, snap)
      syncSelectedAgent(snap)
    })
  )
  ctx.subscriptions.push(
    plugin.on('foundry.promptChunk', (evt) => {
      set(streamedOutput, read(streamedOutput) + evt.chunk)
    })
  )
  void loadInitial()
}

function AgentsTab(props: { snap: PanelSnapshot }) {
  const { snap } = props
  if (!snap.configured) {
    return (
      <EmptyState
        icon="cloud"
        title="Connect an Microsoft Foundry project"
        description="Set your Foundry project endpoint in Orca Settings → Plugins → Foundry Hosted Agents (Unofficial), then press Refresh."
      />
    )
  }

  if (snap.agents.length === 0) {
    return (
      <EmptyState
        icon="bot"
        title="No hosted agents discovered yet"
        description="Press Refresh to query GET /agents?api-version=v1 with your Azure Entra ID session."
      >
        <Button icon="refresh" onPress={handleRefresh} disabled={read(loading)}>
          Discover Agents
        </Button>
      </EmptyState>
    )
  }

  return (
    <Stack gap="sm">
      <List label="Hosted agents">
        {snap.agents.map((agent) => {
          const badge = transportBadge(agent.recommendedTransport)
          const isDefault = snap.defaultAgent === agent.name
          return (
            <ListItem
              key={agent.name}
              icon="bot"
              title={`${agent.name} (v${agent.version})`}
              description={`Protocols: ${agent.protocols.join(', ') || 'none'}${agent.idleTimeoutSeconds ? ` · Idle ${agent.idleTimeoutSeconds}s` : ''}`}
              current={isDefault}
            >
              <Row gap="xs" align="center" wrap>
                <Badge tone={badge.tone}>{badge.label}</Badge>
                {isDefault ? (
                  <Badge tone="accent">Default</Badge>
                ) : (
                  <Button
                    size="xs"
                    variant="outline"
                    onPress={() => handleSetDefault(agent.name)}
                  >
                    Set Default
                  </Button>
                )}
                <Button
                  size="xs"
                  variant="ghost"
                  icon="play"
                  onPress={() => {
                    set(selectedAgent, agent.name)
                    set(activeTab, 'test')
                  }}
                >
                  Test
                </Button>
              </Row>
            </ListItem>
          )
        })}
      </List>
      {snap.lastRefreshedAt !== null && (
        <Text muted size="xs">
          Last synced <RelativeTime at={snap.lastRefreshedAt} format="short" />
        </Text>
      )}
    </Stack>
  )
}

function TestAndSessionsTab(props: { snap: PanelSnapshot }) {
  const { snap } = props
  const agentOptions = snap.agents.map((a) => ({
    value: a.name,
    label: `${a.name} (${transportBadge(a.recommendedTransport).label})`
  }))
  const currentAgent = read(selectedAgent) || snap.defaultAgent || ''
  const running = read(testRunning)
  const output = read(streamedOutput)
  const meta = read(lastRunMeta)

  return (
    <Stack gap="md">
      <Card
        title="Quick Connection Test"
        description="Send a live prompt directly from the plugin worker over ACP WebSocket or HTTP."
      >
        <Stack gap="sm">
          {agentOptions.length > 0 ? (
            <Select
              label="Target hosted agent"
              value={currentAgent}
              options={agentOptions}
              onChange={(val) => set(selectedAgent, val)}
              disabled={running}
            />
          ) : (
            <Text muted size="xs">
              Discover agents first or set a Default Agent in Plugin Settings.
            </Text>
          )}
          <Textarea
            label="Prompt"
            placeholder="Ask your Foundry hosted agent to verify connectivity..."
            rows={3}
            value={read(promptDraft)}
            onChange={(val) => set(promptDraft, val)}
            onSubmit={handleRunPrompt}
            disabled={running}
          />
          <Row gap="xs" align="center">
            <Button
              icon="play"
              onPress={handleRunPrompt}
              disabled={running || !snap.configured}
            >
              {running ? 'Running…' : 'Send Test Prompt'}
            </Button>
            {running && <Spinner label="Streaming response" labelHidden />}
          </Row>
          {output && (
            <Box border padding="sm" radius="sm" background="card" maxHeight={260} scroll="y">
              <Stack gap="xs">
                {meta && (
                  <Text muted size="xs">
                    {meta}
                  </Text>
                )}
                <Markdown content={output} />
              </Stack>
            </Box>
          )}
        </Stack>
      </Card>

      <Separator />

      <Stack gap="xs">
        <Row justify="between" align="center">
          <Heading level={3}>{`Active Sessions (${snap.sessions.length})`}</Heading>
          {snap.sessions.length > 0 && (
            <Button
              size="xs"
              variant="outline"
              tone="warning"
              onPress={() => handleResetSession()}
            >
              Reset All
            </Button>
          )}
        </Row>
        {snap.sessions.length === 0 ? (
          <Text muted size="xs">
            No cached agent_session_id mappings yet. Send a test prompt or invoke via MCP to start one.
          </Text>
        ) : (
          <List label="Cached Foundry sessions">
            {snap.sessions.map((s) => (
              <ListItem
                key={s.sessionKey}
                icon="link"
                title={s.agentName}
                description={`${s.transport} · ${s.turnCount} turn(s) · id ${s.foundrySessionId.slice(0, 8)}…`}
              >
                <Button
                  size="xs"
                  variant="ghost"
                  icon="delete"
                  onPress={() => handleResetSession(s.sessionKey)}
                >
                  Reset
                </Button>
              </ListItem>
            ))}
          </List>
        )}
      </Stack>
    </Stack>
  )
}

function AcpSetupTab(props: { snap: PanelSnapshot }) {
  const { snap } = props
  return (
    <Stack gap="md">
      <Callout tone="accent" title="Lowest-Intrusion Integration Modes" icon="info">
        <Text size="xs">
          This plugin never mutates your Orca settings or hijacks other agent slots. Enable the bundled MCP
          server in Settings → MCP servers → From plugins, or opt into the standalone ACP stdio bridge below.
        </Text>
      </Callout>

      <KeyValue
        label="Current Security & Connection Profile"
        items={[
          { label: 'Capability Policy', value: snap.capabilityPolicy, tone: snap.capabilityPolicy === 'remote-only' ? 'success' : 'warning', code: true },
          { label: 'Default Transport', value: snap.transportPreference, code: true },
          { label: 'Target Agent', value: snap.acpSetup.agentName, code: true },
          { label: 'Tenant Override', value: snap.tenantId || 'Default Azure CLI tenant', code: Boolean(snap.tenantId) }
        ]}
      />

      <Card
        title="Standalone ACP Stdio Bridge (Opt-In)"
        description="Speaks native ACP JSON-RPC 2.0 over stdin/stdout with invocations_ws passthrough and HTTP/SSE fallback."
      >
        <Stack gap="sm">
          <CodeView
            label="CLI verification & bridge launch"
            language="bash"
            code={snap.acpSetup.snippet}
            wrap
          />
          <Text muted size="xs">
            Default policy is remote-only: local fs/* and terminal/* capabilities are stripped from ACP
            initialize so cloud-hosted agents stay strictly inside their Microsoft Foundry sandbox.
          </Text>
        </Stack>
      </Card>
    </Stack>
  )
}

export default function Panel() {
  const snap = read(snapshot)
  const isBusy = read(loading)
  const err = read(panelError)

  if (!snap) {
    return (
      <Stack gap="md">
        <Row gap="xs" align="center">
          <Spinner label="Loading Foundry Hosted Agents" />
          <Text muted size="sm">
            Loading Microsoft Foundry status…
          </Text>
        </Row>
      </Stack>
    )
  }

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Stack gap="none">
          <Heading level={2}>Microsoft Foundry</Heading>
          <Text muted size="xs" truncate>
            {snap.configured ? snap.endpoint : 'Not configured'}
          </Text>
        </Stack>
        <Row gap="xs" align="center">
          <Badge tone={authTone(snap.auth.state)}>{snap.auth.state}</Badge>
          <Button
            size="xs"
            variant="outline"
            icon="refresh"
            onPress={handleRefresh}
            disabled={isBusy}
          >
            {isBusy ? 'Syncing…' : 'Refresh'}
          </Button>
        </Row>
      </Row>

      {snap.auth.state !== 'authenticated' && (
        <Callout
          tone={authTone(snap.auth.state)}
          title={snap.auth.message}
          icon={snap.auth.state === 'error' ? 'error' : 'warning'}
        >
          {snap.auth.remediation && <Text size="xs">{snap.auth.remediation}</Text>}
        </Callout>
      )}

      {err && (
        <Callout tone="danger" title="Action failed" icon="error">
          <Text size="xs">{err}</Text>
        </Callout>
      )}

      <Tabs
        label="Microsoft Foundry views"
        value={read(activeTab)}
        onChange={(v) => set(activeTab, v)}
      >
        <Tab value="agents" label={`Agents (${snap.agents.length})`} icon="bot">
          <AgentsTab snap={snap} />
        </Tab>
        <Tab value="test" label="Test & Sessions" icon="terminal">
          <TestAndSessionsTab snap={snap} />
        </Tab>
        <Tab value="acp" label="Native ACP Setup" icon="plug">
          <AcpSetupTab snap={snap} />
        </Tab>
      </Tabs>

      <Text muted size="xs">
        Unofficial community plugin by haxudev. Not affiliated with, endorsed by, or sponsored by Microsoft
        Corporation. Microsoft and Microsoft Foundry are trademarks of Microsoft Corporation.
      </Text>
    </Stack>
  )
}
