// Pure helpers shared by the worker and the panel: no Orca imports, so `node --test` runs them.

export const FRAME_BEGIN = '@@AGY-USAGE-BEGIN@@'
export const FRAME_END = '@@AGY-USAGE-END@@'

export type ErrorKind =
  | 'signed_out'
  | 'timeout'
  | 'launcher_missing'
  | 'format_changed'
  | 'answered_as_prompt'
  | 'error'

export interface Bucket {
  name: string
  window: string | null
  remainingPercent: number
  resetTime: string | null
}

export interface Group {
  name: string
  buckets: Bucket[]
}

export interface ProfileUsage {
  profile: string
  ok: boolean
  errorKind: ErrorKind | null
  error: string | null
  groups: Group[]
}

/** What `agy-usage --json` prints (schema 1). */
export interface Report {
  schema: 1
  host: string
  generatedAt: string
  profiles: ProfileUsage[]
}

export interface WorkspaceRow {
  id: string
  name: string
  path: string
  hostId: string | null
}

export interface PairedEnvironmentRow {
  id: string
  name?: string | null
  lastUsedAt?: number | null
  updatedAt?: number | null
  createdAt?: number | null
}

export interface PairedWorktreeRow {
  id: string
  identity?: { key?: string | null } | null
  displayName?: string | null
  path?: string | null
  branch?: string | null
  isArchived?: boolean
  lastActivityAt?: number | null
  sortOrder?: number | null
}

