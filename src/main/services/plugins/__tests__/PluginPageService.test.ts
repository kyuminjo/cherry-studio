import { EventEmitter } from 'node:events'

import { session, webContents } from 'electron'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { application } from '@application'
import type { SurfaceWorkspaceChoice, SurfaceWorkspaceSource } from '@cherrystudio/plugin-sdk/server'
import { BaseService, Emitter } from '@main/core/lifecycle'
import { pluginHandlers } from '@main/ipc/handlers/plugin'

import { PluginPageService } from '../PluginPageService'
import { PluginRegistryService } from '../PluginRegistryService'
import { SurfacePublication } from '../SurfacePublication'

let service: PluginPageService
const owner = () => Object.assign(new EventEmitter(), { isDestroyed: () => false })
const input = {
  pluginId: 'cherry.demo',
  generation: 4,
  dark: true,
  route: { kind: 'launchpad' as const, route: 'list', locale: 'en-us' }
}
const caller = { senderId: 'one' }
const open = () => pluginHandlers['plugin.page.open'](input, caller)

beforeEach(async () => {
  BaseService.resetInstances()
  service = new PluginPageService()
})
afterEach(async () => {
  await service._doStop()
  vi.restoreAllMocks()
})

async function fixture(workspace?: SurfaceWorkspaceSource) {
  const run = vi.fn(async (_signal: AbortSignal) => {})
  const preparePageAction = vi.fn(async () => ({ kind: 'command' as const, preview: 'Create example', run }))
  const identity = vi.fn(async () => 'a')
  const primary = owner()
  const secondary = owner()
  const release = new Emitter<{ id: string }>()
  const send = vi.fn()
  const readPage = vi.fn(async () => ({ count: 42 }))
  const publication = new SurfacePublication(
    {
      workspace,
      declaration: {
        workspace: workspace
          ? { id: 'clone', label: 'Clone', search: 'Search', more: 'More', empty: 'None' }
          : undefined,
        routes: [{ id: 'list', label: 'List', launchpad: true }]
      },
      identity,
      preparePageAction,
      read: async () => ({ actions: [] }),
      readPage
    },
    new Map([['list', '<p>my page</p>']])
  )
  const registry = new PluginRegistryService()
  vi.spyOn(registry, 'getSurfaces').mockImplementation((id, generation) =>
    id === input.pluginId && generation === input.generation ? publication : undefined
  )
  vi.spyOn(registry, 'runPluginOperation').mockImplementation(async (pluginId, run, signal) =>
    run({ pluginId, generation: 4, requestId: 'test', signal: signal ?? new AbortController().signal })
  )
  vi.spyOn(application, 'get').mockImplementation((name) => {
    if (name === 'PluginPageService') return service
    if (name === 'PluginRegistryService') return registry
    if (name === 'IpcApiService') return { send } as never
    if (name === 'WindowManager')
      return {
        getWindow: (id: string) => ({ isDestroyed: () => false, webContents: id === 'one' ? primary : secondary }),
        onWindowDestroyed: release.event,
        onWindowReleasedToPool: release.event
      } as never
    throw new Error(name)
  })
  vi.mocked(webContents.getAllWebContents).mockReturnValue([primary, secondary] as never)
  await service._doInit()
  const page = await open()
  const scope = session.fromPartition(page.partition)
  const guest = Object.assign(owner(), {
    session: scope,
    setWindowOpenHandler: vi.fn(),
    setWebRTCIPHandlingPolicy: vi.fn(),
    close: vi.fn()
  })
  function attach(host = primary, extra = {}) {
    const event = { preventDefault: vi.fn() }
    const prefs = { preload: 'inherited' }
    host.emit('will-attach-webview', event, prefs, { ...page, ...extra })
    if (!event.preventDefault.mock.calls.length) host.emit('did-attach-webview', {}, guest)
    return { blocked: event.preventDefault.mock.calls.length > 0, prefs }
  }
  const serve = vi.mocked(scope.protocol.handle).mock.calls[0][1]
  return {
    preparePageAction,
    run,
    identity,
    page,
    primary,
    secondary,
    attach,
    guest,
    send,
    publication,
    readPage,
    release,
    serve,
    scope
  }
}

