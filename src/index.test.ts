import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFakeAdapter, type FakeStep } from '@kothar/core/fake'
import { startCore } from '@kothar/core/main'
import type { Adapter, CoreMessage, SessionOptions } from '@kothar/core/shared'
import { resetWords } from '@kothar/core/shared'
import type { Extension, ExtensionAction } from '@kothar/extension-api'
import { sandboxingMachine } from '@kothar/core/test-machine'
import rotation, { CONTINUE_PROMPT, createAccountRotation, LIMIT_PAUSE, type LimitPause, MOVED_PROMPT, OLD_SWITCH, providerOf, UNKNOWN_RESET_MS } from './index.ts'
import { until } from '@kothar/core/test-wait'
import { createReconnect } from '@kothar/extensions/reconnect/index.ts'

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const HOUR = 60 * 60_000
const replied: FakeStep[] = [{ type: 'text.completed', text: 'Done' }]


// Accounts in `limited` run out of usage, resetting `resetsIn` ms from the extension's clock (undefined: the engine
// doesn't say); the rest reply. `before` plays ahead of the limit on a limited account. settings: a settings.json to
// start from. earlier: the main folder and clock of a Kothar that was closed (restart).
async function start(names: string[], before: FakeStep[] = [], settings?: object, more: Adapter[] = [], earlier?: { garage: string; now: number }, others: Extension[] = []) {
  const clock = { now: earlier?.now ?? Date.parse('2026-11-08T09:00:00Z') }
  const limited = new Map<string, number | undefined>()
  const accountOf = (options: SessionOptions) => (options.accountDir ? basename(options.accountDir) : 'default')
  const used: string[] = []
  const script = (options: SessionOptions): FakeStep[] => {
    const account = accountOf(options)
    used.push(account)
    if (!limited.has(account)) return replied
    const resetsIn = limited.get(account)
    const resetsAt = resetsIn === undefined ? undefined : new Date(clock.now + resetsIn).toISOString()
    return [...before, { type: 'limit.reached', message: 'Out of usage', ...(resetsAt && { resetsAt }) }, ...replied]
  }
  const extension = createAccountRotation(() => clock.now, { margin: 0, check: 20, tries: 8 })
  const garage = earlier?.garage ?? realpathSync(mkdtempSync(join(tmpdir(), 'kothar-rotation-')))
  if (settings) writeFileSync(join(garage, 'settings.json'), JSON.stringify(settings))
  // Key accounts saved the way an earlier Kothar did, each under an id of its own ('a' for A), with the name as its
  // label so the notes read "A hit its usage limit".
  mkdirSync(join(garage, 'accounts', 'fake'), { recursive: true })
  const saved = names.map((name) => ({ id: name.toLowerCase(), name, kind: 'apiKey', label: name }))
  if (!earlier) writeFileSync(join(garage, 'accounts', 'fake.json'), JSON.stringify({ active: 'default', accounts: saved }))
  for (const { id, name } of saved) {
    mkdirSync(join(garage, 'accounts', 'fake', id), { recursive: true })
    writeFileSync(join(garage, 'accounts', 'fake', id, 'api-key'), `sk-${name}`)
  }
  const env = { KOTHAR_ENGINE: 'fake', KOTHAR_GARAGE: garage, KOTHAR_WORK: join(garage, 'work'), KOTHAR_PORT: '0' }
  const base = createFakeAdapter(script, 0)
  // What each session was prompted with.
  const prompts: string[] = []
  const fake: typeof base = {
    ...base,
    start(machine, options, emit) {
      const session = base.start(machine, options, emit)
      return { ...session, prompt: (text, images) => (prompts.push(text), session.prompt(text, images)) }
    },
  }
  const kothar = await startCore({ env, adapters: [fake, ...more], extensions: [...others, extension], machine: sandboxingMachine })
  let open = true
  const close = async () => {
    if (open) await kothar.close(true)
    open = false
  }
  cleanups.push(async () => {
    await close()
    rmSync(garage, { recursive: true, force: true })
  })
  // Kothar quit and opened again on the same main folder, at the same time by the clock.
  const restart = async () => {
    await close()
    return start(names, before, undefined, more, { garage, now: clock.now })
  }
  const { core } = kothar
  const messages: CoreMessage[] = []
  const handle = (message: Parameters<typeof core.handle>[0]) => core.handle(message, (m) => messages.push(m))
  core.onMessage((m) => messages.push(m))
  // The extension's Settings page as the UI gets it, and an action on it.
  const page = () => {
    handle({ type: 'extension.settingsView.get', extensionId: 'account-rotation' })
    const last = messages.findLast((m) => m.type === 'extension.updated' && m.extension.id === 'account-rotation')
    return JSON.stringify(last?.type === 'extension.updated' ? last.extension.settingsView?.view : undefined)
  }
  // The accounts it lists, in order.
  const order = () => [...page().matchAll(/"label":"([^"]+)","oneLine"/g)].map((m) => m[1])
  const act = (action: ExtensionAction) => handle({ type: 'extension.settingsView.action', extensionId: 'account-rotation', action })
  handle({ type: 'chat.create', name: 'Space' })
  const chatId = core.chats().find((c) => c.name === 'Space')!.id
  const chat = () => core.chats().find((c) => c.id === chatId)!
  const active = () => core.accounts().find((a) => a.engine === 'fake')!.active
  const send = async (text: string) => {
    const before = chat().entries.length
    handle({ type: 'chat.send', chatId, text })
    await until(() => chat().status === 'idle' && chat().entries.at(-1)?.type !== 'user.message')
    // The extension notes after the turn ends; let anything it sent again finish.
    await until(() => chat().status === 'idle' && !chat().queue.length)
    return chat().entries.slice(before)
  }
  const shown = (entries: ReturnType<typeof chat>['entries']) =>
    entries.flatMap((e) => {
      if (e.type === 'user.message') return [`> ${e.text}`]
      return e.type === 'extension.note' || e.type === 'text.completed' ? [e.text] : []
    })
  return { clock, limited, used, handle, send, shown, active, prompts, chat, chatId, page, order, act, garage, core, restart }
}

