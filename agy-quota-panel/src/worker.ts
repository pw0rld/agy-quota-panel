// Reads AGY quota for every agy-profile account and keeps it in storage for the panel and the
// status bar. Orca runs this worker on the computer that runs the Orca app; in `auto` mode it
// prefers opening a background Orca terminal in a matching remote workspace and falls back to
// `ssh` when `sshTarget` is configured.
import type { OrcaWorkerApi } from 'orca/worker'
import { STATE_KEY, type PanelOptions, type QuotaState, type TransportMode } from './protocol.ts'
import {
  decodeFramed,
  decodeOutput,
  formatPercent,
  FRAME_BEGIN,
  FRAME_END,
  lowestRemaining,
  pickWorkspace,
  profileHeadroom,
  stripAnsi,
  type Report,
  type WorkspaceRow
} from './usage.ts'

const STATUS_ITEM = 'agy-quota'
const READ_TIMEOUT_MS = 90_000
const POLL_MS = 1_500
const EXIT_MARKER_RE = /@@AGY-USAGE-EXIT:(\d+)@@/g

const EMPTY: QuotaState = {
  report: null,
  checkedAt: null,
  errorAt: null,
  error: null,
  refreshing: false,
  source: null
}

type ExecCallback = (error: Error | null, stdout: string, stderr: string) => void

export interface WorkerDeps {
  pollMs?: number
  readTimeoutMs?: number
  autoRefresh?: boolean
  execFile?: (
    file: string,
    args: readonly string[],
    options: { timeout?: number; maxBuffer?: number; signal?: AbortSignal },
    callback: ExecCallback
  ) => unknown
  exec?: (
    command: string,
    options: { timeout?: number; maxBuffer?: number; signal?: AbortSignal },
    callback: ExecCallback
  ) => unknown
}

function isPluginCheckEnv(): boolean {
  return typeof process !== 'undefined' && Boolean(process.env?.ORCA_PLUGIN_CHECK_PANELS)
}

function abortError(): Error {
  const error = new Error('刷新已取消')
  error.name = 'AbortError'
  return error
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError())
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timerId)
      reject(abortError())
    }
    const timerId = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function normalizeTransport(value: unknown): TransportMode {
  if (value === 'auto' || value === 'orca-terminal' || value === 'ssh' || value === 'local-command') {
    return value
  }
  return 'auto'
}

export function validateSshTarget(raw: string): string {
  const target = raw.trim()
  if (!target) {
    throw new Error('SSH 目标主机不能为空：请在插件设置中填写“SSH 目标主机”，例如 my-server 或 user@host。')
  }
  if (target.startsWith('-')) {
    throw new Error('SSH 目标主机不能以“-”开头。')
  }
  if (/[\s\x00-\x1f\x7f]/.test(target)) {
    throw new Error('SSH 目标主机不能包含空白或控制字符。')
  }
  return target
}

export function buildPosixPathCommand(command: string): string {
  if (/[\r\n]/.test(command) || /(?:^|[;\s&|])PATH\s*=/.test(command)) {
    return command
  }
  return `export PATH="$HOME/.local/bin:$PATH"; ${command}`
}

export function buildTerminalCommand(command: string, workspacePath = ''): string {
  if (/^[A-Za-z]:[\\/]/.test(workspacePath)) return command
  const prepared = buildPosixPathCommand(command)
  if (/[\r\n]/.test(prepared)) {
    return `${prepared}\nprintf '\\n@@AGY-USAGE-EXIT:%d@@\\n' "$?"`
  }
  return `{ ${prepared}\n}; printf '\\n@@AGY-USAGE-EXIT:%d@@\\n' "$?"`
}

export function extractExitCode(output: string | readonly string[]): number | null {
  const text = stripAnsi(typeof output === 'string' ? output : output.join('\n'))
  let lastCode: number | null = null
  for (const match of text.matchAll(EXIT_MARKER_RE)) {
    const code = Number(match[1])
    if (Number.isInteger(code)) lastCode = code
  }
  return lastCode
}

