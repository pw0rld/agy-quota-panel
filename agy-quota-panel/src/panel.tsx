// No build step: Orca strips the types and compiles the JSX when the panel loads.
import {
  atom,
  Badge,
  Callout,
  Card,
  EmptyState,
  IconButton,
  plugin,
  Progress,
  read,
  RelativeTime,
  Row,
  set,
  settings,
  Spinner,
  Stack,
  Text,
  type PanelContext
} from 'orca'
import type { QuotaState } from './protocol'
import {
  ERROR_TEXT,
  formatPercent,
  profileHeadroom,
  resetAt,
  toneFor,
  windowLabel,
  type ProfileUsage
} from './usage'

const state = atom<QuotaState | null>(null)
const warnBelow = atom(20)
const requestError = atom<string | null>(null)

async function refresh(): Promise<void> {
  set(requestError, null)
  try {
    set(state, await plugin.request('quota.refresh', undefined, { timeoutMs: 120_000 }))
  } catch (error) {
    set(requestError, error instanceof Error ? error.message : String(error))
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('quota.changed', (payload) => {
      set(requestError, null)
      set(state, payload)
    })
  )
  void settings.get('warnBelow').then((value) => {
    if (typeof value === 'number') set(warnBelow, value)
  })
  ctx.subscriptions.push(
    settings.onDidChange(({ key }) => {
      if (key !== 'warnBelow') return
      void settings.get('warnBelow').then((value) => typeof value === 'number' && set(warnBelow, value))
    })
  )
  plugin
    .request('quota.get')
    .then((answer) => set(state, answer))
    .catch((error) => set(requestError, error instanceof Error ? error.message : String(error)))
}

function ProfileCard({ profile, warn }: { profile: ProfileUsage; warn: number }) {
  if (!profile.ok) {
    const template = (profile.errorKind && ERROR_TEXT[profile.errorKind]) || ERROR_TEXT.error
    const hint = template.replace('<账号>', profile.profile)
    return (
      <Card title={profile.profile}>
        <Stack gap="xs">
          <Text tone="danger">{hint}</Text>
          {profile.error ? (
            <Text muted size="xs">
              {profile.error}
            </Text>
          ) : null}
        </Stack>
      </Card>
    )
  }
  const headroom = profileHeadroom(profile)
  return (
    <Card title={profile.profile}>
      <Stack gap="sm">
        {headroom !== null ? (
          <Row gap="xs">
            <Badge tone={toneFor(headroom, warn)}>
              {headroom > 0 ? `每周最多剩 ${formatPercent(headroom)}` : '每周额度已用完'}
            </Badge>
          </Row>
        ) : null}
        {profile.groups.map((group) => (
          <Stack key={group.name} gap="xs">
            <Text weight="medium" size="sm">
              {group.name}
            </Text>
            {group.buckets.map((bucket) => {
              const at = resetAt(bucket)
              return (
                <Stack key={`${bucket.window ?? ''}:${bucket.name}`} gap="none">
                  <Row justify="between">
                    <Text size="xs">{windowLabel(bucket)}</Text>
                    <Text size="xs" tone={toneFor(bucket.remainingPercent, warn)}>
                      剩余 {formatPercent(bucket.remainingPercent)}
                    </Text>
                  </Row>
                  <Progress
                    label={`${profile.profile} ${group.name} ${windowLabel(bucket)} 剩余`}
                    labelHidden
                    value={bucket.remainingPercent}
                  />
                  {at !== null ? (
                    <Text muted size="xs">
                      重置 <RelativeTime at={at} />
                    </Text>
                  ) : null}
                </Stack>
              )
            })}
          </Stack>
        ))}
      </Stack>
    </Card>
  )
}

export default function Panel() {
  const current = read(state)
  const warn = read(warnBelow)
  const failure = read(requestError)
  const refreshing = current?.refreshing ?? false

  return (
    <Stack gap="md">
      <Row justify="between">
        <Text weight="semibold">AGY 账号额度</Text>
        <Row gap="xs">
          {refreshing ? <Spinner label="正在刷新" labelHidden /> : null}
          <IconButton icon="refresh" label="刷新" tooltip="立即刷新" disabled={refreshing} onPress={refresh} />
        </Row>
      </Row>

      {failure ? (
        <Callout tone="danger" title="插件后台没有响应">
          {failure}
        </Callout>
      ) : null}
      {current?.error ? (
        <Callout tone="warning" title="上次刷新失败">
          <Stack gap="xs">
            <Text>{current.error}</Text>
            {current.errorAt ? (
              <Text muted size="xs">
                失败于 <RelativeTime at={current.errorAt} />
              </Text>
            ) : null}
          </Stack>
        </Callout>
      ) : null}

      {!current || !current.report ? (
        refreshing || !current ? (
          <EmptyState title="正在读取额度…" description="第一次读取需要十秒左右。" icon="gauge" />
        ) : (
          <EmptyState title="还没有额度数据" description="点右上角的刷新按钮重试。" icon="gauge" />
        )
      ) : current.report.profiles.length === 0 ? (
        <EmptyState title="服务器上没有 agy-profile 账号" icon="gauge" />
      ) : (
        <Stack gap="sm">
          {current.report.profiles.map((profile) => (
            <ProfileCard key={profile.profile} profile={profile} warn={warn} />
          ))}
        </Stack>
      )}

      {current?.checkedAt ? (
        <Text muted size="xs">
          {current.report?.host ? `${current.report.host} · ` : ''}
          {current.source ? `${current.source} · ` : ''}更新于 <RelativeTime at={current.checkedAt} />
        </Text>
      ) : null}
    </Stack>
  )
}
