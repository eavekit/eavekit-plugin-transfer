import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { meter } from './meter.js'
import './testing.js'

const { configureHost, host, t } = await import('./host.js')
const { transferPlugin } = await import('./plugin.js')

test('真的框架收得下，页面的地址没变', async () => {
  const { createKit } = await import('eavekit-web'), { default: page } = await import('./page.js')
  const store = { s: {}, start: async () => {} }
  const kit = createKit({ host: {}, plugins: [page({}, { store })], strict: true })
  assert.deepEqual(kit.blocks.map(b => [b.key, b.at]), [['transfer:/transfer', ['page']], ['transfer.ask', ['notice']]])
  assert.equal(kit.blocks[0].badge(), 0)
  assert.deepEqual(createKit({ host: {}, plugins: [transferPlugin()], strict: true }).blocks, [])
})
test('站点没给的用默认', () => {
  configureHost({ userId: '3' })
  assert.deepEqual([host.userId, host.nodeApp, host.canUse()], ['3', 'eavekit-node', true])
})
test('提示跟着站点的语言', () => {
  assert.equal(t('left.sec', { n: 3 }), '剩余 3 秒')
  configureHost({ lang: () => 'en' })
  assert.equal(t('note.files', { user: 'Ann', name: 'Mac', n: 1 }), 'Ann (Mac) wants to send you 1 file')
  configureHost({ lang: () => '' })
})
test('续传时平均速度只算这一轮', () => {
  mock.timers.enable({ apis: ['setInterval', 'Date'] })
  const it = { done: 1000, total: 3000 }, stop = meter(it)
  it.done = 2000
  mock.timers.tick(1000)
  assert.deepEqual([it.avg, it.eta], [1000, 1])
  stop()
  assert.deepEqual([it.speed, it.eta], [0, 0])
  mock.timers.reset()
})
test('日期按站点的时区', async () => {
  const { setOffset, stamp } = await import('./clock.js'), t = Date.UTC(2026, 11, 25, 17, 5)
  setOffset(480)
  assert.equal(stamp(t), '2026-12-26 01:05')
  setOffset(-300)
  assert.equal(stamp(t), '2026-12-25 12:05')
  setOffset(undefined) // 后端没说，用设备自己的
  assert.match(stamp(t), /^2026-12-2[56] \d\d:\d\d$/)
})
