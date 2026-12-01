import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { FRAME_BEGIN, FRAME_END, type Report } from './usage.ts'
import activate, {
  buildTerminalCommand,
  createQuotaWorker,
  deactivate,
  extractExitCode,
  readViaSsh,
  readViaTerminal,
  statusFor,
  validateSshTarget
} from './worker.ts'
import type { PanelOptions, QuotaState } from './protocol.ts'

const sampleReport: Report = {
  schema: 1,
  host: 'agy-srv',
  generatedAt: '2026-12-01T00:00:00Z',
  profiles: [
    {
      profile: 'work',
      ok: true,
      errorKind: null,
      error: null,
      groups: [
        {
          name: 'Gemini Models',
          buckets: [{ name: 'Weekly', window: 'weekly', remainingPercent: 80, resetTime: '2026-12-07T00:00:00Z' }]
        }
      ]
    }
  ]
}

function makeFrame(report: Report): string[] {
  const encoded = Buffer.from(JSON.stringify(report), 'utf8').toString('base64')
  return [FRAME_BEGIN, encoded, FRAME_END]
}

function createMockOrca(config: {
  settings?: Record<string, unknown>
  initialState?: QuotaState | null
  workspaces?: Array<{ id: string; kind: 'worktree' | 'folder'; name: string; path: string; branch: string | null; hostId: string | null }>
  readSequence?: Array<{ lines: string[]; truncated: boolean }>
  onTerminalCreate?: (params: { workspaceId: string; title?: string; command?: string }) => { terminalId: string }
  hasMethod?: (method: string) => boolean
  settingsDelayMs?: number
  storageDelayMs?: number
} = {}) {
  const storage = new Map<string, unknown>()
  if (config.initialState !== undefined && config.initialState !== null) {
    storage.set('quota-state', config.initialState)
  }
  const currentSettings: Record<string, unknown> = {
    transport: 'auto',
    sshTarget: '',
    command: 'agy-usage --framed',
    workspaceMatch: '',
    refreshMinutes: 10,
    warnBelow: 20,
    ...(config.settings ?? {})
  }
  const settingsListeners = new Set<(change: { key: string }) => void>()
  let settingsDisposedCount = 0
  const panelHandlers = new Map<string, (input?: unknown) => Promise<unknown> | unknown>()
  const panelPosts: Array<{ event: string; payload: unknown }> = []
  const commands = new Map<string, () => Promise<unknown> | unknown>()
  const hostCalls: Array<{ method: string; params: unknown }> = []
  const logs: string[] = []
  let readIndex = 0

  const orca = {
    api: { major: 1, minor: 10 },
    grantedCapabilities: ['storage:own', 'settings:own', 'workspace:read', 'terminal:send', 'terminal:read'],
    log(msg: string) {
      logs.push(msg)
    },
    storage: {
      async get(key: string) {
        if (config.storageDelayMs) {
          await new Promise((resolve) => setTimeout(resolve, config.storageDelayMs))
        }
        return storage.has(key) ? storage.get(key) : null
      },
      async set(key: string, value: unknown) {
        storage.set(key, value)
      },
      async delete(key: string) {
        storage.delete(key)
      },
      async keys() {
        return [...storage.keys()]
      },
      onDidChange() {
        return { dispose() {} }
      }
    },
    settings: {
      async get(key?: string) {
        if (config.settingsDelayMs) {
          await new Promise((resolve) => setTimeout(resolve, config.settingsDelayMs))
        }
        return key === undefined ? { ...currentSettings } : currentSettings[key]
      },
      async set(key: string, value: unknown) {
        currentSettings[key] = value
      },
      onDidChange(listener: (change: { key: string }) => void) {
        settingsListeners.add(listener)
        return {
          dispose() {
            settingsDisposedCount++
            settingsListeners.delete(listener)
          }
        }
      }
    },
    panels: {
      handle(name: string, handler: (input?: unknown) => Promise<unknown> | unknown) {
        panelHandlers.set(name, handler)
        return { dispose() {} }
      },
      post(event: string, payload: unknown) {
        panelPosts.push({ event, payload })
      }
    },
    commands: {
      register(id: string, handler: () => Promise<unknown> | unknown) {
        commands.set(id, handler)
        return { dispose() {} }
      }
    },
    events: {
      on() {
        return { dispose() {} }
      }
    },
    hooks: {
      on() {
        return { dispose() {} }
      }
    },
    secrets: {
      async get() {
        return null
      },
      async set() {},
      async delete() {},
      async protection() {
        return { status: 'unavailable' as const }
      }
    },
    host: {
      has(method: string) {
        return config.hasMethod ? config.hasMethod(method) : true
      },
      async call(method: string, params?: unknown) {
        hostCalls.push({ method, params })
        if (method === 'workspace.list') {
          return { workspaces: config.workspaces ?? [], truncated: false }
        }
        if (method === 'terminal.create') {
          if (config.onTerminalCreate) {
            return config.onTerminalCreate(params as { workspaceId: string; title?: string; command?: string })
          }
          return { terminalId: 'term-1' }
        }
        if (method === 'terminal.read') {
          const seq = config.readSequence ?? [{ lines: makeFrame(sampleReport), truncated: false }]
          const entry = seq[Math.min(readIndex, seq.length - 1)]
          readIndex++
          return entry
        }
        if (method === 'terminal.close') {
          return { closed: true }
        }
        if (method === 'statusBar.update') {
          return { ok: true }
        }
        throw new Error(`Unexpected host.call: ${method}`)
      }
    }
  }

  return {
    orca: orca as never,
    storage,
    currentSettings,
    emitSettingChange(key: string) {
      for (const listener of settingsListeners) listener({ key })
    },
    getSettingsDisposedCount: () => settingsDisposedCount,
    getActiveSettingsListeners: () => settingsListeners.size,
    panelHandlers,
    panelPosts,
    commands,
    hostCalls,
    logs
  }
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

test('readViaTerminal wraps POSIX command with PATH + exit sentinel, uses maxLines 2000, and fast-fails on error', async () => {
  const mockOrca = createMockOrca({
    workspaces: [{ id: 'w1', kind: 'worktree', name: 'srv-work', path: '/srv/app', branch: 'main', hostId: 'ssh:srv' }],
    readSequence: [
      {
        lines: ['{ export PATH="$HOME/.local/bin:$PATH"; agy-usage --framed; }; printf ...', 'sh: agy-usage: command not found', '@@AGY-USAGE-EXIT:127@@'],
        truncated: false
      }
    ]
  })
  const options: PanelOptions = {
    transport: 'orca-terminal',
    command: 'agy-usage --framed',
    workspaceMatch: '',
    sshTarget: '',
    refreshMinutes: 10,
    warnBelow: 20
  }

  await assert.rejects(
    () => readViaTerminal(mockOrca.orca, options, undefined, new Set(), { pollMs: 1, readTimeoutMs: 5000 }),
    /退出码 127.*command not found/
  )

  const createCall = mockOrca.hostCalls.find((c) => c.method === 'terminal.create')
  const createParams = createCall?.params as { command: string }
  assert.match(createParams.command, /export PATH="\$HOME\/\.local\/bin:\$PATH"/)
  assert.match(createParams.command, /@@AGY-USAGE-EXIT:%d@@/)

  const readCall = mockOrca.hostCalls.find((c) => c.method === 'terminal.read')
  assert.equal((readCall?.params as { maxLines: number }).maxLines, 2000)

  const closeCall = mockOrca.hostCalls.find((c) => c.method === 'terminal.close')
  assert.deepEqual(closeCall?.params, { terminalId: 'term-1' })
  assert.equal(extractExitCode('echo @@AGY-USAGE-EXIT:%d@@\n@@AGY-USAGE-EXIT:127@@'), 127)
  assert.equal(buildTerminalCommand('agy-usage --framed', 'C:\\repo'), 'agy-usage --framed')
})

test('readViaTerminal succeeds when exit code is 1 but a valid framed report was output', async () => {
  const partialReport: Report = {
    schema: 1,
    host: 'srv',
    generatedAt: '2026-12-01T00:00:00Z',
    profiles: [{ profile: 'old', ok: false, errorKind: 'signed_out', error: '401', groups: [] }]
  }
  const mockOrca = createMockOrca({
    workspaces: [{ id: 'w1', kind: 'worktree', name: 'srv-work', path: '/srv/app', branch: 'main', hostId: 'ssh:srv' }],
    readSequence: [{ lines: [...makeFrame(partialReport), '@@AGY-USAGE-EXIT:1@@'], truncated: false }]
  })
  const result = await readViaTerminal(
    mockOrca.orca,
    {
      transport: 'orca-terminal',
      command: 'agy-usage --framed',
      workspaceMatch: '',
      sshTarget: '',
      refreshMinutes: 10,
      warnBelow: 20
    },
    undefined,
    new Set(),
    { pollMs: 1, readTimeoutMs: 5000 }
  )
  assert.equal(result.source, 'srv-work')
  assert.equal(result.report.profiles[0]?.errorKind, 'signed_out')
})

test('validateSshTarget and readViaSsh enforce safe target and execFile args', async () => {
  assert.throws(() => validateSshTarget('   '), /不能为空/)
  assert.throws(() => validateSshTarget('-oProxyCommand=id'), /不能以“-”开头/)
  assert.throws(() => validateSshTarget('user@host extra'), /空白或控制字符/)
  assert.equal(validateSshTarget('  user@my-server  '), 'user@my-server')

  let capturedFile = ''
  let capturedArgs: readonly string[] = []
  const options: PanelOptions = {
    transport: 'ssh',
    command: 'agy-usage --framed',
    workspaceMatch: '',
    sshTarget: 'my-server',
    refreshMinutes: 10,
    warnBelow: 20
  }
  const res = await readViaSsh(options, undefined, {
    execFile(file, args, _opts, cb) {
      capturedFile = file
      capturedArgs = args
      cb(new Error('exit 1'), makeFrame(sampleReport).join('\n'), '')
    }
  })
  assert.equal(capturedFile, 'ssh')
  assert.deepEqual(capturedArgs.slice(0, 5), ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', 'my-server'])
  assert.match(capturedArgs[5] ?? '', /export PATH="\$HOME\/\.local\/bin:\$PATH"; agy-usage --framed/)
  assert.equal(res.source, 'SSH:my-server')
  assert.deepEqual(res.report, sampleReport)

  await assert.rejects(
    () =>
      readViaSsh(options, undefined, {
        execFile(_file, _args, _opts, cb) {
          cb(new Error('Command failed'), '', 'Permission denied (publickey).')
        }
      }),
    /SSH 读取失败（my-server）：Permission denied/
  )
})

test('auto mode uses terminal when remote workspace exists, falls back to ssh, and errors clearly when neither exists', async (t) => {
  const sshCalls: string[] = []
  const noRemoteMock = createMockOrca({
    settings: { transport: 'auto', sshTarget: 'agy-box' },
    workspaces: [{ id: 'local-1', kind: 'folder', name: 'laptop', path: '/Users/me/work', branch: null, hostId: 'local' }]
  })
  const workerWithSsh = createQuotaWorker(noRemoteMock.orca, {
    pollMs: 1,
    execFile(_file, args, _opts, cb) {
      sshCalls.push(args[4] ?? '')
      cb(null, JSON.stringify(sampleReport), '')
    }
  })
  t.after(() => workerWithSsh.deactivate())
  await flushMicrotasks()
  await workerWithSsh.deactivate()
  assert.deepEqual(sshCalls, ['agy-box'])
  assert.equal((noRemoteMock.storage.get('quota-state') as QuotaState).source, 'SSH:agy-box')

  const neitherMock = createMockOrca({
    settings: { transport: 'auto', sshTarget: '' },
    workspaces: [{ id: 'local-1', kind: 'folder', name: 'laptop', path: '/Users/me/work', branch: null, hostId: 'local' }]
  })
  const workerNoTarget = createQuotaWorker(neitherMock.orca, { pollMs: 1, orcaCli: false })
  t.after(() => workerNoTarget.deactivate())
  await flushMicrotasks()
  await workerNoTarget.deactivate()
  const errState = neitherMock.storage.get('quota-state') as QuotaState
  assert.match(errState.error ?? '', /SSH 目标主机/)
  assert.match(errState.error ?? '', /远程/)
})

test('settings.onDidChange filters by key and schedule() prevents timer leaks on concurrent calls', async (t) => {
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  const activeTimers = new Set<ReturnType<typeof setInterval>>()

  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const id = realSetInterval(...args)
    activeTimers.add(id)
    return id
  }) as typeof setInterval
  globalThis.clearInterval = ((id: ReturnType<typeof clearInterval>) => {
    activeTimers.delete(id)
    return realClearInterval(id)
  }) as typeof clearInterval

  let worker: { deactivate: () => Promise<void> } | null = null
  t.after(async () => {
    await worker?.deactivate()
    for (const id of activeTimers) realClearInterval(id)
    globalThis.setInterval = realSetInterval
    globalThis.clearInterval = realClearInterval
  })

  let sshReadCount = 0
  const mockOrca = createMockOrca({
    settings: { transport: 'ssh', sshTarget: 'srv', refreshMinutes: 10, warnBelow: 20 },
    settingsDelayMs: 10
  })
  worker = createQuotaWorker(mockOrca.orca, {
    execFile(_file, _args, _opts, cb) {
      sshReadCount++
      cb(null, makeFrame(sampleReport).join('\n'), '')
    }
  })
  // Wait for startup read to finish cleanly.
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(sshReadCount, 1)
  assert.equal(activeTimers.size, 1)

  // Changing warnBelow updates status bar without triggering a quota read.
  mockOrca.currentSettings.warnBelow = 90
  mockOrca.emitSettingChange('warnBelow')
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(sshReadCount, 1)
  const statusCalls = mockOrca.hostCalls.filter((c) => c.method === 'statusBar.update')
  assert.equal((statusCalls[statusCalls.length - 1]?.params as { tone: string }).tone, 'warning')

  // Concurrent refreshMinutes updates should keep only 1 active interval timer and not trigger reads.
  mockOrca.currentSettings.refreshMinutes = 5
  mockOrca.emitSettingChange('refreshMinutes')
  mockOrca.currentSettings.refreshMinutes = 15
  mockOrca.emitSettingChange('refreshMinutes')
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(sshReadCount, 1)
  assert.equal(activeTimers.size, 1)

  // Changing sshTarget triggers reschedule + refresh.
  mockOrca.currentSettings.sshTarget = 'srv-2'
  mockOrca.emitSettingChange('sshTarget')
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(sshReadCount, 2)
  assert.equal(activeTimers.size, 1)

  await worker.deactivate()
  assert.equal(activeTimers.size, 0)
  assert.equal(mockOrca.getSettingsDisposedCount(), 1)
  assert.equal(mockOrca.getActiveSettingsListeners(), 0)
})

