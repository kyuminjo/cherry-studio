import { expect, it, vi } from 'vitest'

import type { SurfaceScope } from '@cherrystudio/plugin-sdk/server'

import en from '../../locales/en-us.json'
import zh from '../../locales/zh-cn.json'
import type { GitHubAdapter } from '../githubAdapter'
import { createReviewSurfaces, type ReviewTarget } from '../surfaces'

const repo = { host: 'github.com', owner: 'CherryHQ', repo: 'studio' }
const scope: SurfaceScope = {
  sessionId: 's',
  workspacePath: '/repo',
  workspaceId: 'w',
  environmentId: null,
  locale: 'en-us'
}
const signal = new AbortController().signal

function fixture() {
  let failed = 2
  const auth = {
    installed: true,
    authenticated: true,
    host: repo.host,
    username: 'alice',
    version: null,
    binaryPath: 'gh'
  }
  const workspace = vi.fn(async () => ({
    ...repo,
    isGitHubRepo: true,
    ghInstalled: true,
    ghAuthenticated: true,
    pr: { number: 42, title: 'Use snapshots', checksFailed: failed, checksPending: 0, checksPassed: 4 }
  }))
  const detail = {
    ...repo,
    number: 42,
    title: 'Use snapshots',
    checks: [],
    headRefOid: 'a'.repeat(40),
    baseRefOid: 'b'.repeat(40)
  }
  const file = { diff: '@@ -1 +1 @@', truncated: false, commitOid: detail.headRefOid }
  const getRepoPullRequestDetail = vi.fn(async (_owner: string, _repo: string, _number: number) => detail)
  const getRepoPullRequestDiff = vi.fn(async () => file)
  const runStackedAction = vi.fn()
  const adapter = {
    runStackedAction,
    getAuthStatus: async () => auth,
    getWorkspaceStatus: workspace,
    getRepoPullRequestDetail,
    getRepoPullRequestDiff
  } as unknown as GitHubAdapter
  const bound = vi.fn(async (): Promise<ReviewTarget[]> => [])
  const surfaces = createReviewSurfaces(adapter, bound, { 'en-us': en, 'zh-cn': zh })
  return {
    adapter,
    auth,
    bound,
    runStackedAction,
    surfaces,
    workspace,
    getRepoPullRequestDetail,
    getRepoPullRequestDiff,
    detail,
    file,
    pass: () => {
      failed = 0
    }
  }
}

it('projects one workspace read into a badge and a GenUI action tied to the exact repository and pull request', async () => {
  const { workspace, surfaces, pass } = fixture()
  const summary = await surfaces.read(scope, signal)
  expect(workspace).toHaveBeenCalledTimes(1)
  expect(summary.badge).toMatchObject({ tone: 'error' })
  const button = summary.summary?.elements.find((node) => node.type === 'Button')
  expect(button?.props).toMatchObject({ actionRef: summary.actions[0].ref })
  expect(summary.actions[0].target).toEqual({ ...repo, number: 42 })
  expect(summary.summary?.elements).toContainEqual(
    expect.objectContaining({ type: 'Badge', props: expect.objectContaining({ tone: 'error' }) })
  )
  pass()
  const next = await surfaces.read({ ...scope, locale: 'zh-cn' }, signal)
  expect(next.badge?.tone).toBe('success')
  expect(next.actions[0]).toEqual(summary.actions[0])
  expect(JSON.stringify(next.summary)).toContain(zh['pr.checks.state.success'])
})
it('discards a missing account and does not query an unrelated repository', async () => {
  const { surfaces, auth, workspace, getRepoPullRequestDetail } = fixture()
  const before = await surfaces.identity(signal)
  auth.authenticated = false
  expect(await surfaces.identity(signal)).not.toBe(before)
  expect((await surfaces.read(scope, signal)).actions).toEqual([])
  expect(workspace).not.toHaveBeenCalled()
  await expect(
    surfaces.readPage!({ route: 'detail', scope, locale: 'en-us', target: { ...repo, number: 42 } }, signal)
  ).rejects.toThrow()
  expect(getRepoPullRequestDetail).not.toHaveBeenCalled()
})
it('reads only the selected pull request and rejects a different repository, head or unpinned diff', async () => {
  const { surfaces, getRepoPullRequestDetail, getRepoPullRequestDiff, file, detail } = fixture()
  const page = () =>
    surfaces.readPage!({ route: 'detail', scope, locale: 'en-us', target: { ...repo, number: 42 } }, signal)
  expect(await page()).toMatchObject({ number: 42, headRefOid: detail.headRefOid, files: [] })
  expect(getRepoPullRequestDetail).toHaveBeenCalledWith('CherryHQ', 'studio', 42, signal, true, 'github.com')
  expect(getRepoPullRequestDiff).toHaveBeenCalledWith('CherryHQ', 'studio', 42, undefined, signal, false, {
    baseRefOid: detail.baseRefOid,
    headRefOid: detail.headRefOid,
    pinnedHost: 'github.com'
  })
  file.commitOid = 'b'.repeat(40)
  await expect(page()).rejects.toThrow()
  detail.repo = 'other'
  await expect(page()).rejects.toThrow()
  expect(getRepoPullRequestDiff).toHaveBeenCalledTimes(2)
})

