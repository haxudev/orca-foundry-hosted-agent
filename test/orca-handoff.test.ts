import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'
import { FoundryAcpStdioBridge, parseBridgeArgs } from '../src/bridge/cli.ts'
import type { TokenProvider } from '../src/core/auth.ts'
import {
  normalizeConfig,
  parseHandoffAllow,
  parseOrcaHandoffMode,
  resolveOrcaHandoffConfig
} from '../src/core/config.ts'
import {
  BOT_LIST_TIMEOUT_MS,
  HANDOFF_SEND_TIMEOUT_MS,
  MAX_HANDOFF_BODY_BYTES,
  type OrcaExec,
  type OrcaExecResult,
  buildHandoffPromptContext,
  defaultOrcaExec,
  executeHandoffs,
  formatHandoffReceipt,
  listLocalBots,
  parseHandoffBlocks,
  resolveOrcaCommand
} from '../src/core/handoff.ts'
import type { JsonRpcMessage } from '../src/core/ws-acp.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = fs.existsSync(path.resolve(__dirname, '..', 'orca-plugin.json'))
  ? path.resolve(__dirname, '..')
  : path.resolve(__dirname, '..', '..')
const BRIDGE_BIN = path.join(ROOT_DIR, 'dist', 'acp-bridge.mjs')

const AUTH: TokenProvider = {
  async getToken() {
    return { token: 'handoff-test-token', expiresOnMs: Date.now() + 3600_000, source: 'env' }
  },
  async inspect() {
    return { authenticated: true, source: 'env', expiresInSec: 3600 }
  },
  clearCache() {}
}

const ROSTER = {
  id: 'req-1',
  ok: true,
  result: {
    bots: [
      {
        id: 'bot-1',
        name: 'Engineering Bot',
        agent: 'claude',
        paused: false,
        linked: [],
        specialty: 'Builds and ships\nfeatures for the Contoso app.',
        chats: [{ id: 'chat-1', title: 'private chat title' }]
      },
      { id: 'bot-2', name: 'QA Bot', agent: 'codex', paused: false, linked: [], specialty: 'Q'.repeat(400) },
      { id: 'bot-3', name: 'Self Bot', agent: 'claude', paused: false, linked: [], specialty: 'Runs this chat.', self: true },
      { id: 'bot-4', name: 'Paused Bot', agent: 'claude', paused: true, linked: [], specialty: 'On holiday.' },
      {
        id: 'bot-5',
        name: 'Remote Bot',
        agent: 'claude',
        paused: false,
        linked: [],
        specialty: 'Lives on a paired server.',
        server: { name: 'build-box', on: 'build-box' }
      }
    ],
    unreachable: []
  }
}

interface ExecCall {
  file: string
  args: string[]
  timeoutMs: number
  body?: string
  bodyPath?: string
}

function fakeOrca(
  options: {
    botList?: (call: ExecCall) => OrcaExecResult | Promise<OrcaExecResult>
    send?: (call: ExecCall) => OrcaExecResult | Promise<OrcaExecResult>
    events?: string[]
  } = {}
): { exec: OrcaExec; calls: ExecCall[] } {
  const calls: ExecCall[] = []
  const exec: OrcaExec = async (file, args, { timeoutMs }) => {
    const call: ExecCall = { file, args: [...args], timeoutMs }
    const bodyIdx = args.indexOf('--body-file')
    if (bodyIdx >= 0) {
      call.bodyPath = args[bodyIdx + 1]
      call.body = fs.readFileSync(call.bodyPath ?? '', 'utf8')
    }
    calls.push(call)
    if (args[0] === 'bot') {
      options.events?.push('bot-list')
      return options.botList?.(call) ?? { exitCode: 0, stdout: JSON.stringify(ROSTER), stderr: '' }
    }
    options.events?.push(`${args[0]} ${args[1]}`)
    return (
      options.send?.(call) ?? {
        exitCode: 0,
        stdout: JSON.stringify({ id: 'req-2', ok: true, result: { messageId: `msg_${calls.length}` } }),
        stderr: ''
      }
    )
  }
  return { exec, calls }
}

function block(payload: unknown): string {
  return ['```orca-handoff', typeof payload === 'string' ? payload : JSON.stringify(payload), '```'].join('\n')
}

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'foundry-handoff-test-'))
}

const ORCA = 'orca-test-cli'

// ---------------------------------------------------------------------------------------------
// Configuration and CLI flags

test('handoff config: off by default, strict mode values, trimmed allowlist with "*" wildcard', () => {
  assert.equal(parseOrcaHandoffMode(undefined), 'off')
  assert.equal(parseOrcaHandoffMode(''), 'off')
  assert.equal(parseOrcaHandoffMode(' AllowList '), 'allowlist')
  assert.throws(() => parseOrcaHandoffMode('on'), /expected off\|allowlist/)

  assert.equal(parseHandoffAllow(undefined), undefined)
  assert.equal(parseHandoffAllow(''), undefined)
  assert.equal(parseHandoffAllow(' * '), undefined)
  assert.deepEqual(parseHandoffAllow(' Engineering Bot , QA Bot,, QA Bot'), ['Engineering Bot', 'QA Bot'])
  assert.throws(() => parseHandoffAllow('*,QA Bot'), /cannot mix/)
  assert.throws(() => parseHandoffAllow('bad`name'), /Invalid bot name/)
  assert.throws(() => parseHandoffAllow('line\nbreak'), /Invalid bot name/)

  assert.deepEqual(resolveOrcaHandoffConfig({}), { mode: 'off' })
  assert.deepEqual(resolveOrcaHandoffConfig({ FOUNDRY_ORCA_HANDOFF: 'allowlist', FOUNDRY_HANDOFF_ALLOW: 'QA Bot' }), {
    mode: 'allowlist',
    allow: ['QA Bot']
  })
  assert.deepEqual(
    resolveOrcaHandoffConfig({ FOUNDRY_ORCA_HANDOFF: 'allowlist', FOUNDRY_HANDOFF_ALLOW: 'QA Bot' }, { mode: 'off', allow: '*' }),
    { mode: 'off' }
  )
  assert.throws(() => resolveOrcaHandoffConfig({ FOUNDRY_ORCA_HANDOFF: 'yes' }), /Invalid Orca handoff mode/)

  const args = parseBridgeArgs(['--orca-handoff', 'allowlist', '--handoff-allow', 'QA Bot,Engineering Bot'])
  assert.equal(args.orcaHandoff, 'allowlist')
  assert.equal(args.handoffAllow, 'QA Bot,Engineering Bot')
  assert.equal(parseBridgeArgs([]).orcaHandoff, undefined)
  assert.throws(() => parseBridgeArgs(['--orca-handoff', 'on']), /Invalid --orca-handoff/)
  assert.throws(() => parseBridgeArgs(['--orca-handoff']), /requires a value/)
  assert.throws(() => parseBridgeArgs(['--handoff-allow', '*,QA Bot']), /cannot mix/)
})

