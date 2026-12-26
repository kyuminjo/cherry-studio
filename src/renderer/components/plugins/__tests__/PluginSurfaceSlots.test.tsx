import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { AgentSessionPluginProvider } from '@cherrystudio/plugin-sdk/host'
import { appLaunchpadPageSlot } from '@cherrystudio/plugin-sdk/ui'
import {
  agentWorkspaceSourceSlot,
  agentSessionSidebarBadgeSlot,
  agentSessionHeaderSlot,
  agentSessionDetailsSlot,
  agentRightPanelSlot
} from '@cherrystudio/plugin-sdk/ui/agent'
import type * as ipc from '@renderer/ipc'
import { composerReplyDraftService } from '@renderer/services/ComposerReplyDraftService'
import { UiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'

const { request, on } = vi.hoisted(() => ({ request: vi.fn(), on: vi.fn() }))
vi.mock('@renderer/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof ipc>()),
  ipcApi: { request, on }
}))
const scope = { sessionId: 'session', workspaceId: 'work', workspacePath: '/repo', isStreaming: false }
const active = {
  id: 'cherry.sample',
  generation: 4,
  revision: 1,
  runtimeState: 'active',
  installState: 'installed-enabled'
}
const declaration = {
  i18n: { 'en-us': { title: 'Review' } },
  settings: {
    titleKey: 'title',
    schema: [{ key: 'pr.draft', type: 'boolean', labelKey: 'draft', defaultValue: false }]
  },
  badge: { id: 'checks', label: 'Checks' },
  summary: { id: 'summary', label: 'Reviews' },
  header: { id: 'new', label: 'New', route: 'new' },
  routes: [
    { id: 'detail', label: 'Detail' },
    { id: 'list', label: 'Inbox', launchpad: true },
    { id: 'new', label: 'New' }
  ]
}
const publication = { kind: 'surfaces', pluginId: active.id, generation: 4, declaration }
const loadSurfaces = () => import('../surfaceModule')
afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

it('publishes the entire group atomically and retracts retired contributions', async () => {
  const host = new UiPluginRegistry()
  const off = vi.fn()
  on.mockReturnValue(off)
  request.mockResolvedValueOnce(publication)
  await host.sync(active, false, loadSurfaces)
  expect(host.getExtensions(agentSessionSidebarBadgeSlot)).toHaveLength(1)
  expect(host.getExtensions(agentSessionHeaderSlot)).toHaveLength(1)
  expect(host.getExtensions(agentSessionDetailsSlot)).toHaveLength(1)
  expect(host.getExtensions(agentRightPanelSlot)).toHaveLength(1)
  expect(host.getExtensions(appLaunchpadPageSlot)).toHaveLength(1)
  expect(host.getApi(active.id)).toBeUndefined()
  expect(host.getSettingsPage(active.id)?.contribution.schema).toEqual(declaration.settings.schema)
  const previous = host.getSnapshot()
  await host.sync({ ...active, revision: 2 }, false, loadSurfaces)
  expect(host.getSnapshot()).toBe(previous)
  request.mockResolvedValueOnce(publication)
  await host.sync({ ...active, revision: 3, generation: 5 }, false, loadSurfaces)
  expect(host.getExtensions(agentSessionDetailsSlot)).toHaveLength(0)
  expect(host.getExtensions(agentRightPanelSlot)).toHaveLength(0)
  expect(host.getExtensions(appLaunchpadPageSlot)).toHaveLength(0)
  expect(host.getSettingsPage(active.id)).toBeUndefined()
  expect(off).toHaveBeenCalledOnce()
})