it('has one setting, with a page of saved accounts in place of a box of typed names', () => {
  expect(rotation.alwaysOn).toBeUndefined()
  // No Switch automatically: turning the extension on is what turns switching on. Its one setting is whether to move
  // on to another engine once every account is used up, on unless turned off.
  expect(rotation.settings).toEqual([expect.objectContaining({ key: 'nextModel', type: 'boolean', default: true })])
  expect(rotation.settings![0]).not.toHaveProperty('under')
  expect(rotation.settingsView).toBeDefined()
})

it('switches to the next account in order, skipping limited ones, and sends the message again', async () => {
  const t = await start(['A', 'B'])
  t.limited.set('default', HOUR)
  t.limited.set('a', 2 * HOUR)
  expect(t.shown(await t.send('Build it'))).toEqual([
    '> Build it',
    'default@fake.test hit its usage limit, switched to A',
    '> Build it',
    'A hit its usage limit, switched to B',
    '> Build it',
    'Done',
  ])
  expect(t.active()).toBe('b')
  expect(t.used).toEqual(['default', 'a', 'b'])

  // Default and A are still limited, so the next message on B goes nowhere new.
  t.limited.set('b', 3 * HOUR)
  const resets = resetWords(t.clock.now + HOUR, t.clock.now)
  expect(t.shown(await t.send('More'))).toEqual([
    '> More',
    `Every account in the rotation has hit its usage limit. The first resets ${resets}.`,
  ])
  expect(t.active()).toBe('b')

  // Once Default's limit has passed, B wraps round to it.
  t.clock.now += HOUR
  t.limited.delete('default')
  expect(t.shown(await t.send('Again'))).toEqual([
    '> Again',
    'B hit its usage limit, switched to default@fake.test',
    '> Again',
    'Done',
  ])
  expect(t.active()).toBe('default')
})

it('still skips an account that hit its limit before Kothar restarted, until it resets', async () => {
  const t = await start(['A', 'B'])
  t.limited.set('default', HOUR)
  t.limited.set('a', 5 * HOUR)
  await t.send('Build it')
  expect(t.active()).toBe('b')

  const again = await t.restart()
  expect(again.active()).toBe('b')
  again.limited.set('b', 3 * HOUR)
  expect(again.shown(await again.send('More')).at(-1)).toMatch(/^Every account in the rotation has hit its usage limit/)
  expect(again.used).toEqual(['b'])

  // Default's limit passes while Kothar is closed; A's hasn't.
  again.clock.now += 2 * HOUR
  const later = await again.restart()
  later.limited.set('b', 3 * HOUR)
  expect(later.shown(await later.send('Again')).slice(1, 2)).toEqual(['B hit its usage limit, switched to default@fake.test'])
  expect(later.used).toEqual(['b', 'default'])
})

it('uses an account again once a turn finishes on it before its limit was due to reset, also after a restart', async () => {
  const t = await start(['A'])
  t.limited.set('default', 100 * HOUR)
  t.limited.set('a', 100 * HOUR)
  await t.send('Build it')
  expect(t.active()).toBe('a')
  // The user upgrades A's plan: it works again long before its limit was due to lift.
  const again = await t.restart()
  expect(again.shown(await again.send('More'))).toEqual(['> More', 'Done'])

  again.handle({ type: 'account.use', engine: 'fake', accountId: 'default' })
  again.limited.set('default', 100 * HOUR)
  expect(again.shown(await again.send('Again')).slice(1, 2)).toEqual(['default@fake.test hit its usage limit, switched to A'])
})

