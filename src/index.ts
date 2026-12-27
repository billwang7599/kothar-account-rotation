import type { Extension, ExtensionAccount, ExtensionHost } from '@kothar/extension-api'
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

// The provider in a model id of the form `provider/model`, when it's one a saved account signs in to. Engines whose ids
// don't have that form, or name a provider no account has, give none.
export function providerOf(model: string | undefined, accounts: ExtensionAccount[]) {
  const slash = model?.indexOf('/') ?? -1
  if (slash <= 0) return undefined
  const prefix = model!.slice(0, slash)
  return accounts.some((a) => a.provider === prefix) ? prefix : undefined
}

export function createAccountRotation(now = () => Date.now()): Extension {
  const limits = openLimits(now)
  // The old "Accounts to rotate through" box's names, read once as settings migrate, saved as the rotation once the
  // extension has its storage.
  let typedNames = ''
  // The account each chat's running turn runs on, while its finishing fine would show that account has usage left.
  const running = new Map<string, { engine: string; account: string }>()
  const adopt = (host: ExtensionHost) => {
    if (typedNames && adoptNames(host, typedNames)) typedNames = ''
  }

  return {
    // The id stays from when it only rotated accounts, so saved settings keep working.
    id: 'account-rotation',
    name: 'Account switching',
    summary: 'Carry on on another account at a usage limit',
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
      if (account === undefined) running.delete(chat.id)
      else running.set(chat.id, { engine, account })
    },
    // A limit can lift early (a bigger plan, more usage bought, a reset): once a turn finishes fine on an account, it's
    // no longer skipped, and nor is its engine.
    onTurnCompleted({ chat, error }, { host }) {
      const ran = running.get(chat.id)
      running.delete(chat.id)
      if (!ran || error !== undefined) return
      if (limits.works(host, ran.engine, ran.account)) host.skipEngine?.(ran.engine, new Date(now()).toISOString())
    },
    // On, it reacts to every limit; turned off, Kothar doesn't call it and a limit stops the turn as without it.
    onLimitReached({ account: limitedId, ...limit }, { host, values }) {
      adopt(host)
      const at = now()
      const resets = limit.resetsAt ? Date.parse(limit.resetsAt) : NaN
      const resetAt = Number.isFinite(resets) ? resets : at + UNKNOWN_RESET_MS
      const chatId = limit.chat.id
      // Every account is used up (or the engine keeps none): carry on on another engine in the chat's model list, if
      // Then move to the next model is on and one can run. False leaves the chat as it is, so the limit shows.
      const moveOn = (until: number) => {
        if (values.nextModel === false || typeof host.skipEngine !== 'function') return false
        host.skipEngine(limit.engine, new Date(until).toISOString())
        const chat = host.chat(chatId)
        const on = chat && (chat.runEngine ?? chat.engine)
        if (!chat || on === limit.engine) return false
        const to = `${engineName(on!)}${chat.model ? ` · ${chat.model}` : ''}`
        const moved = `${engineName(limit.engine)} hit its usage limit, moved to ${to} until ${host.time.ahead(until, at)}`
        if (!limit.output) {
          host.note(chatId, moved, PAST_LIMIT)
          host.retry(chatId)
        } else {
          host.note(chatId, `${moved} and continued`, PAST_LIMIT)
          host.continue(chatId, promptOf(host, 'moved', MOVED_PROMPT))
        }
        return true
      }
      const saved = host.accounts(limit.engine)
      if (!saved || limitedId === undefined) return void moveOn(resetAt)
      // Narrowed for the closures below.
      const account = limitedId
      limits.limited(host, limit.engine, account, resetAt)
      // Turns already running on it started before the limit, so their finishing says nothing about it.
      for (const [id, ran] of running) if (ran.engine === limit.engine && ran.account === account) running.delete(id)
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
        if (moveOn(first)) return
        const limited = `${nameOf(account)} hit its usage limit`
        if (!rotation) {
          return host.note(chatId, `${limited}. Kothar didn’t switch accounts because your saved choices can’t be read. See Settings → Account switching.`)
        }
        if (!others.length) return host.note(chatId, `${limited}, and there's no other account to switch to`)
        return host.note(
          chatId,
          `Every account in the rotation has hit its usage limit. The first resets ${host.time.reset(first, at)}.`,
        )
      }
      if (next.id !== saved.active) host.useAccount(limit.engine, next.id)
      const switched = `${nameOf(account)} hit its usage limit, switched to ${next.name}`
      if (!limit.output) {
        host.note(chatId, switched, PAST_LIMIT)
        return host.retry(chatId)
      }
      host.note(chatId, `${switched} and continued`, PAST_LIMIT)
      host.continue(chatId, promptOf(host, 'continue', CONTINUE_PROMPT))
    },
  }
}

export default createAccountRotation()