const KNOWN_ERROR_KINDS = new Set<ErrorKind>([
  'signed_out',
  'timeout',
  'launcher_missing',
  'format_changed',
  'answered_as_prompt',
  'error'
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseBucket(value: unknown): Bucket | null {
  if (!isRecord(value)) return null
  if (typeof value.name !== 'string') return null
  if (typeof value.remainingPercent !== 'number' || !Number.isFinite(value.remainingPercent)) return null
  if (value.window !== undefined && value.window !== null && typeof value.window !== 'string') return null
  if (value.resetTime !== undefined && value.resetTime !== null && typeof value.resetTime !== 'string') return null
  return {
    name: value.name,
    window: typeof value.window === 'string' ? value.window : null,
    remainingPercent: value.remainingPercent,
    resetTime: typeof value.resetTime === 'string' ? value.resetTime : null
  }
}

function parseGroup(value: unknown): Group | null {
  if (!isRecord(value) || typeof value.name !== 'string' || !Array.isArray(value.buckets)) return null
  const buckets: Bucket[] = []
  for (const item of value.buckets) {
    const parsed = parseBucket(item)
    if (!parsed) return null
    buckets.push(parsed)
  }
  return { name: value.name, buckets }
}

function parseErrorKind(value: unknown): ErrorKind | null | undefined {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') return undefined
  return KNOWN_ERROR_KINDS.has(value as ErrorKind) ? (value as ErrorKind) : 'error'
}

function parseProfile(value: unknown): ProfileUsage | null {
  if (!isRecord(value) || typeof value.profile !== 'string' || typeof value.ok !== 'boolean') return null
  if (!Array.isArray(value.groups)) return null
  if (value.error !== undefined && value.error !== null && typeof value.error !== 'string') return null
  const errorKind = parseErrorKind(value.errorKind)
  if (errorKind === undefined) return null
  const groups: Group[] = []
  for (const item of value.groups) {
    const parsed = parseGroup(item)
    if (!parsed) return null
    groups.push(parsed)
  }
  return {
    profile: value.profile,
    ok: value.ok,
    errorKind,
    error: typeof value.error === 'string' ? value.error : null,
    groups
  }
}

/** Checks the parts of a report the panel relies on; anything else is refused as a format change. */
export function asReport(value: unknown): Report | null {
  if (!isRecord(value) || value.schema !== 1 || !Array.isArray(value.profiles)) return null
  const profiles: ProfileUsage[] = []
  for (const item of value.profiles) {
    const parsed = parseProfile(item)
    if (!parsed) return null
    profiles.push(parsed)
  }
  return {
    schema: 1,
    host: typeof value.host === 'string' ? value.host : '',
    generatedAt: typeof value.generatedAt === 'string' ? value.generatedAt : '',
    profiles
  }
}

function decodeBase64Utf8(text: string): string {
  return Buffer.from(text, 'base64').toString('utf8')
}

/** Strips ANSI OSC, CSI, and residual ESC sequences from terminal output. */
export function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\](?:[^\x07\x1b]|\x1b[^\\])*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[()#][0-9A-Za-z]?|\x1b./g, '')
    .replace(/\x1b/g, '')
}

/**
 * Finds the last complete frame in terminal or process output and decodes it. Terminal output
 * may wrap the base64 lines, inject ANSI escapes, or add prompt text around them, so ANSI
 * escapes are stripped first and everything that is not base64 between the markers is dropped.
 */
export function decodeFramed(output: string | readonly string[]): Report | null {
  const text = typeof output === 'string' ? output : output.join('\n')
  const end = text.lastIndexOf(FRAME_END)
  if (end === -1) return null
  const begin = text.lastIndexOf(FRAME_BEGIN, end)
  if (begin === -1) return null
  const body = stripAnsi(text.slice(begin + FRAME_BEGIN.length, end)).replace(/[^A-Za-z0-9+/=]/g, '')
  try {
    return asReport(JSON.parse(decodeBase64Utf8(body)))
  } catch {
    return null
  }
}

function findBalancedJsonEnd(text: string, start: number): number {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      depth++
    } else if (ch === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/** Accepts either `--framed` or `--json` output, for SSH and local-command transports. */
export function decodeOutput(output: string): Report | null {
  const framed = decodeFramed(output)
  if (framed) return framed
  const clean = stripAnsi(output)
  let pos = 0
  let attempts = 0
  while (attempts < 500) {
    const start = clean.indexOf('{', pos)
    if (start === -1) return null
    attempts++
    const end = findBalancedJsonEnd(clean, start)
    if (end !== -1) {
      try {
        const report = asReport(JSON.parse(clean.slice(start, end + 1)))
        if (report) return report
      } catch {
        // Ignore non-report JSON objects and keep scanning.
      }
    }
    pos = start + 1
  }
  return null
}

/**
 * Picks the workspace whose host runs agy. With a match string, the first workspace whose name,
 * path or host id contains it (including local workspaces if selected explicitly); without one,
 * the first remote workspace, prioritizing `ssh:` hosts over `runtime:` hosts.
 */
export function pickWorkspace(rows: readonly WorkspaceRow[], match: string): WorkspaceRow | null {
  const needle = match.trim().toLowerCase()
  if (needle) {
    return (
      rows.find((row) =>
        [row.name, row.path, row.hostId ?? ''].some((field) => field.toLowerCase().includes(needle))
      ) ?? null
    )
  }
  const remote = rows.filter((row) => Boolean(row.hostId) && row.hostId !== 'local')
  return (
    remote.find((row) => row.hostId?.startsWith('ssh:')) ??
    remote.find((row) => row.hostId?.startsWith('runtime:')) ??
    remote[0] ??
    null
  )
}

/**
 * Orders saved paired Remote Orca Servers (`orca environment list`) so environments matching
 * `match` come first, then most recently used.
 */
export function sortPairedEnvironments(
  environments: readonly PairedEnvironmentRow[],
  match = ''
): PairedEnvironmentRow[] {
  const needle = match.trim().toLowerCase()
  const recency = (env: PairedEnvironmentRow) => env.lastUsedAt ?? env.updatedAt ?? env.createdAt ?? 0
  const matchesEnv = (env: PairedEnvironmentRow) =>
    Boolean(needle) && [env.name ?? '', env.id].some((field) => field.toLowerCase().includes(needle))
  return [...environments]
    .filter((env) => typeof env?.id === 'string' && env.id.trim().length > 0)
    .sort((a, b) => {
      const aMatch = matchesEnv(a) ? 1 : 0
      const bMatch = matchesEnv(b) ? 1 : 0
      if (aMatch !== bMatch) return bMatch - aMatch
      return recency(b) - recency(a)
    })
}

/**
 * Picks the best worktree on a paired Remote Orca Server: filters by `match` (checking server
 * name/id as well as worktree name/path/branch), prefers non-archived worktrees, and picks the
 * most recently active one.
 */
export function pickPairedWorktree(
  env: PairedEnvironmentRow,
  worktrees: readonly PairedWorktreeRow[],
  match = ''
): PairedWorktreeRow | null {
  const needle = match.trim().toLowerCase()
  const valid = worktrees.filter((wt) => typeof wt?.id === 'string' && wt.id.trim().length > 0)
  const filtered = needle
    ? valid.filter((wt) =>
        [env.name ?? '', env.id, wt.displayName ?? '', wt.path ?? '', wt.branch ?? ''].some((field) =>
          field.toLowerCase().includes(needle)
        )
      )
    : valid
  if (filtered.length === 0) return null
  return (
    [...filtered].sort((a, b) => {
      const aActive = a.isArchived ? 0 : 1
      const bActive = b.isArchived ? 0 : 1
      if (aActive !== bActive) return bActive - aActive
      const aTime = a.lastActivityAt ?? a.sortOrder ?? 0
      const bTime = b.lastActivityAt ?? b.sortOrder ?? 0
      return bTime - aTime
    })[0] ?? null
  )
}

/** The lowest remaining percentage across every profile's buckets, or null when none read. */
export function lowestRemaining(report: Report | null): { profile: string; percent: number } | null {
  let lowest: { profile: string; percent: number } | null = null
  for (const profile of report?.profiles ?? []) {
    for (const group of profile.groups) {
      for (const bucket of group.buckets) {
        if (!lowest || bucket.remainingPercent < lowest.percent) {
          lowest = { profile: profile.profile, percent: bucket.remainingPercent }
        }
      }
    }
  }
  return lowest
}

/** The best remaining percentage per profile: a profile is usable while any bucket is above 0. */
export function profileHeadroom(profile: ProfileUsage): number | null {
  const weekly = profile.groups.flatMap((g) => g.buckets.filter((b) => b.window === 'weekly'))
  const pool = weekly.length > 0 ? weekly : profile.groups.flatMap((g) => g.buckets)
  if (pool.length === 0) return null
  return Math.max(...pool.map((b) => b.remainingPercent))
}

export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export function toneFor(percent: number, warnBelow: number): Tone {
  if (percent <= 0) return 'danger'
  if (percent < warnBelow) return 'warning'
  return 'success'
}

export function formatPercent(percent: number): string {
  return percent >= 10 || percent === 0 ? `${Math.round(percent)}%` : `${percent.toFixed(1)}%`
}

export function windowLabel(bucket: Bucket): string {
  if (bucket.window === 'weekly') return '每周'
  if (bucket.window === '5h') return '5 小时'
  return bucket.name || bucket.window || '—'
}

export function resetAt(bucket: Bucket): number | null {
  if (!bucket.resetTime) return null
  const ms = Date.parse(bucket.resetTime)
  return Number.isFinite(ms) ? ms : null
}

export const ERROR_TEXT: Record<ErrorKind, string> = {
  signed_out: '未登录或登录已过期：在服务器上运行 agy-profile <账号> 重新登录。',
  timeout: '查询超时。',
  launcher_missing: '找不到 agy-profile 启动脚本。',
  format_changed: 'agy 的 /usage 输出格式变了，需要更新 agy-usage。',
  answered_as_prompt: '这个版本的 agy 把 /usage 当成了提示词，已停止查询，请先升级 agy。',
  error: '读取额度失败。'
}