export function sanitizeTerminalTail(lines: readonly string[], maxLines = 6, maxChars = 240): string {
  const cleaned = lines
    .map((line) => stripAnsi(line).replace(/\r/g, '').trim())
    .filter(
      (line) =>
        Boolean(line) &&
        line !== FRAME_BEGIN &&
        line !== FRAME_END &&
        !/^@@AGY-USAGE-EXIT:\d+@@$/.test(line) &&
        !line.includes('@@AGY-USAGE-EXIT:%d@@')
    )
  if (cleaned.length === 0) return ''
  const joined = cleaned.slice(-maxLines).join(' | ')
  if (joined.length <= maxChars) return joined
  return `…${joined.slice(-(maxChars - 1))}`
}

export async function readOptions(orca: OrcaWorkerApi): Promise<PanelOptions> {
  const raw = await orca.settings.get()
  const all = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const text = (key: string, fallback: string) =>
    typeof all[key] === 'string' && (all[key] as string).trim() ? (all[key] as string).trim() : fallback
  const number = (key: string, fallback: number) =>
    typeof all[key] === 'number' && Number.isFinite(all[key]) ? (all[key] as number) : fallback
  return {
    transport: normalizeTransport(all.transport),
    command: text('command', 'agy-usage --framed'),
    workspaceMatch: typeof all.workspaceMatch === 'string' ? all.workspaceMatch : '',
    sshTarget: typeof all.sshTarget === 'string' ? all.sshTarget.trim() : '',
    refreshMinutes: Math.max(2, number('refreshMinutes', 10)),
    warnBelow: number('warnBelow', 20)
  }
}

function canUseTerminal(orca: OrcaWorkerApi): boolean {
  if (typeof orca.host.has !== 'function') return true
  return (
    orca.host.has('workspace.list') && orca.host.has('terminal.create') && orca.host.has('terminal.read')
  )
}

async function listWorkspaces(orca: OrcaWorkerApi): Promise<WorkspaceRow[]> {
  const listed = (await orca.host.call('workspace.list', {})) as { workspaces?: WorkspaceRow[] } | null | undefined
  const workspaces = Array.isArray(listed?.workspaces) ? listed.workspaces : []
  return workspaces.map((w) => ({
    id: w.id,
    name: w.name,
    path: w.path,
    hostId: w.hostId
  }))
}

async function readViaTerminalWithWorkspace(
  orca: OrcaWorkerApi,
  workspace: WorkspaceRow,
  options: PanelOptions,
  signal: AbortSignal | undefined,
  activeTerminals: Set<string>,
  deps: WorkerDeps
): Promise<{ report: Report; source: string }> {
  if (signal?.aborted) throw abortError()
  const pollMs = deps.pollMs ?? POLL_MS
  const readTimeoutMs = deps.readTimeoutMs ?? READ_TIMEOUT_MS
  const { terminalId } = await orca.host.call('terminal.create', {
    workspaceId: workspace.id,
    title: 'AGY 额度查询',
    command: buildTerminalCommand(options.command, workspace.path)
  })
  activeTerminals.add(terminalId)
  let lastLines: string[] = []
  try {
    const deadline = Date.now() + readTimeoutMs
    while (Date.now() < deadline) {
      await sleep(pollMs, signal)
      if (signal?.aborted) throw abortError()
      const readResult = (await orca.host.call('terminal.read', { terminalId, maxLines: 2000 })) as
        | { lines?: string[] }
        | null
        | undefined
      const lines = Array.isArray(readResult?.lines) ? readResult.lines : []
      lastLines = lines
      const report = decodeFramed(lines)
      if (report) return { report, source: workspace.name }

      const exitCode = extractExitCode(lines)
      if (exitCode !== null) {
        const decodedReport = decodeOutput(stripAnsi(lines.join('\n')))
        if (decodedReport) return { report: decodedReport, source: workspace.name }
        const tail = sanitizeTerminalTail(lines)
        throw new Error(
          exitCode === 0
            ? `命令已结束但未输出有效的额度结果${tail ? `：${tail}` : '。'}`
            : `命令执行失败（退出码 ${exitCode}）${tail ? `：${tail}` : '。'}`
        )
      }
    }
    const tail = sanitizeTerminalTail(lastLines)
    throw new Error(
      `“${options.command}”在 ${Math.round(readTimeoutMs / 1000)} 秒内没有输出额度结果${tail ? `：${tail}` : '。'}`
    )
  } finally {
    activeTerminals.delete(terminalId)
    await orca.host.call('terminal.close', { terminalId }).catch(() => undefined)
  }
}

