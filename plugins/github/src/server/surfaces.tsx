/** @jsxImportSource @cherrystudio/plugin-sdk/gen-ui */
import * as z from 'zod'

import { genUi, ui } from '@cherrystudio/plugin-sdk/gen-ui'
import type { SurfaceProvider, SurfaceDeclaration, SurfaceSnapshot } from '@cherrystudio/plugin-sdk/server'

import { countPullRequestChecksByState, getGitHubIdentityKey, reviewSettings, sessionOverviewPrKey } from '../review'
import type { GitHubAdapter } from './githubAdapter'
import { quoteReview, reviewFiles } from './reviewDraft'
import { ExpectedGitHubRepoSchema, type PullRequestSummary } from './rpcContract'

export const reviewTarget = ExpectedGitHubRepoSchema.extend({ number: z.int().positive() })
export type ReviewTarget = z.infer<typeof reviewTarget>
const createInput = z.strictObject({
  title: z.string().trim().min(1).max(256),
  body: z.string().max(6000),
  draft: z.boolean()
})
const publishedBranch = ExpectedGitHubRepoSchema.extend({
  branch: z.string().min(1),
  targetBranch: z.string().min(1),
  ready: z.literal(true)
})
type Row = ReviewTarget & Pick<PullRequestSummary, 'title' | 'checksFailed' | 'checksPending' | 'checksPassed'>
type Language = Readonly<Record<string, string>>
type Bindings = (sessionId: string, account: string) => Promise<readonly ReviewTarget[]>

function snapshot(rows: Row[], labels: Language): SurfaceSnapshot {
  if (!rows.length) return { actions: [] }
  const entries = rows.map((row) => {
    const { host, owner, repo, number, checksFailed, checksPending, checksPassed } = row
    const target = { host, owner, repo, number }
    const ref = host + '/' + owner + '/' + repo + '#' + number
    const tone = checksFailed ? 'error' : checksPending ? 'warning' : checksPassed ? 'success' : 'neutral'
    const key = checksFailed ? 'failure' : checksPending ? 'pending' : checksPassed ? 'success' : 'neutral'
    return { row, ref, target, tone, label: labels['pr.checks.state.' + key] } as const
  })
  const worst =
    entries.find((item) => item.tone === 'error') ?? entries.find((item) => item.tone === 'warning') ?? entries[0]
  const count = rows.reduce((n, row) => n + row.checksFailed, 0)
  return {
    badge: {
      tone: worst.tone,
      label: count ? labels['details.pr.checks_failed'].replace('{{count}}', String(count)) : worst.label
    },
    summary: genUi(
      <ui.Table
        id="pulls"
        columns={[
          { key: 'title', label: labels['panel.title'], width: 'fill', overflow: 'truncate', sort: 'text' },
          { key: 'checks', label: labels['pr.checks.section_title'], width: 'content' },
          { key: 'open', label: labels['inbox.title'], width: 'content', sort: 'number' }
        ]}>
        {entries.map(({ ref, row, tone, label }) => (
          <ui.TableRow key={ref} id={ref} data={{ title: row.title, open: row.number }}>
            <ui.Text id={ref + '-title'} text={row.title} />
            <ui.Badge id={ref + '-checks'} label={label} tone={tone} />
            <ui.Button id={ref + '-open'} variant="outline" label={'#' + row.number} actionRef={ref} />
          </ui.TableRow>
        ))}
      </ui.Table>
    ),
    actions: entries.map(({ target, ref }) => ({ ref, target, route: 'detail' }))
  }
}