test('failed refresh preserves checkedAt and records errorAt; statusFor shows refreshing with existing report', async (t) => {
  let shouldFail = false
  const mockOrca = createMockOrca({
    settings: { transport: 'ssh', sshTarget: 'srv' }
  })
  const worker = createQuotaWorker(mockOrca.orca, {
    execFile(_file, _args, _opts, cb) {
      if (shouldFail) {
        cb(new Error('ssh down'), '', 'Connection timed out')
      } else {
        cb(null, makeFrame(sampleReport).join('\n'), '')
      }
    }
  })
  t.after(() => worker.deactivate())
  await flushMicrotasks()
  const okState = mockOrca.storage.get('quota-state') as QuotaState
  assert.ok(okState.checkedAt !== null)
  assert.equal(okState.errorAt, null)
  const firstCheckedAt = okState.checkedAt

  shouldFail = true
  const refreshHandler = mockOrca.panelHandlers.get('quota.refresh')
  assert.ok(refreshHandler)
  const failedState = (await refreshHandler()) as QuotaState
  assert.equal(failedState.checkedAt, firstCheckedAt)
  assert.equal(typeof failedState.errorAt, 'number')
  assert.deepEqual(failedState.report, sampleReport)
  assert.match(failedState.error ?? '', /Connection timed out/)

  const refreshingStatus = statusFor({ ...okState, refreshing: true }, 20)
  assert.match(refreshingStatus.text, /…$/)
  assert.match(refreshingStatus.tooltip, /正在刷新额度/)

  await worker.deactivate()
})