it('switches to no account while the saved choices are damaged, and leaves the file as it is', async () => {
  const t = await start(['A', 'B'])
  const file = join(t.garage, 'extensions', 'account-rotation', 'rotation.json')
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, '{"fake": {"order": [], "off": ["a"')
  t.limited.set('default', HOUR)
  const shown = t.shown(await t.send('Build it'))
  expect(shown).toHaveLength(2)
  expect(shown[1]).toMatch(/^default@fake\.test hit its usage limit\. Kothar didn’t switch accounts/)
  expect(t.used).toEqual(['default'])
  expect(readFileSync(file, 'utf8')).toBe('{"fake": {"order": [], "off": ["a"')
})

// The hooks alone, as the core calls them, for turns of several chats that overlap.
function hooks() {
  const used: string[] = []
  const skips: string[] = []
  const accounts = [
    { id: 'a', name: 'A', signedIn: true },
    { id: 'b', name: 'B', signedIn: true },
  ]
  const at = Date.parse('2026-11-08T09:00:00Z')
  const files = new Map<string, string>()
  const host = {
    accounts: () => ({ engine: 'codex', active: used.at(-1) ?? 'a', accounts }),
    useAccount: (_engine: string, id: string) => void used.push(id),
    skipEngine: (_engine: string, until: string) => void skips.push(until),
    storage: { read: (name: string) => files.get(name), write: (name: string, text: string) => void files.set(name, text) },
    note: () => {},
    retry: () => {},
    chat: (id: string) => ({ id, name: 'Space', engine: 'codex' }),
    time: { ahead: String, reset: String },
  }
  const extension = createAccountRotation(() => at)
  const context = { values: {}, host } as never
  const sent = (chat: string, account: string, kind = 'turn') =>
    extension.onTurnSent!({ kind, chat: { id: chat }, engine: 'codex', account } as never, context)
  const done = (chat: string, error?: string) =>
    void extension.onTurnCompleted!({ chat: { id: chat }, ...(error && { error }), text: '', tools: [], files: [] } as never, context)
  const hit = (chat: string, account: string) =>
    void extension.onLimitReached!(
      { engine: 'codex', account, chat: { id: chat }, message: 'Out of usage', output: false, resetsAt: new Date(at + 100 * HOUR).toISOString() } as never,
      context,
    )
  const limited = () => (files.has('limits.json') ? Object.keys(JSON.parse(files.get('limits.json')!).codex ?? {}).length : 0)
  return { used, skips, at, sent, done, hit, limited }
}

it('keeps an account limited when a turn from before the limit finishes, or one fails', () => {
  const t = hooks()
  t.sent('one', 'a')
  t.sent('two', 'a')
  t.done('one', 'Out of usage')
  t.hit('one', 'a')
  expect(t.used).toEqual(['b'])
  // Two was already running on A when One hit the limit; a message steered into it changes nothing.
  t.sent('two', 'a', 'steer')
  t.done('two')
  expect(t.limited()).toBe(1)
  t.sent('two', 'a')
  t.done('two', 'interrupted')
  expect(t.limited()).toBe(1)
  t.sent('two', 'a')
  t.done('two')
  expect(t.limited()).toBe(0)
})

it('stops passing over an engine once a turn finishes on an account of its that was used up', () => {
  const t = hooks()
  t.hit('one', 'a')
  t.hit('one', 'b')
  expect(t.skips).toEqual([new Date(t.at + 100 * HOUR).toISOString()])
  t.sent('one', 'b')
  t.done('one')
  expect(t.skips.slice(1)).toEqual([new Date(t.at).toISOString()])
  t.sent('one', 'b')
  t.done('one')
  expect(t.skips).toHaveLength(2)
})

// Each note's text, and whether it shows in place of the limit's red line (replacesError).
const notesOf = (entries: { type: string; text?: string; replacesError?: true }[]) =>
  entries.flatMap((e) => (e.type === 'extension.note' ? [{ text: e.text!, replacesError: e.replacesError === true }] : []))
// Whether a turn in entries ended on the usage limit, which is what the red line shows.
const limitEnded = (entries: { type: string; errorKind?: string }[]) =>
  entries.some((e) => e.type === 'turn.completed' && e.errorKind === 'rate_limit')

