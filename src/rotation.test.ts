import type { ExtensionAccounts, ExtensionHost, ExtensionView } from '@kothar/extension-api'
import { expect, it } from 'vitest'
import { adoptNames, fromNames, readRotation, ringFor, ROTATION_FILE, rotationAction, rotationView } from './rotation.ts'

// A host with saved accounts per engine and storage in memory.
function hostWith(saved: ExtensionAccounts[]) {
  const files = new Map<string, string>()
  let refreshed = 0
  const host = {
    storage: { dir: '/x', read: (name: string) => files.get(name), write: (name: string, text: string) => void files.set(name, text) },
    accounts: (engine: string) => saved.find((s) => s.engine === engine),
    chats: () => [{ id: 'c', name: 'Space', engine: 'fake' }],
    refresh: () => void refreshed++,
  } as unknown as ExtensionHost
  return { host, files, refreshed: () => refreshed }
}

const claude: ExtensionAccounts = {
  engine: 'claude-code',
  active: 'work',
  accounts: [
    { id: 'work', name: 'Work' },
    { id: 'side', name: 'Side project' },
    { id: 'old', name: 'Old laptop', signedIn: false },
  ],
}
const view = (host: ExtensionHost) => JSON.stringify(rotationView(host))
// The page's accounts in order, each with its switch.
const listed = (host: ExtensionHost, typedNames?: string) => {
  const page = rotationView(host, typedNames) as Extract<ExtensionView, { type: 'stack' }>
  return page.children.flatMap((c) => (c.type === 'list' ? c.items.map((i) => `${i.label} ${i.button?.pressed ? 'on' : 'off'}`) : []))
}

it('lists each engine’s saved accounts in order, with the active one and signed-out ones marked', () => {
  const { host } = hostWith([claude, { engine: 'fake', active: 'default', accounts: [{ id: 'default', name: 'Default' }] }])
  const page = view(host)
  expect(page).toContain('"text":"Claude Code"')
  expect(page).toContain('"label":"Work","oneLine":true,"badges":[{"text":"Active"')
  expect(page).toContain('"label":"Old laptop","oneLine":true,"badges":[{"text":"Signed out"')
  expect(listed(host)).toEqual(['Work on', 'Side project on', 'Old laptop on'])
  // An engine with one account is named once, not listed.
  expect(page).not.toContain('"text":"fake"')
  expect(page).toContain('fake has one account, so nothing to rotate.')
})

it('warns when an engine has only one account on and signed in', () => {
  const { host } = hostWith([claude])
  rotationAction(host, { name: 'use:claude-code:side', value: 'off' })
  expect(view(host)).toContain('Only one account is on and signed in')
})

it('switches an account off and moves one, saved in its storage and used for the rotation', () => {
  const { host, refreshed } = hostWith([claude])
  rotationAction(host, { name: 'use:claude-code:work', value: 'off' })
  rotationAction(host, { name: 'order:claude-code', value: ['side', 'work'] })
  expect(readRotation(host).rotation).toEqual({ 'claude-code': { order: ['side', 'work', 'old'], off: ['work'] } })
  expect(listed(host)).toEqual(['Side project on', 'Work off', 'Old laptop on'])
  expect(ringFor(claude.accounts, readRotation(host).rotation?.['claude-code']).map((a) => a.id)).toEqual(['side'])
  rotationAction(host, { name: 'use:claude-code:work', value: 'on' })
  expect(ringFor(claude.accounts, readRotation(host).rotation?.['claude-code']).map((a) => a.id)).toEqual(['side', 'work'])
  expect(refreshed()).toBe(3)
})

it('points to Settings → Engines when there are no saved accounts', () => {
  const page = view(hostWith([]).host)
  expect(page).toContain('No engine has two saved accounts yet')
  expect(page).toContain('kothar:settings/engines#section-accounts')
})