test('deactivate aborts in-flight terminal read and closes terminal; startup does not clobber active quota.get refresh', async (t) => {
  const mockOrca = createMockOrca({
    settings: { transport: 'orca-terminal' },
    initialState: {
      report: sampleReport,
      checkedAt: 1,
      errorAt: null,
      error: null,
      refreshing: true,
      source: 'srv-work'
    },
    workspaces: [{ id: 'w1', kind: 'worktree', name: 'srv-work', path: '/srv/app', branch: 'main', hostId: 'ssh:srv' }],
    readSequence: [{ lines: ['still working...'], truncated: false }],
    settingsDelayMs: 5,
    storageDelayMs: 5
  })
  const worker = createQuotaWorker(mockOrca.orca, { pollMs: 25, readTimeoutMs: 60_000 })
  t.after(() => worker.deactivate())

  // Trigger quota.get right away while startup is awaiting loadState().
  const getHandler = mockOrca.panelHandlers.get('quota.get')
  assert.ok(getHandler)
  const initialGet = (await getHandler()) as QuotaState
  assert.equal(initialGet.refreshing, true)

  await new Promise((resolve) => setTimeout(resolve, 40))
  const postedStates = mockOrca.panelPosts
    .filter((p) => p.event === 'quota.changed')
    .map((p) => p.payload as QuotaState)
  assert.ok(postedStates.some((s) => s.refreshing === true))
  assert.ok(!postedStates.some((s) => s.refreshing === false))

  await worker.deactivate()
  const closeCalls = mockOrca.hostCalls.filter((c) => c.method === 'terminal.close')
  assert.ok(closeCalls.length >= 1)
})