describe('the limit’s red line', () => {
  it('gives way to the note when an account switch follows', async () => {
    const t = await start(['A'])
    t.limited.set('default', HOUR)
    const entries = await t.send('Build it')
    expect(limitEnded(entries)).toBe(true)
    expect(notesOf(entries)).toEqual([{ text: 'default@fake.test hit its usage limit, switched to A', replacesError: true }])
  })

  it('gives way to the note when the turn carries on on the next account', async () => {
    const t = await start(['A'], [{ type: 'text.completed', text: 'Half done' }])
    t.limited.set('default', HOUR)
    const entries = await t.send('Build it')
    expect(notesOf(entries)).toEqual([{ text: 'default@fake.test hit its usage limit, switched to A and continued', replacesError: true }])
  })

  it('stays when nothing could switch, with a plain note beside it', async () => {
    const t = await start(['A'])
    t.limited.set('default', HOUR)
    t.limited.set('a', HOUR)
    const entries = await t.send('Build it')
    expect(limitEnded(entries)).toBe(true)
    const notes = notesOf(entries)
    expect(notes.at(-1)).toEqual({ text: expect.stringMatching(/^Every account in the rotation has hit its usage limit/), replacesError: false })
    // The one switch that did happen (Default to A) still replaced its own turn's line.
    expect(notes.slice(0, -1).every((n) => n.replacesError)).toBe(true)
  })
})

it('rotates only through the accounts on in its page, in that order', async () => {
  const t = await start(['A', 'B', 'C'])
  // C first, then A; B off.
  t.act({ name: 'order:fake', value: ['c', 'default', 'a', 'b'] })
  t.act({ name: 'use:fake:b', value: 'off' })
  t.act({ name: 'use:fake:default', value: 'off' })
  await until(() => t.order()[0] === 'C')
  t.limited.set('default', HOUR)
  expect(t.shown(await t.send('Go')).slice(1, 2)).toEqual(['default@fake.test hit its usage limit, switched to C'])
  t.limited.set('c', HOUR)
  expect(t.shown(await t.send('Go')).slice(1, 2)).toEqual(['C hit its usage limit, switched to A'])
  expect(t.used).toEqual(['default', 'c', 'c', 'a'])
})

it('switches once the extension is on, with nothing else set', async () => {
  // As installed from the Marketplace and turned on: only its own switch is saved. Before 1.1.0 this did nothing, as
  // Switch automatically was off until set, and the limit stopped the turn.
  const t = await start(['A'], [], { extensions: { 'account-rotation': { enabled: true } }, movedOutVersion: 99 })
  t.limited.set('default', HOUR)
  expect(t.shown(await t.send('Go')).slice(1, 2)).toEqual(['default@fake.test hit its usage limit, switched to A'])
  expect(t.active()).toBe('a')
  expect(t.used).toEqual(['default', 'a'])
})

it('drops an old Switch automatically value, on or off, and keeps everything else saved', () => {
  const kept = { enabled: true, nextModel: false }
  expect(rotation.migrateSettings!({ ...kept, [OLD_SWITCH]: false }, 2, {})).toEqual(kept)
  expect(rotation.migrateSettings!({ ...kept, [OLD_SWITCH]: true }, 2, {})).toEqual(kept)
  expect(rotation.migrateSettings!({ enabled: true, accounts: 'A', [OLD_SWITCH]: false }, 1, {})).toEqual({ enabled: true })
  expect(rotation.migrateSettings!({}, 0, {})).toEqual({})
  expect(rotation.migrateSettings!({ enabled: true }, 2, { spaceId: 's1' })).toEqual({ enabled: true })
})

it('switches after migrating settings saved with Switch automatically off, keeping Then move to the next model', async () => {
  const t = await start(['A'], [], {
    extensions: { 'account-rotation': { enabled: true, [OLD_SWITCH]: false, nextModel: false } },
    extensionVersions: { 'account-rotation': 2 },
    // Past Kothar's own move of it to the Marketplace, which would drop the saved switch as a fresh install has none.
    movedOutVersion: 99,
  })
  t.limited.set('default', HOUR)
  expect(t.shown(await t.send('Go')).slice(1, 2)).toEqual(['default@fake.test hit its usage limit, switched to A'])
  const saved = JSON.parse(readFileSync(join(t.garage, 'settings.json'), 'utf8'))
  expect(saved.extensions['account-rotation']).toEqual({ enabled: true, nextModel: false })
  expect(saved.extensionVersions['account-rotation']).toBe(3)
})

it('keeps the names typed in its old box as the rotation, once', async () => {
  const t = await start(['A', 'B', 'C'], [], { extensions: { 'account-rotation': { enabled: true, [OLD_SWITCH]: true, accounts: 'c\nNobody\nA' } } })
  await until(() => t.order()[0] === 'C')
  expect(t.order().slice(0, 2)).toEqual(['C', 'A'])
  expect(t.page()).toContain('"label":"Rotate through B","switch":true,"pressed":false')
  t.limited.set('default', HOUR)
  expect(t.shown(await t.send('Go')).slice(1, 2)).toEqual(['default@fake.test hit its usage limit, switched to C'])
})

it('saves nothing by drawing its page', () => {
  const extension = createAccountRotation()
  const wrote: string[] = []
  const storage = { read: () => undefined, write: (name: string) => void wrote.push(name) }
  const two = { engine: 'fake', active: 'a', accounts: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] }
  const host = { storage, chats: () => [{ engine: 'fake' }], accounts: (engine: string) => (engine === 'fake' ? two : undefined), refresh: () => {} } as never
  extension.migrateSettings!({ accounts: 'B' }, 1, {})
  extension.settingsView!.render({ host, values: {} })
  expect(wrote).toEqual([])
})

