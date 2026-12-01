// `orca plugin check` renders the panel once per scenario, each with the worker on a fresh host.
// In check mode (`ORCA_PLUGIN_CHECK_PANELS`), worker.ts skips automatic startup/stale refresh so
// these seeded storage/settings scenarios render deterministically without hitting an unmocked host.
import { defineCheck } from 'orca/testing'

const report = {
  schema: 1,
  host: 'agy-server',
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
            { name: 'Five Hour', window: '5h', remainingPercent: 100, resetTime: '2026-11-30T18:31:00Z' }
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
          buckets: [{ name: 'Weekly', window: 'weekly', remainingPercent: 0, resetTime: '2026-12-05T17:13:19Z' }]
        }
      ]
    },
    { profile: 'old', ok: false, errorKind: 'signed_out', error: 'UNAUTHENTICATED', groups: [] }
  ]
}

const warnReport = {
  schema: 1,
  host: 'agy-server',
  generatedAt: '2026-11-30T12:00:00+00:00',
  profiles: [
    {
      profile: 'low-quota',
      ok: true,
      errorKind: null,
      error: null,
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { name: 'Weekly', window: 'weekly', remainingPercent: 10, resetTime: '2026-12-07T13:31:00Z' },
            { name: 'Five Hour', window: '5h', remainingPercent: 15, resetTime: '2026-11-30T18:31:00Z' }
          ]
        }
      ]
    }
  ]
}

const checkedAt = Date.parse('2026-11-30T12:00:00Z')
const errorAt = Date.parse('2026-11-30T12:10:00Z')

export default defineCheck({
  fresh: {},
  empty: {
    storage: {
      'quota-state': {
        report: { schema: 1, host: 'agy-server', generatedAt: '2026-11-30T12:00:00+00:00', profiles: [] },
        checkedAt,
        errorAt: null,
        error: null,
        refreshing: false,
        source: 'otherwork'
      }
    }
  },
  loaded: {
    storage: {
      'quota-state': { report, checkedAt, errorAt: null, error: null, refreshing: false, source: 'otherwork' }
    }
  },
  refreshing: {
    storage: {
      'quota-state': { report, checkedAt, errorAt: null, error: null, refreshing: true, source: 'otherwork' }
    }
  },
  warn: {
    settings: { warnBelow: 20 },
    storage: {
      'quota-state': {
        report: warnReport,
        checkedAt,
        errorAt: null,
        error: null,
        refreshing: false,
        source: 'SSH:my-server'
      }
    }
  },
  failed: {
    storage: {
      'quota-state': {
        report,
        checkedAt,
        errorAt,
        error: '没有找到远程主机上的工作区',
        refreshing: false,
        source: 'otherwork'
      }
    }
  }
})
