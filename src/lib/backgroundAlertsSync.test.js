import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import vm from 'node:vm'

// How the app hands its settings to the background runner, and how the runner
// takes them. Until 2026-12 the app called a `putKV` the plugin never had, so
// the runner never received a config and no notification was ever raised with
// the app closed. The mock below therefore only answers the plugin's REAL
// methods — anything else rejects the way Capacitor does on Android.

const native = { value: true }
vi.mock('./nativeAuth', () => ({ isNativeApp: () => native.value }))

const pluginPresent = { value: true }
vi.mock('@capacitor/core', () => ({
  Capacitor: { isPluginAvailable: name => name === 'BackgroundRunner' && pluginPresent.value },
}))

const dispatched = []
const reply = { value: undefined }
vi.mock('@capacitor/background-runner', () => {
  const methods = {
    checkPermissions: async () => ({}),
    requestPermissions: async () => ({}),
    dispatchEvent: async options => { dispatched.push(options); return reply.value },
    addListener: async () => ({ remove: async () => {} }),
    removeNotificationListeners: async () => {},
  }
  return {
    BackgroundRunner: new Proxy({}, {
      get: (_, prop) => methods[prop]
        || (() => Promise.reject(new Error(`"BackgroundRunner.${String(prop)}()" is not implemented on android`))),
    }),
  }
})

const {
  syncBackgroundAlerts,
  clearBackgroundAlerts,
  runnerSeenKeys,
  getRunnerStatus,
  RUNNER_LABEL,
  RUNNER_EVENT,
} = await import('./backgroundAlerts')
const { describeRunnerStatus } = await import('./phoneNotificationStatus')

const runnerSource = readFileSync(resolve(process.cwd(), 'public/runners/notifications.js'), 'utf8')

const syncArgs = (over = {}) => ({
  cards: [{ scryfall_id: '5dd7dd1a-6dd1-43c3-8298-7db703d384a1', foil: false }],
  settings: { price_source: 'cardmarket_trend', notification_key: 'key-1' },
  supabaseUrl: 'https://example.supabase.co',
  anonKey: 'anon',
  priceOf: () => 10,
  seenKeys: [],
  ...over,
})

/** Loads the runner script with a fake store, as the plugin's JS engine would. */
function loadRunner(store = new Map()) {
  const listeners = {}
  const context = {
    addEventListener: (name, fn) => { listeners[name] = fn },
    CapacitorKV: {
      get: key => (store.has(key) ? { value: store.get(key) } : null),
      set: (key, value) => { store.set(key, value) },
    },
    CapacitorNotifications: { schedule: () => {} },
    fetch: () => { throw new Error('a config write must not touch the network') },
    console,
    Date,
  }
  vm.runInNewContext(runnerSource, context)
  const dispatch = (event, args) => new Promise(done => {
    listeners[event](value => done(value), () => done('rejected'), args)
  })
  return { store, dispatch }
}