test('default activate and deactivate exports manage worker lifecycle', async (t) => {
  const mockOrca = createMockOrca({
    settings: { transport: 'orca-terminal' },
    workspaces: [{ id: 'w1', kind: 'worktree', name: 'srv-work', path: '/srv/app', branch: 'main', hostId: 'ssh:srv' }],
    readSequence: [{ lines: makeFrame(sampleReport), truncated: false }]
  })
  t.after(() => deactivate())
  activate(mockOrca.orca)
  await new Promise((resolve) => setTimeout(resolve, 20))
  await deactivate()
  assert.equal(mockOrca.getSettingsDisposedCount(), 1)
})

test('readViaTerminal decodes --json output on exit code 1 (partial failure) and throws when no valid report exists', async () => {
  const partialReport: Report = {
    schema: 1,
    host: 'srv',
    generatedAt: '2026-12-01T00:00:00Z',
    profiles: [
      ...sampleReport.profiles,
      { profile: 'old', ok: false, errorKind: 'signed_out', error: '401', groups: [] }
    ]
  }
  const mockOrca = createMockOrca({
    workspaces: [{ id: 'w1', kind: 'worktree', name: 'srv-work', path: '/srv/app', branch: 'main', hostId: 'ssh:srv' }],
    readSequence: [
      {
        lines: [`\x1b[32m${JSON.stringify(partialReport)}\x1b[0m`, '@@AGY-USAGE-EXIT:1@@'],
        truncated: false
      }
    ]
  })
  const result = await readViaTerminal(
    mockOrca.orca,
    {
      transport: 'orca-terminal',
      command: 'agy-usage --json',
      workspaceMatch: '',
      sshTarget: '',
      refreshMinutes: 10,
      warnBelow: 20
    },
    undefined,
    new Set(),
    { pollMs: 1, readTimeoutMs: 5000 }
  )
  assert.equal(result.source, 'srv-work')
  assert.equal(result.report.profiles.length, 2)
  assert.equal(result.report.profiles[1]?.errorKind, 'signed_out')

  const invalidJsonMock = createMockOrca({
    workspaces: [{ id: 'w1', kind: 'worktree', name: 'srv-work', path: '/srv/app', branch: 'main', hostId: 'ssh:srv' }],
    readSequence: [{ lines: ['{"not":"a report"}', '@@AGY-USAGE-EXIT:1@@'], truncated: false }]
  })
  await assert.rejects(
    () =>
      readViaTerminal(
        invalidJsonMock.orca,
        {
          transport: 'orca-terminal',
          command: 'agy-usage --json',
          workspaceMatch: '',
          sshTarget: '',
          refreshMinutes: 10,
          warnBelow: 20
        },
        undefined,
        new Set(),
        { pollMs: 1, readTimeoutMs: 5000 }
      ),
    /命令执行失败（退出码 1）/
  )
})