test('resolveOrcaCommand prefers ORCA_CLI_COMMAND and swaps Windows batch shims for the native launcher', () => {
  assert.equal(resolveOrcaCommand({ env: {}, platform: 'win32' }), 'orca.exe')
  assert.equal(resolveOrcaCommand({ env: {}, platform: 'darwin' }), 'orca')
  assert.equal(
    resolveOrcaCommand({ env: { PATH: '/usr/bin:/opt/orca/bin' }, platform: 'linux', isFile: (p) => p === '/opt/orca/bin/orca-ide' }),
    '/opt/orca/bin/orca-ide'
  )
  assert.equal(resolveOrcaCommand({ env: { PATH: '/usr/bin' }, platform: 'linux', isFile: () => false }), 'orca')
  assert.equal(
    resolveOrcaCommand({ env: { ORCA_CLI_COMMAND: ' "C:\\Tools\\Orca App\\orca.exe" ' }, platform: 'win32' }),
    'C:\\Tools\\Orca App\\orca.exe'
  )
  assert.equal(resolveOrcaCommand({ env: { ORCA_CLI_COMMAND: '/opt/orca/bin/orca-ide' }, platform: 'linux' }), '/opt/orca/bin/orca-ide')
  assert.equal(
    resolveOrcaCommand({
      env: { ORCA_CLI_COMMAND: 'C:\\Tools\\Orca\\orca.cmd' },
      platform: 'win32',
      isFile: (p) => p === 'C:\\Tools\\Orca\\orca.exe'
    }),
    'C:\\Tools\\Orca\\orca.exe'
  )
  assert.equal(resolveOrcaCommand({ env: { ORCA_CLI_COMMAND: 'orca.cmd' }, platform: 'win32' }), 'orca.exe')
  assert.throws(
    () => resolveOrcaCommand({ env: { ORCA_CLI_COMMAND: 'C:\\Tools\\orca.bat' }, platform: 'win32', isFile: () => false }),
    /batch script/
  )
  assert.throws(() => resolveOrcaCommand({ env: { ORCA_CLI_COMMAND: 'orca\nrm -rf' }, platform: 'linux' }), /control characters/)
})

test('defaultOrcaExec passes argv verbatim without a shell and bounds runtime', async () => {
  const tricky = 'a "quoted" & b | c ; d %PATH% $HOME `whoami` $(id) > out.txt'
  const echo = await defaultOrcaExec(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', tricky], {
    timeoutMs: 10_000
  })
  assert.deepEqual(echo, { exitCode: 0, stdout: tricky, stderr: '' })

  const failed = await defaultOrcaExec(process.execPath, ['-e', 'process.stderr.write("nope");process.exit(3)'], {
    timeoutMs: 10_000
  })
  assert.equal(failed.exitCode, 3)
  assert.equal(failed.stderr, 'nope')

  await assert.rejects(defaultOrcaExec(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { timeoutMs: 300 }), /timed out/)
  await assert.rejects(
    defaultOrcaExec(path.join(os.tmpdir(), `missing-orca-cli-${process.pid}`), ['bot', 'list', '--json'], { timeoutMs: 1000 }),
    /could not run the Orca CLI/
  )
})

// ---------------------------------------------------------------------------------------------
// Roster discovery and prompt context

test('listLocalBots excludes self, paused and paired-server bots and exposes only name + one-line specialty', async () => {
  const { exec, calls } = fakeOrca()
  const bots = await listLocalBots({ exec, command: ORCA })
  assert.deepEqual(calls.map((c) => [c.file, c.args, c.timeoutMs]), [[ORCA, ['bot', 'list', '--json'], BOT_LIST_TIMEOUT_MS]])
  assert.deepEqual(
    bots.map((b) => b.name),
    ['Engineering Bot', 'QA Bot']
  )
  for (const bot of bots) assert.deepEqual(Object.keys(bot).sort(), ['name', 'specialty'])
  assert.equal(bots[0]?.specialty, 'Builds and ships features for the Contoso app.')
  assert.ok((bots[1]?.specialty.length ?? 0) <= 160)
  assert.ok(bots[1]?.specialty.endsWith('…'))

  const allowed = await listLocalBots({ exec, command: ORCA, allow: ['QA Bot', 'Self Bot', 'Paused Bot', 'Remote Bot'] })
  assert.deepEqual(
    allowed.map((b) => b.name),
    ['QA Bot']
  )
})

test('listLocalBots degrades to an empty roster when the Orca CLI is missing, fails or returns junk', async () => {
  const cases: Array<OrcaExec> = [
    async () => {
      throw new Error('could not run the Orca CLI (ENOENT)')
    },
    async () => ({ exitCode: 1, stdout: '', stderr: 'auth failed: Bearer abcdef.ghijkl.mnopqr' }),
    async () => ({ exitCode: 0, stdout: 'not json', stderr: '' }),
    async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: false, error: { message: 'runtime_unavailable' } }), stderr: '' }),
    async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' })
  ]
  for (const exec of cases) {
    const logs: string[] = []
    assert.deepEqual(await listLocalBots({ exec, command: ORCA, log: (m) => logs.push(m) }), [])
    assert.equal(logs.length, 1)
    assert.match(logs[0] ?? '', /could not list local Orca bots/)
    assert.doesNotMatch(logs[0] ?? '', /abcdef\.ghijkl/)
  }
})

