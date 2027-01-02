// 局域网快传的接收：接收邀请、按段存进本机、写进选好的文件夹、打开和保存收到的文件、系统分享菜单。
import { markRaw, reactive } from 'vue'
import { host, t } from './host.js'
import * as store from './store.js'
import { BIG_TO_DISK, LINK_MS, deviceId, sessions, signal, tx } from './core.js'
import { SEG, addIce, closePeer, directKind, endSession, finish, lastIn, newItem, newPeer, pause, save, setRemote, setRoute, sinks, speedMeter, trimStorage } from './records.js'
import { pick, pushText, saveTexts } from './send.js'

// ---------- 接收 ----------
export function onInvite(m) {
  if (!m.files.length) {
    const entry = reactive({ dir: 'in', peer: pick(m.from), text: m.note, at: Date.now(), copied: false })
    pushText(entry)
    // 自己其他设备发来的：当成「通用剪贴板」，页面在前台时直接放进剪贴板（浏览器要求页面有焦点）
    if (m.from.mine && tx.autoCopy && document.hasFocus() && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(m.note).then(() => { entry.copied = true; saveTexts() }).catch(() => {})
    }
    notifySystem(m.from.mine ? t('note.mine', { name: m.from.name }) : t('note.text', { user: m.from.user_name, name: m.from.name }), m.note)
    tx.open = true
    return
  }
  // 续传：同一台设备、同一个续传号、同样的文件，之前接收过的就自动接上
  const rec = m.resume && tx.items.find((x) => x.id === m.resume && x.dir === 'in' && x.peer?.id === m.from.id)
  if (rec && !['cancelled', 'rejected'].includes(rec.state) && sameFiles(rec.files, m.files)) {
    beginReceive(rec, m.tid).catch(() => {})
    return
  }
  tx.incoming.push(m)
  const n = m.files.length
  notifySystem(t('note.files', { user: m.from.user_name, name: m.from.name, n }), m.files.map((f) => f.name).join(t('list')))
}

function notifySystem(title, body) {
  if (!document.hidden || typeof Notification === 'undefined' || Notification.permission !== 'granted') return
  try { new Notification(title, { body, tag: host.lockName, icon: host.icon || undefined }) } catch { /* 安卓要经 SW，忽略 */ }
}

export const canSaveToDisk = () => typeof window.showDirectoryPicker === 'function'
export const wantsDisk = (inv) => canSaveToDisk() && inv.total >= BIG_TO_DISK

export async function reject(inv) {
  tx.incoming = tx.incoming.filter((x) => x.tid !== inv.tid)
  await signal(inv.tid, 'reject').catch(() => {})
}

// 点「接收」（toDisk 时先选文件夹，必须在点击里调用）
export async function accept(inv, toDisk = false) {
  let dir = null
  if (toDisk) {
    try { dir = await window.showDirectoryPicker({ mode: 'readwrite' }) } catch (e) {
      if (e.name === 'AbortError') return null
      throw e
    }
  }
  tx.incoming = tx.incoming.filter((x) => x.tid !== inv.tid)
  const it = newItem({ id: inv.resume || inv.tid, tid: inv.tid, dir: 'in', peer: pick(inv.from), files: inv.files, total: inv.total,
    state: 'connecting', dirHandle: dir ? markRaw(dir) : null,
    results: inv.files.map((f) => ({ name: f.name, size: f.size, type: f.type, url: '', blob: null, complete: false, onDisk: false, saved: '' })) })
  await beginReceive(it, inv.tid)
  return it
}

const sameFiles = (a, b) => a.length === b.length && a.every((f, i) => f.name === b[i].name && f.size === b[i].size)

// 开始（或续上）接收：告诉对方每个文件已有多少字节
async function beginReceive(it, tid) {
  const prev = lastIn.get(it.id)
  if (prev && prev.tid !== tid) {
    endSession(prev)
    await prev.chain?.catch(() => {})
    await flushSinks(it).catch(() => {})
  }
  Object.assign(it, { tid, state: 'connecting', error: '', note: '', speed: 0, eta: 0 })
  const s = { tid, item: it, dir: it.dirHandle, cur: null, got: 0 }
  lastIn.set(it.id, s)
  sessions.set(tid, s)
  s.on = (m) => onReceiverMsg(s, m).catch((e) => {
    signal(s.tid, 'failed', { resumable: true }).catch(() => {})
    pause(s, t('cut.in', { why: e.message }))
  })
  try {
    const have = []
    const full = []
    for (let i = 0; i < it.files.length; i++) {
      const r = it.results[i]
      if (r.complete) { have.push(r.size); full.push(true); s.got += 1; continue }
      const k = await sinkFor(it, i)
      have.push(Math.min(k.bytes, r.size))
      full.push(false)
    }
    it.done = have.reduce((a, b) => a + b, 0)
    s.stopMeter = speedMeter(it)
    await signal(tid, 'accept', { have, full })
    save(it, true)
    // 点了接收以后对方一直没连上来（对方关了页面、服务器刚重启丢了这次传输）：别一直「正在连接」
    s.timer = setTimeout(() => {
      if (it.state !== 'connecting' || it.tid !== tid) return
      signal(tid, 'failed', { resumable: true }).catch(() => {})
      pause(s, t('no.link'))
    }, LINK_MS)
    if (s.got === it.files.length) { // 其实早收齐了（上次确认没发出去）
      await signal(tid, 'done').catch(() => {})
      it.done = it.total
      finish(s, 'done')
    }
  } catch (e) {
    finish(s, 'failed', e.message)
  }
}

