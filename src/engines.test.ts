// Moving between engines that are used up. A stand-in for Kothar here picks the engine as Kothar's model choice does:
// the first in the chat's list that isn't skipped, or, with all of them skipped, the first anyway.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ExtensionAccount } from '@kothar/extension-api'
import { createAccountRotation, PAST_RESET_MS, UNKNOWN_RESET_MS, WAKE } from './index.ts'

const HOUR = 60 * 60_000
const MINUTE = 60_000

beforeEach(() => void vi.useFakeTimers({ now: Date.parse('2026-11-08T09:00:00Z') }))
afterEach(() => void vi.useRealTimers())

// list: the chat's model list, one engine each. accounts: the engines that keep accounts, by name; the rest keep none.
function kothar(list: string[], accounts: Record<string, string[]> = {}, files = new Map<string, string>()) {
  const skips = new Map<string, number>()
  const active = new Map(Object.entries(accounts).map(([engine, ids]) => [engine, ids[0]!]))
  // When each engine, or `engine:account`, says its limit resets; null: it doesn't say.
  const limits = new Map<string, number | null>()
  const extra: ExtensionAccount[] = []
  const notes: { text: string; replaces: boolean }[] = []
  const ran: string[] = []
  const errors: string[] = []
  const values = { nextModel: true }
  // Whether a turn writes something before its limit, and whether the engine's own limit holds the chat (Reconnect).
  const how = { output: false }
  let status = 'idle'
  const runEngine = () => {
    for (const [engine, until] of skips) if (until <= Date.now()) skips.delete(engine)
    return list.find((engine) => !skips.has(engine)) ?? list[0]!
  }
  const accountsOf = (engine: string) => {
    if (!accounts[engine]) return undefined
    const own = accounts[engine].map((id) => ({ id, name: id, signedIn: true }))
    return { engine, active: active.get(engine)!, accounts: [...own, ...extra.filter(() => engine === 'codex')] }
  }
  let turns = 0
  const run = (continued: boolean) => {
    if (++turns > 30) throw new Error('It goes back and forth for good')
    const engine = runEngine()
    const account = active.get(engine)
    const chat = { id: 'c1', name: 'Space', engine }
    status = 'running'
    ran.push(`${account ? `${engine}:${account}` : engine}${continued ? ' (continued)' : ''}`)
    extension.onTurnStarted!({ chat, text: 'Hi', continued } as never, context)
    extension.onTurnSent!({ kind: 'turn', chat, engine, account } as never, context)
    const resets = limits.get(account ? `${engine}:${account}` : engine)
    if (resets === undefined || (resets !== null && resets > 0 && resets <= Date.now() && !stale)) {
      setStatus('idle')
      return void extension.onTurnCompleted!({ chat } as never, context)
    }
    extension.onTurnCompleted!({ chat, error: 'Out of usage' } as never, context)
    setStatus('waiting')
    extension.onLimitReached!(
      { chat, engine, account, message: 'Out of usage', output: how.output, ...(resets !== null && { resetsAt: new Date(resets).toISOString() }) } as never,
      context,
    )
  }
  let stale = false
  const setStatus = (to: string) => {
    status = to
    extension.onStatusChanged!(host.chat() as never, to as never, context)
  }
  const host = {
    accounts: accountsOf,
    useAccount: (engine: string, id: string) => void active.set(engine, id),
    skipEngine: (engine: string, until: string) => void skips.set(engine, Date.parse(until)),
    storage: { read: (name: string) => files.get(name), write: (name: string, text: string) => void files.set(name, text) },
    note: (_chat: string, text: string, options?: { replacesError?: boolean }) => void notes.push({ text, replaces: options?.replacesError === true }),
    retry: () => (setStatus('idle'), run(false)),
    continue: () => (setStatus('idle'), run(true)),
    chat: () => ({ id: 'c1', name: 'Space', engine: list[0], runEngine: runEngine(), model: 'model', status }),
    time: { ahead: (at: number) => `T+${(at - start) / HOUR}h`, reset: (at: number) => `at T+${(at - start) / HOUR}h` },
    error: (text: string) => void errors.push(text),
  }
  const start = Date.parse('2026-11-08T09:00:00Z')
  const context = { host, values } as never
  const extension = createAccountRotation()
  return {
    files, limits, notes, ran, errors, values, how, extra, extension, context, setStatus,
    texts: () => notes.map((n) => n.text),
    // The engine keeps giving a reset time that has already passed.
    staleReset: () => void (stale = true),
    send: () => run(false),
    clear: () => (notes.splice(0), ran.splice(0)),
  }
}

