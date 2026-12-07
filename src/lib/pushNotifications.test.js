// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Registering a phone for push. The server half is the send-push function; this
// pins what the app tells the server, and that it never prompts on its own.

const native = { value: true }
vi.mock('./nativeAuth', () => ({ isNativeApp: () => native.value }))

const installed = { value: true }
vi.mock('@capacitor/core', () => ({
  Capacitor: { isPluginAvailable: name => name === 'PushNotifications' && installed.value },
}))

const rpcCalls = []
vi.mock('./supabase', () => ({
  sb: { rpc: async (name, args) => { rpcCalls.push([name, args]); return { error: null } } },
}))

const cleared = { value: 0 }
vi.mock('./backgroundAlerts', () => ({ clearBackgroundAlerts: async () => { cleared.value++ } }))

const listeners = {}
const calls = []
const perm = { receive: 'granted' }
// Shaped like the real Proxy, so a loader that resolves with the plugin hangs.
vi.mock('@capacitor/push-notifications', () => {
  const methods = {
    checkPermissions: async () => ({ receive: perm.receive }),
    requestPermissions: async () => { calls.push('requestPermissions'); return { receive: perm.receive } },
    createChannel: async ch => { calls.push(['createChannel', ch.id, ch.importance]) },
    addListener: async (name, fn) => { listeners[name] = fn; return { remove: async () => {} } },
    register: async () => { calls.push('register') },
    unregister: async () => { calls.push('unregister') },
  }
  return {
    PushNotifications: new Proxy({}, {
      get: (_, prop) => methods[prop] || (() => new Promise(() => {})),
    }),
  }
})

const { startPush, stopPush, pushActiveOnDevice, releaseDeviceNotifications, getPushStatus } = await import('./pushNotifications')
const { describePushStatus } = await import('./phoneNotificationStatus')

describe('startPush', () => {
  beforeEach(() => {
    calls.length = 0
    rpcCalls.length = 0
    native.value = true
    installed.value = true
    perm.receive = 'granted'
    localStorage.clear()
  })

  it('registers, and stores the token on the account once FCM issues it', async () => {
    expect(await startPush()).toBe(true)
    expect(calls).toContain('register')
    expect(calls).toContainEqual(['createChannel', 'social', 4])

    await listeners.registration({ value: 'fcm-token-abcdefghijklmnop' })
    expect(rpcCalls).toEqual([['register_push_token', { p_token: 'fcm-token-abcdefghijklmnop', p_platform: 'android' }]])
    expect(pushActiveOnDevice()).toBe(true)
  })

  it('never prompts — the Settings toggle owns the permission dialog', async () => {
    perm.receive = 'prompt'
    expect(await startPush()).toBe(false)
    expect(calls).not.toContain('requestPermissions')
    expect(calls).not.toContain('register')
  })

  it('does nothing on an APK without the plugin, or on the web', async () => {
    installed.value = false
    expect(await startPush()).toBe(false)
    installed.value = true
    native.value = false
    expect(await startPush()).toBe(false)
    expect(calls).toHaveLength(0)
  })

  it('opens the route a tapped push carries, and nothing off-site', async () => {
    const opened = []
    await startPush({ onOpen: route => opened.push(route) })
    listeners.pushNotificationActionPerformed({ notification: { data: { route: '/d/deck-1' } } })
    listeners.pushNotificationActionPerformed({ notification: { data: { route: 'https://evil.example' } } })
    listeners.pushNotificationActionPerformed({ notification: { data: {} } })
    expect(opened).toEqual(['/d/deck-1'])
  })
})

describe('stopPush and sign-out', () => {
  beforeEach(() => { calls.length = 0; rpcCalls.length = 0; cleared.value = 0; localStorage.clear() })

  it('removes the token from the account and the device', async () => {
    localStorage.setItem('deckloom_push_token', 'fcm-token-abcdefghijklmnop')
    await stopPush()
    expect(rpcCalls).toEqual([['unregister_push_token', { p_token: 'fcm-token-abcdefghijklmnop' }]])
    expect(calls).toContain('unregister')
    expect(pushActiveOnDevice()).toBe(false)
  })

  it('also clears the background runner on sign-out', async () => {
    await releaseDeviceNotifications()
    expect(cleared.value).toBe(1)
  })
})

// Every way registration can fail used to be silent, so a phone with no push
// looked the same whether the APK was old, permission was missing or Firebase
// refused it. Settings shows getPushStatus() so the phone can say which.
describe('push status', () => {
  beforeEach(() => {
    native.value = true
    installed.value = true
    perm.receive = 'granted'
    localStorage.clear()
  })

  it('says the APK is too old when the plugin is missing', async () => {
    installed.value = false
    await startPush()
    expect(getPushStatus().state).toBe('no-plugin')
    expect(describePushStatus(getPushStatus())).toMatch(/latest APK/)
  })

  it('says permission is missing', async () => {
    perm.receive = 'denied'
    await startPush()
    expect(getPushStatus().state).toBe('no-permission')
  })

  it('reports a Firebase registration error with its message', async () => {
    await startPush()
    await listeners.registrationError({ error: 'SERVICE_NOT_AVAILABLE' })
    expect(getPushStatus()).toEqual({ state: 'error', detail: 'Firebase: SERVICE_NOT_AVAILABLE' })
  })

  it('is registered only once the server has the token', async () => {
    await startPush()
    expect(getPushStatus().state).toBe('registering')
    await listeners.registration({ value: 'fcm-token-abcdefghijklmnop' })
    expect(getPushStatus().state).toBe('registered')
  })
})
