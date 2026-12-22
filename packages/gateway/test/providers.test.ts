import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultEfforts, sortEfforts } from '@adg/protocol'
import { addRouteDefaults, deriveKeyRef, modelRoute, needsSystemRole, providersCapability, RETRY_POLICY, toProviderBalance, toProviderModel, type ProvidersDeps } from '../src/providers.ts'
import type { MethodContext } from '../src/registry.ts'

type Ops = { op: 'set' | 'unset'; path: readonly string[]; value?: unknown }[]

/** In-memory stand-ins for the host's settings, LLM registry and credential services. */
function fakeHost(initial: Record<string, unknown> = {}, active: readonly string[] = []) {
  let user: Record<string, unknown> = structuredClone({ providers: initial })
  let revision = 1
  const writes: Ops[] = []
  const stored = new Map<string, string>()
  const unset: string[] = []
  const discoverCalls: unknown[] = []
  let changed = 0
  const requests: { url: string; authorization: string }[] = []
  let balanceReply = (): Response => Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '110.00', granted_balance: '10.00', topped_up_balance: '100.00' }] })

  const setPath = (root: Record<string, unknown>, path: readonly string[], value: unknown) => {
    let node = root
    for (const key of path.slice(0, -1)) node = (node[key] ??= {}) as Record<string, unknown>
    if (value === undefined) delete node[path.at(-1)!]
    else node[path.at(-1)!] = structuredClone(value)
  }

  const deps: ProvidersDeps = {
    namespace: 'llm-pi-ai',
    settings: {
      writable: true,
      describe: () => [{ ns: 'llm-pi-ai', autoGenerate: false, schema: {}, value: structuredClone(user), user: structuredClone(user), revision, applies: 'live' }],
      mutate: async (_ns, ops, expected) => {
        if (expected !== undefined && expected !== revision) throw Object.assign(new Error('stale'), { code: 'SETTINGS_CONFLICT' })
        writes.push(ops as Ops)
        for (const op of ops) setPath(user, op.path, op.op === 'set' ? op.value : undefined)
        revision += 1
      },
    } as ProvidersDeps['settings'],
    llm: {
      listConfigurableProviders: () => [
        { provider: 'openai', displayName: 'OpenAI', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openai'], declared: false },
        ...Object.keys((user.providers ?? {}) as object).map(provider => ({
          provider, displayName: provider, settingsNs: 'llm-pi-ai', settingsPath: ['providers', provider], declared: true,
        })),
      ],
      listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }, ...active.map(id => ({ id, name: id }))],
      discoverModels: async (_ns, request) => {
        discoverCalls.push(request)
        return [{ id: 'm1', name: 'm1', contextWindow: 128000, inputModalities: ['text', 'image'] }, { id: 'm2' }]
      },
    } as unknown as ProvidersDeps['llm'],
    credentials: () => ({
      describe: async (refs: string[]) => Object.fromEntries(refs.map(ref => [ref, { configured: stored.has(ref), writable: true, ...(stored.has(ref) ? { source: 'file' } : {}) }])),
      set: async (ref: string, value: string) => { stored.set(ref, value) },
      unset: async (ref: string) => { unset.push(ref); stored.delete(ref) },
    }) as never,
    secret: async ref => stored.get(ref),
    fetch: (async (url: string, init: { headers: Record<string, string> }) => {
      requests.push({ url, authorization: init.headers.Authorization! })
      return balanceReply()
    }) as never,
    changed: () => { changed += 1 },
    defaultModel: () => defaultModel,
  }
  let defaultModel: ReturnType<NonNullable<ProvidersDeps['defaultModel']>>
  const capability = providersCapability(deps)
  const call = (method: string, params: unknown) =>
    capability.methods[method]!(params, { signal: new AbortController().signal } as MethodContext) as Promise<any>
  return {
    call, writes, stored, unset, discoverCalls, requests, user: () => user, changed: () => changed, settings: deps.settings,
    setDefault: (value: typeof defaultModel) => { defaultModel = value },
    setBalanceReply: (reply: () => Response) => { balanceReply = reply },
  }
}

const draft = {
  id: 'acme',
  create: true,
  displayName: 'Acme',
  api: 'openai-completions',
  baseURL: 'https://gw.example/v1',
  models: [{ id: 'm1', contextWindow: 128000 }],
}

