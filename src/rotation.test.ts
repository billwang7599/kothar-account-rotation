import type { ExtensionAccounts, ExtensionHost, ExtensionView } from '@kothar/extension-api'
import { expect, it } from 'vitest'
import { fromNames, readRotation, ringFor, rotationAction, rotationView } from './rotation.ts'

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
  expect(readRotation(host)).toEqual({ 'claude-code': { order: ['side', 'work', 'old'], off: ['work'] } })
  expect(listed(host)).toEqual(['Side project on', 'Work off', 'Old laptop on'])
  expect(ringFor(claude.accounts, readRotation(host)['claude-code']).map((a) => a.id)).toEqual(['side'])
  rotationAction(host, { name: 'use:claude-code:work', value: 'on' })
  expect(ringFor(claude.accounts, readRotation(host)['claude-code']).map((a) => a.id)).toEqual(['side', 'work'])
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