it('counts an account limited for an hour without a reset time, and says when no other takes part', async () => {
  const t = await start([])
  t.limited.set('default', undefined)
  expect(t.shown(await t.send('Go'))).toEqual([
    '> Go',
    "default@fake.test hit its usage limit, and there's no other account to switch to",
  ])

  const two = await start(['A'])
  two.limited.set('default', undefined)
  two.limited.set('a', undefined)
  const resets = resetWords(two.clock.now + UNKNOWN_RESET_MS, two.clock.now)
  expect(two.shown(await two.send('Go')).at(-1)).toBe(
    `Every account in the rotation has hit its usage limit. The first resets ${resets}.`,
  )
})

it('does nothing while the extension is off', async () => {
  const t = await start(['A'])
  t.handle({ type: 'extension.setEnabled', extensionId: 'account-rotation', enabled: false })
  t.limited.set('default', HOUR)
  expect(t.shown(await t.send('Go'))).toEqual(['> Go', 'Done'])
  expect(t.active()).toBe('default')
})

it('continues instead of starting over when the turn had done some work, then runs the queued message', async () => {
  const t = await start(
    ['A'],
    [
      { type: 'text.completed', text: 'Half done' },
      { type: 'tool.started', toolId: 'ask', name: 'Ask', kind: 'other', summary: 'Which file?', input: {} },
      {
        type: 'question',
        toolId: 'ask',
        questions: [{ header: 'File', question: 'Which file?', options: [], multiSelect: false }],
      },
    ],
  )
  t.limited.set('default', HOUR)
  const before = t.chat().entries.length
  t.handle({ type: 'chat.send', chatId: t.chatId, text: 'Build it' })
  await until(() => t.chat().status === 'waiting')
  // The user queues a message while the first turn waits, then answers; the limit comes next.
  t.handle({ type: 'chat.send', chatId: t.chatId, text: 'Then test it' })
  const asked = t.chat().entries.findLast((e) => e.type === 'question.asked')!
  const answers = { 'Which file?': ['a.ts'] }
  t.handle({ type: 'question.respond', chatId: t.chatId, requestId: (asked as { requestId: string }).requestId, answers })
  await until(() => t.chat().status === 'idle' && !t.chat().queue.length && t.used.length === 3)

  const entries = t.chat().entries.slice(before)
  // The partial turn stays in the log, the continuation isn't a message, and the queued message runs after.
  expect(t.shown(entries)).toEqual([
    '> Build it',
    'Half done',
    'default@fake.test hit its usage limit, switched to A and continued',
    'Done',
    '> Then test it',
    'Done',
  ])
  expect(entries.some((e) => e.type === 'tool.completed' && e.output === 'Which file? a.ts')).toBe(true)
  expect(t.used).toEqual(['default', 'a', 'a'])
  const continued = t.prompts[1]!
  expect(continued).toContain(CONTINUE_PROMPT)
  expect(continued).toContain('Half done')
  expect(continued).not.toContain('New message from the user')
  expect(t.prompts[2]).toContain('New message from the user:\n\nThen test it')
})

it('continues again when a continued turn hits the next account’s limit', async () => {
  const t = await start(['A', 'B'], [{ type: 'text.completed', text: 'Half done' }])
  t.limited.set('default', HOUR)
  t.limited.set('a', HOUR)
  const shown = t.shown(await t.send('Build it'))
  expect(shown).toEqual([
    '> Build it',
    'Half done',
    'default@fake.test hit its usage limit, switched to A and continued',
    'Half done',
    'A hit its usage limit, switched to B and continued',
    'Done',
  ])
  expect(t.prompts.slice(1).every((p) => p.includes(CONTINUE_PROMPT))).toBe(true)
})

it('rotates only to accounts of the same provider, or ones whose provider is unknown', () => {
  const used: string[] = []
  const accounts = [
    { id: 'default', name: 'Default', signedIn: true },
    { id: 'oa-1', name: 'OpenAI 1', signedIn: true, provider: 'openai' },
    { id: 'an-1', name: 'Anthropic 1', signedIn: true, provider: 'anthropic' },
    { id: 'oa-2', name: 'OpenAI 2', signedIn: true, provider: 'openai' },
  ]
  let active = 'oa-1'
  const host = {
    accounts: () => ({ engine: 'opencode', active, accounts }),
    storage: { read: () => undefined, write: () => {} },
    useAccount: (_engine: string, id: string) => void used.push((active = id)),
    note: () => {},
    retry: () => {},
    continue: () => {},
    chat: () => undefined,
  }
  const extension = createAccountRotation(() => Date.parse('2026-11-08T09:00:00Z'))
  const hit = (account: string) =>
    extension.onLimitReached!(
      { engine: 'opencode', account, chat: { id: 'c1' }, message: 'Out of usage', output: false } as never,
      { values: { accounts: '' }, host } as never,
    )
  hit('oa-1')
  expect(used).toEqual(['oa-2'])
  hit('oa-2')
  expect(used).toEqual(['oa-2', 'default'])
})

