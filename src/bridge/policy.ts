import type { CapabilityPolicyMode } from '../core/config.ts'
import type { JsonRpcRequest, JsonRpcResponse } from '../core/ws-acp.ts'

const LOCAL_FS_PREFIX = 'fs/'
const LOCAL_TERMINAL_PREFIX = 'terminal/'

export function isLocalPrivilegedMethod(method: string): boolean {
  return method.startsWith(LOCAL_FS_PREFIX) || method.startsWith(LOCAL_TERMINAL_PREFIX)
}

/**
 * Applies the capability boundary to outgoing ACP `initialize` parameters.
 * Under `remote-only` (default), strips `fs` and `terminal` client capabilities so
 * cloud-hosted Foundry agents stay strictly within their Foundry sandbox.
 */
export function sanitizeInitializeParams(
  params: Record<string, unknown> | undefined,
  policy: CapabilityPolicyMode
): Record<string, unknown> {
  const base: Record<string, unknown> = params ? { ...params } : {}
  if (policy === 'scoped-local') {
    return base
  }
  const caps =
    base.clientCapabilities && typeof base.clientCapabilities === 'object'
      ? { ...(base.clientCapabilities as Record<string, unknown>) }
      : {}
  delete caps.fs
  delete caps.terminal
  return {
    ...base,
    clientCapabilities: caps
  }
}

/**
 * Checks whether a server-initiated JSON-RPC request from the remote Foundry agent
 * is permitted under the active capability policy. Returns an error response when denied,
 * or `null` when allowed to forward to the local ACP client.
 */
export function evaluateServerRequest(
  request: JsonRpcRequest,
  policy: CapabilityPolicyMode
): JsonRpcResponse | null {
  if (policy === 'remote-only' && isLocalPrivilegedMethod(request.method)) {
    return {
      jsonrpc: '2.0',
      id: request.id,
      error: {
        code: -32601,
        message: `Blocked remote agent request "${request.method}": capability policy is "remote-only".`
      }
    }
  }
  return null
}
