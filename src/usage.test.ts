// Runs under `node --test` (and `orca plugin test`): only relative imports and node: modules.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  asReport,
  decodeFramed,
  decodeOutput,
  FRAME_BEGIN,
  FRAME_END,
  lowestRemaining,
  pickPairedWorktree,
  pickWorkspace,
  profileHeadroom,
  type Report,
  sortPairedEnvironments,
  stripAnsi,
  toneFor
} from './usage.ts'

const report: Report = {
  schema: 1,
  host: 'srv',
  generatedAt: '2026-11-30T12:00:00+00:00',
  profiles: [
    {
      profile: 'personal',
      ok: true,
      errorKind: null,
      error: null,
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { name: 'Weekly', window: 'weekly', remainingPercent: 100, resetTime: '2026-12-07T13:31:00Z' },
            { name: 'Five Hour', window: '5h', remainingPercent: 40, resetTime: null }
          ]
        }
      ]
    },
    {
      profile: 'work',
      ok: true,
      errorKind: null,
      error: null,
      groups: [
        {
          name: 'Claude and GPT models',
          buckets: [{ name: 'Weekly', window: 'weekly', remainingPercent: 0, resetTime: null }]
        }
      ]
    }
  ]
}

function framed(value: unknown, width = 48): string[] {
  const encoded = Buffer.from(JSON.stringify(value), 'utf8').toString('base64')
  const chunks: string[] = []
  for (let i = 0; i < encoded.length; i += width) chunks.push(encoded.slice(i, i + width))
  return [FRAME_BEGIN, ...chunks, FRAME_END]
}

test('decodes a frame surrounded by prompt lines', () => {
  const lines = ['$ agy-usage --framed', ...framed(report), 'pw0rld@srv ~ % ']
  assert.deepEqual(decodeFramed(lines), report)
})

test('decodes a frame whose lines the terminal wrapped', () => {
  const [begin, ...rest] = framed(report)
  const body = rest.slice(0, -1).join('')
  const wrapped = body.match(/.{1,30}/g) ?? []
  assert.deepEqual(decodeFramed([begin, ...wrapped, FRAME_END]), report)
})

test('strips ANSI CSI, OSC, and ESC sequences before decoding base64 frame', () => {
  const [begin, ...rest] = framed(report)
  const chunks = rest.slice(0, -1)
  const colored = [
    `\x1b]0;agy-usage\x07\x1b[32m${begin}\x1b[0m`,
    ...chunks.map((chunk, index) => `\x1b[38;5;240m${chunk.slice(0, 12)}\x1b[0m\x1b[2K${chunk.slice(12)}\x1b(B${index === 0 ? '\x1b]8;;https://example.com\x1b\\\x1b]8;;\x1b\\' : ''}`),
    `\x1b[1m${FRAME_END}\x1b[0m`
  ]
  assert.deepEqual(decodeFramed(colored), report)
  assert.equal(stripAnsi('\x1b[31merr\x1b[0m \x1b]0;title\x07ok'), 'err ok')
})

test('uses the last complete frame and ignores an unfinished one', () => {
  const older = { ...report, host: 'old' }
  assert.equal(decodeFramed([...framed(older), ...framed(report)])?.host, 'srv')
  assert.equal(decodeFramed([FRAME_BEGIN, 'abc']), null)
})

test('refuses invalid payloads and validates nested groups, buckets, and errorKind', () => {
  assert.equal(decodeFramed(framed({ schema: 2, profiles: [] })), null)
  assert.equal(decodeFramed(framed({ schema: 1, profiles: [{ nope: true }] })), null)
  assert.equal(
    asReport({
      schema: 1,
      profiles: [{ profile: 'a', ok: true, groups: [{ name: 'g', buckets: [{ name: 'b', remainingPercent: '50' }] }] }]
    }),
    null
  )
  assert.equal(
    asReport({
      schema: 1,
      profiles: [{ profile: 'a', ok: true, groups: [{ name: 'g', buckets: [{ name: 'b', remainingPercent: 50, resetTime: 123 }] }] }]
    }),
    null
  )
  const normalized = asReport({
    schema: 1,
    profiles: [{ profile: 'a', ok: false, errorKind: 'future_error_kind', error: 'oops', groups: [] }]
  })
  assert.equal(normalized?.profiles[0]?.errorKind, 'error')
})

