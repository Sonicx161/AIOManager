import { test } from 'node:test'
import assert from 'node:assert/strict'
import { attachMobileViewportReset, type MobileViewportResetEnv } from './mobile-viewport-reset.ts'

function phone({ inSheet = true } = {}) {
  const listeners = new Map<string, Array<() => void>>()
  const on = (scope: string) => (type: string, listener: () => void) => {
    const key = `${scope}:${type}`
    listeners.set(key, [...(listeners.get(key) ?? []), listener])
  }
  const style = new Map<string, string>()
  const dataset: Record<string, string | undefined> = {}
  const revealed: unknown[] = []
  const input = {
    tagName: 'INPUT',
    type: 'text',
    closest: (selector: string) => (inSheet && selector === '[data-dialog-root]' ? {} : null),
    scrollIntoView: (options: unknown) => {
      revealed.push(options)
    },
  }
  const visualViewport = {
    height: 800,
    offsetTop: 0,
    addEventListener: on('vv'),
    removeEventListener: () => {},
  }
  const doc = {
    activeElement: null as unknown,
    documentElement: {
      scrollTop: 0,
      dataset,
      style: {
        setProperty: (key: string, value: string) => {
          style.set(key, value)
        },
        removeProperty: (key: string) => {
          style.delete(key)
        },
      },
    },
    body: { scrollTop: 0 },
    addEventListener: on('doc'),
    removeEventListener: () => {},
  }
  const env = {
    win: {
      scrollX: 0,
      scrollY: 0,
      innerHeight: 800,
      innerWidth: 390,
      scrollTo: () => {},
      matchMedia: () => ({ matches: true }),
      addEventListener: on('win'),
      removeEventListener: () => {},
      visualViewport,
    },
    doc,
    setTimeout: () => 0,
    clearTimeout: () => {},
  } as unknown as MobileViewportResetEnv
  const fire = (key: string) => {
    for (const listener of listeners.get(key) ?? []) listener()
  }
  return { env, style, dataset, revealed, input, visualViewport, doc, fire }
}

test('publishes the space above the keyboard and clears it afterwards', () => {
  const p = phone()
  attachMobileViewportReset(p.env)

  p.doc.activeElement = p.input
  p.visualViewport.height = 460
  p.visualViewport.offsetTop = 12
  p.fire('vv:resize')
  assert.equal(p.dataset.keyboardOpen, 'true')
  assert.equal(p.style.get('--aioman-vvh'), '460px')
  assert.equal(p.style.get('--aioman-vvt'), '12px')

  p.doc.activeElement = null
  p.visualViewport.height = 800
  p.visualViewport.offsetTop = 0
  p.fire('vv:resize')
  assert.equal(p.dataset.keyboardOpen, undefined)
  assert.equal(p.style.size, 0)
})

test('brings the focused sheet input into view once per keyboard height', () => {
  const p = phone()
  attachMobileViewportReset(p.env)
  p.doc.activeElement = p.input
  p.visualViewport.height = 460
  p.fire('vv:resize')
  p.fire('vv:scroll')
  p.fire('win:scroll')
  assert.equal(p.revealed.length, 1)

  p.visualViewport.height = 420
  p.fire('vv:resize')
  assert.equal(p.revealed.length, 2)
})

test('leaves inputs outside a sheet to the page', () => {
  const p = phone({ inSheet: false })
  attachMobileViewportReset(p.env)
  p.doc.activeElement = p.input
  p.visualViewport.height = 460
  p.fire('vv:resize')
  assert.equal(p.revealed.length, 0)
})