test('buildHandoffPromptContext is delimited and states the bots, the block contract and the explicit-request rule', async () => {
  const context = buildHandoffPromptContext([
    { name: 'Engineering Bot', specialty: 'Builds features.' },
    { name: 'QA Bot', specialty: '' }
  ])
  assert.ok(context.startsWith('<orca-handoff-context>'))
  assert.ok(context.endsWith('</orca-handoff-context>'))
  assert.match(context, /- "Engineering Bot": Builds features\./)
  assert.match(context, /- "QA Bot"\n/)
  assert.match(context, /```orca-handoff\n\{"to": "<exact bot name from the list>"/)
  assert.match(context, /Only when the user explicitly asks you to hand off, delegate to, or message/)
  assert.match(context, /"bodyFile"/)
  assert.match(context, /"action": "reply"/)
  assert.match(context, /automatically/)
  // An agent echoing the template must never reach a real bot: the placeholder name is refused.
  const { exec, calls } = fakeOrca()
  const echoed = await executeHandoffs({ blocks: parseHandoffBlocks(context), sentKeys: new Set(), exec, command: ORCA })
  assert.equal(echoed.length, 1)
  assert.equal(echoed[0]?.status, 'refused')
  assert.match(echoed[0]?.reason ?? '', /no local Orca bot named/)
  assert.equal(calls.filter((c) => c.args[0] === 'orchestration').length, 0)
})

// ---------------------------------------------------------------------------------------------
// Parsing and schema validation

test('parseHandoffBlocks extracts orca-handoff fences with defaults and ignores other or nested fences', () => {
  const text = [
    'Sure, handing this to the engineering bot.',
    '```json',
    '{"to": "QA Bot", "subject": "not a handoff", "body": "x"}',
    '```',
    block({ to: 'Engineering Bot', subject: 'Implement\nthe login page', body: 'Spec:\n- step 1' }),
    '~~~ORCA-HANDOFF   ',
    JSON.stringify({ action: 'reply', id: 'msg_01H:abc-1.2', body: 'Done.' }),
    '~~~',
    '````markdown',
    block({ to: 'QA Bot', subject: 'quoted example', body: 'x' }),
    '````',
    block({ to: 'bot:QA Bot', type: 'question', chat: 'new', subject: 'Release ok?', bodyFile: './notes\\handoff-spec.txt' })
  ].join('\r\n')

  const blocks = parseHandoffBlocks(text)
  assert.deepEqual(blocks, [
    {
      index: 1,
      request: { action: 'send', to: 'Engineering Bot', type: 'handoff', subject: 'Implement the login page', body: 'Spec:\n- step 1' }
    },
    { index: 2, request: { action: 'reply', id: 'msg_01H:abc-1.2', body: 'Done.' } },
    {
      index: 3,
      request: {
        action: 'send',
        to: 'bot:QA Bot',
        type: 'question',
        subject: 'Release ok?',
        chat: 'new',
        bodyFile: 'notes/handoff-spec.txt'
      }
    }
  ])
  assert.deepEqual(parseHandoffBlocks('no blocks here'), [])
  assert.match(parseHandoffBlocks('```orca-handoff\n{"to":"QA Bot"').at(0)?.error ?? '', /not closed/)
})

test('parseHandoffBlocks rejects malformed JSON and every schema violation with a reason', () => {
  const ok = { to: 'QA Bot', subject: 'Check build', body: 'Please verify.' }
  const cases: Array<[string, unknown, RegExp]> = [
    ['malformed JSON', '{"to": "QA Bot",', /not valid JSON/],
    ['array', '[1, 2]', /one JSON object/],
    ['unknown action', { ...ok, action: 'delete' }, /"action" must be "send" or "reply"/],
    ['status type', { ...ok, type: 'status' }, /"type" must be "handoff" or "question"/],
    ['dispatch type', { ...ok, type: 'dispatch' }, /"type"/],
    ['chat id', { ...ok, chat: 'chat-123' }, /"chat" may only be "new"/],
    ['null chat', { ...ok, chat: null }, /"chat"/],
    ['missing to', { subject: 's', body: 'b' }, /"to"/],
    ['to with newline', { ...ok, to: 'QA\nBot' }, /control characters/],
    ['missing subject', { to: 'QA Bot', body: 'b' }, /"subject"/],
    ['blank subject', { ...ok, subject: ' \n\t ' }, /"subject"/],
    ['long subject', { ...ok, subject: 's'.repeat(201) }, /exceeds 200/],
    ['flag-like subject', { ...ok, subject: '--interrupt' }, /must not start with "-"/],
    ['no body', { to: 'QA Bot', subject: 's' }, /"body" or "bodyFile" is required/],
    ['both bodies', { ...ok, bodyFile: 'a.txt' }, /not both/],
    ['empty body', { ...ok, body: '' }, /non-empty/],
    ['non-string body', { ...ok, body: 42 }, /non-empty string/],
    ['NUL body', { ...ok, body: 'a\u0000b' }, /NUL/],
    ['oversized body', { ...ok, body: 'x'.repeat(MAX_HANDOFF_BODY_BYTES + 1) }, /exceeds 262144 bytes/],
    ['unknown field', { ...ok, priority: 'urgent' }, /unsupported field/],
    ['send field on reply', { action: 'reply', id: 'msg-1', body: 'b', to: 'QA Bot' }, /unsupported field/],
    ['bad reply id', { action: 'reply', id: 'msg 1; rm', body: 'b' }, /"id"/],
    ['flag reply id', { action: 'reply', id: '--json', body: 'b' }, /"id"/],
    ['long reply id', { action: 'reply', id: 'a'.repeat(129), body: 'b' }, /"id"/],
    ['missing reply id', { action: 'reply', body: 'b' }, /"id"/],
    ['traversal', { to: 'QA Bot', subject: 's', bodyFile: '../secret.txt' }, /".."/],
    ['nested traversal', { to: 'QA Bot', subject: 's', bodyFile: 'docs/../../secret.txt' }, /".."/],
    ['posix absolute', { to: 'QA Bot', subject: 's', bodyFile: '/etc/passwd' }, /relative path/],
    ['drive absolute', { to: 'QA Bot', subject: 's', bodyFile: 'C:\\Windows\\win.ini' }, /relative path/],
    ['drive relative', { to: 'QA Bot', subject: 's', bodyFile: 'C:secret.txt' }, /relative path/],
    ['UNC', { to: 'QA Bot', subject: 's', bodyFile: '\\\\server\\share\\spec.txt' }, /relative path/],
    ['home', { to: 'QA Bot', subject: 's', bodyFile: '~/.ssh/id_rsa' }, /relative path/],
    ['file URL', { to: 'QA Bot', subject: 's', bodyFile: 'file:///etc/hosts' }, /":"/],
    ['ADS', { to: 'QA Bot', subject: 's', bodyFile: 'spec.txt:hidden' }, /":"/],
    ['NUL path', { to: 'QA Bot', subject: 's', bodyFile: 'spec\u0000.txt' }, /control characters/]
  ]
  for (const [label, payload, expected] of cases) {
    const parsed = parseHandoffBlocks(block(payload))
    assert.equal(parsed.length, 1, label)
    assert.equal(parsed[0]?.request, undefined, label)
    assert.match(parsed[0]?.error ?? '', expected, label)
  }
})

