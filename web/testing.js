// 测试用：不装 vue，给最小的替身；eavekit-web 用 vendor/ 里真的那一份，写法过时了这里就会报错。不进安装包
import { readdirSync, readFileSync } from 'node:fs'
import { register } from 'node:module'
import { gunzipSync } from 'node:zlib'

const vendor = new URL('../vendor/', import.meta.url)
const tar = gunzipSync(readFileSync(new URL(readdirSync(vendor).filter((f) => f.startsWith('eavekit-web-')).sort().at(-1), vendor)))
const read = (name) => {
  for (let at = 0; at < tar.length;) {
    const size = parseInt(tar.toString('latin1', at + 124, at + 136), 8) || 0
    if (tar.toString('utf8', at, at + 100).replace(/\0.*$/s, '') === name) return tar.toString('utf8', at + 512, at + 512 + size)
    at += 512 + Math.ceil(size / 512) * 512
  }
  throw new Error(`安装包里没有 ${name}`) // i18n: 只给跑测试的人看
}

const vue = `export const ref = value => ({ value }), computed = get => ({ get value () { return get() } })
export const reactive = x => x, shallowReactive = x => x, markRaw = x => x, toRaw = x => x, h = (...a) => a, onMounted = () => {}, onUnmounted = () => {}, watch = () => {}, nextTick = async () => {}`
const urls = Object.fromEntries(Object.entries({ vue, 'eavekit-web': read('package/index.js'), 'eavekit-web/i18n.js': read('package/i18n.js') }).map(([k, v]) => [k, `data:text/javascript,${encodeURIComponent(v)}`]))
register(`data:text/javascript,${encodeURIComponent(`const urls = ${JSON.stringify(urls)}
export const resolve = (name, at, next) => urls[name] ? { url: urls[name], shortCircuit: true } : next(name, at)`)}`)