it('grants one sandboxed attachment to the issuing window and serves only the packaged document and model', async () => {
  const { page, primary, secondary, attach, serve, readPage } = await fixture()
  expect(attach(secondary).blocked).toBe(true)
  for (const extra of [
    { src: 'https://other.invalid/' },
    { webpreferences: 'x' },
    { preload: 'x' },
    { allowpopups: true }
  ])
    expect(attach(primary, extra).blocked).toBe(true)
  const { blocked, prefs } = attach()
  expect(blocked).toBe(false)
  expect(prefs).toMatchObject({
    sandbox: true,
    nodeIntegration: false,
    webviewTag: false,
    webSecurity: true,
    contextIsolation: true
  })
  expect(prefs).not.toHaveProperty('preload')
  expect(attach().blocked).toBe(true)
  const html = await serve(new Request(page.src))
  expect(await html.text()).toBe('<p>my page</p>')
  expect(html.headers.get('Content-Security-Policy')).toContain("default-src 'none'")
  expect((await serve(new Request('https://other.invalid/model'))).status).toBe(403)
  expect((await serve(new Request(page.src + 'model', { method: 'POST' }))).status).toBe(403)
  expect(readPage).not.toHaveBeenCalled()
  const model = await serve(new Request(page.src + 'model'))
  expect(await model.json()).toEqual({
    modelId: expect.any(String),
    locale: 'en-us',
    dark: true,
    route: 'list',
    data: { count: 42 }
  })
  await expect(pluginHandlers['plugin.page.open']({ ...input, generation: 3 }, caller)).rejects.toThrow()
})
it.each(['pool', 'retire', 'crash', 'close'])('releases the guest and page reader on %s', async (reason) => {
  const { page, attach, guest, send, publication, release, scope } = await fixture()
  attach()
  await pluginHandlers['plugin.page.close']({ id: page.id }, { senderId: 'two' })
  expect(guest.close).not.toHaveBeenCalled()
  if (reason === 'pool') release.fire({ id: 'one' })
  if (reason === 'retire') publication.dispose()
  if (reason === 'crash') guest.emit('render-process-gone')
  if (reason === 'close') await pluginHandlers['plugin.page.close']({ id: page.id }, caller)
  expect(guest.close).toHaveBeenCalledOnce()
  expect(scope.protocol.unhandle).toHaveBeenCalledWith('https')
  expect(send).toHaveBeenCalledWith('one', 'plugin.page.closed', { id: page.id })
  expect(attach().blocked).toBe(true)
})

async function pageActions() {
  const f = await fixture()
  f.attach()
  const read = async () => (await (await f.serve(new Request(f.page.src + 'model'))).json()).modelId
  const modelId = await read()
  const propose = (id = modelId, intent: unknown = { title: 'example' }) =>
    f.serve(
      new Request(f.page.src + 'intent', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ modelId: id, intent })
      })
    )
  return { ...f, read, propose }
}

it('requires a separate one-shot decision from the owner for the exact model shown to the guest', async () => {
  const { page, propose, send, preparePageAction, run, read } = await pageActions()
  expect((await propose('stale')).status).toBe(403)
  expect((await propose(undefined, 'x'.repeat(35000))).status).toBe(403)
  expect(preparePageAction).not.toHaveBeenCalled()
  expect((await propose()).status).toBe(202)
  expect(preparePageAction).toHaveBeenCalledWith(
    expect.objectContaining({ route: 'list' }),
    { count: 42 },
    { title: 'example' },
    expect.any(AbortSignal)
  )
  expect(send).toHaveBeenCalledWith('one', 'plugin.page.pending', {
    id: page.id,
    action: { token: expect.any(String), kind: 'command', preview: 'Create example' }
  })
  const decide = { id: page.id, token: send.mock.calls.at(-1)![2].action.token, accept: true }
  await expect(pluginHandlers['plugin.page.decide'](decide, { senderId: 'two' })).rejects.toThrow()
  expect(run).not.toHaveBeenCalled()
  await expect(pluginHandlers['plugin.page.decide'](decide, caller)).resolves.toEqual({ kind: 'done' })
  await expect(pluginHandlers['plugin.page.decide'](decide, caller)).rejects.toThrow()
  expect(run).toHaveBeenCalledOnce()
  await read()
  expect((await propose()).status).toBe(403)
})