// ---------------------------------------------------------------------------------------------
// Execution

test('executeHandoffs sends inline bodies through a private temp file with a fixed argv and reports a receipt', async () => {
  const { exec, calls } = fakeOrca()
  const sentKeys = new Set<string>()
  const outcomes = await executeHandoffs({
    blocks: parseHandoffBlocks(
      [
        block({ to: 'Engineering Bot', subject: 'Implement login', body: 'Build the login page.\nUse the design system.' }),
        block({ to: 'bot:QA Bot', type: 'question', chat: 'new', subject: 'Is the build green?', body: 'Reply with status.' }),
        block({ action: 'reply', id: 'msg-42', body: 'Approved.' })
      ].join('\n')
    ),
    sentKeys,
    exec,
    command: ORCA
  })

  assert.deepEqual(
    calls.map((c) => c.args[0] === 'bot' ? c.args : c.args.map((a) => (a === c.bodyPath ? '<body>' : a))),
    [
      ['bot', 'list', '--json'],
      ['orchestration', 'send', '--to', 'bot:Engineering Bot', '--type', 'handoff', '--subject', 'Implement login', '--body-file', '<body>', '--json'],
      ['orchestration', 'send', '--to', 'bot:QA Bot', '--type', 'question', '--subject', 'Is the build green?', '--body-file', '<body>', '--chat', 'new', '--json'],
      ['orchestration', 'reply', '--id', 'msg-42', '--body-file', '<body>', '--json']
    ]
  )
  assert.ok(calls.every((c) => c.file === ORCA))
  assert.deepEqual(
    calls.slice(1).map((c) => c.timeoutMs),
    [HANDOFF_SEND_TIMEOUT_MS, HANDOFF_SEND_TIMEOUT_MS, HANDOFF_SEND_TIMEOUT_MS]
  )
  assert.deepEqual(
    calls.slice(1).map((c) => c.body),
    ['Build the login page.\nUse the design system.', 'Reply with status.', 'Approved.']
  )
  for (const c of calls.slice(1)) {
    assert.ok(path.isAbsolute(c.bodyPath ?? ''))
    assert.ok((c.bodyPath ?? '').startsWith(os.tmpdir()))
    assert.equal(fs.existsSync(c.bodyPath ?? ''), false, 'temp body file must be removed')
  }
  assert.deepEqual(
    outcomes.map((o) => [o.status, o.action, o.target, o.messageId]),
    [
      ['delivered', 'send', 'Engineering Bot', 'msg_2'],
      ['delivered', 'send', 'QA Bot', 'msg_3'],
      ['delivered', 'reply', 'msg-42', 'msg_4']
    ]
  )
  assert.equal(sentKeys.size, 3)

  const receipt = formatHandoffReceipt(outcomes)
  assert.match(receipt, /\*\*Orca handoff\*\* \(local bridge receipt\)/)
  assert.match(receipt, /✅ Delivered handoff to bot `Engineering Bot` \(Home Chat\), subject `Implement login`, message `msg_2`/)
  assert.match(receipt, /✅ Delivered question to bot `QA Bot` \(new chat\), subject `Is the build green\?`/)
  assert.match(receipt, /✅ Delivered reply to message `msg-42`/)
  assert.doesNotMatch(receipt, /Build the login page/)
})

test('executeHandoffs refuses unknown, self, paused, paired-server and non-allowlisted bots without sending', async () => {
  const { exec, calls } = fakeOrca()
  const outcomes = await executeHandoffs({
    blocks: parseHandoffBlocks(
      ['Nobody Bot', 'Self Bot', 'Paused Bot', 'Remote Bot'].map((to) => block({ to, subject: 'Hi', body: 'b' })).join('\n')
    ),
    sentKeys: new Set(),
    exec,
    command: ORCA,
    maxPerTurn: 10
  })
  const disallowed = await executeHandoffs({
    blocks: parseHandoffBlocks(block({ to: 'Engineering Bot', subject: 'Hi', body: 'b' })),
    allow: ['QA Bot'],
    sentKeys: new Set(),
    exec,
    command: ORCA
  })
  assert.equal(calls.filter((c) => c.args[0] !== 'bot').length, 0)
  assert.deepEqual(
    [...outcomes, ...disallowed].map((o) => o.status),
    ['refused', 'refused', 'refused', 'refused', 'refused']
  )
  assert.match(outcomes[0]?.reason ?? '', /no local Orca bot named `Nobody Bot`/)
  assert.match(outcomes[1]?.reason ?? '', /is the bot running this chat/)
  assert.match(outcomes[2]?.reason ?? '', /is paused/)
  assert.match(outcomes[3]?.reason ?? '', /paired Orca server/)
  assert.match(disallowed[0]?.reason ?? '', /not on the --handoff-allow list/)
  assert.match(formatHandoffReceipt(disallowed), /⛔ Refused handoff to bot `Engineering Bot`/)
})

