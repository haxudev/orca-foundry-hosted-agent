import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { PanelSnapshot } from './protocol'

const READY_SNAPSHOT: PanelSnapshot = {
  configured: true,
  endpoint: 'https://contoso-ai.services.ai.azure.com/api/projects/demo-project',
  tenantId: '00000000-0000-4000-8000-000000000001',
  defaultAgent: 'contoso-acp-agent',
  transportPreference: 'auto',
  capabilityPolicy: 'remote-only',
  auth: {
    state: 'authenticated',
    message: 'Authenticated via Entra ID (2 hosted agents discovered).',
    tenantId: '00000000-0000-4000-8000-000000000001'
  },
  agents: [
    {
      name: 'contoso-acp-agent',
      version: '1',
      protocols: ['invocations_ws@v1', 'invocations@v1'],
      recommendedTransport: 'acp-ws',
      idleTimeoutSeconds: 3600
    },
    {
      name: 'contoso-http-agent',
      version: '2',
      protocols: ['responses@v1'],
      recommendedTransport: 'http-responses',
      idleTimeoutSeconds: 1800
    }
  ],
  sessions: [
    {
      sessionKey: 'panel:contoso-acp-agent',
      agentName: 'contoso-acp-agent',
      foundrySessionId: '11111111-2222-4333-8444-555555555555',
      acpSessionId: 'acp-session-demo-1',
      transport: 'acp-ws',
      turnCount: 2,
      lastActiveAt: Date.now() - 30_000,
      idleTimeoutSeconds: 3600
    }
  ],
  lastRefreshedAt: Date.now(),
  acpSetup: {
    agentName: 'contoso-acp-agent',
    command: 'node',
    args: ['<plugin-dir>/dist/acp-bridge.mjs', '--agent', 'contoso-acp-agent'],
    envVars: {
      FOUNDRY_PROJECT_ENDPOINT: 'https://contoso-ai.services.ai.azure.com/api/projects/demo-project',
      FOUNDRY_AGENT_NAME: 'contoso-acp-agent',
      FOUNDRY_CAPABILITY_POLICY: 'remote-only'
    },
    snippet: 'node dist/acp-bridge.mjs --agent "contoso-acp-agent" --policy remote-only',
    capabilityPolicy: 'remote-only'
  }
}

test('renders unconfigured setup instructions without errors or refusals', async () => {
  const unconfigured: PanelSnapshot = {
    ...READY_SNAPSHOT,
    configured: false,
    endpoint: '',
    tenantId: '',
    defaultAgent: '',
    auth: {
      state: 'unconfigured',
      message: 'Project endpoint not configured.',
      remediation: 'Open Orca Settings → Plugins → Foundry Hosted Agents (Unofficial).'
    },
    agents: [],
    sessions: []
  }

  const host = mockHost({
    requests: {
      'foundry.getState': () => unconfigured
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ label: /Connect an Microsoft Foundry project/i }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('renders discovered agents, supports set-default and refresh, and shows tabs', async () => {
  let current: PanelSnapshot = { ...READY_SNAPSHOT }
  let refreshCount = 0

  const host = mockHost({
    requests: {
      'foundry.getState': () => current,
      'foundry.refresh': () => {
        refreshCount += 1
        return current
      },
      'foundry.setDefaultAgent': ({ agentName }: { agentName: string }) => {
        current = { ...current, defaultAgent: agentName }
        return current
      },
      'foundry.resetSession': () => {
        current = { ...current, sessions: [] }
        return { removedCount: 1, sessions: [] }
      }
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ text: /contoso-acp-agent/ }))
  assert.ok(view.find({ text: /contoso-http-agent/ }))

  await view.press({ text: 'Set Default' })
  assert.equal(current.defaultAgent, 'contoso-http-agent')

  await view.press({ text: 'Refresh' })
  assert.equal(refreshCount, 1)

  // Switch to Native ACP Setup tab and confirm remote-only guidance is rendered.
  await view.select({ type: 'Tabs' }, 'acp')
  assert.ok(view.find({ text: /remote-only/i }))

  // Switch to Test & Sessions tab and confirm active sessions + reset work.
  await view.select({ type: 'Tabs' }, 'test')
  assert.ok(view.find({ text: /Active Sessions \(1\)/ }))
  await view.press({ text: 'Reset All' })
  assert.ok(view.find({ text: /Active Sessions \(0\)/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

