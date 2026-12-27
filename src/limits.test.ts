import type { ExtensionHost } from '@kothar/extension-api'
import { expect, it } from 'vitest'
import { LIMITS_FILE, openLimits } from './limits.ts'

const HOUR = 60 * 60_000
const NOW = Date.parse('2026-11-08T09:00:00Z')

function hostWith(text?: string) {
  const files = new Map<string, string>(text === undefined ? [] : [[LIMITS_FILE, text]])
  const storage = { read: (name: string) => files.get(name), write: (name: string, saved: string) => void files.set(name, saved) }
  const clock = { now: NOW }
  const open = () => openLimits(() => clock.now)
  return { host: { storage } as unknown as ExtensionHost, storage, files, clock, open }
}

it('starts with nothing limited when there is no file', () => {
  const t = hostWith()
  expect(t.open().until(t.host, 'codex', 'account')).toBe(0)
  expect([...t.files]).toEqual([])
})

it('remembers times for the next start, and drops those that have passed', () => {
  const t = hostWith()
  const limits = t.open()
  limits.limited(t.host, 'codex', 'account', NOW + HOUR)
  limits.limited(t.host, 'claude-code', 'default', NOW + 3 * HOUR)
  t.clock.now += 2 * HOUR
  const next = t.open()
  expect(next.until(t.host, 'codex', 'account')).toBe(0)
  expect(next.until(t.host, 'claude-code', 'default')).toBe(NOW + 3 * HOUR)
  next.limited(t.host, 'claude-code', 'account-2', NOW + 4 * HOUR)
  expect(Object.keys(JSON.parse(t.files.get(LIMITS_FILE)!))).toEqual(['claude-code'])
})

it('saves no account’s name or email, only when its limit lifts', () => {
  const t = hostWith()
  t.open().limited(t.host, 'codex', 'someone-example.com', NOW + HOUR)
  const text = t.files.get(LIMITS_FILE)!
  expect(text).not.toContain('example')
  expect(Object.values(JSON.parse(text).codex)).toEqual(['2026-11-08T10:00:00.000Z'])
})

it('sets a damaged file aside, never over an earlier one, and goes on', () => {
  for (const damaged of ['{"codex": {"acc', '[]', 'null', '{"codex": 3}']) {
    const t = hostWith(damaged)
    const limits = t.open()
    expect(limits.until(t.host, 'codex', 'account'), damaged).toBe(0)
    limits.limited(t.host, 'codex', 'account', NOW + HOUR)
    expect(t.files.get(`limits.damaged-${NOW}.json`)).toBe(damaged)
    expect(t.open().until(t.host, 'codex', 'account')).toBe(NOW + HOUR)
    // Damaged again later: both are kept.
    t.files.set(LIMITS_FILE, 'later')
    t.clock.now += 1
    t.open().until(t.host, 'codex', 'account')
    expect(t.files.get(`limits.damaged-${NOW}.json`)).toBe(damaged)
    expect(t.files.get(`limits.damaged-${NOW + 1}.json`)).toBe('later')
  }
})

it('keeps the good times beside one that isn’t a time', () => {
  const t = hostWith()
  t.open().limited(t.host, 'codex', 'b', NOW + HOUR)
  const saved = JSON.parse(t.files.get(LIMITS_FILE)!)
  t.files.set(LIMITS_FILE, JSON.stringify({ codex: { x: 'soon', y: 7, ...saved.codex } }))
  const limits = t.open()
  expect(['a', 'b', 'c'].map((id) => limits.until(t.host, 'codex', id))).toEqual([0, NOW + HOUR, 0])
})

it('leaves a file it can’t read alone, and still remembers until Kothar quits', () => {
  const t = hostWith('kept')
  t.storage.read = () => {
    throw new Error('EACCES')
  }
  const limits = t.open()
  limits.limited(t.host, 'codex', 'account', NOW + HOUR)
  expect(limits.until(t.host, 'codex', 'account')).toBe(NOW + HOUR)
  expect([...t.files]).toEqual([[LIMITS_FILE, 'kept']])
})

it('goes on when the times can’t be saved', () => {
  const t = hostWith()
  t.storage.write = () => {
    throw new Error('ENOSPC')
  }
  const limits = t.open()
  limits.limited(t.host, 'codex', 'account', NOW + HOUR)
  expect(limits.until(t.host, 'codex', 'account')).toBe(NOW + HOUR)
})

it('forgets the limit of an account that works again, for good', () => {
  const t = hostWith()
  const limits = t.open()
  limits.limited(t.host, 'codex', 'a', NOW + HOUR)
  limits.limited(t.host, 'codex', 'b', NOW + HOUR)
  expect(t.open().works(t.host, 'codex', 'a')).toBe(true)
  const next = t.open()
  expect(['a', 'b'].map((id) => next.until(t.host, 'codex', id))).toEqual([0, NOW + HOUR])
  // One that wasn't limited saves nothing.
  t.storage.write = () => {
    throw new Error('written')
  }
  expect(next.works(t.host, 'codex', 'a')).toBe(false)
  expect(next.works(t.host, 'claude-code', 'a')).toBe(false)
})