test('decodeOutput extracts valid report despite noisy MOTD braces and trailing text', () => {
  assert.deepEqual(decodeOutput(`warning\n${JSON.stringify(report, null, 2)}\n`), report)
  const noisy = [
    'MOTD: {notice without closing brace',
    '{"unrelated": true, "brace": "}"}',
    JSON.stringify(report, null, 2),
    'pw0rld@srv ~ % logout'
  ].join('\n')
  assert.deepEqual(decodeOutput(noisy), report)
  assert.equal(decodeOutput('MOTD {broken only'), null)
})

test('picks a workspace by match (including local) and prioritizes ssh: over runtime:', () => {
  const rows = [
    { id: 'a', name: 'laptop', path: '/Users/me/x', hostId: 'local' },
    { id: 'empty', name: 'group-folder', path: '/Users/me/group', hostId: '' },
    { id: 'nil', name: 'root-folder', path: '/Users/me/root', hostId: null },
    { id: 'b', name: 'otherwork', path: '/home/pw0rld/orca/x', hostId: 'runtime:9b1a' },
    { id: 'c', name: 'other', path: '/srv/y', hostId: 'ssh:box' }
  ]
  assert.equal(pickWorkspace(rows, '')?.id, 'c')
  assert.equal(pickWorkspace(rows.slice(0, 4), '')?.id, 'b')
  assert.equal(pickWorkspace(rows, 'SSH:BOX')?.id, 'c')
  assert.equal(pickWorkspace(rows, 'laptop')?.id, 'a')
  assert.equal(pickWorkspace(rows, 'local')?.id, 'a')
  assert.equal(pickWorkspace(rows, 'nothing'), null)
  assert.equal(pickWorkspace([rows[0], rows[1], rows[2]], ''), null)
})

test('summaries pick the lowest bucket and each profile weekly headroom', () => {
  assert.deepEqual(lowestRemaining(report), { profile: 'work', percent: 0 })
  assert.equal(profileHeadroom(report.profiles[0]), 100)
  assert.equal(profileHeadroom(report.profiles[1]), 0)
  assert.equal(lowestRemaining(null), null)
  assert.equal(toneFor(0, 20), 'danger')
  assert.equal(toneFor(10, 20), 'warning')
  assert.equal(toneFor(50, 20), 'success')
})

test('sorts paired environments by match and recency and picks active non-archived worktree', () => {
  const envs = [
    { id: 'env-old', name: 'old-box', lastUsedAt: 100 },
    { id: 'env-recent', name: 'main-srv', lastUsedAt: 500 },
    { id: 'env-target', name: 'gpu-srv', updatedAt: 200 }
  ]
  assert.deepEqual(
    sortPairedEnvironments(envs).map((e) => e.id),
    ['env-recent', 'env-target', 'env-old']
  )
  assert.equal(sortPairedEnvironments(envs, 'gpu')[0]?.id, 'env-target')

  const worktrees = [
    { id: 'wt-arch', displayName: 'archived-new', path: '/srv/arch', isArchived: true, lastActivityAt: 9999 },
    { id: 'wt-1', displayName: 'master', path: '/srv/master', isArchived: false, lastActivityAt: 200 },
    { id: 'wt-2', displayName: 'otherwork', path: '/srv/otherwork', isArchived: false, lastActivityAt: 800 }
  ]
  assert.equal(pickPairedWorktree(envs[1], worktrees, '')?.id, 'wt-2')
  assert.equal(pickPairedWorktree(envs[1], worktrees, 'master')?.id, 'wt-1')
  assert.equal(pickPairedWorktree(envs[1], worktrees, 'MAIN-SRV')?.id, 'wt-2')
  assert.equal(pickPairedWorktree(envs[1], worktrees, 'nonexistent'), null)
})