test('statusFor enforces text <= 64 chars on long profile names and clamps tooltip <= 256 chars', () => {
  const longProfiles = [1, 2, 3].map((i) => ({
    profile: `very_long_profile_name_${i}_abcdef`,
    ok: true,
    errorKind: null,
    error: null,
    groups: [
      {
        name: 'Gemini Models',
        buckets: [{ name: 'Weekly', window: 'weekly', remainingPercent: i === 3 ? 0 : 100, resetTime: null }]
      }
    ]
  }))
  const longError = 'E'.repeat(400)
  const state: QuotaState = {
    report: { schema: 1, host: 'srv', generatedAt: '2026-12-01T00:00:00Z', profiles: longProfiles },
    checkedAt: 1000,
    errorAt: 2000,
    error: longError,
    refreshing: false,
    source: 'srv'
  }

  const idleStatus = statusFor(state, 20)
  assert.equal(idleStatus.text, 'AGY 2/3 可用')
  assert.ok(idleStatus.text.length <= 64)
  assert.ok(idleStatus.tooltip.length <= 256)

  const refreshingStatus = statusFor({ ...state, refreshing: true }, 20)
  assert.equal(refreshingStatus.text, 'AGY 2/3 可用 …')
  assert.ok(refreshingStatus.text.length <= 64)
  assert.ok(refreshingStatus.tooltip.length <= 256)

  const emptyErrorStatus = statusFor(
    { report: null, checkedAt: null, errorAt: 2000, error: longError, refreshing: true, source: null },
    20
  )
  assert.ok(emptyErrorStatus.text.length <= 64)
  assert.ok(emptyErrorStatus.tooltip.length <= 256)
})