/** Runs the command in a background terminal of a workspace on the agy server. */
export async function readViaTerminal(
  orca: OrcaWorkerApi,
  options: PanelOptions,
  signal?: AbortSignal,
  activeTerminals: Set<string> = new Set(),
  deps: WorkerDeps = {}
): Promise<{ report: Report; source: string }> {
  const rows = await listWorkspaces(orca)
  const workspace = pickWorkspace(rows, options.workspaceMatch)
  if (!workspace) {
    throw new Error(
      options.workspaceMatch
        ? `没有名称、路径或主机包含“${options.workspaceMatch}”的工作区。`
        : '没有找到远程主机上的工作区：请在插件设置里填写“工作区匹配”。'
    )
  }
  return readViaTerminalWithWorkspace(orca, workspace, options, signal, activeTerminals, deps)
}

/** Runs the command over SSH directly from the Orca Desktop host without shell interpolation. */
export async function readViaSsh(
  options: PanelOptions,
  signal?: AbortSignal,
  deps: WorkerDeps = {}
): Promise<{ report: Report; source: string }> {
  const target = validateSshTarget(options.sshTarget)
  const remoteCommand = buildPosixPathCommand(options.command)
  const readTimeoutMs = deps.readTimeoutMs ?? READ_TIMEOUT_MS
  const execFileFn = deps.execFile ?? (await import('node:child_process')).execFile
  const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', target, remoteCommand]

  const report = await new Promise<Report>((resolve, reject) => {
    execFileFn('ssh', args, { timeout: readTimeoutMs, maxBuffer: 1024 * 1024, signal }, (error, out, errOut) => {
      const decoded = out ? decodeOutput(out) : null
      if (decoded) {
        resolve(decoded)
        return
      }
      const detail = stripAnsi(errOut || out || '').trim()
      const fallback = error ? error.message : '命令没有输出额度结果。'
      reject(new Error(`SSH 读取失败（${target}）：${(detail || fallback).slice(0, 300)}`))
    })
  })
  return { report, source: `SSH:${target}` }
}

/** Runs the command on the computer that runs Orca, for example a custom script or ssh wrapper. */
export async function readViaCommand(
  options: PanelOptions,
  signal?: AbortSignal,
  deps: WorkerDeps = {}
): Promise<{ report: Report; source: string }> {
  const readTimeoutMs = deps.readTimeoutMs ?? READ_TIMEOUT_MS
  const execFn = deps.exec ?? (await import('node:child_process')).exec
  const report = await new Promise<Report>((resolve, reject) => {
    execFn(options.command, { timeout: readTimeoutMs, maxBuffer: 1024 * 1024, signal }, (error, out, errOut) => {
      // agy-usage exits 1 when one account fails but still prints the report.
      const decoded = out ? decodeOutput(out) : null
      if (decoded) {
        resolve(decoded)
        return
      }
      const detail = stripAnsi(errOut || out || '').trim()
      const fallback = error ? error.message : '命令没有输出额度结果。'
      reject(new Error((detail || fallback).slice(0, 300)))
    })
  })
  return { report, source: '本机命令' }
}

