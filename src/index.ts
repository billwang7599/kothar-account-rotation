import type { Extension, ExtensionAccount, ExtensionHost, ExtensionValues, LimitReached } from '@kothar/extension-api'
import { openLimits } from './limits.ts'
import { adoptNames, engineName, readRotation, ringFor, rotationAction, rotationView } from './rotation.ts'

// Sent when the turn had already done some of the work, so the new account picks up instead of starting over.
export const CONTINUE_PROMPT =
  'Your previous turn stopped because the account hit its usage limit, and Kothar switched accounts. Check what ' +
  'you already finished (files, commands, replies above) and continue the task from where you left off. Don’t redo ' +
  'finished work.'

// Sent when the turn carries on on another engine, its own being used up.
export const MOVED_PROMPT =
  'Your previous turn stopped because its engine hit its usage limit, and Kothar moved this chat to another model. ' +
  'Check what you already finished (files, commands, replies above) and continue the task from where you left off. ' +
  'Don’t redo finished work.'

// One of this extension's prompts as the user left it in Settings (host.prompt), else its default, as with a host
// that has no prompts (a test's).
const promptOf = (host: { prompt?: (id: string) => string } | undefined, id: string, fallback: string) =>
  typeof host?.prompt === 'function' ? host.prompt(id) : fallback

// A switch's note shows in place of the limit's red line, outside the folded steps: the chat got past it. When nothing
// could switch, the limit's own line (with its reset time) stays, and the note beside it is a plain one.
const PAST_LIMIT = { replacesError: true }

// The old "Switch automatically" setting's key. Turning the extension on is what turns switching on now, so a value
// saved under it is dropped as settings migrate (settingsVersion 3).
export const OLD_SWITCH = 'switch'

// How long an account counts as limited when its engine doesn't say when the limit resets.
export const UNKNOWN_RESET_MS = 60 * 60_000

// How long it counts as limited when the reset time given has already passed (a clock that's off). Never not at all, or
// two used-up accounts would pass a message back and forth.
export const PAST_RESET_MS = 60_000

// A chat with nowhere to go tries again this long after the first reset, so the first call isn't early, reading the
// clock at least every `check`: timers stop while a Mac sleeps. tries: how often in a row, so it can't go on for good.
export const WAKE = { margin: 60_000, check: 60_000, tries: 8 }

// Kothar's Reconnect holds a chat at its limit and shows when it goes on, by the engine that stopped it. This is how it
// hears that the chat goes on sooner (host.use). Kothars before 0.6.2 don't have it: their line shows the later time.
export const LIMIT_PAUSE = 'usage-limit-pause'
export type LimitPause = { resumeBy(chatId: string, at: number): boolean }

const LIST = new Intl.ListFormat('en-GB', { type: 'conjunction' })

// The provider in a model id of the form `provider/model`, when it's one a saved account signs in to. Engines whose ids
// don't have that form, or name a provider no account has, give none.
export function providerOf(model: string | undefined, accounts: ExtensionAccount[]) {
  const slash = model?.indexOf('/') ?? -1
  if (slash <= 0) return undefined
  const prefix = model!.slice(0, slash)
  return accounts.some((a) => a.provider === prefix) ? prefix : undefined
}

// A limit as onLimitReached gives it, with when it lifts (ms).
type Limit = LimitReached & { resetAt: number }