test('buildTerminalCommand closes block cleanly when command ends with a # comment', () => {
  const okCmd = buildTerminalCommand('echo ok # trailing comment', '/srv/app')
  const okOut = execFileSync('sh', ['-c', okCmd], { encoding: 'utf8' })
  assert.match(okOut, /\bok\b/)
  assert.equal(extractExitCode(okOut), 0)

  const failCmd = buildTerminalCommand('false # trailing comment', '/srv/app')
  const failOut = execFileSync('sh', ['-c', failCmd], { encoding: 'utf8' })
  assert.equal(extractExitCode(failOut), 1)
})

test('worker safely handles undefined workspace.list and settings.get results', async (t) => {
  const mockOrca = createMockOrca({ settings: { transport: 'auto', sshTarget: '' } })
  const originalCall = mockOrca.orca.host.call
  mockOrca.orca.host.call = async (method: string, params?: unknown) => {
    if (method === 'workspace.list') return undefined
    return originalCall(method, params)
  }
  mockOrca.orca.settings.get = async () => undefined as never

  const worker = createQuotaWorker(mockOrca.orca, { pollMs: 1, orcaCli: false })
  t.after(() => worker.deactivate())
  await flushMicrotasks()
  await worker.deactivate()

  const state = mockOrca.storage.get('quota-state') as QuotaState
  assert.match(state.error ?? '', /没有找到远程工作区或已配对的远程 Orca 服务器/)
  assert.doesNotMatch(state.error ?? '', /Cannot read properties of undefined/)
})

test('worker skips automatic startup/stale refresh in orca plugin check mode so seeded scenarios stay intact', async (t) => {
  const prevCheckEnv = process.env.ORCA_PLUGIN_CHECK_PANELS
  process.env.ORCA_PLUGIN_CHECK_PANELS = JSON.stringify({ panels: [] })
  t.after(() => {
    if (prevCheckEnv === undefined) {
      delete process.env.ORCA_PLUGIN_CHECK_PANELS
    } else {
      process.env.ORCA_PLUGIN_CHECK_PANELS = prevCheckEnv
    }
  })

  const staleCheckedAt = Date.parse('2026-11-30T12:00:00Z')
  const staleErrorAt = Date.parse('2026-11-30T12:10:00Z')
  const scenarios: Array<{ name: string; initialState?: QuotaState | null; expected: QuotaState }> = [
    {
      name: 'fresh',
      initialState: null,
      expected: { report: null, checkedAt: null, errorAt: null, error: null, refreshing: false, source: null }
    },
    {
      name: 'empty',
      initialState: {
        report: { schema: 1, host: 'agy-server', generatedAt: '2026-11-30T12:00:00+00:00', profiles: [] },
        checkedAt: staleCheckedAt,
        errorAt: null,
        error: null,
        refreshing: false,
        source: 'otherwork'
      },
      expected: {
        report: { schema: 1, host: 'agy-server', generatedAt: '2026-11-30T12:00:00+00:00', profiles: [] },
        checkedAt: staleCheckedAt,
        errorAt: null,
        error: null,
        refreshing: false,
        source: 'otherwork'
      }
    },
    {
      name: 'loaded',
      initialState: {
        report: sampleReport,
        checkedAt: staleCheckedAt,
        errorAt: null,
        error: null,
        refreshing: false,
        source: 'otherwork'
      },
      expected: {
        report: sampleReport,
        checkedAt: staleCheckedAt,
        errorAt: null,
        error: null,
        refreshing: false,
        source: 'otherwork'
      }
    },
    {
      name: 'refreshing',
      initialState: {
        report: sampleReport,
        checkedAt: staleCheckedAt,
        errorAt: null,
        error: null,
        refreshing: true,
        source: 'otherwork'
      },
      expected: {
        report: sampleReport,
        checkedAt: staleCheckedAt,
        errorAt: null,
        error: null,
        refreshing: true,
        source: 'otherwork'
      }
    },
    {
      name: 'warn',
      initialState: {
        report: sampleReport,
        checkedAt: staleCheckedAt,
        errorAt: null,
        error: null,
        refreshing: false,
        source: 'SSH:my-server'
      },
      expected: {
        report: sampleReport,
        checkedAt: staleCheckedAt,
        errorAt: null,
        error: null,
        refreshing: false,
        source: 'SSH:my-server'
      }
    },
    {
      name: 'failed',
      initialState: {
        report: sampleReport,
        checkedAt: staleCheckedAt,
        errorAt: staleErrorAt,
        error: '没有找到远程主机上的工作区',
        refreshing: false,
        source: 'otherwork'
      },
      expected: {
        report: sampleReport,
        checkedAt: staleCheckedAt,
        errorAt: staleErrorAt,
        error: '没有找到远程主机上的工作区',
        refreshing: false,
        source: 'otherwork'
      }
    }
  ]

  for (const { name, initialState, expected } of scenarios) {
    const mockOrca = createMockOrca({ initialState })
    mockOrca.orca.host.call = async (method: string, params?: unknown) => {
      mockOrca.hostCalls.push({ method, params })
      if (method === 'statusBar.update') return { ok: true }
      return undefined
    }
    const worker = createQuotaWorker(mockOrca.orca, { pollMs: 1 })
    await flushMicrotasks()
    const getHandler = mockOrca.panelHandlers.get('quota.get')
    assert.ok(getHandler, name)
    const returned = (await getHandler()) as QuotaState
    await flushMicrotasks()
    assert.deepEqual(returned, expected, `scenario=${name} quota.get`)
    assert.equal(mockOrca.panelPosts.length, 0, `scenario=${name} no quota.changed overwrite`)
    assert.ok(!mockOrca.hostCalls.some((c) => c.method === 'workspace.list'), `scenario=${name} no workspace.list`)
    await worker.deactivate()
  }
})