it('from an account whose provider is unknown, rotates only to others whose provider is unknown', () => {
  const used: string[] = []
  const notes: string[] = []
  const accounts = [
    { id: 'default', name: 'Default', signedIn: true },
    { id: 'oa-1', name: 'OpenAI 1', signedIn: true, provider: 'openai' },
    { id: 'an-1', name: 'Anthropic 1', signedIn: true, provider: 'anthropic' },
  ]
  let active = 'default'
  const host = {
    accounts: () => ({ engine: 'opencode', active, accounts }),
    storage: { read: () => undefined, write: () => {} },
    useAccount: (_engine: string, id: string) => void used.push((active = id)),
    note: (_chat: string, text: string) => void notes.push(text),
    retry: () => {},
    continue: () => {},
    chat: () => undefined,
  }
  const extension = createAccountRotation(() => Date.parse('2026-11-08T09:00:00Z'))
  const hit = (account: string) =>
    extension.onLimitReached!(
      { engine: 'opencode', account, chat: { id: 'c1' }, message: 'Out of usage', output: false } as never,
      { values: { accounts: '' }, host } as never,
    )
  // The chat's model could be either provider's, so neither saved account is guessed at.
  hit('default')
  expect(used).toEqual([])
  expect(notes).toEqual(["Default hit its usage limit, and there's no other account to switch to"])

  // Another account without a provider is still a fair switch.
  accounts.push({ id: 'default-2', name: 'Default 2', signedIn: true })
  hit('default')
  expect(used).toEqual(['default-2'])
})

// A Default login and one saved account per provider, on OpenCode. `chatModel` is what host.chat says the chat runs.
function onDefault(chatModel?: string) {
  const used: string[] = []
  const notes: string[] = []
  const accounts = [
    { id: 'default', name: 'Default', signedIn: true },
    { id: 'oa-1', name: 'OpenAI 1', signedIn: true, provider: 'openai' },
    { id: 'an-1', name: 'Anthropic 1', signedIn: true, provider: 'anthropic' },
  ]
  let active = 'default'
  const host = {
    accounts: () => ({ engine: 'opencode', active, accounts }),
    storage: { read: () => undefined, write: () => {} },
    useAccount: (_engine: string, id: string) => void used.push((active = id)),
    note: (_chat: string, text: string) => void notes.push(text),
    retry: () => {},
    continue: () => {},
    chat: (id: string) => ({ id, name: 'Space', engine: 'opencode', ...(chatModel && { model: chatModel }) }),
  }
  const extension = createAccountRotation(() => Date.parse('2026-11-08T09:00:00Z'))
  const hit = (model?: string) => {
    active = 'default'
    extension.onLimitReached!(
      { engine: 'opencode', account: 'default', ...(model && { model }), chat: { id: 'c1' }, message: 'Out of usage', output: false } as never,
      { values: { accounts: '' }, host } as never,
    )
  }
  return { used, notes, hit }
}

it("from an account whose provider is unknown, keeps to the provider of the model the turn ran on", () => {
  const t = onDefault()
  t.hit('anthropic/claude-sonnet-4-5')
  expect(t.used).toEqual(['an-1'])
  t.hit('openai/gpt-5.6')
  expect(t.used).toEqual(['an-1', 'oa-1'])
})

it("takes the chat's model from host.chat when the limit doesn't name one", () => {
  const t = onDefault('openai/gpt-5.6')
  t.hit()
  expect(t.used).toEqual(['oa-1'])
})

it("doesn't guess from a model id without a provider, or with one no account has", () => {
  for (const model of ['claude-sonnet-5-5', 'google/gemini-3', '/odd']) {
    const t = onDefault()
    t.hit(model)
    expect(t.used).toEqual([])
    expect(t.notes).toEqual(["Default hit its usage limit, and there's no other account to switch to"])
  }
})

it('reads a provider only from a provider/model id that a saved account signs in to', () => {
  const accounts = [{ id: 'a', name: 'A', provider: 'anthropic' }]
  expect(providerOf('anthropic/claude-sonnet-4-5', accounts)).toBe('anthropic')
  expect(providerOf('anthropic/nested/model', accounts)).toBe('anthropic')
  expect(providerOf('openai/gpt-5.6', accounts)).toBeUndefined()
  expect(providerOf('claude-sonnet-5-5', accounts)).toBeUndefined()
  expect(providerOf(undefined, accounts)).toBeUndefined()
})