it('opens only from a valid selection, closes on unmount, and reopens after a crash without replaying the action', async () => {
  const host = new UiPluginRegistry()
  const close = vi.fn()
  const selection = Promise.withResolvers<string>()
  const events = new Map<string, (event: unknown) => void>()
  on.mockImplementation((name, listener) => {
    events.set(name, listener)
    return () => events.delete(name)
  })
  let page = 0
  request.mockImplementation(async (name, body) => {
    if (name === 'plugin.ui_manifest') return publication
    if (name === 'plugin.surface.read')
      return {
        revision: 1,
        refs: ['review'],
        summary: { elements: [{ id: 'a', type: 'Button', props: { label: 'Inspect', actionRef: 'review' } }] }
      }
    if (name === 'plugin.surface.select') return selection.promise
    if (name === 'plugin.page.open')
      return { id: String(++page), src: 'https://plugin.invalid/', partition: 'plugin-page:' + page }
    if (name === 'plugin.page.close') close(body.id)
    return undefined
  })
  await host.sync(active, false, loadSurfaces)
  const Summary = host.getExtensions(agentSessionDetailsSlot)[0].contribution.component
  const panel = host.getExtensions(agentRightPanelSlot)[0].contribution
  const Panel = panel.component!
  const openRightPanel = vi.fn()
  const section = render(
    <AgentSessionPluginProvider scope={scope} actions={{ openRightPanel }}>
      <Summary scope={scope} />
    </AgentSessionPluginProvider>
  )
  fireEvent.click(await section.findByText('Inspect'))
  expect(openRightPanel).not.toHaveBeenCalled()
  await act(async () => selection.resolve('token'))
  expect(openRightPanel).toHaveBeenCalledWith(panel.id)
  const view = render(<Panel active panelId={panel.id} scope={scope} />)
  await waitFor(() => expect(view.container.querySelector('webview')?.getAttribute('partition')).toBe('plugin-page:1'))
  expect(request).toHaveBeenCalledWith(
    'plugin.page.open',
    expect.objectContaining({ route: expect.objectContaining({ kind: 'selection', token: 'token' }) })
  )
  act(() => events.get('plugin.page.closed')!({ id: '1' }))
  expect(view.container.querySelector('webview')).toBeNull()
  expect(page).toBe(1)
  fireEvent.click(within(view.getByRole('alert')).getByRole('button'))
  await waitFor(() => expect(view.container.querySelector('webview')?.getAttribute('partition')).toBe('plugin-page:2'))
  expect(request.mock.calls.filter(([name]) => name === 'plugin.surface.select')).toHaveLength(1)
  view.unmount()
  expect(close).toHaveBeenCalledWith('2')
  section.unmount()
  host.releaseInstallations()
  expect(events.size).toBe(0)
})

it('does not publish a partial group or revive a disabled generation when the renderer module loads late', async () => {
  const host = new UiPluginRegistry()
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof loadSurfaces>>>()
  request.mockResolvedValueOnce(publication)
  const start = vi.fn(() => pending.promise)
  const registering = host.sync(active, false, start)
  await waitFor(() => expect(start).toHaveBeenCalled())
  await host.sync({ ...active, revision: 2, installState: 'installed-disabled' }, false, loadSurfaces)
  pending.resolve(await loadSurfaces())
  await registering
  expect(host.isRegistered(active.id)).toBe(false)
  expect(on).not.toHaveBeenCalled()
  request.mockResolvedValueOnce({
    ...publication,
    declaration: { ...declaration, routes: [declaration.routes[0], declaration.routes[0]] }
  })
  await host.sync({ ...active, revision: 3 }, false, loadSurfaces)
  expect(host.getExtensions(agentSessionSidebarBadgeSlot)).toHaveLength(0)
  expect(host.getExtensions(agentSessionHeaderSlot)).toHaveLength(0)
  expect(on).not.toHaveBeenCalled()
})

it('closes a pending launchpad page if the entry is unmounted before creation finishes', async () => {
  const host = new UiPluginRegistry()
  on.mockReturnValue(() => {})
  const pending = Promise.withResolvers<{ id: string; src: string; partition: string }>()
  request.mockResolvedValueOnce(publication).mockReturnValueOnce(pending.promise).mockResolvedValue(undefined)
  await host.sync(active, false, loadSurfaces)
  const List = host.getExtensions(appLaunchpadPageSlot)[0].contribution.component
  const page = render(<List />)
  expect(request).toHaveBeenCalledWith(
    'plugin.page.open',
    expect.objectContaining({ route: expect.objectContaining({ kind: 'launchpad', route: 'list' }) })
  )
  page.unmount()
  await act(async () => pending.resolve({ id: 'late', src: 'https://plugin.invalid/', partition: 'plugin-page:late' }))
  expect(request).toHaveBeenCalledWith('plugin.page.close', { id: 'late' })
  host.releaseInstallations()
})