it('merges only the current account’s session bindings and keeps action references stable when the branch changes', async () => {
  const { bound, surfaces, getRepoPullRequestDetail, detail } = fixture()
  bound.mockResolvedValue([
    { ...repo, number: 42 },
    { ...repo, host: 'other.invalid', number: 43 },
    { ...repo, number: 41 }
  ])
  getRepoPullRequestDetail.mockImplementation(async (_owner: string, _repo: string, number: number) => ({
    ...detail,
    number
  }))
  const branch = await surfaces.read(scope, signal)
  expect(bound).toHaveBeenCalledWith(scope.sessionId, 'github.com::alice')
  expect(branch.actions.map(({ target }) => target.number)).toEqual([42, 41])
  expect(getRepoPullRequestDetail).toHaveBeenCalledTimes(1)
  bound.mockResolvedValue([
    { ...repo, number: 41 },
    { ...repo, number: 42 }
  ])
  const remote = await surfaces.read({ ...scope, workspacePath: null }, signal)
  expect(remote.actions.map(({ target }) => target.number)).toEqual([41, 42])
  expect(remote.actions[1]).toEqual(branch.actions[0])
})

it('keeps the current review actionable when a saved PR disappears, but rejects a complete outage', async () => {
  const { surfaces, bound, getRepoPullRequestDetail } = fixture()
  bound.mockResolvedValue([{ ...repo, number: 41 }])
  getRepoPullRequestDetail.mockRejectedValue(new Error('Inaccessible PR'))
  const result = await surfaces.read(scope, signal)
  expect(result.actions.map(({ target }) => target.number)).toEqual([42])
  expect(result.badge?.tone).toBe('error')
  await expect(surfaces.read({ ...scope, workspacePath: null }, signal)).rejects.toThrow('Inaccessible PR')
  const cancelled = new AbortController()
  getRepoPullRequestDetail.mockImplementationOnce(async () => {
    cancelled.abort(new Error('Session closed'))
    throw new Error('Request cancelled')
  })
  await expect(surfaces.read(scope, cancelled.signal)).rejects.toThrow('Session closed')
})

it('quotes only displayed lines on one side of the issued patch, including the original path on rename', async () => {
  const { surfaces, file, detail } = fixture()
  file.diff = [
    'diff --git a/before.ts b/after.ts',
    'similarity index 88%',
    'rename from before.ts',
    'rename to after.ts',
    '--- a/before.ts',
    '+++ b/after.ts',
    '@@ -5,2 +8,2 @@',
    '-old',
    '+new',
    ' end',
    '@@ -80 +90 @@',
    '-deleted',
    '+inserted'
  ].join('\n')
  const request = { route: 'detail', scope, locale: 'en-us', target: { ...repo, number: 42 } }
  const model = await surfaces.readPage!(request, signal)
  detail.headRefOid = 'c'.repeat(40)
  const quote = (side: string, start: number, end: number) =>
    surfaces.preparePageAction!(request, model, { file: 0, side, start, end }, signal)
  const id = 'github.com/CherryHQ/studio#42 ' + 'b'.repeat(40) + '...' + 'a'.repeat(40)
  expect(await quote('left', 5, 6)).toEqual({ kind: 'quote', preview: id + ' "before.ts" LEFT L5–6\nold\nend' })
  expect(await quote('right', 8, 9)).toEqual({ kind: 'quote', preview: id + ' "after.ts" RIGHT L8–9\nnew\nend' })
  await expect(quote('right', 9, 90)).rejects.toThrow()
  await expect(quote('left', 8, 8)).rejects.toThrow()
  await expect(
    surfaces.preparePageAction!(request, model, { file: 0, side: 'right', start: 8, end: 8, text: 'forged' }, signal)
  ).rejects.toThrow()
})