it.each(['account', 'crash', 'refresh', 'cancel', 'retire'])(
  'forgets an unaccepted operation on %s',
  async (reason) => {
    const { page, propose, send, run, guest, identity, read, publication } = await pageActions()
    expect((await propose()).status).toBe(202)
    const decide = { id: page.id, token: send.mock.calls.at(-1)![2].action.token, accept: true }
    if (reason === 'account') identity.mockResolvedValue('b')
    if (reason === 'crash') guest.emit('render-process-gone')
    if (reason === 'refresh') await read()
    if (reason === 'cancel') await pluginHandlers['plugin.page.decide']({ ...decide, accept: false }, caller)
    if (reason === 'retire') publication.dispose()
    await expect(pluginHandlers['plugin.page.decide'](decide, caller)).rejects.toThrow()
    expect(run).not.toHaveBeenCalled()
  }
)

it('scopes parallel work to a window, validates the selection and stops forwarding after cancellation', async () => {
  const pending = [Promise.withResolvers<string>(), Promise.withResolvers<string>()]
  const ready = vi.fn(async () => ({ status: 'ready' as const, path: '/existing' }))
  const prepare = vi.fn<SurfaceWorkspaceChoice['prepare']>(({ operationId, signal, reportProgress }) => {
    const task = pending[Number(operationId)]
    reportProgress({ statusLine: 'fetch ' + operationId, percent: 25 })
    signal.addEventListener('abort', () => task.reject(signal.reason), { once: true })
    return task.promise
  })
  const { send, identity } = await fixture({
    list: async () => ({
      items: ['a', 'b'].map((name) => ({ name, label: name, path: '/' + name, preflight: ready, prepare }))
    })
  })
  const owner = { pluginId: input.pluginId, generation: 4 }
  const other = { senderId: 'two' }
  const { items } = await pluginHandlers['plugin.workspace.list'](owner, caller)
  const resolve = pluginHandlers['plugin.workspace.resolve']
  const cancel = pluginHandlers['plugin.workspace.cancel']
  const first = { ...owner, operationId: '0', token: items[0].token, phase: 'prepare' as const }
  await expect(resolve(first, other)).rejects.toThrow()
  await expect(resolve({ ...first, phase: 'preflight' }, caller)).resolves.toEqual({
    status: 'ready',
    path: '/existing'
  })
  expect(prepare).not.toHaveBeenCalled()
  const zero = resolve(first, caller)
  const one = resolve({ ...first, operationId: '1', token: items[1].token }, caller)
  await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(2))
  await expect(resolve(first, caller)).rejects.toThrow()
  await cancel({ ...owner, operationId: '0' }, other)
  expect(prepare.mock.calls[0][0].signal.aborted).toBe(false)
  const rejected = expect(zero).rejects.toThrow()
  await cancel({ ...owner, operationId: '0' }, caller)
  await rejected
  pending[1].resolve('/b')
  await expect(one).resolves.toEqual({ status: 'ready', path: '/b' })
  for (const [op] of prepare.mock.calls) op.reportProgress({ percent: 100 })
  expect(send.mock.calls).toEqual(
    ['0', '1'].map((operationId) => [
      'one',
      'plugin.workspace.progress',
      { ...owner, operationId, progress: { statusLine: 'fetch ' + operationId, percent: 25 } }
    ])
  )
  identity.mockResolvedValue('b')
  await expect(resolve({ ...first, phase: 'preflight' }, caller)).rejects.toThrow()
  expect(ready).toHaveBeenCalledTimes(1)
})
