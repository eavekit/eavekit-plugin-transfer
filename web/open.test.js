import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'

// 检查时不装 vue，给它一个最小的替身
const vue = 'data:text/javascript,export const reactive = x => x, markRaw = x => x, toRaw = x => x'
register(`data:text/javascript,${encodeURIComponent(`export const resolve = (name, at, next) => name === 'vue' ? { url: ${JSON.stringify(vue)}, shortCircuit: true } : next(name, at)`)}`)

test('打开文件用新标签页，被拦了才用当前页', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { openResult } = await import('./receive.js'), gone = []
  const tab = { opener: 1 }, file = { name: 'a.txt', type: 'text/plain', blob: new Blob(['a']) }
  globalThis.location = { assign: url => gone.push(url) }
  // 和真的浏览器一样：带 noopener 时开成了也返回空
  globalThis.window = { open: (url, where, how = '') => how.includes('noopener') ? null : tab }
  await openResult(file)
  assert.deepEqual([gone.length, tab.opener], [0, null])
  globalThis.window = { open: () => null }
  await openResult(file)
  assert.equal(gone.length, 1)
})