it.each(['accept', 'switched', 'gone', 'cancel', 'offline'])(
  'appends a quote only to the original live composer on approval (%s)',
  async (reason) => {
    const { PluginPage } = await import('../PluginPage')
    const events = new Map<string, (event: unknown) => void>()
    on.mockImplementation((name, listener) => {
      events.set(name, listener)
      return () => events.delete(name)
    })
    const pending = Promise.withResolvers<unknown>()
    request.mockImplementation(async (name) => {
      if (name === 'plugin.page.open') return { id: '1', src: 'https://plugin.invalid/', partition: 'plugin-page:1' }
      if (name === 'plugin.page.decide') return pending.promise
      return undefined
    })
    const sink = vi.fn(() => true)
    const remove = composerReplyDraftService.register(null, buildAgentSessionTopicId(scope.sessionId), sink)
    const connected = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(reason !== 'offline')
    try {
      const view = render(
        <PluginPage
          pluginId={active.id}
          generation={4}
          label="review"
          route={{ kind: 'selection', token: 'selection', scope: { ...scope, environmentId: null, locale: 'en-us' } }}
        />
      )
      await waitFor(() => expect(view.container.querySelector('webview')).not.toBeNull())
      const action = { token: 'abc', kind: 'quote', preview: 'A:1' }
      act(() => events.get('plugin.page.pending')!({ id: '2', action }))
      expect(view.queryByText('A:1')).toBeNull()
      act(() => events.get('plugin.page.pending')!({ id: '1', action }))
      expect(view.getByText('A:1')).toBeInTheDocument()
      expect(sink).not.toHaveBeenCalled()
      fireEvent.click(within(view.container).getAllByRole('button')[reason === 'cancel' ? 0 : 1])
      expect(request).toHaveBeenCalledWith('plugin.page.decide', {
        id: '1',
        token: 'abc',
        accept: reason !== 'cancel' && reason !== 'offline'
      })
      if (reason === 'gone') view.unmount()
      await act(async () =>
        pending.resolve({
          kind: 'quote',
          sessionId: reason === 'switched' ? 'elsewhere' : scope.sessionId,
          selectedText: 'A:1'
        })
      )
      if (reason === 'accept') {
        expect(sink).toHaveBeenCalledExactlyOnceWith({ selectedText: 'A:1', text: '' })
      } else expect(sink).not.toHaveBeenCalled()
    } finally {
      remove()
      connected.mockRestore()
    }
  }
)

it('materializes only the selected workspace and relays progress and cancellation by operation ID', async () => {
  const host = new UiPluginRegistry()
  const off = vi.fn()
  on.mockReturnValue(off)
  const workspace = { id: 'clone', label: 'Clone', empty: 'None', search: 'Search', more: 'More' }
  request
    .mockResolvedValueOnce({ ...publication, declaration: { ...declaration, workspace } })
    .mockResolvedValueOnce({ items: [{ token: 'only', label: 'user/project', name: 'project', path: '/repo' }] })
  await host.sync(active, false, loadSurfaces)
  const Source = host.getExtensions(agentWorkspaceSourceSlot)[0].contribution.component
  const change = vi.fn()
  const view = render(<Source disabled={false} onDraftChange={change} />)
  fireEvent.click(await view.findByText('user/project'))
  const draft = change.mock.lastCall![0]
  expect(draft).toMatchObject({ suggestedName: 'project', canSubmit: true, targetPathPreview: '/repo' })
  const controller = new AbortController()
  const reportProgress = vi.fn()
  const result = Promise.withResolvers<unknown>()
  request.mockReturnValueOnce(result.promise).mockResolvedValue(undefined)
  const operation = draft.prepare(controller.signal, {
    operationId: 'active',
    reportProgress,
    signal: controller.signal
  })
  expect(request).toHaveBeenLastCalledWith(
    'plugin.workspace.resolve',
    expect.objectContaining({ token: 'only', operationId: 'active', phase: 'prepare' })
  )
  const progress = on.mock.calls.find(([name]) => name === 'plugin.workspace.progress')![1]
  progress({ pluginId: active.id, generation: 3, operationId: 'active', progress: { percent: 45 } })
  progress({ pluginId: active.id, generation: 4, operationId: 'other', progress: { percent: 60 } })
  progress({ pluginId: active.id, generation: 4, operationId: 'active', progress: { percent: 15 } })
  expect(reportProgress.mock.calls).toEqual([[{ percent: 15 }]])
  controller.abort()
  expect(request).toHaveBeenLastCalledWith('plugin.workspace.cancel', {
    pluginId: active.id,
    generation: 4,
    operationId: 'active'
  })
  result.resolve({ status: 'ready', path: '/repo' })
  await expect(operation).rejects.toThrow()
  expect(off).toHaveBeenCalled()
})