test('executeHandoffs reads bodyFile only from synced regular files strictly inside the real session cwd', async (t) => {
  const cwd = tmpDir()
  const outside = tmpDir()
  t.after(() => {
    fs.rmSync(cwd, { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
  })
  fs.mkdirSync(path.join(cwd, 'notes'))
  fs.writeFileSync(path.join(cwd, 'notes', 'handoff-spec.txt'), 'Spec from the remote workspace.\n')
  fs.writeFileSync(path.join(cwd, 'local-only.txt'), 'local secret')
  fs.writeFileSync(path.join(cwd, 'big.txt'), Buffer.alloc(MAX_HANDOFF_BODY_BYTES + 1, 0x61))
  fs.writeFileSync(path.join(cwd, 'empty.txt'), '')
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside secret')
  let linked = false
  try {
    fs.symlinkSync(outside, path.join(cwd, 'link'), 'junction')
    linked = true
  } catch {
    // symlinks/junctions not permitted on this machine
  }
  const real = (rel: string): string => fs.realpathSync(path.join(cwd, rel))
  const synced = new Set([real('notes/handoff-spec.txt'), real('big.txt'), real('empty.txt')])

  const { exec, calls } = fakeOrca()
  // null means "no synced-file restriction" (library use without artifact sync).
  const run = (bodyFile: string, syncedFiles: ReadonlySet<string> | null = synced) =>
    executeHandoffs({
      blocks: parseHandoffBlocks(block({ to: 'QA Bot', subject: `Spec ${bodyFile}`, bodyFile })),
      cwd,
      sentKeys: new Set(),
      syncedFiles: syncedFiles ?? undefined,
      exec,
      command: ORCA
    }).then((o) => o[0])

  const ok = await run('notes\\handoff-spec.txt')
  assert.equal(ok?.status, 'delivered')
  assert.equal(calls.at(-1)?.body, 'Spec from the remote workspace.\n')
  assert.notEqual(calls.at(-1)?.bodyPath, real('notes/handoff-spec.txt'), 'bodyFile bytes are passed via a private copy')

  assert.match((await run('local-only.txt'))?.reason ?? '', /not synced from the remote workspace/)
  assert.equal((await run('local-only.txt', null))?.status, 'delivered')
  assert.match((await run('missing.txt'))?.reason ?? '', /not found/)
  assert.match((await run('notes'))?.reason ?? '', /not a regular file/)
  assert.match((await run('big.txt'))?.reason ?? '', /exceeds 262144 bytes/)
  assert.match((await run('empty.txt'))?.reason ?? '', /is empty/)
  if (linked) {
    assert.match((await run('link/secret.txt', null))?.reason ?? '', /resolves outside the session working directory/)
  }
  const noCwd = await executeHandoffs({
    blocks: parseHandoffBlocks(block({ to: 'QA Bot', subject: 's', bodyFile: 'a.txt' })),
    sentKeys: new Set(),
    exec,
    command: ORCA
  })
  assert.match(noCwd[0]?.reason ?? '', /needs a local session working directory/)
  assert.equal(calls.filter((c) => c.body === 'outside secret').length, 0)
})

test('executeHandoffs caps a turn at 3 blocks and deduplicates per session, retrying only failed sends', async () => {
  let failNext = false
  const { exec, calls } = fakeOrca({
    send: () =>
      failNext
        ? ((failNext = false), { exitCode: 1, stdout: '', stderr: 'denied for Bearer eyJhbGciOi.eyJzdWIi.c2lnbmF0dXJl' })
        : { exitCode: 0, stdout: JSON.stringify({ ok: true, result: { message: { id: 'msg-x' } } }), stderr: '' }
  })
  const sends = (): number => calls.filter((c) => c.args[0] === 'orchestration').length
  const five = [1, 2, 3, 4, 5].map((n) => block({ to: 'QA Bot', subject: `Task ${n}`, body: `Body ${n}` })).join('\n')
  const capped = await executeHandoffs({ blocks: parseHandoffBlocks(five), sentKeys: new Set(), exec, command: ORCA })
  assert.equal(sends(), 3)
  assert.deepEqual(
    capped.map((o) => o.status),
    ['delivered', 'delivered', 'delivered', 'skipped', 'skipped']
  )
  assert.match(capped[3]?.reason ?? '', /limit of 3 handoffs per turn/)
  assert.equal(capped[0]?.messageId, 'msg-x')

  const sentKeys = new Set<string>()
  const same = block({ to: 'QA Bot', subject: 'Same', body: 'Same body' })
  const first = await executeHandoffs({ blocks: parseHandoffBlocks(`${same}\n${same}`), sentKeys, exec, command: ORCA })
  assert.deepEqual(
    first.map((o) => o.status),
    ['delivered', 'skipped']
  )
  assert.match(first[1]?.reason ?? '', /duplicate/)
  const again = await executeHandoffs({ blocks: parseHandoffBlocks(same), sentKeys, exec, command: ORCA })
  assert.equal(again[0]?.status, 'skipped')
  const changed = await executeHandoffs({
    blocks: parseHandoffBlocks(block({ to: 'QA Bot', subject: 'Same', body: 'Different body' })),
    sentKeys,
    exec,
    command: ORCA
  })
  assert.equal(changed[0]?.status, 'delivered')
  assert.equal(sends(), 5)

  failNext = true
  const retry = block({ to: 'Engineering Bot', subject: 'Flaky', body: 'b' })
  const failed = await executeHandoffs({ blocks: parseHandoffBlocks(retry), sentKeys, exec, command: ORCA })
  assert.equal(failed[0]?.status, 'failed')
  assert.match(failed[0]?.reason ?? '', /denied/)
  assert.doesNotMatch(failed[0]?.reason ?? '', /eyJzdWIi/)
  assert.match(formatHandoffReceipt(failed), /❌ Failed handoff to bot `Engineering Bot`/)
  const retried = await executeHandoffs({ blocks: parseHandoffBlocks(retry), sentKeys, exec, command: ORCA })
  assert.equal(retried[0]?.status, 'delivered')
})

test('executeHandoffs fails closed when the roster cannot be verified and reports CLI errors', async () => {
  const noRoster = fakeOrca({ botList: () => ({ exitCode: 2, stdout: '', stderr: 'Orca is not running' }) })
  const outcomes = await executeHandoffs({
    blocks: parseHandoffBlocks(block({ to: 'QA Bot', subject: 's', body: 'b' })),
    sentKeys: new Set(),
    exec: noRoster.exec,
    command: ORCA
  })
  assert.equal(outcomes[0]?.status, 'failed')
  assert.match(outcomes[0]?.reason ?? '', /could not verify the target/)
  assert.equal(noRoster.calls.filter((c) => c.args[0] === 'orchestration').length, 0)

  const rejected = fakeOrca({
    send: () => ({ exitCode: 0, stdout: JSON.stringify({ ok: false, error: { message: 'chat new needs a handoff' } }), stderr: '' })
  })
  const notOk = await executeHandoffs({
    blocks: parseHandoffBlocks(block({ to: 'QA Bot', subject: 's', body: 'b' })),
    sentKeys: new Set(),
    exec: rejected.exec,
    command: ORCA
  })
  assert.equal(notOk[0]?.status, 'failed')
  assert.match(notOk[0]?.reason ?? '', /chat new needs a handoff/)

  const timeout = fakeOrca({
    send: () => {
      throw new Error('the Orca CLI timed out after 20s')
    }
  })
  const timedOut = await executeHandoffs({
    blocks: parseHandoffBlocks(block({ action: 'reply', id: 'msg-9', body: 'b' })),
    sentKeys: new Set(),
    exec: timeout.exec,
    command: ORCA
  })
  assert.equal(timedOut[0]?.status, 'failed')
  assert.match(timedOut[0]?.reason ?? '', /timed out/)
  assert.equal(timeout.calls.filter((c) => c.args[0] === 'bot').length, 0, 'replies need no roster lookup')

  const invalid = await executeHandoffs({
    blocks: parseHandoffBlocks('```orca-handoff\n{nope}\n```'),
    sentKeys: new Set(),
    exec: timeout.exec,
    command: ORCA
  })
  assert.match(formatHandoffReceipt(invalid), /⛔ Refused block 1: block is not valid JSON/)
})

// ---------------------------------------------------------------------------------------------
// Bridge integration

interface MockFoundry {
  port: number
  events: string[]
  prompts: unknown[][]
  httpInputs: string[]
  initCaps: Record<string, unknown>[]
  serverRequestReplies: Array<{ id?: unknown; error?: { code?: number } }>
  close: () => Promise<void>
}

/** Loopback Foundry: invocations_ws ACP agent + session files API + HTTP invocations/responses. */
async function startMockFoundry(options: {
  replies: string[][]
  files?: Record<string, string>
  probeLocalCapabilities?: boolean
}): Promise<MockFoundry> {
  const state: Omit<MockFoundry, 'port' | 'close'> = {
    events: [],
    prompts: [],
    httpInputs: [],
    initCaps: [],
    serverRequestReplies: []
  }
  let turn = 0
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname.endsWith('/protocols/invocations') || url.pathname.endsWith('/protocols/responses')) {
      let raw = ''
      req.on('data', (c: Buffer) => (raw += c.toString('utf8')))
      req.on('end', () => {
        state.httpInputs.push((JSON.parse(raw) as { input: string }).input)
        const chunks = options.replies[Math.min(turn++, options.replies.length - 1)] ?? []
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ output_text: chunks.join('') }))
      })
      return
    }
    const remote = url.searchParams.get('path') ?? ''
    if (url.pathname.endsWith('/files/content')) {
      state.events.push(`GET ${remote}`)
      const content = options.files?.[remote]
      res.writeHead(content === undefined ? 404 : 200, { 'content-type': 'application/octet-stream' })
      res.end(content ?? '')
      return
    }
    if (url.pathname.endsWith('/files')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ path: remote, entries: [], has_more: false }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  const wss = new WebSocketServer({ server })
  wss.on('connection', (socket) => {
    let pendingPrompt: { id: unknown; sessionId: string } | null = null
    const finishPrompt = (): void => {
      if (!pendingPrompt) return
      const { id, sessionId } = pendingPrompt
      pendingPrompt = null
      for (const text of options.replies[Math.min(turn++, options.replies.length - 1)] ?? []) {
        socket.send(
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } }
          })
        )
      }
      socket.send(JSON.stringify({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } }))
    }
    socket.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as {
        id?: unknown
        method?: string
        params?: Record<string, unknown>
        error?: { code?: number }
      }
      if (!msg.method) {
        state.serverRequestReplies.push({ id: msg.id, error: msg.error })
        if (state.serverRequestReplies.length >= 2) finishPrompt()
        return
      }
      if (msg.method === 'initialize') {
        state.initCaps.push((msg.params?.clientCapabilities ?? {}) as Record<string, unknown>)
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }))
      } else if (msg.method === 'session/new') {
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-1' } }))
      } else if (msg.method === 'session/prompt') {
        state.prompts.push((msg.params?.prompt as unknown[]) ?? [])
        pendingPrompt = { id: msg.id, sessionId: String(msg.params?.sessionId) }
        if (options.probeLocalCapabilities && state.serverRequestReplies.length === 0) {
          socket.send(
            JSON.stringify({ jsonrpc: '2.0', id: 'srv-1', method: 'fs/read_text_file', params: { sessionId: 'acp-1', path: '/etc/hosts' } })
          )
          socket.send(
            JSON.stringify({ jsonrpc: '2.0', id: 'srv-2', method: 'terminal/create', params: { sessionId: 'acp-1', command: 'whoami' } })
          )
        } else {
          finishPrompt()
        }
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    ...state,
    port: (server.address() as AddressInfo).port,
    close: async () => {
      for (const client of wss.clients) client.terminate()
      server.closeAllConnections()
      await new Promise<void>((resolve) => wss.close(() => server.close(() => resolve())))
    }
  }
}

