// 局域网快传的收发记录和会话收尾：记录存在本机 IndexedDB，刷新后还在。
import { markRaw, reactive, toRaw } from 'vue'
import { host } from './host.js'
import { meter } from './meter.js'
import * as store from './store.js'
import { owner, sessions, signal, tx } from './core.js'
import { scheduleResume } from './send.js'
import { ensureBlob, flushSinks } from './receive.js'

// ---------- 传输记录（存在本机 IndexedDB，刷新后还在） ----------
const KEEP_RECORDS = 100
const STORE_MAX = 2 * 1024 ** 3 // 收到的文件在本机最多留这么多，超出从最早的删（记录留着）
const PARTIAL_DAYS = 3 // 没传完的留这么久等续传
export const RESUME_FOR = 10 * 60 * 1000 // 发送方断了以后自动重试多久
export const SEG = 4 * 1024 * 1024 // 收到的内容攒够这么多存一段
export const ACTIVE = ['waiting', 'connecting', 'sending', 'receiving', 'finishing']
export const outFiles = new Map() // 记录 id → 发送的 File 列表（只在本页面内存里）
export const sinks = new Map() // `${id}|${i}` → 正在收的文件
export const lastIn = new Map() // 记录 id → 最近一次接收会话（续传时先等它把手上的数据存完）
export const resumeTimers = new Map()