it('only prepares PR creation for the branch and repository previously issued', async () => {
  const { surfaces, workspace, runStackedAction } = fixture()
  workspace.mockResolvedValue({
    ...(await workspace()),
    branch: 'topic',
    hasUpstream: true,
    targetBranch: 'main'
  } as Awaited<ReturnType<typeof workspace>>)
  const request = { route: 'create', scope, locale: 'en-us', target: {} }
  const model = await surfaces.readPage!(request, signal)
  const intent = { title: 'Fix CI', body: 'What changed', draft: true }
  const command = await surfaces.preparePageAction!(request, model, intent, signal)
  expect(command.preview).toContain('topic → main')
  expect(runStackedAction).not.toHaveBeenCalled()
  if (command.kind !== 'command') throw new Error('Expected PR creation')
  await command.run(signal)
  expect(runStackedAction).toHaveBeenCalledWith(
    expect.objectContaining({
      action: 'create_pr',
      expectedRepo: repo,
      expectedBranch: 'topic',
      baseBranch: 'main',
      prTitle: intent.title,
      prBody: intent.body,
      draft: true
    }),
    signal
  )
  await expect(surfaces.preparePageAction!(request, model, { ...intent, branch: 'main' }, signal)).rejects.toThrow()
  await expect(
    surfaces.preparePageAction!(request, { ...(model as object), ready: false }, intent, signal)
  ).rejects.toThrow()
})

it('lists only current account repositories and pins preflight and clone to the chosen repository', async () => {
  const { adapter, surfaces } = fixture()
  const listing = {
    host: 'github.com',
    viewerLogin: 'Alice',
    items: [{ ...repo, nameWithOwner: 'CherryHQ/studio', localPath: '/studio' }],
    hasMore: true,
    endCursor: 'next',
    stale: false
  }
  const listAccountRepos = vi.fn(async () => listing)
  const preflightCloneRepo = vi.fn(async () => ({ status: 'clone', targetPath: '/studio' }))
  const cloneRepo = vi.fn(async () => ({ path: '/studio', reused: false }))
  Object.assign(adapter, { listAccountRepos, preflightCloneRepo, cloneRepo })
  const { items, next } = await surfaces.workspace!.list('before', signal)
  expect(next).toBe('next')
  expect(listAccountRepos).toHaveBeenCalledWith({ limit: 100, cursor: 'before', force: true }, signal)
  expect(items[0]).toMatchObject({ label: 'CherryHQ/studio', path: '/studio' })
  await expect(items[0].preflight(signal)).resolves.toEqual({ status: 'background' })
  expect(preflightCloneRepo).toHaveBeenCalledWith('CherryHQ', 'studio', signal)
  expect(cloneRepo).not.toHaveBeenCalled()
  const reportProgress = vi.fn()
  await expect(items[0].prepare({ operationId: 'op', signal, reportProgress })).resolves.toBe('/studio')
  expect(cloneRepo).toHaveBeenCalledWith('CherryHQ', 'studio', signal, { onProgress: reportProgress })
  listing.stale = true
  await expect(surfaces.workspace!.list(undefined, signal)).rejects.toThrow()
  listing.stale = false
  listing.viewerLogin = 'bob'
  await expect(surfaces.workspace!.list(undefined, signal)).rejects.toThrow()
})
