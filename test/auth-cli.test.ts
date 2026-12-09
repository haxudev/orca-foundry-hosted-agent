import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import type { AuthStatus } from '../src/core/auth.ts'
import { parseBridgeArgs, runAuthCommand } from '../src/bridge/cli.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = fs.existsSync(path.resolve(__dirname, '..', 'orca-plugin.json'))
  ? path.resolve(__dirname, '..')
  : path.resolve(__dirname, '..', '..')
const BRIDGE_BIN = path.join(ROOT_DIR, 'dist', 'acp-bridge.mjs')

const TENANT = 'contoso.example'
const FAKE_JWT = 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4eHh4eHh4eHgifQ.c2lnbmF0dXJlc2lnbg'
const SIGNED_IN: AuthStatus = {
  authenticated: true,
  source: 'az-cli',
  tenantId: TENANT,
  expiresAt: '2030-01-01T00:00:00.000Z',
  expiresInSec: 3600
}
const SIGNED_OUT: AuthStatus = { authenticated: false, error: `no session ${FAKE_JWT}`, remediation: 'Run: az login' }

function harness(statuses: AuthStatus[], opts: { tenantId?: string; force?: boolean; loginCode?: number } = {}) {
  const calls: string[][] = []
  const out: string[] = []
  const err: string[] = []
  let inspected = 0
  const deps = {
    tenantId: opts.tenantId,
    force: opts.force,
    createAuth: () => ({ inspect: async () => statuses[Math.min(inspected++, statuses.length - 1)] }),
    azLogin: async (args: string[]) => {
      calls.push(args)
      return opts.loginCode ?? 0
    },
    out: (t: string) => out.push(t),
    err: (t: string) => err.push(t)
  }
  return { deps, calls, out, err }
}

test('auth subcommands parse with flags before or after, plus login alias and --force', () => {
  const before = parseBridgeArgs(['--endpoint', 'https://e', '--tenant', TENANT, '--transport', 'acp-ws', 'auth', 'login'])
  assert.equal(before.mode, 'auth-login')
  assert.equal(before.tenantId, TENANT)
  assert.equal(before.transport, 'acp-ws')
  const after = parseBridgeArgs(['auth', 'login', '--force', '--tenant', TENANT, '--agent', 'a'])
  assert.equal(after.mode, 'auth-login')
  assert.equal(after.force, true)
  assert.equal(after.agentName, 'a')
  assert.equal(parseBridgeArgs(['--force', 'login']).mode, 'auth-login')
  assert.equal(parseBridgeArgs(['--agent', 'a', 'auth', 'status']).mode, 'auth-status')
  assert.equal(parseBridgeArgs(['auth', 'logout', '--tenant', TENANT]).mode, 'auth-logout')
  assert.equal(parseBridgeArgs(['--check']).mode, 'check')
  assert.equal(parseBridgeArgs(['--profile', 'acp']).mode, 'serve')
})

test('unknown auth subcommands and arguments are rejected', () => {
  assert.throws(() => parseBridgeArgs(['auth', 'bogus']), /Unknown auth subcommand/)
  assert.throws(() => parseBridgeArgs(['auth']), /Unknown auth subcommand/)
  assert.throws(() => parseBridgeArgs(['foo']), /Unknown argument/)
  for (const args of [['auth', 'bogus'], ['foo']]) {
    const res = spawnSync(process.execPath, [BRIDGE_BIN, ...args], { encoding: 'utf8' })
    assert.notEqual(res.status, 0)
    assert.match(res.stderr, /Unknown/)
  }
})

test('auth login skips az login when already authenticated and prints no token', async () => {
  const h = harness([SIGNED_IN], { tenantId: TENANT })
  assert.equal(await runAuthCommand('auth-login', h.deps), 0)
  assert.equal(h.calls.length, 0)
  const text = h.out.join('')
  assert.match(text, /ready/)
  assert.match(text, new RegExp(TENANT))
  assert.match(text, /--force/)
  assert.doesNotMatch(text, /eyJ/)
})

test('auth login runs az login with tenant when unauthenticated, then re-verifies', async () => {
  const h = harness([SIGNED_OUT, SIGNED_IN], { tenantId: TENANT })
  assert.equal(await runAuthCommand('auth-login', h.deps), 0)
  assert.deepEqual(h.calls, [['login', '--tenant', TENANT]])
  assert.match(h.out.join(''), /ready/)

  const noTenant = harness([SIGNED_OUT, SIGNED_IN])
  assert.equal(await runAuthCommand('auth-login', noTenant.deps), 0)
  assert.deepEqual(noTenant.calls, [['login']])
})

test('auth login reports failures with redacted, non-zero exits', async () => {
  const stillOut = harness([SIGNED_OUT, SIGNED_OUT])
  assert.notEqual(await runAuthCommand('auth-login', stillOut.deps), 0)
  assert.doesNotMatch(stillOut.err.join(''), /eyJ/)
  const failed = harness([SIGNED_OUT], { loginCode: 2 })
  assert.equal(await runAuthCommand('auth-login', failed.deps), 2)
})

test('auth login --force runs az login even when already authenticated', async () => {
  const h = harness([SIGNED_IN, SIGNED_IN], { tenantId: TENANT, force: true })
  assert.equal(await runAuthCommand('auth-login', h.deps), 0)
  assert.deepEqual(h.calls, [['login', '--tenant', TENANT]])
})

test('auth status reflects authenticated vs unauthenticated', async () => {
  const ok = harness([SIGNED_IN])
  assert.equal(await runAuthCommand('auth-status', ok.deps), 0)
  assert.match(ok.out.join(''), /ready/)
  const bad = harness([SIGNED_OUT])
  assert.equal(await runAuthCommand('auth-status', bad.deps), 1)
  assert.match(bad.err.join(''), /Not authenticated/)
  assert.doesNotMatch(bad.err.join(''), /eyJ/)
  assert.equal(bad.calls.length, 0)
})

test('auth logout only gives guidance and never signs out', async () => {
  const h = harness([SIGNED_IN])
  assert.equal(await runAuthCommand('auth-logout', h.deps), 0)
  assert.equal(h.calls.length, 0)
  assert.match(h.out.join(''), /az logout/)
})