// ---------- 收到的内容：按段存进本机 ----------
async function sinkFor(it, i) {
  const key = `${it.id}|${i}`
  let k = sinks.get(key)
  if (!k) {
    k = { id: it.id, i, seq: 0, bytes: 0, pending: [], pendingBytes: 0, mem: null }
    if (await store.ok()) {
      const p = await store.partsOf(it.id, i)
      k.seq = p.seq
      k.bytes = p.bytes
    } else {
      k.mem = [] // 本机存储用不了：放内存，刷新就没了
    }
    sinks.set(key, k)
  }
  return k
}

async function sinkWrite(k, buf) {
  k.pending.push(buf)
  k.pendingBytes += buf.byteLength
  if (k.pendingBytes >= SEG) await sinkFlush(k)
}

async function sinkFlush(k) {
  if (!k.pendingBytes) return
  const blob = new Blob(k.pending)
  k.pending = []
  k.pendingBytes = 0
  if (k.mem) k.mem.push(blob)
  else {
    try { await store.putPart(k.id, k.i, k.seq, blob) } catch (e) { throw new Error(t('no.space', { why: String(e.message || e) })) }
    k.seq += 1
  }
  k.bytes += blob.size
}

export async function flushSinks(it) {
  for (let i = 0; i < it.files.length; i++) {
    const k = sinks.get(`${it.id}|${i}`)
    if (k) await sinkFlush(k)
  }
}

async function onReceiverMsg(s, m) {
  const it = s.item
  if (['sdp', 'route', 'relay'].includes(m.type)) clearTimeout(s.timer) // 对方开始连了
  if (m.type === 'cancel') return finish(s, 'cancelled', t('peer.cancel'))
  if (m.type === 'failed') {
    if (m.data?.resumable) return pause(s, t('peer.cut'))
    return finish(s, 'failed', t('peer.error'))
  }
  if (m.type === 'ice') return addIce(s, m.data)
  if (m.type === 'route') {
    if (m.data?.route === 'server') { closePeer(s); setRoute(it, 'server'); it.state = 'receiving' }
    if (m.data?.route === 'node') { closePeer(s); setRoute(it, 'node'); it.state = 'receiving' }
    return
  }
  if (m.type === 'relay') return pullRelay(s, m.data)
  if (m.type !== 'sdp') return
  const pc = newPeer(s)
  pc.ondatachannel = (e) => {
    const dc = e.channel
    dc.binaryType = 'arraybuffer'
    s.dc = dc
    dc.onopen = async () => { setRoute(it, await directKind(pc)); it.state = 'receiving' }
    dc.onmessage = (ev) => onData(s, ev.data).catch((err) => {
      signal(s.tid, 'failed', { resumable: true }).catch(() => {})
      pause(s, t('cut', { why: err.message }))
    })
    dc.onclose = () => {
      if (it.state === 'receiving' && it.route !== 'server' && it.route !== 'node') pause(s, t('closed.in'))
    }
  }
  await setRemote(s, m.data)
  await pc.setLocalDescription(await pc.createAnswer())
  await signal(s.tid, 'sdp', pc.localDescription.toJSON())
}

// DataChannel 上的消息：字符串是控制（file / end），二进制是内容。按顺序处理，写磁盘是异步的，所以串起来
async function onData(s, data) {
  s.chain = (s.chain || Promise.resolve()).then(() => handleData(s, data))
  return s.chain
}

async function handleData(s, data) {
  if (s.dead) return
  const it = s.item
  if (typeof data === 'string') {
    const c = JSON.parse(data)
    if (c.k === 'file') {
      const k = await sinkFor(it, c.i)
      if (k.bytes + k.pendingBytes !== (c.from || 0)) throw new Error(t('offset'))
      s.cur = k
      it.curName = c.name
      it.curIndex = c.i
    } else if (c.k === 'end') {
      await completeFile(s, c.i)
      s.cur = null
    }
    return
  }
  if (!s.cur) return
  await sinkWrite(s.cur, data)
  it.done += data.byteLength
  save(it)
}