export const newId = () => {
  const b = crypto.getRandomValues(new Uint8Array(12))
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

const BLANK = { id: '', tid: '', dir: 'out', peer: null, files: [], total: 0, done: 0, state: 'waiting', route: '',
  curName: '', curIndex: 0, note: '', elapsed: 0, avg: 0, eta: 0, routeText: '', speed: 0, error: '', results: [],
  started: 0, ended: 0, dirHandle: null }

export function newItem(fields) {
  const it = reactive({ ...BLANK, started: Date.now(), ...fields })
  if (!it.id) it.id = it.tid
  it.results.forEach((r, i) => { r._id = it.id; r._i = i })
  const old = tx.items.findIndex((x) => x.id === it.id)
  if (old >= 0) tx.items.splice(old, 1)
  tx.items.unshift(it)
  trimRecords()
  save(it, true)
  return it
}

const RESULT_KEYS = ['name', 'size', 'type', 'complete', 'onDisk', 'dirName', 'saved', 'stored', 'needsDisk', 'gone']
function plain(it) {
  const out = { owner }
  for (const k of ['id', 'tid', 'dir', 'total', 'done', 'state', 'route', 'routeText', 'error', 'started', 'ended', 'elapsed', 'avg']) out[k] = it[k]
  out.peer = JSON.parse(JSON.stringify(it.peer))
  out.files = JSON.parse(JSON.stringify(it.files))
  out.results = it.results.map((r) => {
    const o = {}
    for (const k of RESULT_KEYS) if (r[k] !== undefined) o[k] = r[k]
    if (r.handle) o.handle = toRaw(r.handle)
    return o
  })
  out.dirHandle = it.dirHandle ? toRaw(it.dirHandle) : null
  return out
}

const saveTimers = new Map()
export function save(it, now = false) {
  const go = () => { clearTimeout(saveTimers.get(it.id)); saveTimers.delete(it.id); store.putRecord(plain(it)).catch(() => {}) }
  if (now) go()
  else if (!saveTimers.has(it.id)) saveTimers.set(it.id, setTimeout(go, 2000)) // 传输中最多两秒存一次
}

// 打开页面时读回记录：传到一半的标成「中断」，等续传
let restored = null
// 接收方刷新前正在收的：上线后告诉发送方「这边断了」，发送方就会用续传号重新邀请
// （直连断了发送方自己知道；服务器中转时发送方可能已经传完在等确认，不告诉它就一直等）
const nudges = new Set()
export function nudgeSenders() {
  for (const tid of nudges) signal(tid, 'failed', { resumable: true }).catch(() => {})
  nudges.clear()
}
export function restoreRecords() {
  restored ||= (async () => {
    if (!(await store.ok())) return
    store.persist()
    const recs = (await store.getRecords()).sort((a, b) => b.started - a.started)
    const now = Date.now()
    for (const r of recs) {
      if (tx.items.some((x) => x.id === r.id)) continue
      if (r.owner && r.owner !== owner) continue // 这台电脑上别的账号的记录，等他自己登录再显示
      if (!r.owner) store.putRecord({ ...r, owner }).catch(() => {})
      if (ACTIVE.includes(r.state)) {
        if (r.dir === 'in' && r.tid) nudges.add(r.tid)
        r.state = 'paused'
        r.error = r.dir === 'out' ? '页面刷新，传输中断，请点击“继续传输”并重新选择文件' : '页面刷新，传输中断，等待对方续传'
      }
      const it = reactive({ ...BLANK, ...r, dirHandle: r.dirHandle ? markRaw(r.dirHandle) : null })
      it.results = r.results.map((x, i) => ({ url: '', blob: null, ...x, handle: x.handle ? markRaw(x.handle) : null, _id: it.id, _i: i }))
      if (it.state === 'paused' && now - (it.ended || it.started) > PARTIAL_DAYS * 864e5) {
        it.state = 'failed'
        it.error = '续传超时，已取消'
        dropIncomplete(it)
        save(it, true)
      }
      tx.items.push(it)
    }
    // 图片缩略图
    for (const it of tx.items) {
      for (const r of it.results) if (r.stored && r.type?.startsWith('image/') && r.size < 20 * 1024 * 1024) ensureBlob(r).catch(() => {})
    }
  })().catch(() => {})
  return restored
}

function trimRecords() {
  const idle = tx.items.filter((x) => !ACTIVE.includes(x.state) && x.state !== 'paused')
  while (tx.items.length > KEEP_RECORDS && idle.length) removeItem(idle.pop())
}

// 收到的文件在本机超过上限：从最早的记录开始删文件内容（记录留着，标「已清理」）
export function trimStorage() {
  let used = 0
  for (const it of tx.items) for (const r of it.results) if (r.stored) used += r.size
  for (let k = tx.items.length - 1; k >= 0 && used > STORE_MAX; k--) {
    const it = tx.items[k]
    if (ACTIVE.includes(it.state)) continue
    let changed = false
    it.results.forEach((r, i) => {
      if (!r.stored || used <= STORE_MAX) return
      store.dropParts(`${it.id}|${i}|`).catch(() => {})
      used -= r.size
      if (r.url) URL.revokeObjectURL(r.url)
      Object.assign(r, { stored: false, gone: true, blob: null, url: '' })
      changed = true
    })
    if (changed) save(it, true)
  }
}

// 没收完的文件不要了：删掉已存的段
export function dropIncomplete(it) {
  if (it.dir !== 'in') return
  it.results.forEach((r, i) => {
    if (r.complete) return
    sinks.delete(`${it.id}|${i}`)
    store.dropParts(`${it.id}|${i}|`).catch(() => {})
  })
}

export function removeItem(it) {
  if (ACTIVE.includes(it.state)) return
  clearTimeout(resumeTimers.get(it.id))
  const k = tx.items.indexOf(it)
  if (k >= 0) tx.items.splice(k, 1)
  for (const r of it.results) if (r.url) URL.revokeObjectURL(r.url)
  outFiles.delete(it.id)
  for (let i = 0; i < it.results.length; i++) sinks.delete(`${it.id}|${i}`)
  store.deleteRecord(it.id).catch(() => {})
}

export function clearItems() {
  for (const it of [...tx.items]) if (it.state !== 'paused') removeItem(it)
}

// 计时从对方点「接收」后开始（等对方点接收的时间不算）
export const speedMeter = (it) => meter(it)

const ROUTES = { lan: '局域网直连', p2p: '直连', server: '服务器中转' }

export function setRoute(it, key, extra = '') {
  it.route = key
  it.routeText = (key === 'node' ? host.nodeLabel : ROUTES[key]) + (extra ? ` ${extra}` : '')
}

// 直连走的是哪条路：两头都是内网地址（host 候选）就是局域网直连
export async function directKind(pc) {
  try {
    const stats = await pc.getStats()
    let pair
    stats.forEach((r) => {
      if (r.type === 'transport' && r.selectedCandidatePairId) pair = stats.get(r.selectedCandidatePairId)
    })
    if (!pair) stats.forEach((r) => { if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') pair = r })
    const l = pair && stats.get(pair.localCandidateId)
    const rm = pair && stats.get(pair.remoteCandidateId)
    if (l?.candidateType === 'host' && rm?.candidateType === 'host') return 'lan'
  } catch { /* 拿不到就算普通直连 */ }
  return 'p2p'
}

export function newPeer(s) {
  const pc = new RTCPeerConnection({ iceServers: tx.config.ice_servers || [] })
  pc.onicecandidate = (e) => { if (e.candidate) signal(s.tid, 'ice', e.candidate.toJSON()).catch(() => {}) }
  s.pc = pc
  s.pendingIce = []
  return pc
}

export async function addIce(s, c) {
  if (!s.pc) return
  if (!s.pc.remoteDescription) { s.pendingIce.push(c); return }
  try { await s.pc.addIceCandidate(c) } catch { /* 过期候选 */ }
}

export async function setRemote(s, desc) {
  await s.pc.setRemoteDescription(desc)
  for (const c of s.pendingIce.splice(0)) await addIce(s, c)
}

export function closePeer(s) {
  try { s.dc?.close() } catch { /* 忽略 */ }
  try { s.pc?.close() } catch { /* 忽略 */ }
  s.pc = null
  s.dc = null
}

export function endSession(s) {
  s.dead = true
  s.stopMeter?.()
  clearTimeout(s.timer)
  closePeer(s)
  sessions.delete(s.tid)
}

export function finish(s, state, error = '') {
  const it = s.item
  if (!ACTIVE.includes(it.state) && it.state !== 'paused') return
  if (sessions.get(s.tid) !== s && it.tid !== s.tid) return // 已经换成新一轮续传了
  it.state = state
  it.error = error
  it.ended = Date.now()
  endSession(s)
  if (state !== 'done') dropIncomplete(it)
  save(it, true)
}

// 中断但可以续传：发送方自动重试，接收方等着
export function pause(s, error) {
  const it = s.item
  if (!ACTIVE.includes(it.state) || it.tid !== s.tid) return
  it.state = 'paused'
  it.error = error
  it.ended = Date.now()
  endSession(s)
  if (it.dir === 'in') s.chain = (s.chain || Promise.resolve()).catch(() => {}).then(() => flushSinks(it)).catch(() => {})
  save(it, true)
  if (it.dir === 'out') scheduleResume(it)
}
