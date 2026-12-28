// When each account's usage limit lifts, kept in the extension's storage (limits.json) so a restart doesn't forget it:
// per engine, account → ISO time, and ENGINE → ISO time once the engine as a whole is used up. Accounts are saved as a
// hash of their id, since an old account's id was made from the name typed for it, often an email address; never a name,
// key or login.
import { createHash } from 'node:crypto'
import type { ExtensionHost } from '@kothar/extension-api'

export const LIMITS_FILE = 'limits.json'
type Storage = Pick<ExtensionHost, 'storage'>
// Per engine, by keyOf the account's id.
type Limits = Map<string, Map<string, number>>

// The whole engine's key beside its accounts', which are all 16 hex digits.
const ENGINE = 'engine'
const keyOf = (account: string | undefined) =>
  account === undefined ? ENGINE : createHash('sha256').update(account).digest('hex').slice(0, 16)

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

// The saved times still ahead, or undefined for text that isn't a limits file. An entry that isn't a time is left out.
function parse(text: string, at: number): Limits | undefined {
  let saved: unknown
  try {
    saved = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isRecord(saved) || !Object.values(saved).every(isRecord)) return undefined
  const limits: Limits = new Map()
  for (const [engine, accounts] of Object.entries(saved as Record<string, Record<string, unknown>>)) {
    const ahead = Object.entries(accounts)
      .map(([key, time]) => [key, typeof time === 'string' ? Date.parse(time) : NaN] as const)
      .filter(([, until]) => until > at)
    if (ahead.length) limits.set(engine, new Map(ahead))
  }
  return limits
}

/** Remembers when accounts' limits lift. now: the clock. Trouble with the file never stops a switch. */
export function openLimits(now: () => number) {
  let limits: Limits = new Map()
  let loaded = false
  // Off while the file is there but can't be read or set aside: it's left as it is, and times are kept in memory only.
  let saves = true

  const load = ({ storage }: Storage) => {
    if (loaded) return
    loaded = true
    try {
      const text = storage.read(LIMITS_FILE)
      if (text === undefined) return
      const found = parse(text, now())
      if (found) limits = found
      else storage.write(`limits.damaged-${now()}.json`, text)
    } catch {
      saves = false
    }
  }

  const save = ({ storage }: Storage) => {
    if (!saves) return
    const iso = [...limits].map(([engine, accounts]) => [engine, Object.fromEntries([...accounts].map(([key, until]) => [key, new Date(until).toISOString()]))])
    try {
      storage.write(LIMITS_FILE, `${JSON.stringify(Object.fromEntries(iso), null, 2)}\n`)
    } catch {
      // A full disk, say: the times hold until Kothar quits, and the next limit tries again.
    }
  }

  return {
    /** The engines with a limit noted, on an account or as a whole. */
    engines(host: Storage) {
      load(host)
      return [...limits.keys()]
    },
    /** When the account's limit lifts (without one: the whole engine's), in ms; 0 for one that isn't limited. */
    until(host: Storage, engine: string, account?: string) {
      load(host)
      return limits.get(engine)?.get(keyOf(account)) ?? 0
    },
    /** Notes that the account (undefined: the whole engine) is limited until then, and drops every time that has passed. */
    limited(host: Storage, engine: string, account: string | undefined, until: number) {
      load(host)
      const accounts = limits.get(engine) ?? new Map<string, number>()
      limits.set(engine, accounts.set(keyOf(account), until))
      const at = now()
      for (const [each, known] of limits) {
        for (const [key, lifts] of known) if (lifts <= at) known.delete(key)
        if (!known.size) limits.delete(each)
      }
      save(host)
    },
    /** Forgets the account's limit, and the engine's with it, since a turn just ran on it. True if it still counted as limited. */
    works(host: Storage, engine: string, account: string | undefined) {
      load(host)
      const accounts = limits.get(engine)
      const until = accounts?.get(keyOf(account))
      if (!accounts || until === undefined) return false
      accounts.delete(keyOf(account))
      accounts.delete(ENGINE)
      if (!accounts.size) limits.delete(engine)
      save(host)
      return until > now()
    },
  }
}