const safeName = (n) => n.replace(/[\\/:*?"<>|]/g, '_').slice(0, 200) || t('unnamed')

async function completeFile(s, i) {
  const it = s.item
  const r = it.results[i]
  const k = await sinkFor(it, i)
  await sinkFlush(k)
  if (k.bytes !== r.size) throw new Error(t('size.bad', { name: r.name }))
  const blob = k.mem ? new Blob(k.mem, { type: r.type || 'application/octet-stream' }) : await store.fileBlob(it.id, i, r.type)
  sinks.delete(`${it.id}|${i}`)
  r.complete = true
  r.stored = !k.mem
  if (!(it.dirHandle && (await writeToDir(it, i, blob)))) {
    r.blob = markRaw(blob)
    r.url = URL.createObjectURL(blob)
    if (it.dirHandle) r.needsDisk = true
  }
  save(it, true)
  if (s.dead) return
  s.got += 1
  if (s.got === it.files.length) {
    try { if (s.dc?.readyState === 'open') s.dc.send(JSON.stringify({ k: 'done' })) } catch { /* 走服务器那条 */ }
    await signal(s.tid, 'done').catch(() => {})
    it.done = it.total
    finish(s, 'done')
    autoSave(it)
    trimStorage()
  }
}

// 写到接收时选的文件夹；刷新后浏览器要重新授权（ask=true 时在点击里弹授权）
async function writeToDir(it, i, blob, ask = false) {
  const dir = it.dirHandle
  const r = it.results[i]
  try {
    let p = await dir.queryPermission?.({ mode: 'readwrite' })
    if (p && p !== 'granted' && ask) p = await dir.requestPermission({ mode: 'readwrite' })
    if (p && p !== 'granted') return false
    const h = await dir.getFileHandle(safeName(r.name), { create: true })
    const w = await h.createWritable()
    await w.write(blob)
    await w.close()
  } catch {
    return false
  }
  if (r.stored) store.dropParts(`${it.id}|${i}|`).catch(() => {})
  if (r.url) URL.revokeObjectURL(r.url)
  Object.assign(r, { onDisk: true, dirName: dir.name, stored: false, needsDisk: false, blob: null, url: '' })
  const h = await dir.getFileHandle(safeName(r.name)).catch(() => null)
  if (h) r.handle = markRaw(h)
  return true
}

// 「写到文件夹」按钮（刷新后授权过期，收齐了还没写进去的）
export async function writeOut(r) {
  const it = tx.items.find((x) => x.id === r._id)
  if (!it?.dirHandle) return
  const blob = await ensureBlob(r)
  if (!(await writeToDir(it, r._i, blob, true))) throw new Error(t('no.write'))
  save(it, true)
}

async function pullRelay(s, d) {
  const it = s.item
  const i = d.index
  const f = it.files[i]
  it.state = 'receiving'
  it.curName = f.name
  it.curIndex = i
  const k = await sinkFor(it, i)
  await sinkFlush(k)
  if (d.via === 'node') {
    setRoute(it, 'node', d.node)
    const mark = { seq: k.seq, bytes: k.bytes, done: it.done, blobs: k.mem ? null : (await store.partsOf(it.id, i)).blobs }
    try {
      const opt = { mode: 'cors' }
      if (!d.https) opt.targetAddressSpace = 'local'
      const res = await fetch(d.url, opt)
      if ((res.headers.get('Content-Type') || '').startsWith('application/json')) throw new Error((await res.json()).msg)
      await readInto(res, it, k, s)
    } catch {
      // 这台设备连不上节点：退回到取之前，请对方这个文件改经服务器
      k.pending = []
      k.pendingBytes = 0
      if (k.mem) k.mem.splice(mark.seq)
      else {
        await store.dropParts(`${it.id}|${i}|`)
        for (let q = 0; q < mark.blobs.length; q++) await store.putPart(it.id, i, q, mark.blobs[q])
      }
      k.seq = mark.seq
      k.bytes = mark.bytes
      it.done = mark.done
      await signal(s.tid, 'retry', { index: i })
      return
    }
  } else {
    setRoute(it, 'server')
    const res = await host.download(`/transfer/relay/${s.tid}/${i}`, { device_id: deviceId() })
    await readInto(res, it, k, s)
  }
  if (s.dead) return
  await completeFile(s, i)
}

async function readInto(res, it, k, s) {
  const reader = res.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (s.dead) { reader.cancel().catch(() => {}); return }
    await sinkWrite(k, value)
    it.done += value.byteLength
    save(it)
  }
}

// 收到的文件内容：页面刷新后从本机存储里读回来
export async function ensureBlob(r) {
  if (r.blob) return r.blob
  if (!r.stored) return null
  const blob = await store.fileBlob(r._id, r._i, r.type)
  if (blob.size !== r.size) throw new Error(t('broken'))
  r.blob = markRaw(blob)
  r.url = URL.createObjectURL(blob)
  return blob
}

export async function saveResult(r) {
  if (!r.url && r.handle) return openResult(r)
  if (!r.url) await ensureBlob(r)
  if (!r.url) return
  const a = document.createElement('a')
  a.href = r.url
  a.download = r.name
  a.style.display = 'none'
  document.body.appendChild(a)
  a.click()
  a.remove()
}

// ---------- 打开收到的文件 ----------
// 浏览器能直接显示的（图片、PDF、视频、音频、文本）在新标签页里打开；其他的下载到本机后由系统打开。
// 网页打不开电脑上的文件夹（浏览器不允许），存到所选文件夹的文件可以读回来打开。
const EXT_TYPES = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml',
  heic: 'image/heic', pdf: 'application/pdf', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mp3: 'audio/mpeg',
  m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', txt: 'text/plain', md: 'text/plain', csv: 'text/plain', log: 'text/plain',
  json: 'application/json', py: 'text/plain', js: 'text/plain', html: 'text/plain', xml: 'text/plain', yaml: 'text/plain', yml: 'text/plain'
}
export function fileType(name, type) {
  if (type && type !== 'application/octet-stream') return type
  return EXT_TYPES[(name.split('.').pop() || '').toLowerCase()] || ''
}
const PREVIEW = /^(image\/(?!svg|heic)|video\/|audio\/|text\/|application\/(pdf|json))/
export const canPreview = (r) => PREVIEW.test(fileType(r.name, r.type))

