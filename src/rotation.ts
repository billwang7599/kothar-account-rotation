// Which saved accounts Usage limits moves through, and in what order: per engine, kept in the extension's storage
// (rotation.json) and set on its Settings page. An engine with nothing saved rotates through every signed-in account,
// in the order Settings → Engines → Accounts lists them.
import type { ExtensionAccount, ExtensionAccounts, ExtensionHost, ExtensionView } from '@kothar/extension-api'

export const ROTATION_FILE = 'rotation.json'
const ACCOUNTS_LINK = 'kothar:settings/engines#section-accounts'
const ENGINE_NAMES: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  pi: 'pi',
  antigravity: 'Antigravity',
}
// The engines above are always looked at, with or without a chat on them, so that damaged choices start again with every
// one of their accounts off (allOff). Any other engine comes from the chats that run on it.
const KNOWN_ENGINES = Object.keys(ENGINE_NAMES)
export const engineName = (engine: string) => ENGINE_NAMES[engine] ?? engine

// order: account ids, first tried first. off: ids left out of the rotation.
export type EngineRotation = { order: string[]; off: string[] }
export type Rotation = Record<string, EngineRotation>

// The user's saved choices. rotation is missing when they can't be known: the file is there but damaged (damaged: its
// text) or can't be read. Then no account may be moved to, since it may be one the user switched off.
export type SavedRotation = { rotation: Rotation } | { rotation?: undefined; damaged?: string }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isIds = (value: unknown): value is string[] => Array.isArray(value) && value.every((id) => typeof id === 'string')

function parse(text: string): Rotation | undefined {
  let saved: unknown
  try {
    saved = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isRecord(saved)) return undefined
  const rotation: Rotation = {}
  for (const [engine, entry] of Object.entries(saved)) {
    if (!isRecord(entry)) return undefined
    const { order = [], off = [] } = entry
    if (!isIds(order) || !isIds(off)) return undefined
    rotation[engine] = { order, off }
  }
  return rotation
}

export function readRotation(host: Pick<ExtensionHost, 'storage'>): SavedRotation {
  let text: string | undefined
  try {
    text = host.storage.read(ROTATION_FILE)
  } catch {
    return {}
  }
  if (text === undefined) return { rotation: {} }
  const rotation = parse(text)
  return rotation ? { rotation } : { damaged: text }
}

// Whether a rotation is saved. A file that can't be read is there too.
function hasSaved(host: Pick<ExtensionHost, 'storage'>) {
  try {
    return host.storage.read(ROTATION_FILE) !== undefined
  } catch {
    return true
  }
}

// Every account off: where the user starts again from when their choices are lost, so none is used without their say.
const allOff = (all: ExtensionAccounts[]): Rotation =>
  Object.fromEntries(all.map(({ engine, accounts }) => [engine, { order: accounts.map((a) => a.id), off: accounts.map((a) => a.id) }]))

const writeRotation = (host: Pick<ExtensionHost, 'storage'>, rotation: Rotation) =>
  host.storage.write(ROTATION_FILE, `${JSON.stringify(rotation, null, 2)}\n`)

/** The engine's accounts in rotation order (saved order first, then any added since, as listed), each with whether it's in. */
export function ordered(accounts: ExtensionAccount[], entry: EngineRotation | undefined) {
  const byId = new Map(accounts.map((account) => [account.id, account]))
  const first = (entry?.order ?? []).flatMap((id) => byId.get(id) ?? [])
  const rest = accounts.filter((account) => !first.includes(account))
  return [...first, ...rest].map((account) => ({ account, on: !(entry?.off ?? []).includes(account.id) }))
}

/** The accounts a usage limit can move to, in order: in the rotation and signed in. */
export const ringFor = (accounts: ExtensionAccount[], entry: EngineRotation | undefined) =>
  ordered(accounts, entry).filter(({ account, on }) => on && account.signedIn !== false).map(({ account }) => account)

// Every engine that has saved accounts: the known ones and any a chat runs on.
export function savedAccounts(host: Pick<ExtensionHost, 'accounts' | 'chats'>): ExtensionAccounts[] {
  const engines = [...new Set([...KNOWN_ENGINES, ...host.chats().map((chat) => chat.engine)])]
  return engines.flatMap((engine) => {
    const saved = host.accounts(engine)
    return saved?.accounts.length ? [saved] : []
  })
}

/**
 * The names typed in the old "Accounts to rotate through" box, as each engine's order: the accounts named, in that
 * order, and the rest left out. Names that match no account are dropped, and an engine none match keeps every account.
 */
export function fromNames(text: string, all: ExtensionAccounts[]): Rotation {
  const wanted = text.split(/[\n,]/).map((name) => name.trim().toLowerCase()).filter(Boolean)
  if (!wanted.length) return {}
  return Object.fromEntries(
    all.flatMap(({ engine, accounts }) => {
      const named = wanted.flatMap((want) => accounts.find((a) => a.id.toLowerCase() === want || a.name.toLowerCase() === want) ?? [])
      const order = [...new Set(named.map((a) => a.id))]
      return order.length ? [[engine, { order, off: accounts.filter((a) => !order.includes(a.id)).map((a) => a.id) }]] : []
    }),
  )
}

/**
 * Saves the old box's names as the rotation, unless a rotation is saved already. False while there are no saved
 * accounts to match them to yet.
 */
export function adoptNames(host: Pick<ExtensionHost, 'storage' | 'accounts' | 'chats'>, text: string) {
  if (hasSaved(host)) return true
  const all = savedAccounts(host)
  if (!all.some((saved) => saved.accounts.length > 1)) return false
  writeRotation(host, fromNames(text, all))
  return true
}