describe('at the end of the accounts, the next model in the list', () => {
  // A second engine, "beta", that replies (or runs out too, with betaLimited), recording what it was prompted with.
  async function startTwo(names: string[], { before = [] as FakeStep[], list = [] as string[], resetsIn = HOUR, others = [] as Extension[] } = {}) {
    const beta = { limited: false, prompts: [] as string[] }
    const betaScript = (): FakeStep[] =>
      beta.limited ? [{ type: 'limit.reached', message: 'Beta out of usage' }, ...replied] : [{ type: 'text.completed', text: 'Beta reply' }]
    const base = createFakeAdapter(betaScript, 0)
    const betaAdapter: Adapter = {
      ...base,
      id: 'beta',
      name: 'Beta',
      start(machine, options, emit) {
        const session = base.start(machine, options, emit)
        return { ...session, prompt: (text, images) => (beta.prompts.push(text), session.prompt(text, images)) }
      },
    }
    const t = await start(names, before, undefined, [betaAdapter], undefined, others)
    // The core and the extension share the real clock here, so skip times mean the same to both.
    t.clock.now = Date.now()
    for (const name of names) t.limited.set(name, resetsIn)
    t.limited.set('default', resetsIn)
    t.handle({ type: 'engine.setEnabled', engine: 'beta', enabled: true })
    await t.core.refreshEngines()
    const rows = (list.length ? list : ['fake:fake-large', 'beta:fake-small']).map((row) => {
      const [engine, model] = row.split(':')
      return { engine: engine!, model: model!, thinking: 'high' as const }
    })
    t.handle({ type: 'models.setList', role: 'chat', models: rows })
    const runsOn = () => t.chat().run?.engine
    return { ...t, beta, runsOn }
  }

  it('switches accounts first and stays on the engine while one is free', async () => {
    const t = await startTwo(['first', 'second'])
    t.limited.delete('second')
    const entries = await t.send('Hello')
    expect(t.shown(entries).join('\n')).toMatch(/switched to second/)
    expect(t.beta.prompts).toEqual([])
    expect(t.runsOn()).toBe('fake')
  })

  it('moves to the next row on another engine once every account is used up, and continues there', async () => {
    const t = await startTwo(['first', 'second'], { before: [{ type: 'text.completed', text: 'Half done' }] })
    const entries = await t.send('Hello')
    const shown = t.shown(entries)
    expect(shown.find((line) => line.includes('moved to'))).toMatch(/^fake hit its usage limit, moved to beta · fake-small until .+ and continued$/)
    expect(t.beta.prompts.at(-1)).toContain(MOVED_PROMPT)
    expect(shown.at(-1)).toBe('Beta reply')
    // The chat now runs on beta, which is what its model chip shows.
    expect(t.chat().engine).toBe('beta')
    expect(t.runsOn()).toBe('beta')
    // And the next message goes there too, while the limit lasts.
    await t.send('Again')
    expect(t.beta.prompts).toHaveLength(2)
  })

  it('shows the move in place of the limit’s red line', async () => {
    const t = await startTwo(['first'], { before: [{ type: 'text.completed', text: 'Half done' }] })
    const entries = await t.send('Hello')
    const moved = notesOf(entries).find((n) => n.text.includes('moved to'))
    expect(moved).toEqual({ text: expect.stringMatching(/and continued$/), replacesError: true })
  })

  it('keeps the limit’s red line when no other engine can run', async () => {
    const t = await startTwo([])
    t.beta.limited = true
    t.handle({ type: 'models.setList', role: 'chat', models: [{ engine: 'fake', model: 'fake-large', thinking: 'high' }] })
    const entries = await t.send('Hello')
    expect(limitEnded(entries)).toBe(true)
    expect(notesOf(entries).some((n) => n.replacesError)).toBe(false)
  })

  it('sends the message again on the new engine when nothing had run yet', async () => {
    const t = await startTwo([])
    const entries = await t.send('Hello')
    expect(t.shown(entries)).toEqual(['> Hello', expect.stringMatching(/^fake hit its usage limit, moved to beta · fake-small until /), '> Hello', 'Beta reply'])
    expect(t.beta.prompts.at(-1)).not.toContain(MOVED_PROMPT)
  })

  it('passes over the other rows on the used-up engine', async () => {
    const t = await startTwo(['first'], { list: ['fake:fake-large', 'fake:fake-small', 'beta:fake-large'] })
    const entries = await t.send('Hello')
    expect(t.shown(entries).join('\n')).toMatch(/moved to beta · fake-large/)
    expect(t.used).toEqual(['default', 'first'])
  })

  it('goes back to the first row once the limit resets', async () => {
    const t = await startTwo(['first'], { resetsIn: 2000 })
    // Read from the log: on a busy machine the limit may have lifted by the time the message is answered.
    expect(t.shown(await t.send('Hello')).join('\n')).toMatch(/moved to beta/)
    t.limited.clear()
    // The chat moves back by itself, so its model chip shows the first row again before anything is sent.
    await until(() => t.chat().engine === 'fake', { timeoutMs: 15_000 })
    expect(t.runsOn()).toBe('fake')
    const entries = await t.send('Again')
    expect(t.shown(entries).at(-1)).toBe('Done')
  })

  it('shows the limit as today when no other engine can run', async () => {
    // Pinned to 9:00 AM in Toronto, so the reset an hour later lands the same day whatever the machine's zone and
    // time: on the real clock it read "resets tomorrow at …" late in the day. Only Date is faked; timers stay real.
    const zone = process.env.TZ
    process.env.TZ = 'America/Toronto'
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-09T14:00:00Z'), shouldAdvanceTime: true })
    cleanups.push(() => {
      vi.useRealTimers()
      if (zone === undefined) delete process.env.TZ
      else process.env.TZ = zone
    })
    const t = await startTwo(['first'])
    t.beta.limited = true
    t.handle({ type: 'models.setList', role: 'chat', models: [{ engine: 'fake', model: 'fake-large', thinking: 'high' }] })
    const entries = await t.send('Hello')
    expect(t.shown(entries).at(-1)).toMatch(/^Every account in the rotation has hit its usage limit. The first resets at /)
    expect(t.beta.prompts).toEqual([])
    expect(t.runsOn()).toBe('fake')
  })

  it('stays put with the switch off', async () => {
    const t = await startTwo(['first'])
    t.handle({ type: 'extension.setValue', extensionId: 'account-rotation', key: 'nextModel', value: false })
    const entries = await t.send('Hello')
    expect(t.shown(entries).at(-1)).toMatch(/^Every account in the rotation has hit its usage limit/)
    expect(t.beta.prompts).toEqual([])
    expect(t.runsOn()).toBe('fake')
  })

  it('doesn’t move back to the first engine when the next one runs out too', async () => {
    const t = await startTwo(['first'])
    await t.send('Hello')
    expect(t.runsOn()).toBe('beta')
    t.beta.limited = true
    const ran = t.used.length
    const entries = await t.send('Again')
    expect(t.shown(entries)).toEqual(['> Again', expect.stringMatching(/^beta and fake have both hit their usage limits\. (beta|fake) resets first, /)])
    expect(notesOf(entries)[0]).toMatchObject({ replacesError: true })
    expect(t.used).toHaveLength(ran)
    expect(t.beta.prompts).toHaveLength(2)
  })

  it('waits with Reconnect once both ran out, then carries the message on at the first reset', async () => {
    const t = await startTwo([], { resetsIn: 2000, others: [createReconnect()] })
    Object.defineProperty(t.clock, 'now', { get: () => Date.now() })
    t.beta.limited = true
    t.handle({ type: 'chat.send', chatId: t.chatId, text: 'Hello' })
    await until(() => notesOf(t.chat().entries).some((n) => / have both hit their usage limits\. fake resets first/.test(n.text)))
    t.limited.clear()
    await until(() => t.chat().status === 'waiting')
    // Beta's own limit lasts an hour; fake's is over in two seconds.
    await until(() => t.chat().status === 'idle' && t.shown(t.chat().entries).at(-1) === 'Done', { timeoutMs: 15_000 })
    expect(t.runsOn()).toBe('fake')
    expect(t.beta.prompts).toHaveLength(1)
  })

  it('tells Kothar’s pause when the chat goes on, so its line shows the first reset', async () => {
    // Kothar's Reconnect provides this since 0.6.2; the other tests run without it, as on 0.6.0 and 0.6.1.
    const told: [string, number][] = []
    const pause: Extension = {
      id: 'pause',
      name: 'Pause',
      description: '',
      enabledByDefault: true,
      provides: [LIMIT_PAUSE],
      onStart: ({ host }) => host.provide(LIMIT_PAUSE, { resumeBy: (chatId, at) => told.push([chatId, at]) > 0 } satisfies LimitPause),
    }
    const t = await startTwo([], { resetsIn: HOUR / 2, others: [pause] })
    t.beta.limited = true
    const start = t.clock.now
    await t.send('Hello')
    expect(told).toEqual([[t.chatId, start + HOUR / 2]])
  })

  it('keeps a chat’s own pick on the used-up engine for after the reset', async () => {
    const t = await startTwo(['first'])
    t.handle({ type: 'chat.setModel', chatId: t.chatId, engine: 'fake', model: 'fake-small' })
    const entries = await t.send('Hello')
    expect(t.shown(entries).join('\n')).toMatch(/moved to beta · fake-small/)
    expect(t.chat()).toMatchObject({ engine: 'fake', model: 'fake-small', run: { engine: 'beta', model: 'fake-small' } })
  })
})