test('auto mode zero-config discovers paired Remote Orca Server, skips offline server, and closes remote terminal', async (t) => {
  const cliCalls: Array<readonly string[]> = []
  const mockOrca = createMockOrca({
    settings: { transport: 'auto', sshTarget: '' },
    workspaces: [{ id: 'local-1', kind: 'folder', name: 'mac', path: '/Users/me/proj', branch: null, hostId: 'local' }]
  })

  const worker = createQuotaWorker(mockOrca.orca, {
    pollMs: 1,
    async orcaCli(args) {
      cliCalls.push(args)
      if (args[0] === 'environment' && args[1] === 'list') {
        return {
          ok: true,
          result: {
            environments: [
              { id: 'env-offline', name: 'offline-srv', lastUsedAt: 900 },
              { id: 'env-live', name: 'teenet-srv', lastUsedAt: 800 }
            ]
          }
        }
      }
      if (args[0] === 'worktree' && args[1] === 'list') {
        const envId = args[args.indexOf('--environment') + 1]
        if (envId === 'env-offline') {
          throw new Error('Runtime unavailable')
        }
        return {
          ok: true,
          result: {
            worktrees: [
              { id: 'repo::/srv/master', displayName: 'master', path: '/srv/master', lastActivityAt: 100 },
              {
                id: 'repo::/srv/otherwork',
                identity: { key: 'wt2:local:abc' },
                displayName: 'otherwork',
                path: '/srv/otherwork',
                lastActivityAt: 500
              }
            ]
          }
        }
      }
      if (args[0] === 'terminal' && args[1] === 'create') {
        return { ok: true, result: { terminal: { handle: 'term_remote_1' } } }
      }
      if (args[0] === 'terminal' && args[1] === 'read') {
        return {
          ok: true,
          result: { terminal: { handle: 'term_remote_1', status: 'running', tail: makeFrame(sampleReport) } }
        }
      }
      if (args[0] === 'terminal' && args[1] === 'close') {
        return { ok: true, result: { close: { handle: 'term_remote_1', closeMode: 'tab' } } }
      }
      throw new Error(`Unexpected orcaCli args: ${args.join(' ')}`)
    }
  })
  t.after(() => worker.deactivate())
  await new Promise((resolve) => setTimeout(resolve, 40))
  await worker.deactivate()

  const state = mockOrca.storage.get('quota-state') as QuotaState
  assert.equal(state.error, null)
  assert.equal(state.source, 'teenet-srv · otherwork')
  assert.deepEqual(state.report, sampleReport)

  const createArgs = cliCalls.find((c) => c[0] === 'terminal' && c[1] === 'create') ?? []
  assert.ok(createArgs.includes('identity:wt2:local:abc'))
  assert.ok(createArgs.includes('env-live'))
  const closeArgs = cliCalls.find((c) => c[0] === 'terminal' && c[1] === 'close') ?? []
  assert.ok(closeArgs.includes('term_remote_1'))
  assert.ok(closeArgs.includes('--tab'))
})

