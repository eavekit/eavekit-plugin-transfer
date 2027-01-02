// 快传本机存储（IndexedDB）：传输记录、收到的文件内容（分段存）。只在这台设备的这个浏览器里，不上传。
//
// records：一条传输一条记录，键是续传号 id（同一批文件断了再续，id 不变）。
// parts：收到的内容按段存，键 `${id}|${文件序号}|${段号6位}`。没收完的段用来续传；收完的段就是这个文件本身，
//        打开时拼成一个 Blob（不复制）。存到所选文件夹的文件写完后段就删掉。
// 浏览器不支持或无痕模式打不开 IndexedDB 时 ok() 为 false，快传退回只在内存里、刷新即丢。
import { host, t } from './host.js'

let dbp = null
let usable = typeof indexedDB !== 'undefined'

function db() {
  if (!usable) return Promise.reject(new Error(t('db.none')))
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(host.storagePrefix, 1)
      req.onupgradeneeded = () => {
        const d = req.result
        if (!d.objectStoreNames.contains('records')) d.createObjectStore('records', { keyPath: 'id' })
        if (!d.objectStoreNames.contains('parts')) d.createObjectStore('parts')
      }
      // 有的浏览器（无痕、存储被禁用、Safari 偶发）打开一直没有回音：3 秒没打开就当用不了，退回内存
      const timer = setTimeout(() => { usable = false; reject(new Error(t('db.open'))) }, 3000)
      req.onsuccess = () => { clearTimeout(timer); resolve(req.result) }
      req.onerror = () => { clearTimeout(timer); usable = false; reject(req.error) }
      req.onblocked = () => { clearTimeout(timer); usable = false; reject(new Error(t('db.busy'))) }
    })
  }
  return dbp
}

export async function ok() {
  try { await db(); return true } catch { return false }
}

function run(store, mode, fn) {
  return db().then((d) => new Promise((resolve, reject) => {
    const work = d.transaction(store, mode)
    let out
    Promise.resolve(fn(work.objectStore(store))).then((v) => { out = v })
    work.oncomplete = () => resolve(out)
    work.onerror = () => reject(work.error)
    work.onabort = () => reject(work.error || new Error(t('db.write')))
  }))
}

const req = (r) => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error) })
const range = (prefix) => IDBKeyRange.bound(prefix, `${prefix}￿`)
const pad = (n) => String(n).padStart(6, '0')

// ---- 记录 ----
export const putRecord = (rec) => run('records', 'readwrite', (s) => { s.put(rec) })
export const getRecords = () => run('records', 'readonly', (s) => req(s.getAll()))
export const deleteRecord = (id) => run('records', 'readwrite', (s) => { s.delete(id) }).then(() => dropParts(`${id}|`))

// ---- 分段 ----
export const putPart = (id, i, seq, blob) => run('parts', 'readwrite', (s) => { s.put(blob, `${id}|${i}|${pad(seq)}`) })
export const dropParts = (prefix) => run('parts', 'readwrite', (s) => { s.delete(range(prefix)) })

// 某个文件已经存了的段：{ seq: 下一段号, bytes: 已有字节, blobs }
export async function partsOf(id, i) {
  const blobs = await run('parts', 'readonly', (s) => req(s.getAll(range(`${id}|${i}|`))))
  return { seq: blobs.length, bytes: blobs.reduce((a, b) => a + b.size, 0), blobs }
}

export async function fileBlob(id, i, type) {
  const { blobs } = await partsOf(id, i)
  return new Blob(blobs, { type: type || 'application/octet-stream' })
}

// 让浏览器别在空间紧张时自动清掉（Chrome 对常用站点会直接同意）
export function persist() {
  navigator.storage?.persist?.().catch(() => {})
}