export function createReviewSurfaces(
  adapter: GitHubAdapter,
  bindings: Bindings,
  i18n: Readonly<Record<string, Language>>
): SurfaceProvider {
  const declaration: SurfaceDeclaration = {
    workspace: {
      id: 'repos',
      label: 'workspace.source.github_repo.label',
      search: 'workspace.source.github_repo.search_placeholder',
      empty: 'workspace.source.github_repo.empty',
      more: 'workspace.source.github_repo.load_more'
    },
    badge: { id: 'pr-status', label: 'sidebar.badge.pr_status.label' },
    summary: { id: 'reviews', label: 'details.pr.list_title' },
    header: { id: 'create', label: 'header.menu.create_pr', route: 'create' },
    routes: [
      { id: 'detail', label: 'panel.title' },
      { id: 'inbox', label: 'inbox.sidebar.title', launchpad: true },
      { id: 'issues', label: 'issues.sidebar.title', launchpad: true },
      { id: 'create', label: 'dialog.create_pr.title' }
    ],
    settings: { titleKey: 'plugin.title', schema: reviewSettings },
    i18n
  }
  const language = (locale: string) => i18n[locale.toLowerCase()] ?? i18n['en-us']
  const auth = async (signal: AbortSignal, force = false) =>
    getGitHubIdentityKey(await adapter.getAuthStatus(signal, force))
  const detail = async (target: ReviewTarget, signal: AbortSignal, force: boolean) => {
    const { owner, repo, number, host } = target
    const result = await adapter.getRepoPullRequestDetail(owner, repo, number, signal, force, host)
    if (
      !result ||
      sessionOverviewPrKey({ ...result, host: result.host ?? host }).toLowerCase() !==
        sessionOverviewPrKey(target).toLowerCase()
    )
      throw new Error('Pull request changed')
    return result
  }
  return {
    declaration,
    workspace: {
      async list(cursor, signal) {
        const account = await auth(signal)
        if (!account) throw new Error('Sign in to GitHub')
        const result = await adapter.listAccountRepos({ cursor, limit: 100, force: true }, signal)
        if (result.stale || !result.viewerLogin || account !== (result.host + '::' + result.viewerLogin).toLowerCase())
          throw new Error('Stale repository list')
        return {
          next: result.hasMore ? (result.endCursor ?? undefined) : undefined,
          items: result.items.map(({ owner, repo, nameWithOwner, localPath, description }) => ({
            name: repo,
            label: nameWithOwner,
            path: localPath,
            description: description?.slice(0, 1024),
            async preflight(signal) {
              const status = await adapter.preflightCloneRepo(owner, repo, signal)
              return status.status === 'ready' ? status : { status: 'background' as const }
            },
            async prepare({ signal, reportProgress }) {
              return (await adapter.cloneRepo(owner, repo, signal, { onProgress: reportProgress })).path
            }
          }))
        }
      }
    },
    async identity(signal, refresh) {
      return (await auth(signal, refresh)) ?? 'signed-out'
    },
    async read(scope, signal) {
      const account = await auth(signal)
      if (!account) return { actions: [] }
      const rows: Row[] = []
      const { workspacePath, sessionId } = scope
      if (workspacePath) {
        const { isGitHubRepo, ghAuthenticated, pr, host, owner, repo } = await adapter.getWorkspaceStatus(
          workspacePath,
          { sessionId, signal }
        )
        if (isGitHubRepo && ghAuthenticated && owner && repo && host && account.startsWith(host + '::') && pr)
          rows.push({ ...pr, host, owner, repo })
      }
      const seen = new Set(rows.map((row) => sessionOverviewPrKey(row).toLowerCase()))
      let unavailable: unknown
      for (const target of await bindings(sessionId, account)) {
        const key = sessionOverviewPrKey(target).toLowerCase()
        if (!account.startsWith(target.host + '::') || seen.has(key)) continue
        seen.add(key)
        try {
          const result = await detail(target, signal, false)
          rows.push({ ...target, title: result.title, ...countPullRequestChecksByState(result.checks) })
        } catch (error) {
          signal.throwIfAborted()
          unavailable = error
        }
      }
      // Keep an available branch review usable. On total failure the host retains its last read-only snapshot.
      if (!rows.length && unavailable) throw unavailable
      return snapshot(rows, language(scope.locale))
    },
    async readPage({ route, scope, target, locale }, signal) {
      const account = await auth(signal, true)
      if (!account) throw new Error('Sign in to GitHub')
      const labels = language(locale)
      if (route === 'inbox')
        return { labels, items: (await adapter.listAccountPullRequests({ force: true }, signal)).items }
      if (route === 'issues') return { labels, items: (await adapter.listAccountIssues({ force: true }, signal)).items }
      if (route === 'create' && scope?.workspacePath) {
        const status = await adapter.getWorkspaceStatus(scope.workspacePath, {
          sessionId: scope.sessionId,
          signal,
          force: true
        })
        if (!status.isGitHubRepo || !status.host || !account.startsWith(status.host + '::'))
          throw new Error('No GitHub repository')
        const { host, owner, repo, branch, prDefaultDraft } = status
        const targetBranch = status.targetBranch || status.defaultBranch
        const ready = Boolean(
          branch &&
          targetBranch &&
          branch !== targetBranch &&
          !status.isDefaultBranch &&
          status.hasUpstream &&
          !status.ahead &&
          !status.behind &&
          !status.hasConflicts
        )
        return { labels, host, owner, repo, branch, targetBranch, prDefaultDraft, ready }
      }
      const selected = reviewTarget.parse(target)
      if (route !== 'detail' || !account.startsWith(selected.host + '::')) throw new Error('Invalid page')
      const { host, owner, repo, number } = selected
      const { baseRefOid, headRefOid, title, body, checks } = await detail(selected, signal, true)
      if (!headRefOid || !baseRefOid) throw new Error('Missing comparison')
      const { commitOid, diff, truncated } = await adapter.getRepoPullRequestDiff(
        owner,
        repo,
        number,
        undefined,
        signal,
        false,
        { baseRefOid, headRefOid, pinnedHost: host }
      )
      if (commitOid !== headRefOid) throw new Error('Comparison advanced')
      const { files, clipped } = reviewFiles(diff)
      return {
        labels,
        ...selected,
        title,
        body,
        checks,
        baseRefOid,
        headRefOid,
        files,
        truncated: truncated || clipped
      }
    },
    async preparePageAction({ route, target, scope, locale }, model, intent) {
      if (route === 'detail' && scope) return quoteReview(reviewTarget.parse(target), model, intent)
      if (route !== 'create' || !scope?.workspacePath) throw new Error('Not a create page')
      const { title, body, draft } = createInput.parse(intent)
      const { host, owner, repo, branch, targetBranch } = publishedBranch.parse(model)
      const workspacePath = scope.workspacePath
      const labels = language(locale)
      const preview = [
        labels['dialog.create_pr.submit'] + (draft ? ' · ' + labels['inbox.filter.menu.draft'] : ''),
        host + '/' + owner + '/' + repo + ' · ' + branch + ' → ' + targetBranch,
        title,
        body
      ].join('\n')
      return {
        kind: 'command',
        preview,
        async run(signal) {
          await adapter.runStackedAction(
            {
              workspacePath,
              sessionId: scope.sessionId,
              action: 'create_pr',
              expectedRepo: { host, owner, repo },
              expectedBranch: branch,
              baseBranch: targetBranch,
              prTitle: title,
              prBody: body,
              draft
            },
            signal
          )
        }
      }
    }
  }
}