test('paired server skips command-not-found (127) to next server, and falls back to sshTarget if all paired servers fail', async (t) => {
  const closedHandles: string[] = []
  const mockOrca = createMockOrca({
    settings: { transport: 'auto', sshTarget: '' },
    workspaces: []
  })
  const worker = createQuotaWorker(mockOrca.orca, {
    pollMs: 1,
    async orcaCli(args) {
      if (args[0] === 'environment' && args[1] === 'list') {
        return {
          ok: true,
          result: {
            environments: [
              { id: 'env-1', name: 'no-agy-srv', lastUsedAt: 200 },
              { id: 'env-2', name: 'agy-srv', lastUsedAt: 100 }
            ]
          }
        }
      }
      const envId = args[args.indexOf('--environment') + 1]
      if (args[0] === 'worktree' && args[1] === 'list') {
        return { ok: true, result: { worktrees: [{ id: `wt-${envId}`, displayName: 'main', path: '/srv/app' }] } }
      }
      if (args[0] === 'terminal' && args[1] === 'create') {
        return { ok: true, result: { terminal: { handle: `term_${envId}` } } }
      }
      if (args[0] === 'terminal' && args[1] === 'read') {
        if (envId === 'env-1') {
          return {
            ok: true,
            result: { terminal: { status: 'running', tail: ['sh: agy-usage: not found', '@@AGY-USAGE-EXIT:127@@'] } }
          }
        }
        return { ok: true, result: { terminal: { status: 'running', tail: makeFrame(sampleReport) } } }
      }
      if (args[0] === 'terminal' && args[1] === 'close') {
        closedHandles.push(args[args.indexOf('--terminal') + 1] ?? '')
        return { ok: true, result: {} }
      }
      throw new Error(`Unexpected args: ${args.join(' ')}`)
    }
  })
  t.after(() => worker.deactivate())
  await new Promise((resolve) => setTimeout(resolve, 40))
  await worker.deactivate()

  const state = mockOrca.storage.get('quota-state') as QuotaState
  assert.equal(state.error, null)
  assert.equal(state.source, 'agy-srv · main')
  assert.deepEqual(closedHandles, ['term_env-1', 'term_env-2'])

  // When all paired servers fail and sshTarget is configured, auto mode falls back to sshTarget.
  const fallbackMock = createMockOrca({
    settings: { transport: 'auto', sshTarget: 'backup-ssh' },
    workspaces: []
  })
  const fallbackWorker = createQuotaWorker(fallbackMock.orca, {
    pollMs: 1,
    async orcaCli(args) {
      if (args[0] === 'environment' && args[1] === 'list') {
        return { ok: true, result: { environments: [{ id: 'env-down', name: 'down-srv' }] } }
      }
      throw new Error('Server unreachable')
    },
    execFile(_file, _args, _opts, cb) {
      cb(null, makeFrame(sampleReport).join('\n'), '')
    }
  })
  t.after(() => fallbackWorker.deactivate())
  await new Promise((resolve) => setTimeout(resolve, 40))
  await fallbackWorker.deactivate()
  assert.equal((fallbackMock.storage.get('quota-state') as QuotaState).source, 'SSH:backup-ssh')
})

test('deactivate aborts in-flight paired server terminal polling and closes remote terminal', async (t) => {
  const closedHandles: string[] = []
  const mockOrca = createMockOrca({ settings: { transport: 'auto', sshTarget: '' }, workspaces: [] })
  const worker = createQuotaWorker(mockOrca.orca, {
    pollMs: 30,
    readTimeoutMs: 60_000,
    async orcaCli(args) {
      if (args[0] === 'environment' && args[1] === 'list') {
        return { ok: true, result: { environments: [{ id: 'env-1', name: 'srv-1' }] } }
      }
      if (args[0] === 'worktree' && args[1] === 'list') {
        return { ok: true, result: { worktrees: [{ id: 'wt-1', displayName: 'otherwork', path: '/srv/otherwork' }] } }
      }
      if (args[0] === 'terminal' && args[1] === 'create') {
        return { ok: true, result: { terminal: { handle: 'term_inflight' } } }
      }
      if (args[0] === 'terminal' && args[1] === 'read') {
        return { ok: true, result: { terminal: { status: 'running', tail: ['still running...'] } } }
      }
      if (args[0] === 'terminal' && args[1] === 'close') {
        closedHandles.push(args[args.indexOf('--terminal') + 1] ?? '')
        return { ok: true, result: {} }
      }
      throw new Error(`Unexpected args: ${args.join(' ')}`)
    }
  })
  t.after(() => worker.deactivate())
  await new Promise((resolve) => setTimeout(resolve, 50))
  await worker.deactivate()
  assert.ok(closedHandles.includes('term_inflight'))
})