export async function openResult(r) {
  let blob = r.blob || (await ensureBlob(r))
  if (!blob && r.handle) {
    // 刷新后读所选文件夹里的文件要重新授权（在点击里弹）
    if ((await r.handle.queryPermission?.({ mode: 'read' })) === 'prompt') await r.handle.requestPermission({ mode: 'read' })
    blob = await r.handle.getFile()
  }
  if (!blob) throw new Error(t('file.gone'))
  const t = fileType(r.name, r.type)
  if (!PREVIEW.test(t)) return saveResult(r)
  // 文本按 UTF-8 显示（不然中文会乱码）；SVG、HTML 一律当纯文本，不在后台的源下执行
  const typed = new Blob([blob], { type: t.startsWith('text/') || t === 'application/json' ? 'text/plain;charset=utf-8' : t })
  const url = URL.createObjectURL(typed)
  const w = window.open(url, '_blank') // 带 noopener 时永远返回空，会以为被拦了，把当前页也换掉
  if (w) w.opener = null
  else location.assign(url) // 被拦弹窗（手机上常见）：在当前页打开，返回即可回来
  setTimeout(() => URL.revokeObjectURL(url), 60000)
}

// 收完自动保存（电脑上）；手机上浏览器可能拦自动下载，留着按钮让人点
function autoSave(it) {
  if (/Android|iPhone|iPad/.test(navigator.userAgent)) return
  for (const r of it.results) if (r.url && !r.onDisk && !r.needsDisk) saveResult(r)
}

// 站点把收到的文件存到别处用：取内容，存完把去处记在 r.saved 上
export async function resultFile(r) {
  const blob = r.blob || (await ensureBlob(r)) || (r.handle && (await r.handle.getFile()))
  if (!blob) throw new Error(t('file.gone'))
  return new File([blob], r.name, { type: r.type || 'application/octet-stream' })
}

export function markSaved(r, saved) {
  r.saved = saved
  const it = tx.items.find((x) => x.id === r._id)
  if (it) save(it, true)
}

// ---------- 系统分享菜单（PWA share_target，sw.js 把文件暂存在 Cache 里） ----------
export async function takeShared() {
  if (!('caches' in window)) return []
  const c = await caches.open(host.shareCache)
  const out = []
  for (const req of await c.keys()) {
    const res = await c.match(req)
    const name = decodeURIComponent(res.headers.get('X-Name') || t('shared'))
    if (req.url.endsWith('-text')) tx.sharedText = await res.text()
    else out.push(new File([await res.blob()], name, { type: res.headers.get('Content-Type') || '' }))
    await c.delete(req)
  }
  if (tx.sharedText && !out.length) tx.open = true
  tx.shared = out
  return out
}