export function statusFor(state: QuotaState, warnBelow: number) {
  const report = state.report
  if (!report || report.profiles.length === 0) {
    const tooltip = state.refreshing
      ? state.error
        ? `AGY 额度：正在刷新…\n上次刷新失败：${state.error}`
        : 'AGY 额度：正在刷新…'
      : (state.error ?? 'AGY 额度：尚未读取')
    return {
      text: state.refreshing ? 'AGY …' : 'AGY —',
      tone: (state.error ? 'warning' : 'neutral') as 'warning' | 'neutral',
      tooltip: tooltip.slice(0, 256)
    }
  }
  const headroom = report.profiles.map((p) => ({ name: p.profile, ok: p.ok, percent: p.ok ? profileHeadroom(p) : null }))
  const parts = headroom.map((h) => `${h.name} ${h.percent === null ? '?' : formatPercent(h.percent)}`)
  const usable = headroom.filter((h) => h.percent !== null && h.percent > 0).length
  const suffix = state.refreshing ? ' …' : ''
  const detailed = parts.length <= 3 ? `AGY ${parts.join(' · ')}${suffix}` : null
  const summary = `AGY ${usable}/${parts.length} 可用${suffix}`
  const chosen = detailed && detailed.length <= 64 ? detailed : summary
  const text = chosen.length <= 64 ? chosen : `AGY ${usable}/${parts.length} 可用`.slice(0, 64)
  const anyLow = headroom.some((h) => h.percent === null || h.percent < warnBelow)
  const tone = usable === 0 ? 'danger' : anyLow || state.error ? 'warning' : 'success'
  const lowest = lowestRemaining(report)
  const tooltip = [
    state.refreshing ? '正在刷新额度…' : '',
    '每个账号的每周额度剩余（取最宽裕的模型分组）',
    ...parts,
    lowest ? `最低：${lowest.profile} ${formatPercent(lowest.percent)}` : '',
    state.error ? `上次刷新失败：${state.error}` : ''
  ]
    .filter(Boolean)
    .join('\n')
    .slice(0, 256)
  return { text, tone: tone as 'danger' | 'warning' | 'success', tooltip }
}