function promptText(prompt: unknown[]): string[] {
  return prompt.map((b) => (b as { text?: string }).text ?? '')
}

function chunkTexts(out: JsonRpcMessage[]): string[] {
  return out.flatMap((m) => {
    const update = (m as { params?: { update?: { sessionUpdate?: string; content?: { text?: string } } } }).params?.update
    return update?.sessionUpdate === 'agent_message_chunk' ? [update.content?.text ?? ''] : []
  })
}

const HANDOFF_REPLY = [
  'Handing this to the engineering bot.\n\n```orca-',
  `handoff\n${JSON.stringify({ to: 'Engineering Bot', subject: 'Implement login page', chat: 'new', bodyFile: 'handoff-spec.txt' })}\n`,
  '```\n'
]

test('bridge default (handoff off) injects nothing and ignores orca-handoff blocks completely', async (t) => {
  const cwd = tmpDir()
  const foundry = await startMockFoundry({ replies: [HANDOFF_REPLY], files: { 'handoff-spec.txt': 'spec' } })
  t.after(async () => {
    await foundry.close()
    fs.rmSync(cwd, { recursive: true, force: true })
  })
  const { exec, calls } = fakeOrca()
  const out: JsonRpcMessage[] = []
  for (const orcaHandoff of [undefined, { mode: 'off' as const, exec }]) {
    const bridge = new FoundryAcpStdioBridge({
      config: normalizeConfig({ endpoint: `http://127.0.0.1:${foundry.port}/api/projects/demo`, transportPreference: 'acp-ws' }),
      agentName: 'test-agent',
      auth: AUTH as never,
      foundrySessionId: 'fixed-session',
      emit: (m) => out.push(m),
      log: () => {},
      orcaHandoff
    })
    await bridge.handleInboundMessage({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd, mcpServers: [] } })
    await bridge.handleInboundMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/prompt',
      params: { sessionId: 'acp-1', prompt: [{ type: 'text', text: 'Hand this to Engineering Bot' }] }
    })
    await bridge.close()
  }
  assert.equal(calls.length, 0)
  assert.deepEqual(foundry.prompts.map(promptText), [['Hand this to Engineering Bot'], ['Hand this to Engineering Bot']])
  assert.equal(chunkTexts(out).some((text) => text.includes('Orca handoff')), false)
  assert.equal(foundry.events.length, 0, 'no bodyFile sync without handoff')
  assert.equal(fs.existsSync(path.join(cwd, 'handoff-spec.txt')), false)
})