/** The Settings page. typedNames: the old box's names while they wait to be saved (adoptNames). */
export function rotationView(host: ExtensionHost, typedNames = ''): ExtensionView {
  const saved = savedAccounts(host)
  // Only engines with something to switch between; the rest are named once.
  const all = saved.filter(({ accounts }) => accounts.length > 1)
  const single = saved.filter(({ accounts }) => accounts.length === 1).map(({ engine }) => engineName(engine))
  const kept: SavedRotation = typedNames && !hasSaved(host) ? { rotation: fromNames(typedNames, saved) } : readRotation(host)
  const children: ExtensionView[] = [
    { type: 'heading', text: 'Accounts to rotate through' },
    {
      type: 'text',
      small: true,
      tone: 'muted',
      text: 'At a usage limit, the engine moves to the next account here that’s on and signed in, from the top. Accounts that hit their limit are skipped until it resets. Drag them to change the order.',
    },
  ]
  if (!all.length) {
    children.push({ type: 'text', small: true, text: 'No engine has two saved accounts yet. Add a second account to an engine to rotate between them.' })
    children.push({ type: 'link', text: 'Add accounts in Settings → Engines', url: ACCOUNTS_LINK })
    return { type: 'stack', children }
  }
  if (!kept.rotation) {
    const damaged = kept.damaged !== undefined
    children.push({
      type: 'text',
      small: true,
      tone: 'warning',
      text: damaged
        ? 'Your saved choices are damaged, so every account is off. Turn on the ones to switch between.'
        : 'Your saved choices can’t be read right now, so Kothar won’t switch accounts. They’re left as they are.',
    })
    // Nothing can be saved over a file that can't be read, so there's nothing to switch here.
    if (!damaged) return { type: 'stack', children }
  }
  const rotation = kept.rotation ?? allOff(saved)
  for (const { engine, active, accounts } of all) {
    const rows = ordered(accounts, rotation[engine])
    const inRing = rows.filter(({ account, on }) => on && account.signedIn !== false).length
    children.push({ type: 'heading', text: engineName(engine) })
    // Kothar's own list row: a long name is cut to fit, so its switch stays on its line.
    children.push({
      type: 'list',
      label: `${engineName(engine)} accounts, first tried first`,
      grouped: true,
      reorder: `order:${engine}`,
      items: rows.map(({ account, on }) => ({
        key: account.id,
        label: account.name,
        oneLine: true,
        badges: [
          ...(account.id === active ? [{ text: 'Active', tone: 'accent' as const, hint: 'The account the engine uses now' }] : []),
          ...(account.signedIn === false ? [{ text: 'Signed out', tone: 'warning' as const, hint: 'Skipped until you sign it in again' }] : []),
        ],
        button: {
          label: `Rotate through ${account.name}`,
          switch: true,
          pressed: on,
          action: { name: `use:${engine}:${account.id}`, value: on ? 'off' : 'on' },
        },
      })),
    })
    if (inRing < 2) {
      children.push({
        type: 'text',
        small: true,
        tone: 'warning',
        text: inRing ? 'Only one account is on and signed in, so there’s nothing to switch to.' : 'No account is on and signed in, so nothing switches.',
      })
    }
  }
  if (single.length) {
    const names = single.length === 1 ? single[0]! : `${single.slice(0, -1).join(', ')} and ${single.at(-1)}`
    children.push({ type: 'text', small: true, tone: 'muted', text: `${names} ${single.length === 1 ? 'has one account' : 'have one account each'}, so nothing to rotate.` })
  }
  children.push({ type: 'link', text: 'Add or sign in to accounts in Settings → Engines', url: ACCOUNTS_LINK })
  return { type: 'stack', children }
}

// Where id is in the order; an account added meanwhile goes last.
const placeIn = (order: unknown[], id: string) => (order.includes(id) ? order.indexOf(id) : order.length)

/**
 * A Settings page action: an account switched on or off, or the accounts put in a new order. A damaged file's text is
 * set aside under a name of its own first; one that can't be read is never written over. at: the time, for that name.
 */
export function rotationAction(host: ExtensionHost, action: { name: string; value?: unknown }, at = Date.now()) {
  const all = savedAccounts(host)
  const kept = readRotation(host)
  if (!kept.rotation && kept.damaged === undefined) return host.refresh()
  const rotation = kept.rotation ?? allOff(all)
  const place = (engine: string, change: (ids: string[], off: Set<string>) => void) => {
    const saved = all.find((a) => a.engine === engine)
    if (!saved) return
    const rows = ordered(saved.accounts, rotation[engine])
    const ids = rows.map(({ account }) => account.id)
    const off = new Set(rows.filter(({ on }) => !on).map(({ account }) => account.id))
    change(ids, off)
    rotation[engine] = { order: ids, off: ids.filter((id) => off.has(id)) }
    if (!kept.rotation && kept.damaged !== undefined) host.storage.write(`rotation.damaged-${at}.json`, kept.damaged)
    writeRotation(host, rotation)
  }
  if (action.name.startsWith('use:')) {
    const [, engine = '', ...rest] = action.name.split(':')
    const id = rest.join(':')
    place(engine, (ids, off) => {
      if (!ids.includes(id)) return
      if (action.value === 'off') off.add(id)
      else off.delete(id)
    })
  }
  // A list dragged into a new order: every account's id, first tried first.
  if (action.name.startsWith('order:') && Array.isArray(action.value)) {
    const wanted = action.value
    place(action.name.slice('order:'.length), (ids) => ids.sort((a, b) => placeIn(wanted, a) - placeIn(wanted, b)))
  }
  host.refresh()
}
