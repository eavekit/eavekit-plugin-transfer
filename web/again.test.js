import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'

// 检查时不装 vue，给它一个最小的替身
const vue = 'data:text/javascript,export const reactive = x => x, markRaw = x => x, toRaw = x => x'
register(`data:text/javascript,${encodeURIComponent(`export const resolve = (name, at, next) => name === 'vue' ? { url: ${JSON.stringify(vue)}, shortCircuit: true } : next(name, at)`)}`)

const kept = new Map()
globalThis.localStorage = { getItem: k => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v), removeItem: k => kept.delete(k) }
globalThis.window = { addEventListener: () => {} }
globalThis.document = { hidden: false, addEventListener: () => {} }

test('退出后停下，重新登录能接着用', async () => {
  const { configureTransfer, startTransfer, tx } = await import('./core.js')
  let signedIn = true, hellos = 0, polls = 0
  const pause = () => new Promise(ok => setTimeout(ok, 5))
  const until = async done => { for (let i = 0; i < 200 && !done(); i++) await pause(); assert.ok(done()) }
  configureTransfer({
    signedIn: () => signedIn,
    post: async () => { hellos++; return { device: { id: 'x' }, config: {} } },
    poll: async () => { polls++; await pause(); return { items: [] } }
  })
  startTransfer()
  startTransfer()
  await until(() => tx.online && polls)
  assert.equal(hellos, 1)
  signedIn = false
  await until(() => !tx.online)
  const before = polls
  await pause()
  assert.equal(polls, before)
  signedIn = true
  startTransfer()
  await until(() => tx.online && polls > before)
  assert.equal(hellos, 2)
  signedIn = false
  await until(() => !tx.online)
})