describe('syncBackgroundAlerts', () => {
  beforeEach(() => { dispatched.length = 0; native.value = true; reply.value = undefined; pluginPresent.value = true })

  // A pre-fix APK still carries a runner, but its listener ignores the config
  // and answers with nothing. Settings has to be able to say so.
  it('reports an old runner when the reply has no seen keys', async () => {
    reply.value = undefined
    await syncBackgroundAlerts(syncArgs())
    expect(getRunnerStatus().state).toBe('old-runner')
    expect(describeRunnerStatus(getRunnerStatus())).toMatch(/latest APK/)
  })

  it('reports a configured runner when the fixed runner answers', async () => {
    reply.value = { seen: '' }
    await syncBackgroundAlerts(syncArgs())
    expect(getRunnerStatus().state).toBe('configured')
  })

  it('reports a missing plugin without dispatching', async () => {
    pluginPresent.value = false
    expect(await syncBackgroundAlerts(syncArgs())).toBeNull()
    expect(dispatched).toHaveLength(0)
    expect(getRunnerStatus().state).toBe('no-plugin')
  })

  it('writes through dispatchEvent, the only way into the runner store', async () => {
    expect(await syncBackgroundAlerts(syncArgs())).toEqual([])
    expect(dispatched).toHaveLength(1)
    const [call] = dispatched
    expect(call.label).toBe(RUNNER_LABEL)
    expect(call.event).toBe(RUNNER_EVENT)
    expect(call.details.config.bgUrl).toBe('https://example.supabase.co')
    expect(call.details.config.bgNotifyKey).toBe('key-1')
    expect(call.details.config.bgWatch).toBe('5dd7dd1a-6dd1-43n')
  })

  it('passes the app-raised alerts across as the runner seen-set', async () => {
    await syncBackgroundAlerts(syncArgs({ seenKeys: ['price:a:2026-12-01:normal'] }))
    expect(dispatched[0].details.config.bgSeen).toBe('price:a:2026-12-01:normal')
  })

  it('returns what the runner says it has already announced', async () => {
    reply.value = { seen: 'price:a:2026-12-01:normal\nprice:b:2026-12-01:foil' }
    expect(await syncBackgroundAlerts(syncArgs())).toEqual([
      'price:a:2026-12-01:normal',
      'price:b:2026-12-01:foil',
    ])
  })

  it('does nothing off native', async () => {
    native.value = false
    expect(await syncBackgroundAlerts(syncArgs())).toBeNull()
    expect(dispatched).toHaveLength(0)
  })

  it('clears every key, including the runner\'s own markers', async () => {
    await clearBackgroundAlerts()
    const { config } = dispatched[0].details
    expect(config.bgUrl).toBe('')
    expect(config.bgSeen).toBe('')
    expect(config.bgSince).toBe('')
  })
})

describe('runnerSeenKeys', () => {
  it('reads a newline blob and tolerates an older runner that answers nothing', () => {
    expect(runnerSeenKeys({ seen: 'a\n\nb' })).toEqual(['a', 'b'])
    expect(runnerSeenKeys(undefined)).toEqual([])
    expect(runnerSeenKeys({})).toEqual([])
  })
})

describe('the runner taking a config', () => {
  it('uses the label and event the Capacitor config registers', () => {
    // An APK runs whatever runner it was built with, and on Android an event the
    // runner does not listen for never resolves — it blocks the thread every
    // plugin call shares. So config writes ride the scheduled event itself.
    const cfg = JSON.parse(readFileSync(resolve(process.cwd(), 'capacitor.config.json'), 'utf8'))
    expect(cfg.plugins.BackgroundRunner.label).toBe(RUNNER_LABEL)
    expect(cfg.plugins.BackgroundRunner.event).toBe(RUNNER_EVENT)
  })

  it('stores the config without running a check', async () => {
    const { store, dispatch } = loadRunner()
    const answer = await dispatch(RUNNER_EVENT, { config: { bgUrl: 'u', bgKey: 'k', bgWatch: 'w' } })
    expect(store.get('bgUrl')).toBe('u')
    expect(store.get('bgKey')).toBe('k')
    expect(answer).toEqual({ seen: '' })
  })

  it('ignores keys it does not own', async () => {
    const { store, dispatch } = loadRunner()
    await dispatch(RUNNER_EVENT, { config: { bgUrl: 'u', somethingElse: 'x' } })
    expect(store.has('somethingElse')).toBe(false)
  })

  it('merges the seen-set rather than forgetting what it announced itself', async () => {
    const { store, dispatch } = loadRunner(new Map([['bgSeen', 'runner-raised']]))
    const answer = await dispatch(RUNNER_EVENT, { config: { bgSeen: 'app-raised' } })
    expect(store.get('bgSeen').split('\n').sort()).toEqual(['app-raised', 'runner-raised'])
    expect(answer.seen).toContain('runner-raised')
  })

  it('still clears the seen-set when told to', async () => {
    const { store, dispatch } = loadRunner(new Map([['bgSeen', 'runner-raised']]))
    await dispatch(RUNNER_EVENT, { config: { bgSeen: '' } })
    expect(store.get('bgSeen')).toBe('')
  })

  it('resolves quietly on a scheduled run with no config', async () => {
    const { dispatch } = loadRunner()
    expect(await dispatch(RUNNER_EVENT, {})).toBeUndefined()
  })
})