test('bridge over acp-ws: injects the roster once, syncs bodyFile before the handoff, emits the receipt first, keeps remote-only', async (t) => {
  const cwd = tmpDir()
  const foundry = await startMockFoundry({
    replies: [HANDOFF_REPLY, HANDOFF_REPLY],
    files: { 'handoff-spec.txt': 'Spec synced from the Foundry sandbox.\n' },
    probeLocalCapabilities: true
  })
  t.after(async () => {
    await foundry.close()
    fs.rmSync(cwd, { recursive: true, force: true })
  })
  const { exec, calls } = fakeOrca({
    events: foundry.events,
    send: (call) => {
      foundry.events.push(`local file present: ${fs.existsSync(path.join(cwd, 'handoff-spec.txt'))}`)
      assert.equal(call.body, 'Spec synced from the Foundry sandbox.\n')
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: { messageId: 'msg_77' } }), stderr: '' }
    }
  })
  const out: JsonRpcMessage[] = []
  const logs: string[] = []
  const bridge = new FoundryAcpStdioBridge({
    config: normalizeConfig({ endpoint: `http://127.0.0.1:${foundry.port}/api/projects/demo`, transportPreference: 'acp-ws' }),
    agentName: 'test-agent',
    auth: AUTH as never,
    foundrySessionId: 'fixed-session',
    emit: (m) => out.push(m),
    log: (m) => logs.push(m),
    orcaHandoff: { mode: 'allowlist', allow: ['Engineering Bot', 'Self Bot'], exec, command: ORCA }
  })
  t.after(() => bridge.close())

  await bridge.handleInboundMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true } }
  })
  await bridge.handleInboundMessage({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd, mcpServers: [] } })
  await bridge.handleInboundMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'session/prompt',
    params: { sessionId: 'acp-1', prompt: [{ type: 'text', text: 'Please hand the login spec to Engineering Bot' }] }
  })

  // Context: first prompt only, allowlisted eligible bots only, user's text untouched.
  const [firstPrompt] = foundry.prompts.map(promptText)
  assert.equal(firstPrompt?.length, 2)
  assert.ok(firstPrompt?.[0]?.startsWith('<orca-handoff-context>'))
  assert.match(firstPrompt?.[0] ?? '', /"Engineering Bot": Builds and ships features for the Contoso app\./)
  assert.doesNotMatch(firstPrompt?.[0] ?? '', /QA Bot|Self Bot|Paused Bot|Remote Bot|private chat title/)
  assert.equal(firstPrompt?.[1], 'Please hand the login spec to Engineering Bot')

  // Ordering: artifact sync of the bodyFile happens before the handoff is executed.
  const getIdx = foundry.events.indexOf('GET handoff-spec.txt')
  const sendIdx = foundry.events.indexOf('orchestration send')
  assert.ok(getIdx >= 0 && sendIdx > getIdx, foundry.events.join(' | '))
  assert.equal(foundry.events[sendIdx + 1], 'local file present: true')
  const send = calls.find((c) => c.args[1] === 'send')
  assert.deepEqual(send?.args.slice(0, 8), ['orchestration', 'send', '--to', 'bot:Engineering Bot', '--type', 'handoff', '--subject', 'Implement login page'])
  assert.deepEqual(send?.args.slice(-3), ['--chat', 'new', '--json'])

  // Receipt streams as an agent_message_chunk before the prompt result.
  const receiptIdx = out.findIndex(
    (m) => 'method' in m && m.method === 'session/update' && JSON.stringify(m).includes('local bridge receipt')
  )
  const resultIdx = out.findIndex((m) => 'id' in m && m.id === 3)
  assert.ok(receiptIdx >= 0 && receiptIdx < resultIdx)
  const receipt = chunkTexts([out[receiptIdx] as JsonRpcMessage])[0] ?? ''
  assert.match(receipt, /✅ Delivered handoff to bot `Engineering Bot` \(new chat\), subject `Implement login page`, message `msg_77`/)
  assert.equal((out[resultIdx] as { result?: { stopReason?: string } }).result?.stopReason, 'end_turn')

  // remote-only still holds: capabilities stripped and fs/terminal requests denied, never forwarded.
  assert.equal('fs' in (foundry.initCaps[0] ?? {}), false)
  assert.equal('terminal' in (foundry.initCaps[0] ?? {}), false)
  assert.deepEqual(
    foundry.serverRequestReplies.map((r) => [r.id, r.error?.code]),
    [
      ['srv-1', -32601],
      ['srv-2', -32601]
    ]
  )
  assert.equal(out.some((m) => 'method' in m && /^(fs|terminal)\//.test(m.method)), false)

  // Second turn: no context again; the identical handoff is deduplicated instead of re-sent.
  await bridge.handleInboundMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'session/prompt',
    params: { sessionId: 'acp-1', prompt: [{ type: 'text', text: 'Again please' }] }
  })
  assert.deepEqual(foundry.prompts.map(promptText)[1], ['Again please'])
  assert.equal(calls.filter((c) => c.args[1] === 'send').length, 1)
  assert.match(chunkTexts(out).at(-1) ?? '', /⏭️ Skipped handoff to bot `Engineering Bot`.*duplicate/)
  assert.ok(logs.some((l) => /Orca handoff block 1: delivered send -> Engineering Bot/.test(l)))
})