export function createAccountRotation(now = () => Date.now(), wake = WAKE): Extension {
  const limits = openLimits(now)
  // The old "Accounts to rotate through" box's names, read once as settings migrate, saved as the rotation once the
  // extension has its storage.
  let typedNames = ''
  // The account each chat's running turn runs on, while its finishing fine would show that account has usage left.
  const running = new Map<string, { engine: string; account?: string }>()
  // Chats whose turn carries an earlier one on, so there's work to pick up even if it wrote nothing itself.
  const continued = new Set<string>()
  // The engines Kothar was asked to pass over (host.skipEngine), each until when. It forgets them when it quits.
  const skipped = new Map<string, number>()
  // The used-up engines each chat was moved off.
  const left = new Map<string, Set<string>>()
  // Chats that had nowhere to go: the timer that tries again at the next reset, and how often that ran since a turn
  // last finished.
  const stuck = new Map<string, ReturnType<typeof setTimeout>>()
  const tries = new Map<string, number>()
  let values: ExtensionValues = {}
  const adopt = (host: ExtensionHost) => {
    if (typedNames && adoptNames(host, typedNames)) typedNames = ''
  }

  const unstick = (chatId: string) => {
    clearTimeout(stuck.get(chatId))
    stuck.delete(chatId)
  }

  // When a used-up engine can run again, in ms; 0 if it can now. Its accounts tell where they can, so one added or
  // signed in since counts. On an engine with providers they can't, as a free account may be of another provider.
  const usedUntil = (host: ExtensionHost, engine: string) => {
    const saved = host.accounts(engine)
    const { rotation } = readRotation(host)
    const ring = saved && rotation && !saved.accounts.some((a) => a.provider) ? ringFor(saved.accounts, rotation[engine]) : []
    const until = ring.length ? Math.min(...ring.map((a) => limits.until(host, engine, a.id))) : limits.until(host, engine)
    return until > now() ? until : 0
  }

  const skip = (host: ExtensionHost, engine: string, until: number) => {
    if (skipped.get(engine) === until) return
    skipped.set(engine, until)
    host.skipEngine?.(engine, new Date(until).toISOString())
  }
  const unskip = (host: ExtensionHost, engine: string) => {
    skipped.delete(engine)
    host.skipEngine?.(engine, new Date(now()).toISOString())
  }

  // Runs the chat's turn again where it now can, with a note saying how.
  const carryOn = (host: ExtensionHost, limit: Limit, note: string, prompt: string) => {
    const chatId = limit.chat.id
    if (!limit.output && !continued.has(chatId)) {
      host.note(chatId, note, PAST_LIMIT)
      host.retry(chatId)
    } else {
      host.note(chatId, `${note} and continued`, PAST_LIMIT)
      host.continue(chatId, prompt)
    }
  }

  // The engine is used up: carries the turn on on another one in the chat's model list. Kothar picks it, and picks a
  // used-up one when it has no other, so each pick is checked. True if it moved; else the used-up engines it could have
  // run on.
  const moveOn = (host: ExtensionHost, limit: Limit, until: number): true | Set<string> => {
    const chatId = limit.chat.id
    const out = new Set([limit.engine])
    limits.limited(host, limit.engine, undefined, until)
    if (values.nextModel === false || typeof host.skipEngine !== 'function') return out
    for (const engine of skipped.keys()) if (engine !== limit.engine && !usedUntil(host, engine)) unskip(host, engine)
    skip(host, limit.engine, until)
    for (;;) {
      const chat = host.chat(chatId)
      const on = chat && (chat.runEngine ?? chat.engine)
      if (!on || out.has(on)) break
      const used = usedUntil(host, on)
      if (!used) {
        left.set(chatId, (left.get(chatId) ?? new Set()).add(limit.engine))
        const to = `${engineName(on)}${chat.model ? ` · ${chat.model}` : ''}`
        const note = `${engineName(limit.engine)} hit its usage limit, moved to ${to} until ${host.time.ahead(until, now())}`
        carryOn(host, limit, note, promptOf(host, 'moved', MOVED_PROMPT))
        return true
      }
      // Kothar may not know it's used up, as after a restart: once told, it picks the next.
      out.add(on)
      skip(host, on, used)
    }
    for (const engine of left.get(chatId) ?? []) if (usedUntil(host, engine)) out.add(engine)
    return out
  }

  // Nothing can run the chat, so it waits. Kothar carries it on when this limit resets; if another account or engine
  // resets sooner, this does, and Kothar's line shows that time. Kothar keeps the time too, so after a restart, or with
  // this extension off, it carries the chat on then.
  const waitFor = (host: ExtensionHost, limit: Limit) => {
    const chatId = limit.chat.id
    unstick(chatId)
    const engines = values.nextModel === false ? [] : limits.engines(host).filter((engine) => engine !== limit.engine)
    const resets = [usedUntil(host, limit.engine), ...engines.map((engine) => usedUntil(host, engine))].filter((until) => until > 0)
    const at = Math.min(...resets)
    if (!(at < limit.resetAt) || (tries.get(chatId) ?? 0) >= wake.tries) return
    const arm = () => {
      const rest = at + wake.margin - now()
      if (rest > 0) return void stuck.set(chatId, setTimeout(arm, Math.min(rest, wake.check)).unref())
      stuck.delete(chatId)
      // Only while it still waits for the limit: the user may have cancelled that, or sent something else.
      if (host.chat(chatId)?.status !== 'waiting') return
      try {
        goOn(host, limit, true)
      } catch (error) {
        host.error(String(error))
      }
    }
    arm()
    host.use?.<LimitPause>(LIMIT_PAUSE)?.resumeBy(chatId, at + wake.margin)
  }

  // Carries a turn that hit its limit on wherever it can: the engine's next account, else the next engine. With nowhere
  // to go it says so once (again: this limit was already told) and waits.
  const goOn = (host: ExtensionHost, limit: Limit, again = false) => {
    const at = now()
    const chatId = limit.chat.id
    const wait = (note?: string, options?: typeof PAST_LIMIT) => {
      if (note && !again) host.note(chatId, note, options)
      waitFor(host, limit)
    }
    // One line for several used-up engines, in place of the limit's own, which knows only the last.
    const allOut = (out: Set<string>) => {
      const all = [...out].map((engine) => ({ name: engineName(engine), until: usedUntil(host, engine) || limit.resetAt }))
      const first = all.reduce((a, b) => (b.until < a.until ? b : a))
      const names = LIST.format(all.map((e) => e.name))
      // Before Kothar 0.6.2 its own line gives only the last engine's reset, so the note says the chat goes on at this one (after wake.margin).
      const goesOn = (tries.get(chatId) ?? 0) < wake.tries ? ' This chat carries on a minute later.' : ''
      const resets = `${first.name} resets first, ${host.time.reset(first.until, at)}.${goesOn}`
      wait(`${names} have ${all.length === 2 ? 'both' : 'all'} hit their usage limits. ${resets}`, PAST_LIMIT)
    }
    const moving = () => void (again && tries.set(chatId, (tries.get(chatId) ?? 0) + 1))
    const saved = host.accounts(limit.engine)
    const { account } = limit
    if (!saved || account === undefined) {
      const out = moveOn(host, limit, limit.resetAt)
      if (out === true) return moving()
      return out.size > 1 ? allOut(out) : wait()
    }
    const until = (account: ExtensionAccount) => limits.until(host, limit.engine, account.id)
    const free = (account: ExtensionAccount) => until(account) <= at
    const nameOf = (id: string) => saved.accounts.find((a) => a.id === id)?.name ?? id
    // On engines with providers, only an account of the same provider can run the chat's model. One whose provider
    // isn't known (the engine's own login) may hold any, so it stays a fallback for every provider. From such an
    // account the provider comes from the model the turn ran on; when that can't tell it, the ring keeps only other
    // accounts without one rather than guess: on engines without providers that's every account.
    const model = limit.model ?? host.chat(limit.chat.id)?.model
    const provider = saved.accounts.find((a) => a.id === account)?.provider ?? providerOf(model, saved.accounts)
    const runs = (a: ExtensionAccount) => a.id === account || !a.provider || a.provider === provider
    // With the user's choices unknown, no account is moved to: it may be one they switched off.
    const { rotation } = readRotation(host)
    const ring = rotation ? ringFor(saved.accounts, rotation[limit.engine]).filter(runs) : []

    // Another chat may have switched already; then this one follows.
    const active = ring.find((a) => a.id === saved.active)
    const from = ring.findIndex((a) => a.id === account)
    const next =
      active && active.id !== account && free(active)
        ? active
        : ring.map((_, i) => ring[(from + 1 + i) % ring.length]!).find((a) => a.id !== account && free(a))
    if (!next) {
      const others = ring.filter((a) => a.id !== account)
      const first = Math.min(...[account, ...others.map((a) => a.id)].map((id) => until({ id, name: id })))
      const out = moveOn(host, limit, first)
      if (out === true) return moving()
      const limited = `${nameOf(account)} hit its usage limit`
      if (!rotation) {
        return wait(`${limited}. Kothar didn’t switch accounts because your saved choices can’t be read. See Settings → Account switching.`)
      }
      if (out.size > 1) return allOut(out)
      if (!others.length) return wait(`${limited}, and there's no other account to switch to`)
      return wait(`Every account in the rotation has hit its usage limit. The first resets ${host.time.reset(first, at)}.`)
    }
    if (next.id !== saved.active) host.useAccount(limit.engine, next.id)
    moving()
    carryOn(host, limit, `${nameOf(account)} hit its usage limit, switched to ${next.name}`, promptOf(host, 'continue', CONTINUE_PROMPT))
  }

  return {
    // The id stays from when it only rotated accounts, so saved settings keep working.
    id: 'account-rotation',
    name: 'Account switching',
    summary: 'Move to another account at a usage limit',
    docs: 'https://kothar.sh/docs/extensions/usage-limits/',
    description:
      'When a turn hits its usage limit, it carries on: on the engine’s next saved account, then on the next model in ' +
      'the chat’s list that runs on another engine. What hit its limit is skipped until it resets. Turn the extension ' +
      'off to let a limit stop the turn.',
    enabledByDefault: true,
    settings: [
      {
        key: 'nextModel',
        type: 'boolean',
        label: 'Then move to the next model in the list',
        description: 'Once every account on an engine is used up, until its limit resets (Settings → Engines → Models).',
        default: true,
      },
    ],
    prompts: [
      { id: 'continue', label: 'Sent to carry on after switching accounts', text: CONTINUE_PROMPT, where: 'message' },
      { id: 'moved', label: 'Sent to carry on after moving to another engine', text: MOVED_PROMPT, where: 'message' },
    ],
    settingsVersion: 3,
    migrateSettings(saved) {
      if (typeof saved.accounts === 'string') typedNames = saved.accounts
      // 2: the typed names box became a page of saved accounts. 3: Switch automatically is gone: an extension whose only
      // job is switching switches once it's on, so its old value, on or off, is dropped. Everything else stays.
      const { accounts: _typed, [OLD_SWITCH]: _switch, ...rest } = saved
      return rest
    },
    onStart({ host }) {
      adopt(host)
    },
    settingsView: {
      // Drawing only reads: names not saved as a rotation yet show as the order they'll be saved in.
      render: ({ host }) => rotationView(host, typedNames),
      onAction: (action, { host }) => (adopt(host), rotationAction(host, action, now())),
    },
    onTurnSent({ kind, chat, engine, account }) {
      if (kind !== 'turn') return
      unstick(chat.id)
      running.set(chat.id, { engine, ...(account !== undefined && { account }) })
    },
    onTurnStarted({ chat, continued: carriesOn }) {
      if (carriesOn) continued.add(chat.id)
      else continued.delete(chat.id)
    },
    // A limit can lift early (a bigger plan, more usage bought, a reset): once a turn finishes fine on an account, it's
    // no longer skipped, and nor is its engine.
    onTurnCompleted({ chat, error }, { host }) {
      const ran = running.get(chat.id)
      running.delete(chat.id)
      if (error !== undefined) return
      tries.delete(chat.id)
      if (ran && limits.works(host, ran.engine, ran.account)) unskip(host, ran.engine)
    },
    // Its wait for the limit is over: cancelled, or a message was sent.
    onStatusChanged(chat, status) {
      if (status !== 'waiting') unstick(chat.id)
    },
    onSettingsChanged(_change, { values: set }) {
      values = set
    },
    onChatRemoved(chat) {
      unstick(chat.id)
      for (const kept of [running, continued, left, tries]) kept.delete(chat.id)
    },
    onStop() {
      for (const chatId of [...stuck.keys()]) unstick(chatId)
    },
    // On, it reacts to every limit; turned off, Kothar doesn't call it and a limit stops the turn as without it.
    onLimitReached(reached, { host, values: set }) {
      adopt(host)
      values = set
      const { engine, account } = reached
      const at = now()
      const resets = reached.resetsAt ? Date.parse(reached.resetsAt) : NaN
      const resetAt = !Number.isFinite(resets) ? at + UNKNOWN_RESET_MS : resets > at ? resets : at + PAST_RESET_MS
      if (account !== undefined) limits.limited(host, engine, account, resetAt)
      // Turns already running on it started before the limit, so their finishing says nothing about it.
      for (const [id, ran] of running) if (ran.engine === engine && ran.account === account) running.delete(id)
      goOn(host, { ...reached, resetAt })
    },
  }
}

export default createAccountRotation()