it('says so once when every engine is used up, with the first reset, and moves to none of them', () => {
  const t = kothar(['claude-code', 'codex'], { 'claude-code': ['a', 'b'], codex: ['c'] })
  t.limits.set('claude-code:a', Date.now() + 2 * HOUR).set('claude-code:b', Date.now() + 3 * HOUR)
  t.send()
  expect(t.ran).toEqual(['claude-code:a', 'claude-code:b', 'codex:c'])
  t.clear()
  t.limits.set('codex:c', Date.now() + 5 * HOUR)
  t.send()
  expect(t.ran).toEqual(['codex:c'])
  expect(t.notes).toEqual([{ text: 'Codex and Claude Code have both hit their usage limits. Claude Code resets first, at T+2h. This chat carries on a minute later.', replaces: true }])
})

it('still knows after a restart which engines are used up', () => {
  const before = kothar(['claude-code', 'codex'])
  before.limits.set('claude-code', Date.now() + 2 * HOUR).set('codex', Date.now() + 5 * HOUR)
  before.send()
  const t = kothar(['claude-code', 'codex'], {}, before.files)
  t.limits.set('claude-code', Date.now() + 2 * HOUR).set('codex', Date.now() + 5 * HOUR)
  t.send()
  // Kothar itself forgot its skips, so Claude Code is tried once; nothing is passed on to Codex.
  expect(t.ran).toEqual(['claude-code'])
  expect(t.texts()).toEqual(['Claude Code and Codex have both hit their usage limits. Claude Code resets first, at T+2h. This chat carries on a minute later.'])
})

it('tries each of several engines once, passing over the used-up ones to a free one', () => {
  const t = kothar(['claude-code', 'codex', 'opencode'])
  t.limits.set('claude-code', Date.now() + 3 * HOUR).set('codex', Date.now() + 2 * HOUR)
  t.send()
  expect(t.ran).toEqual(['claude-code', 'codex', 'opencode'])
  // After a restart Codex is passed over, though Kothar would pick it.
  const again = kothar(['claude-code', 'codex', 'opencode'], {}, t.files)
  again.limits.set('claude-code', Date.now() + 3 * HOUR)
  again.send()
  expect(again.ran).toEqual(['claude-code', 'opencode'])
  t.clear()
  t.limits.set('opencode', Date.now() + 4 * HOUR)
  t.send()
  expect(t.ran).toEqual(['opencode'])
  expect(t.texts()).toEqual(['OpenCode, Claude Code and Codex have all hit their usage limits. Codex resets first, at T+2h. This chat carries on a minute later.'])
})

it('moves back to an engine once its limit has reset', () => {
  const t = kothar(['claude-code', 'codex'])
  t.limits.set('claude-code', Date.now() + HOUR)
  t.send()
  t.clear()
  vi.setSystemTime(Date.now() + 2 * HOUR)
  t.limits.set('claude-code', Date.now() + HOUR)
  t.send()
  expect(t.ran).toEqual(['claude-code', 'codex'])
  t.clear()
  // Claude Code's second limit has reset by the time Codex runs out.
  t.limits.delete('claude-code')
  t.limits.set('codex', Date.now() + 9 * HOUR)
  t.send()
  expect(t.texts()).toEqual(['Codex and Claude Code have both hit their usage limits. Claude Code resets first, at T+3h. This chat carries on a minute later.'])
  t.clear()
  vi.advanceTimersByTime(HOUR + WAKE.margin)
  expect(t.ran).toEqual(['claude-code'])
})

it('counts an engine whose limit lifted early once a turn finishes on it, with accounts or without', () => {
  for (const accounts of [{}, { 'claude-code': ['a'], codex: ['c'] }] as Record<string, string[]>[]) {
    const t = kothar(['claude-code', 'codex'], accounts)
    const key = (engine: string) => (accounts[engine] ? `${engine}:${accounts[engine][0]}` : engine)
    t.limits.set(key('claude-code'), Date.now() + 90 * HOUR).set(key('codex'), Date.now() + 80 * HOUR)
    t.send()
    t.clear()
    // Both are skipped, so Kothar tries the first anyway, and it works: the user upgraded.
    t.limits.delete(key('claude-code'))
    t.send()
    expect(t.ran).toEqual([key('claude-code')])
    t.limits.set(key('claude-code'), Date.now() + 90 * HOUR)
    t.limits.delete(key('codex'))
    t.clear()
    t.send()
    // Codex hasn't shown it works again, so it's still passed over.
    expect(t.ran).toEqual([key('claude-code')])
  }
})