test('bridge over HTTP invocations injects context once and executes handoffs with a receipt before the result', async (t) => {
  const cwd = tmpDir()
  const reply = [
    `On it.\n${block({ to: 'QA Bot', type: 'question', subject: 'Is release 2.1 ready?', body: 'Check the release checklist.' })}\n`
  ]
  const foundry = await startMockFoundry({ replies: [reply, ['Plain answer.']] })
  t.after(async () => {
    await foundry.close()
    fs.rmSync(cwd, { recursive: true, force: true })
  })
  const { exec, calls } = fakeOrca()
  const out: JsonRpcMessage[] = []
  const bridge = new FoundryAcpStdioBridge({
    config: normalizeConfig({ endpoint: `http://127.0.0.1:${foundry.port}/api/projects/demo`, transportPreference: 'http-invocations' }),
    agentName: 'test-agent',
    auth: AUTH as never,
    emit: (m) => out.push(m),
    log: () => {},
    orcaHandoff: { mode: 'allowlist', exec, command: ORCA }
  })
  t.after(() => bridge.close())
  await bridge.handleInboundMessage({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd, mcpServers: [] } })
  const sessionId = (out.find((m) => 'id' in m && m.id === 1) as { result: { sessionId: string } }).result.sessionId
  await bridge.handleInboundMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'session/prompt',
    params: { sessionId, prompt: [{ type: 'text', text: 'Ask QA Bot whether 2.1 is ready' }] }
  })
  await bridge.handleInboundMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'session/prompt',
    params: { sessionId, prompt: [{ type: 'text', text: 'Thanks' }] }
  })

  assert.match(foundry.httpInputs[0] ?? '', /^<orca-handoff-context>[\s\S]*"Engineering Bot"[\s\S]*"QA Bot"[\s\S]*<\/orca-handoff-context>\n\nAsk QA Bot whether 2\.1 is ready$/)
  assert.equal(foundry.httpInputs[1], 'Thanks')
  const send = calls.find((c) => c.args[1] === 'send')
  assert.deepEqual(send?.args.slice(2, 8), ['--to', 'bot:QA Bot', '--type', 'question', '--subject', 'Is release 2.1 ready?'])
  assert.equal(send?.body, 'Check the release checklist.')
  const receiptIdx = out.findIndex((m) => JSON.stringify(m).includes('local bridge receipt'))
  const resultIdx = out.findIndex((m) => 'id' in m && m.id === 2)
  assert.ok(receiptIdx >= 0 && receiptIdx < resultIdx)
  assert.equal(out.filter((m) => JSON.stringify(m).includes('local bridge receipt')).length, 1)
})

test('bridge over stateless HTTP responses repeats the context every turn; an empty roster injects nothing', async (t) => {
  const foundry = await startMockFoundry({ replies: [['ok']] })
  t.after(() => foundry.close())
  const run = async (exec: OrcaExec): Promise<void> => {
    const out: JsonRpcMessage[] = []
    const bridge = new FoundryAcpStdioBridge({
      config: normalizeConfig({ endpoint: `http://127.0.0.1:${foundry.port}/api/projects/demo`, transportPreference: 'http-responses' }),
      agentName: 'test-agent',
      auth: AUTH as never,
      emit: (m) => out.push(m),
      log: () => {},
      orcaHandoff: { mode: 'allowlist', exec, command: ORCA }
    })
    await bridge.handleInboundMessage({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: os.tmpdir() } })
    const sessionId = (out[0] as { result: { sessionId: string } }).result.sessionId
    for (const id of [2, 3]) {
      await bridge.handleInboundMessage({
        jsonrpc: '2.0',
        id,
        method: 'session/prompt',
        params: { sessionId, prompt: [{ type: 'text', text: `turn ${id}` }] }
      })
    }
    await bridge.close()
  }
  await run(fakeOrca().exec)
  const empty = fakeOrca({ botList: () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true, result: { bots: [] } }), stderr: '' }) })
  await run(empty.exec)
  assert.equal(foundry.httpInputs.length, 4)
  assert.ok(foundry.httpInputs[0]?.startsWith('<orca-handoff-context>') && foundry.httpInputs[0].endsWith('turn 2'))
  assert.ok(foundry.httpInputs[1]?.startsWith('<orca-handoff-context>') && foundry.httpInputs[1].endsWith('turn 3'))
  assert.deepEqual(foundry.httpInputs.slice(2), ['turn 2', 'turn 3'])
})

test('bundled bridge reports version 0.2.0, documents handoff flags and rejects invalid handoff settings', async () => {
  const run = (args: string[], env: Record<string, string> = {}) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [BRIDGE_BIN, ...args], {
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe']
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')))
      child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')))
      child.on('error', reject)
      child.on('close', (code) => resolve({ code, stdout, stderr }))
    })
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')) as { version: string }
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'orca-plugin.json'), 'utf8')) as { version: string }
  assert.equal(pkg.version, '0.2.0')
  assert.equal(manifest.version, pkg.version)

  const version = await run(['--version'])
  assert.equal(version.stdout.trim(), 'foundry-hosted-agents-acp-bridge 0.2.0')

  const help = await run(['--help'])
  for (const needle of ['--orca-handoff off|allowlist', '--handoff-allow <csv>', 'FOUNDRY_ORCA_HANDOFF', 'FOUNDRY_HANDOFF_ALLOW', 'ORCA_CLI_COMMAND']) {
    assert.ok(help.stdout.includes(needle), `help mentions ${needle}`)
  }

  const badFlag = await run(['--orca-handoff', 'on'])
  assert.notEqual(badFlag.code, 0)
  assert.match(badFlag.stderr, /Invalid --orca-handoff "on"/)
  const badEnv = await run(['--endpoint', 'https://contoso.services.ai.azure.com/api/projects/demo', '--agent', 'contoso-agent'], {
    FOUNDRY_ORCA_HANDOFF: 'on'
  })
  assert.notEqual(badEnv.code, 0)
  assert.match(badEnv.stderr, /Invalid Orca handoff mode "on"/)
})