test('key reference derivation matches the official page', () => {
  assert.equal(deriveKeyRef('acme-gateway'), 'ACME_GATEWAY_API_KEY')
  assert.equal(deriveKeyRef('a1'), 'A1_API_KEY')
})

test('create writes one whole profile, then stores the key under its reference', async () => {
  const host = fakeHost()
  const result = await host.call('providers/save', { ...draft, apiKey: '  sk-test  ', expectedRevision: 1 })
  assert.deepEqual(host.writes, [[{
    op: 'set',
    path: ['providers', 'acme'],
    value: {
      displayName: 'Acme', apiKeyEnv: 'ACME_API_KEY', api: 'openai-completions', baseURL: 'https://gw.example/v1', models: [{ id: 'm1', contextWindow: 128000 }],
      retryPolicy: RETRY_POLICY,
      compat: { supportsDeveloperRole: false },
    },
  }]])
  assert.equal(host.stored.get('ACME_API_KEY'), 'sk-test')
  assert.deepEqual(result, { revision: 2, apiKeyRef: 'ACME_API_KEY' })
  assert.equal(host.changed(), 1)
})

test('a keyless route names no credential reference', async () => {
  const host = fakeHost()
  await host.call('providers/save', draft)
  assert.equal((host.user().providers as any).acme.apiKeyEnv, undefined)
})

test('create refuses an id already in use, including shipped providers', async () => {
  const host = fakeHost()
  await assert.rejects(host.call('providers/save', { ...draft, id: 'openai' }), /already in use/)
  await assert.rejects(host.call('providers/save', { ...draft, id: 'deepseek-official' }), /already in use/)
  assert.equal(host.writes.length, 0)
})

test('edit sets fields one by one so unshown settings survive', async () => {
  const host = fakeHost({ acme: { api: 'openai-completions', baseURL: 'https://old/v1', headers: { 'X-Team': 'a' }, models: [{ id: 'old' }] } })
  await host.call('providers/save', { ...draft, create: false, displayName: '', api: 'anthropic-messages', apiKey: 'sk-new' })
  const acme = (host.user().providers as any).acme
  assert.deepEqual(acme.headers, { 'X-Team': 'a' })
  assert.equal(acme.api, 'anthropic-messages')
  assert.equal(acme.apiKeyEnv, 'ACME_API_KEY')
  assert.deepEqual(acme.models, [{ id: 'm1', contextWindow: 128000 }])
  assert.equal(host.stored.get('ACME_API_KEY'), 'sk-new')
  assert.deepEqual(acme.retryPolicy, RETRY_POLICY, 'an older route gets the retry policy when edited')
})

test('routes saved before the retry policy get it once; a route with its own keeps it', async () => {
  const host = fakeHost({ acme: { api: 'anthropic-messages', models: [] }, own: { api: 'anthropic-messages', models: [], retryPolicy: { mode: 'always' } } })
  assert.equal(await addRouteDefaults(host.settings, 'llm-pi-ai'), 1)
  assert.deepEqual((host.user().providers as any).acme.retryPolicy, RETRY_POLICY)
  assert.deepEqual((host.user().providers as any).own.retryPolicy, { mode: 'always' })
  assert.equal(await addRouteDefaults(host.settings, 'llm-pi-ai'), 0)
})