it('uses an account added since the engine was used up', () => {
  const t = kothar(['claude-code', 'codex'], { 'claude-code': ['a'], codex: ['c'] })
  t.limits.set('claude-code:a', Date.now() + 9 * HOUR).set('codex:c', Date.now() + 8 * HOUR)
  t.send()
  t.clear()
  t.extra.push({ id: 'new', name: 'new', signedIn: true })
  t.send()
  expect(t.ran).toEqual(['claude-code:a', 'codex:c', 'codex:new'])
})

it('leaves the limit’s own line alone with one engine in the list, and when moving to the next model is off', () => {
  const one = kothar(['codex'])
  one.limits.set('codex', Date.now() + HOUR)
  one.send()
  expect(one).toMatchObject({ ran: ['codex'], notes: [] })

  const off = kothar(['claude-code', 'codex'], { 'claude-code': ['a', 'b'] })
  off.values.nextModel = false
  off.limits.set('claude-code:a', Date.now() + HOUR).set('claude-code:b', Date.now() + 2 * HOUR)
  off.send()
  expect(off.ran).toEqual(['claude-code:a', 'claude-code:b'])
  expect(off.notes.at(-1)).toEqual({ text: 'Every account in the rotation has hit its usage limit. The first resets at T+1h.', replaces: false })
})

it('continues work that was already under way, on every engine it moves to, and never starts it over', () => {
  const t = kothar(['claude-code', 'codex', 'opencode'])
  t.limits.set('claude-code', Date.now() + HOUR).set('codex', null)
  t.how.output = true
  const run = t.extension.onLimitReached!
  // Codex runs out before it writes anything.
  t.extension.onLimitReached = (limit, context) => run({ ...limit, output: limit.engine === 'claude-code' }, context)
  t.send()
  expect(t.ran).toEqual(['claude-code', 'codex (continued)', 'opencode (continued)'])
})

it('never goes back and forth between engines or accounts whose reset time has already passed', () => {
  const t = kothar(['claude-code', 'codex'], { 'claude-code': ['a', 'b'] })
  t.staleReset()
  for (const key of ['claude-code:a', 'claude-code:b', 'codex']) t.limits.set(key, Date.now() - MINUTE)
  t.send()
  expect(t.ran).toEqual(['claude-code:a', 'claude-code:b', 'codex'])
  expect(t.texts().at(-1)).toMatch(/have both hit their usage limits/)
  // Nor over a night: each try waits for a reset, and after a few in a row it stops.
  t.clear()
  vi.advanceTimersByTime(12 * HOUR)
  expect(t.ran.length).toBeLessThan(3 * WAKE.tries + 3)
  expect(PAST_RESET_MS).toBeGreaterThan(0)
})

it('carries the chat on at the first reset, not at the later one of the engine it stopped on', () => {
  const t = kothar(['claude-code', 'codex'], { 'claude-code': ['a'] })
  t.limits.set('claude-code:a', Date.now() + HOUR).set('codex', Date.now() + 90 * HOUR)
  t.send()
  t.clear()
  vi.advanceTimersByTime(HOUR + WAKE.margin - 1000)
  expect(t.ran).toEqual([])
  vi.advanceTimersByTime(1000)
  expect(t.ran).toEqual(['claude-code:a'])
  expect(t.texts()).toEqual(['Codex hit its usage limit, moved to Claude Code · model until T+90h'])
  vi.advanceTimersByTime(100 * HOUR)
  expect(t.ran).toHaveLength(1)
  expect(t.errors).toEqual([])
})

it('leaves a chat alone once its wait was cancelled, it was removed or the extension stopped', () => {
  for (const end of ['cancel', 'remove', 'stop']) {
    const t = kothar(['claude-code', 'codex'])
    t.limits.set('claude-code', Date.now() + HOUR).set('codex', Date.now() + 90 * HOUR)
    t.send()
    t.clear()
    if (end === 'cancel') t.setStatus('idle')
    if (end === 'remove') t.extension.onChatRemoved!({ id: 'c1' } as never, t.context)
    if (end === 'stop') t.extension.onStop!(t.context)
    vi.advanceTimersByTime(3 * HOUR)
    expect(t.ran).toEqual([])
  }
})

it('counts a limit with no reset time as an hour', () => {
  const t = kothar(['claude-code', 'codex'])
  t.limits.set('claude-code', null).set('codex', Date.now() + 5 * HOUR)
  t.send()
  expect(t.texts().at(-1)).toMatch(new RegExp(`Claude Code resets first, at T\\+${UNKNOWN_RESET_MS / HOUR}h`))
})
