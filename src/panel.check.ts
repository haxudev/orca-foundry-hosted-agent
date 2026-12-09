// Deterministic panel scenarios for `orca plugin check` and `orca plugin shot`.
// Uses strictly synthetic Contoso placeholders — zero personal endpoints or tenant IDs.
import { defineCheck } from 'orca/testing'

const SAMPLE_ENDPOINT = 'https://contoso-ai.services.ai.azure.com/api/projects/demo-project'

export default defineCheck({
  unconfigured: {},
  ready: {
    settings: {
      projectEndpoint: SAMPLE_ENDPOINT,
      defaultAgent: 'contoso-acp-agent',
      transportPreference: 'auto',
      capabilityPolicy: 'remote-only'
    },
    storage: {
      'foundry.discoveryCache.v1': {
        endpoint: SAMPLE_ENDPOINT,
        refreshedAt: 1760000000000,
        agents: [
          {
            name: 'contoso-acp-agent',
            version: '10',
            protocols: ['invocations_ws', 'invocations'],
            recommendedTransport: 'acp-ws',
            idleTimeoutSeconds: 3600
          },
          {
            name: 'contoso-teams-assistant',
            version: '3',
            protocols: ['invocations'],
            recommendedTransport: 'http-invocations',
            idleTimeoutSeconds: 3600
          },
          {
            name: 'contoso-responses-bot',
            version: '1',
            protocols: ['responses'],
            recommendedTransport: 'http-responses',
            idleTimeoutSeconds: 1800
          }
        ]
      },
      'foundry.sessions.v1': {
        'panel:contoso-acp-agent': {
          sessionKey: 'panel:contoso-acp-agent',
          agentName: 'contoso-acp-agent',
          foundrySessionId: '11111111-2222-4333-8444-555555555555',
          acpSessionId: 'acp-session-demo-1',
          transport: 'acp-ws',
          createdAt: 1760000000000,
          lastActiveAt: 1760000600000,
          idleTimeoutSeconds: 3600,
          turnCount: 3
        }
      }
    }
  },
  authNeeded: {
    settings: {
      projectEndpoint: SAMPLE_ENDPOINT,
      tenantId: 'contoso.onmicrosoft.com',
      transportPreference: 'auto',
      capabilityPolicy: 'remote-only'
    }
  }
})