test('thinking levels follow OpenAI: each model family gets what it takes, any other model all six', () => {
  assert.deepEqual(defaultEfforts('o3-mini'), ['low', 'medium', 'high'])
  assert.deepEqual(defaultEfforts('gpt-5-mini'), ['minimal', 'low', 'medium', 'high'])
  assert.deepEqual(defaultEfforts('gpt-5.1'), ['off', 'low', 'medium', 'high'])
  assert.deepEqual(defaultEfforts('openai/gpt-5.2'), ['off', 'low', 'medium', 'high', 'xhigh'])
  assert.deepEqual(defaultEfforts('gpt-5.1-codex-max'), ['off', 'low', 'medium', 'high', 'xhigh'])
  assert.deepEqual(defaultEfforts('deepseek-v4.1-flash-1214'), ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'])
  assert.deepEqual(sortEfforts(['high', 'off', 'xhigh', 'low']), ['off', 'low', 'high', 'xhigh'])
})

test('models still on the old 不思考 / 低 / 中 / 高 get every level once; a later choice stays', async () => {
  const marker = join(mkdtempSync(join(tmpdir(), 'adg-efforts-')), 'efforts-upgraded')
  const old = { off: null, low: 'low', medium: 'medium', high: 'high' }
  const host = fakeHost({
    relay: { api: 'openai-completions', baseURL: 'https://gw.example/v1', retryPolicy: RETRY_POLICY, compat: { supportsDeveloperRole: false }, models: [
      { id: 'deepseek-v4.1-flash-1214', input: ['text', 'image'], reasoningEfforts: old },
      { id: 'gpt-5.1', reasoningEfforts: old },
      { id: 'own', reasoningEfforts: { low: 'low', high: 'high' } },
      { id: 'plain' },
    ] },
  })
  assert.equal(await addRouteDefaults(host.settings, 'llm-pi-ai', marker), 1)
  const models = (host.user().providers as any).relay.models
  assert.deepEqual(models[0], { id: 'deepseek-v4.1-flash-1214', input: ['text', 'image'], reasoningEfforts: { off: null, minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' } })
  assert.deepEqual(models[1].reasoningEfforts, old, 'GPT-5.1 takes exactly these')
  assert.deepEqual(models[2].reasoningEfforts, { low: 'low', high: 'high' }, 'levels chosen by hand stay')
  assert.deepEqual(models[3], { id: 'plain' })
  assert.ok(existsSync(marker))
  // The person takes 最少 and 很高 off again: the next start leaves it.
  await host.call('providers/save', { ...draft, id: 'relay', create: false, api: 'openai-completions', baseURL: 'https://gw.example/v1', models: [{ id: 'deepseek-v4.1-flash-1214', efforts: ['off', 'low', 'medium', 'high'] }] })
  assert.equal(await addRouteDefaults(host.settings, 'llm-pi-ai', marker), 0)
  assert.deepEqual((host.user().providers as any).relay.models[0].reasoningEfforts, old)
})

test('Chat Completions gateways send the system prompt as system, not developer', async () => {
  const host = fakeHost({
    tokenplus: { api: 'openai-completions', baseURL: 'https://api.tokenplus.cn/v1', models: [], retryPolicy: RETRY_POLICY },
    openai: { api: 'openai-completions', baseURL: 'https://api.openai.com/v1', models: [], retryPolicy: RETRY_POLICY },
    chosen: { api: 'openai-completions', baseURL: 'https://gw.example/v1', models: [], retryPolicy: RETRY_POLICY, compat: { supportsDeveloperRole: true } },
    claude: { api: 'anthropic-messages', baseURL: 'https://gw.example', models: [], retryPolicy: RETRY_POLICY },
  })
  assert.equal(await addRouteDefaults(host.settings, 'llm-pi-ai'), 1)
  const routes = host.user().providers as any
  assert.deepEqual(routes.tokenplus.compat, { supportsDeveloperRole: false })
  assert.equal(routes.openai.compat, undefined, "OpenAI's own API keeps pi-ai's default")
  assert.deepEqual(routes.chosen.compat, { supportsDeveloperRole: true }, 'an explicit choice stays')
  assert.equal(routes.claude.compat, undefined)
  assert.equal(await addRouteDefaults(host.settings, 'llm-pi-ai'), 0)
})

test('an edit onto a Chat Completions gateway sets the system role; other compat survives', async () => {
  const host = fakeHost({ acme: { api: 'anthropic-messages', baseURL: 'https://old', models: [], retryPolicy: RETRY_POLICY, compat: { supportsStore: false } } })
  await host.call('providers/save', { ...draft, create: false })
  assert.deepEqual((host.user().providers as any).acme.compat, { supportsStore: false, supportsDeveloperRole: false })
  assert.equal(needsSystemRole({ api: 'openai-responses', baseURL: 'https://gw.example/v1' }), false)
})

test('a stale revision is refused by the settings service', async () => {
  const host = fakeHost()
  await assert.rejects(host.call('providers/save', { ...draft, expectedRevision: 7 }), (e: { code?: string }) => e.code === 'SETTINGS_CONFLICT')
})

test('list reports user routes with key state, registration and directory facts', async () => {
  const host = fakeHost({ acme: { displayName: 'Acme', api: 'openai-completions', baseURL: 'https://gw/v1', apiKeyEnv: 'ACME_API_KEY', models: [{ id: 'm1' }, { bogus: true }] }, idle: { api: 'anthropic-messages', baseURL: 'https://a', models: [] } }, ['acme'])
  host.stored.set('ACME_API_KEY', 'x')
  const list = await host.call('providers/list', {})
  assert.deepEqual(list.providers.map((p: any) => [p.id, p.active, p.credential?.configured, p.models.length]), [['acme', true, true, 1], ['idle', false, undefined, 0]])
  assert.deepEqual(list.protocols, ['openai-completions', 'openai-responses', 'anthropic-messages'])
  assert.ok(list.taken.includes('openai') && list.taken.includes('acme'))
  assert.equal(JSON.stringify(list).includes('"x"'), false, 'never returns a key')
})

test('remove deletes the route and its key unless another route reads it', async () => {
  const host = fakeHost({
    a: { apiKeyEnv: 'SHARED_API_KEY', api: 'openai-completions', baseURL: 'https://a', models: [{ id: 'x' }] },
    b: { apiKeyEnv: 'SHARED_API_KEY', api: 'openai-completions', baseURL: 'https://b', models: [{ id: 'y' }] },
    c: { apiKeyEnv: 'C_API_KEY', api: 'openai-completions', baseURL: 'https://c', models: [{ id: 'z' }] },
  })
  await host.call('providers/remove', { id: 'a', removeKey: true })
  await host.call('providers/remove', { id: 'c', removeKey: true })
  assert.deepEqual(Object.keys(host.user().providers as object), ['b'])
  assert.deepEqual(host.unset, ['C_API_KEY'])
})

test('discover forwards the draft and normalizes candidates', async () => {
  const host = fakeHost()
  const { models } = await host.call('providers/discover', { api: 'openai-completions', baseURL: 'https://gw/v1', apiKey: ' sk ' })
  assert.deepEqual(host.discoverCalls, [{ api: 'openai-completions', baseURL: 'https://gw/v1', apiKey: 'sk' }])
  assert.deepEqual(models, [{ id: 'm1', contextWindow: 128000, input: ['text', 'image'] }, { id: 'm2' }])
  assert.equal(toProviderModel({ name: 'no id' }), undefined)
})

test('the official route asks DeepSeek for its balance with its own key', async () => {
  const host = fakeHost()
  host.stored.set('DEEPSEEK_API_KEY', 'sk-official')
  const { balance } = await host.call('providers/balance', { provider: 'deepseek-official' })
  assert.deepEqual(balance, { available: true, balances: [{ currency: 'CNY', total: '110.00', granted: '10.00', toppedUp: '100.00' }] })
  assert.deepEqual(host.requests, [{ url: 'https://api.deepseek.com/user/balance', authorization: 'Bearer sk-official' }])
})

test('no key means no balance and no request', async () => {
  const host = fakeHost()
  assert.deepEqual(await host.call('providers/balance', { provider: 'deepseek-official' }), { balance: null })
  assert.deepEqual(host.requests, [])
})

test('a relay key is never sent to DeepSeek', async t => {
  const host = fakeHost({
    relay: { api: 'openai-completions', baseURL: 'https://relay.example/v1', apiKeyEnv: 'RELAY_API_KEY', models: [{ id: 'x' }] },
    lookalike: { api: 'openai-completions', baseURL: 'https://api.deepseek.com.evil.example/v1', apiKeyEnv: 'LOOKALIKE_API_KEY', models: [{ id: 'y' }] },
  })
  host.stored.set('RELAY_API_KEY', 'sk-relay').set('LOOKALIKE_API_KEY', 'sk-look').set('DEEPSEEK_API_KEY', 'sk-relayed')
  assert.deepEqual(await host.call('providers/balance', { provider: 'relay' }), { balance: null })
  assert.deepEqual(await host.call('providers/balance', { provider: 'lookalike' }), { balance: null })
  assert.deepEqual(await host.call('providers/balance', { provider: 'unknown' }), { balance: null })
  // The official route pointed elsewhere by the launch environment.
  process.env.DEEPSEEK_BASE_URL = 'https://relay.example/anthropic'
  t.after(() => { delete process.env.DEEPSEEK_BASE_URL })
  assert.deepEqual(await host.call('providers/balance', { provider: 'deepseek-official' }), { balance: null })
  assert.deepEqual(host.requests, [])
})

test('a custom route on DeepSeek\'s own API uses that route\'s key', async () => {
  const host = fakeHost({ mine: { api: 'openai-completions', baseURL: 'https://api.deepseek.com/v1', apiKeyEnv: 'MINE_API_KEY', models: [{ id: 'x' }] } })
  host.stored.set('MINE_API_KEY', 'sk-mine')
  assert.equal((await host.call('providers/balance', { provider: 'mine' })).balance.balances[0].total, '110.00')
  assert.deepEqual(host.requests, [{ url: 'https://api.deepseek.com/user/balance', authorization: 'Bearer sk-mine' }])
})

test('a failed balance query is an error without the key, never a zero', async () => {
  const host = fakeHost()
  host.stored.set('DEEPSEEK_API_KEY', 'sk-secret')
  const ask = () => host.call('providers/balance', { provider: 'deepseek-official' })
  const refused = (expected: RegExp) => (error: Error) => {
    assert.match(error.message, expected)
    assert.doesNotMatch(JSON.stringify({ message: error.message, ...error }), /sk-secret/)
    return true
  }
  host.setBalanceReply(() => new Response('{}', { status: 401 }))
  await assert.rejects(ask(), refused(/拒绝/))
  host.setBalanceReply(() => new Response('busy', { status: 503 }))
  await assert.rejects(ask(), refused(/503/))
  host.setBalanceReply(() => Response.json({ balance_infos: [] }))
  await assert.rejects(ask(), refused(/看不懂/))
  host.setBalanceReply(() => new Response('<html>', { status: 200 }))
  await assert.rejects(ask(), refused(/看不懂/))
  host.setBalanceReply(() => { throw new Error('offline') })
  await assert.rejects(ask(), refused(/连不上/))
  assert.equal(toProviderBalance(null), undefined)
  assert.equal(toProviderBalance({ is_available: true, balance_infos: [{ currency: 'CNY' }] }), undefined)
})

test('removing the route the default model points at resets the default', async () => {
  const host = fakeHost({ a: { api: 'openai-completions', baseURL: 'https://a', models: [{ id: 'x' }] }, b: { api: 'openai-completions', baseURL: 'https://b', models: [{ id: 'y' }] } })
  const resets: string[] = []
  host.setDefault({ provider: 'a', reset: async () => { resets.push('a') } })
  assert.equal((await host.call('providers/remove', { id: 'b' })).defaultReset, false)
  assert.equal((await host.call('providers/remove', { id: 'a' })).defaultReset, true)
  assert.deepEqual(resets, ['a'])
})

test('thinking levels are saved as reasoningEfforts (off sends none) and read back', async () => {
  const host = fakeHost()
  await host.call('providers/save', { ...draft, models: [{ id: 'm1', efforts: ['off', 'low', 'high'] }] })
  assert.deepEqual((host.user().providers as any).acme.models, [{ id: 'm1', reasoningEfforts: { off: null, low: 'low', high: 'high' } }])
  const listed = await host.call('providers/list', {})
  assert.deepEqual(listed.providers.find((p: { id: string }) => p.id === 'acme').models, [{ id: 'm1', efforts: ['off', 'low', 'high'] }])
})

test('a model is called directly by its own route: address, key and what the route sends for a thinking level', async () => {
  const host = fakeHost()
  await host.call('providers/save', { ...draft, apiKey: 'sk-test', models: [{ id: 'm1', efforts: ['off', 'low'] }] })
  const deps = { settings: host.settings, namespace: 'llm-pi-ai', secret: async (ref: string) => host.stored.get(ref) }
  const base = { api: 'openai-completions', baseURL: 'https://gw.example/v1', key: 'sk-test' }
  assert.deepEqual(await modelRoute(deps, 'acme', 'm1'), { ...base, effort: undefined, off: false })
  assert.deepEqual(await modelRoute(deps, 'acme', 'm1', 'low'), { ...base, effort: 'low', off: false })
  assert.deepEqual(await modelRoute(deps, 'acme', 'm1', 'off'), { ...base, effort: undefined, off: true })
  // A built-in provider has no address of its own here, and a removed one is not there.
  assert.equal(await modelRoute(deps, 'openai', 'm1'), undefined)
  assert.equal(await modelRoute(deps, 'gone', 'm1'), undefined)
  // Without a key: the caller says so, rather than sending none.
  host.stored.clear()
  assert.equal((await modelRoute(deps, 'acme', 'm1'))?.key, undefined)
})