export function createQuotaWorker(orca: OrcaWorkerApi, deps: WorkerDeps = {}) {
  const shouldAutoRefresh = deps.autoRefresh ?? !isPluginCheckEnv()
  let inFlight: Promise<QuotaState> | null = null
  let timer: ReturnType<typeof setInterval> | null = null
  let deactivated = false
  const activeControllers = new Set<AbortController>()
  const activeTerminals = new Set<string>()

  async function loadState(): Promise<QuotaState> {
    const stored = (await orca.storage.get(STATE_KEY)) as QuotaState | null
    return stored && typeof stored === 'object' ? { ...EMPTY, ...stored } : { ...EMPTY }
  }

  async function publish(state: QuotaState): Promise<void> {
    if (deactivated) return
    await orca.storage.set(STATE_KEY, state as never)
    if (deactivated) return
    orca.panels.post('quota.changed', state)
    const { warnBelow } = await readOptions(orca)
    if (deactivated) return
    await orca.host.call('statusBar.update', { id: STATUS_ITEM, ...statusFor(state, warnBelow) }).catch(() => undefined)
  }

  async function readWithTransport(options: PanelOptions, signal: AbortSignal): Promise<{ report: Report; source: string }> {
    if (options.transport === 'ssh') {
      return readViaSsh(options, signal, deps)
    }
    if (options.transport === 'local-command') {
      return readViaCommand(options, signal, deps)
    }
    if (options.transport === 'orca-terminal') {
      return readViaTerminal(orca, options, signal, activeTerminals, deps)
    }

    // auto mode: prefer a matching remote workspace terminal, then fall back to sshTarget.
    if (canUseTerminal(orca)) {
      const rows = await listWorkspaces(orca)
      const workspace = pickWorkspace(rows, options.workspaceMatch)
      if (workspace) {
        return readViaTerminalWithWorkspace(orca, workspace, options, signal, activeTerminals, deps)
      }
    }
    if (options.sshTarget) {
      return readViaSsh(options, signal, deps)
    }
    throw new Error(
      options.workspaceMatch
        ? `没有找到包含“${options.workspaceMatch}”的工作区，且未配置 SSH 目标主机（sshTarget）。请调整“工作区匹配”或填写“SSH 目标主机”。`
        : '没有找到远程主机上的工作区，且未配置 SSH 目标主机（sshTarget）。请在 Orca 打开服务器工作区，或在设置里填写“SSH 目标主机”以改用 SSH。'
    )
  }

  function refresh(): Promise<QuotaState> {
    if (deactivated) return loadState()
    inFlight ??= (async () => {
      const controller = new AbortController()
      activeControllers.add(controller)
      const previous = await loadState()
      await publish({ ...previous, refreshing: true })
      let next: QuotaState
      try {
        const options = await readOptions(orca)
        const { report, source } = await readWithTransport(options, controller.signal)
        next = {
          report,
          checkedAt: Date.now(),
          errorAt: null,
          error: null,
          refreshing: false,
          source
        }
      } catch (error) {
        if (!deactivated && !controller.signal.aborted) {
          orca.log(`quota read failed: ${message(error)}`)
        }
        next = {
          ...previous,
          checkedAt: previous.checkedAt,
          errorAt: Date.now(),
          error: message(error),
          refreshing: false
        }
      } finally {
        activeControllers.delete(controller)
      }
      if (!deactivated) {
        await publish(next)
      }
      return next
    })().finally(() => {
      inFlight = null
    })
    return inFlight
  }

  async function schedule(): Promise<void> {
    const { refreshMinutes } = await readOptions(orca)
    if (deactivated) return
    if (timer) clearInterval(timer)
    timer = setInterval(() => void refresh(), refreshMinutes * 60_000)
  }

  orca.panels.handle('quota.get', async () => {
    const state = await loadState()
    const { refreshMinutes } = await readOptions(orca)
    const stale = !state.checkedAt || Date.now() - state.checkedAt > refreshMinutes * 60_000
    if (shouldAutoRefresh && stale && !inFlight && !deactivated) void refresh()
    return inFlight ? { ...state, refreshing: true } : state
  })
  orca.panels.handle('quota.refresh', () => refresh())
  orca.commands.register('agyQuota.refresh', async () => {
    const state = await refresh()
    return state.error ? `刷新失败：${state.error}` : 'AGY 额度已刷新'
  })
  const settingsSub = orca.settings.onDidChange(({ key }) => {
    if (deactivated) return
    if (key === 'warnBelow') {
      void (async () => {
        const current = await loadState()
        if (!deactivated) {
          await publish(inFlight ? { ...current, refreshing: true } : current)
        }
      })()
      return
    }
    if (key === 'refreshMinutes') {
      void schedule()
      return
    }
    if (key === 'transport' || key === 'command' || key === 'workspaceMatch' || key === 'sshTarget') {
      void schedule()
      void refresh()
      return
    }
    void schedule()
    void refresh()
  })

  // A restart can interrupt a read; schedule polling and trigger an initial refresh immediately
  // without posting a spurious `refreshing: false` event that could race with `quota.get`.
  void (async () => {
    const state = await loadState()
    if (!deactivated && !inFlight) {
      const { warnBelow } = await readOptions(orca)
      if (!deactivated && !inFlight) {
        await orca.host
          .call('statusBar.update', { id: STATUS_ITEM, ...statusFor({ ...state, refreshing: false }, warnBelow) })
          .catch(() => undefined)
      }
    }
    if (!deactivated) {
      await schedule()
      if (shouldAutoRefresh) {
        await refresh()
      }
    }
  })()

  return {
    async deactivate() {
      if (deactivated) return
      deactivated = true
      if (timer) {
        clearInterval(timer)
        timer = null
      }
      settingsSub?.dispose?.()
      for (const controller of activeControllers) {
        controller.abort()
      }
      const terminalIds = [...activeTerminals]
      activeTerminals.clear()
      await Promise.all(
        terminalIds.map((terminalId) => orca.host.call('terminal.close', { terminalId }).catch(() => undefined))
      )
      await inFlight?.catch(() => undefined)
    }
  }
}

let activeWorker: { deactivate: () => Promise<void> } | null = null

export default function activate(orca: OrcaWorkerApi): void {
  if (activeWorker) {
    void activeWorker.deactivate()
  }
  activeWorker = createQuotaWorker(orca)
}

export async function deactivate(): Promise<void> {
  const current = activeWorker
  activeWorker = null
  if (current) {
    await current.deactivate()
  }
}