it('reads the old box’s names as each engine’s order, leaving out the rest and dropping unknown names', () => {
  expect(fromNames('Side project, nobody\nwork', [claude])).toEqual({ 'claude-code': { order: ['side', 'work'], off: ['old'] } })
  expect(fromNames('  ', [claude])).toEqual({})
  // An engine no name matches keeps every account.
  expect(fromNames('Work', [claude, { engine: 'pi', active: 'p', accounts: [{ id: 'p', name: 'Pi login' }] }])).toEqual({
    'claude-code': { order: ['work'], off: ['side', 'old'] },
  })
})

it('shows the old box’s names in their order before they’re saved, and saves nothing by drawing', () => {
  const { host, files } = hostWith([claude])
  expect(listed(host, 'Side project\nWork')).toEqual(['Side project on', 'Work on', 'Old laptop off'])
  expect([...files]).toEqual([])
})

const DAMAGED = ['{"claude-code": {"order": ["wo', '[]', 'null', '{"claude-code": 3}', '{"claude-code": {"order": [], "off": "side"}}', '{"claude-code": {"off": [7]}}']

it('shows every account off when the saved choices are damaged, and sets the file aside before saving new ones', () => {
  for (const damaged of DAMAGED) {
    const { host, files } = hostWith([claude, { engine: 'codex', active: 'x', accounts: [{ id: 'x', name: 'X' }, { id: 'y', name: 'Y' }] }])
    files.set(ROTATION_FILE, damaged)
    expect(listed(host), damaged).toEqual(['Work off', 'Side project off', 'Old laptop off', 'X off', 'Y off'])
    expect(view(host)).toContain('Your saved choices are damaged')
    expect([...files]).toEqual([[ROTATION_FILE, damaged]])

    rotationAction(host, { name: 'use:claude-code:work', value: 'on' }, 5)
    expect(files.get('rotation.damaged-5.json')).toBe(damaged)
    // The other engine's choices were lost too, so its accounts stay off.
    expect(listed(host)).toEqual(['Work on', 'Side project off', 'Old laptop off', 'X off', 'Y off'])
    expect(view(host)).not.toContain('damaged')
    rotationAction(host, { name: 'use:claude-code:side', value: 'on' }, 6)
    expect([...files.keys()]).toEqual([ROTATION_FILE, 'rotation.damaged-5.json'])
  }
})

it('starts an engine no chat runs on with its accounts off too when the saved choices are damaged', () => {
  const other: ExtensionAccounts = { engine: 'antigravity', active: 'p', accounts: [{ id: 'p', name: 'One login' }, { id: 'q', name: 'Other login' }] }
  const { host, files } = hostWith([claude, other])
  files.set(ROTATION_FILE, '{"antigravity": {"order": [], "off": ["q"')
  rotationAction(host, { name: 'use:claude-code:work', value: 'on' })
  expect(readRotation(host).rotation?.antigravity).toEqual({ order: ['p', 'q'], off: ['p', 'q'] })
})

it('never writes over a damaged file it couldn’t set aside', () => {
  const { host, files } = hostWith([claude])
  files.set(ROTATION_FILE, 'damaged')
  const write = host.storage.write
  host.storage.write = (name, text) => {
    if (name !== ROTATION_FILE) throw new Error('ENOSPC')
    write(name, text)
  }
  expect(() => rotationAction(host, { name: 'use:claude-code:work', value: 'on' })).toThrow('ENOSPC')
  expect([...files]).toEqual([[ROTATION_FILE, 'damaged']])
})

it('leaves saved choices it can’t read alone, and offers nothing to change', () => {
  const { host, files } = hostWith([claude])
  files.set(ROTATION_FILE, 'kept')
  host.storage.read = () => {
    throw new Error('EACCES')
  }
  expect(listed(host)).toEqual([])
  expect(listed(host, 'Work')).toEqual([])
  expect(view(host)).toContain('can’t be read right now')
  rotationAction(host, { name: 'use:claude-code:work', value: 'on' })
  expect(adoptNames(host, 'Work')).toBe(true)
  expect([...files]).toEqual([[ROTATION_FILE, 'kept']])
})
