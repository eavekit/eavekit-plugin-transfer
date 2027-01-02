// 局域网快传的发送：文字、剪贴板、文件，直连不通时经节点或服务器中转，断了自动续传。
import { stamp } from './clock.js'
import { host, t } from './host.js'
import { ANSWER_MS, CHUNK, CONNECT_MS, HIGH_WATER, PROBE_MS, TEXTS_KEEP, TEXT_MAX, deviceId, key, loadJson, sessions, signal, textsKey, tx } from './core.js'
import { ACTIVE, RESUME_FOR, addIce, closePeer, directKind, dropIncomplete, finish, newId, newItem, newPeer, outFiles, pause, removeItem, resumeTimers, save, setRemote, setRoute, speedMeter } from './records.js'

// ---------- 发送 ----------
function touchRecent(peer) {
  const recent = loadJson(key('recent'), {})
  recent[peer.id] = Date.now()
  const keep = Object.entries(recent).sort((a, b) => b[1] - a[1]).slice(0, 20)
  localStorage.setItem(key('recent'), JSON.stringify(Object.fromEntries(keep)))
}

export function pushText(entry) {
  tx.texts.unshift(entry)
  tx.texts.splice(TEXTS_KEEP)
  saveTexts()
}
export const saveTexts = () => localStorage.setItem(textsKey(), JSON.stringify(tx.texts))

export function clearTexts() {
  tx.texts.splice(0)
  saveTexts()
}

export function setAutoCopy(v) {
  tx.autoCopy = v
  localStorage.setItem(key('autocopy'), v ? '1' : '0')
}

// 发一段文字：经服务器直接送到；太长就当成 .txt 文件走文件通道
export async function sendText(peer, text) {
  text = text.trim()
  if (!text) return
  if (text.length > TEXT_MAX) {
    const f = new File([text], `${t('file.text')}-${stamp(Date.now()).replace(/[-:]/g, '').replace(' ', '-')}${String(new Date().getSeconds()).padStart(2, '0')}.txt`, { type: 'text/plain' })
    return sendFiles(peer, [f])
  }
  await sendFiles(peer, [], text)
  pushText({ dir: 'out', peer: pick(peer), text, at: Date.now() })
}

export const pick = (p) => ({ id: p.id, name: p.name, user_name: p.user_name, mine: p.mine, user_id: p.user_id })

// 读本机剪贴板：图片变成文件，文字原样。浏览器会弹一次「允许读取剪贴板」（Safari 要在点击里调用）
export async function readClipboard() {
  const out = { files: [], text: '' }
  const cb = navigator.clipboard
  if (!cb) throw new Error(t('clip.none'))
  if (cb.read) {
    try {
      for (const item of await cb.read()) {
        const img = item.types.find((t) => t.startsWith('image/'))
        if (img) {
          const blob = await item.getType(img)
          out.files.push(new File([blob], `${t('file.image')}-${Date.now()}.${img.split('/')[1] || 'png'}`, { type: img }))
        } else if (item.types.includes('text/plain') && !out.text) {
          out.text = await (await item.getType('text/plain')).text()
        }
      }
      return out
    } catch (e) {
      if (e.name === 'NotAllowedError' && !cb.readText) throw new Error(t('clip.no'))
    }
  }
  try {
    out.text = await cb.readText()
  } catch {
    throw new Error(t('clip.how'))
  }
  return out
}

// 一键把剪贴板发过去（设备卡片上的按钮）
export async function sendClipboard(peer) {
  const { files, text } = await readClipboard()
  if (!files.length && !text.trim()) throw new Error(t('clip.empty'))
  if (text.trim()) await sendText(peer, text)
  if (files.length) await sendFiles(peer, files)
  return files.length ? t('images', { n: files.length }) : t('file.text')
}

export async function copyText(t) {
  await navigator.clipboard.writeText(t)
}

export async function sendFiles(peer, files, note = '') {
  files = [...files]
  touchRecent(peer)
  if (!files.length) { // 只发文字
    await host.post('/transfer/invite', { device_id: deviceId(), to: peer.id, to_user: peer.user_id, files: [], note })
    return null
  }
  const id = newId()
  outFiles.set(id, files)
  const meta = files.map((f) => ({ name: f.name, size: f.size, type: f.type || '' }))
  const it = newItem({ id, dir: 'out', peer: pick(peer), files: meta, total: meta.reduce((a, f) => a + f.size, 0) })
  try {
    await startSend(it, false)
  } catch (e) {
    removeItem(Object.assign(it, { state: 'failed' }))
    throw e
  }
  return it
}

// 发邀请（续传时带同一个续传号，对方认出来会自动接收）
async function startSend(it, isResume) {
  const files = outFiles.get(it.id)
  const r = await host.post('/transfer/invite', { device_id: deviceId(), to: it.peer.id, to_user: it.peer.user_id, note: '', resume: it.id,
    files: it.files.map(({ name, size, type }) => ({ name, size, type })) })
  clearTimeout(resumeTimers.get(it.id))
  Object.assign(it, { tid: r.tid, state: 'waiting', error: '', note: '', speed: 0, eta: 0 })
  const s = { tid: r.tid, item: it, files, parts: files, have: files.map(() => 0), full: files.map(() => false), base: 0 }
  s.timer = setTimeout(() => {
    signal(s.tid, 'cancel').catch(() => {})
    if (isResume) pause(s, t('quiet.again'))
    else finish(s, 'failed', t('quiet'))
  }, isResume ? 30000 : ANSWER_MS)
  s.on = (m) => onSenderMsg(s, m).catch((e) => {
    signal(s.tid, 'failed', { resumable: true }).catch(() => {})
    pause(s, t('cut', { why: e.message }))
  })
  sessions.set(r.tid, s)
  save(it, true)
}

// 断了以后自动续传：对方回来（重新上线）就接上；先密后疏，最多 10 分钟
export function scheduleResume(it) {
  if (!outFiles.has(it.id)) return
  const st = resumeTimers.get(`${it.id}|st`) || { until: Date.now() + RESUME_FOR, tries: 0 }
  resumeTimers.set(`${it.id}|st`, st)
  if (Date.now() > st.until) {
    it.error = t('gave.up', { why: it.error })
    return
  }
  st.tries += 1
  resumeTimers.set(it.id, setTimeout(() => tryResume(it), Math.min(30000, 2000 * st.tries)))
}

async function tryResume(it) {
  if (it.state !== 'paused' || !outFiles.has(it.id)) return
  try { await startSend(it, true) } catch { if (it.state === 'paused') scheduleResume(it) }
}

// 回到前台、网络恢复时：马上试一次
export function resumeAllNow() {
  for (const it of tx.items) {
    if (it.dir === 'out' && it.state === 'paused' && resumeTimers.has(it.id)) {
      clearTimeout(resumeTimers.get(it.id))
      tryResume(it)
    }
  }
}

// 点「续传」：页面刷新过的要重新选同样的文件（按文件名和大小对上）
export class NeedFiles extends Error {}
export async function resumeSend(it, picked = null) {
  if (picked) {
    const pool = [...picked]
    const got = []
    const missing = []
    for (const f of it.files) {
      const k = pool.findIndex((x) => x.name === f.name && x.size === f.size)
      if (k < 0) missing.push(f.name)
      else got.push(pool.splice(k, 1)[0])
    }
    if (missing.length) throw new Error(t('wrong.files', { names: missing.slice(0, 3).join(t('list')), more: missing.length > 3 ? 'yes' : 'no' }))
    outFiles.set(it.id, got)
  }
  if (!outFiles.has(it.id)) throw new NeedFiles(t('pick.again'))
  resumeTimers.delete(`${it.id}|st`)
  await startSend(it, true)
}

// 重发（新的一次传输）：页面刷新过的要重新选文件
export async function resend(it, picked = null) {
  const files = picked || outFiles.get(it.id)
  if (!files) throw new NeedFiles(t('pick.send'))
  return sendFiles(it.peer, files)
}

export const hasFiles = (it) => outFiles.has(it.id)

async function onSenderMsg(s, m) {
  const it = s.item
  if (m.type === 'reject') return finish(s, 'rejected', t('peer.reject'))
  if (m.type === 'cancel') return finish(s, 'cancelled', t('peer.cancel'))
  if (m.type === 'failed') {
    if (m.data?.resumable) return pause(s, t('peer.cut'))
    return finish(s, 'failed', t('peer.failed'))
  }
  if (m.type === 'done') {
    it.done = it.total
    resumeTimers.delete(`${it.id}|st`)
    return finish(s, 'done')
  }
  if (m.type === 'sdp') return setRemote(s, m.data)
  if (m.type === 'ice') return addIce(s, m.data)
  if (m.type === 'retry') return relayOne(s, m.data.index, true) // 对方从节点取失败：这个文件改经服务器
  if (m.type !== 'accept') return
  clearTimeout(s.timer)
  // 续传：对方说每个文件已经有多少字节、哪些已经收齐
  const n = s.files.length
  const have = m.data?.have
  if (Array.isArray(have) && have.length === n) {
    s.have = have.map((h, i) => Math.max(0, Math.min(Number(h) || 0, s.files[i].size)))
    s.full = Array.isArray(m.data.full) && m.data.full.length === n ? m.data.full.map(Boolean) : s.files.map(() => false)
  }
  s.parts = s.files.map((f, i) => (s.have[i] ? new File([f.slice(s.have[i])], f.name, { type: f.type, lastModified: f.lastModified }) : f))
  s.base = s.have.reduce((a, b) => a + b, 0)
  it.done = s.base
  it.state = 'connecting'
  s.stopMeter = speedMeter(it)
  save(it, true)
  if (s.full.every(Boolean)) { it.state = 'finishing'; return } // 对方早就收齐了，等对方确认
  if (!tx.supported) return fallback(s)
  const pc = newPeer(s)
  const dc = pc.createDataChannel('files', { ordered: true })
  dc.binaryType = 'arraybuffer'
  dc.bufferedAmountLowThreshold = HIGH_WATER / 2
  s.dc = dc
  s.timer = setTimeout(() => { if (dc.readyState !== 'open') fallback(s).catch((e) => relayBroke(s, e)) }, CONNECT_MS)
  dc.onopen = () => { clearTimeout(s.timer); pushDirect(s).catch((e) => directBroke(s, e)) }
  dc.onmessage = (e) => { // 对方经直连确认收齐（服务器重启过也能确认）
    if (typeof e.data === 'string' && JSON.parse(e.data).k === 'done') { it.done = it.total; resumeTimers.delete(`${it.id}|st`); finish(s, 'done') }
  }
  dc.onclose = () => { if (s.direct && it.state === 'sending' && !s.directDone) directBroke(s, new Error(t('closed'))) }
  await pc.setLocalDescription(await pc.createOffer())
  await signal(s.tid, 'sdp', pc.localDescription.toJSON())
}

async function pushDirect(s) {
  const it = s.item
  s.direct = true
  setRoute(it, await directKind(s.pc))
  // 刚连上时统计里可能还没有选中的候选对，过一秒再看一次
  if (it.route === 'p2p') setTimeout(async () => { if (s.pc) setRoute(it, await directKind(s.pc)) }, 1000)
  signal(s.tid, 'route', { route: 'direct' }).catch(() => {})
  it.state = 'sending'
  const dc = s.dc
  const waitDrain = () => new Promise((resolve, reject) => {
    dc.onbufferedamountlow = () => { dc.onbufferedamountlow = null; resolve() }
    dc.onerror = (e) => reject(new Error(e.error?.message || t('connect.fail')))
  })
  for (let i = 0; i < s.files.length; i++) {
    if (s.full[i]) continue
    const f = s.files[i]
    it.curName = f.name
    it.curIndex = i
    dc.send(JSON.stringify({ k: 'file', i, name: f.name, size: f.size, type: f.type, from: s.have[i] }))
    for (let off = s.have[i]; off < f.size; off += CHUNK) {
      if (dc.readyState !== 'open') throw new Error(t('closed'))
      const buf = await f.slice(off, off + CHUNK).arrayBuffer()
      if (dc.bufferedAmount > HIGH_WATER) await waitDrain()
      dc.send(buf)
      it.done += buf.byteLength
      if (s.dead) return
    }
    dc.send(JSON.stringify({ k: 'end', i }))
    s.sentUpTo = i
  }
  s.directDone = true
  it.state = 'finishing' // 等对方确认收齐
}

function directBroke(s, e) {
  if (!ACTIVE.includes(s.item.state)) return
  signal(s.tid, 'failed', { resumable: true }).catch(() => {})
  pause(s, t('direct.cut', { why: e.message }))
}

function relayBroke(s, e) {
  if (!ACTIVE.includes(s.item.state)) return
  signal(s.tid, 'failed', { resumable: true }).catch(() => {})
  pause(s, t('relay.fail', { why: e.message }))
}

async function fallback(s) {
  const it = s.item
  if (it.state !== 'connecting') return
  closePeer(s)
  it.state = 'sending'
  it.done = s.base
  if (tx.config.node_relay && (await viaNode(s))) return
  setRoute(it, 'server')
  signal(s.tid, 'route', { route: 'server' }).catch(() => {})
  for (let i = 0; i < s.files.length; i++) {
    if (s.full[i]) continue
    await relayOne(s, i, false)
    if (s.dead) return
  }
  if (it.state === 'sending') it.state = 'finishing'
}

async function probeNode(link) {
  const ctl = new AbortController()
  const t = setTimeout(() => ctl.abort(), PROBE_MS)
  try {
    const opt = { mode: 'cors', cache: 'no-store', signal: ctl.signal }
    if (!link.https) opt.targetAddressSpace = 'local'
    const d = (await (await fetch(link.ping, opt)).json())?.data
    return d?.app === host.nodeApp && d?.node === link.node && d?.relay === true
  } catch {
    return false
  } finally {
    clearTimeout(t)
  }
}

async function viaNode(s) {
  const it = s.item
  let links = []
  try { links = (await host.post('/transfer/node-links', { device_id: deviceId(), tid: s.tid })).items } catch { return false }
  let link = null
  for (const l of links) if (await probeNode(l)) { link = l; break }
  if (!link) return false
  setRoute(it, 'node', link.node)
  signal(s.tid, 'route', { route: 'node' }).catch(() => {})
  try {
    for (let i = 0; i < s.files.length; i++) {
      if (s.full[i]) continue
      it.curName = s.files[i].name
      it.curIndex = i
      await putWithProgress(link.put[i], s.parts[i], null, it, !link.https)
      await signal(s.tid, 'relay', { via: 'node', index: i, node: link.node, base: link.base })
    }
  } catch {
    it.done = s.base
    return false
  }
  it.state = 'finishing'
  return true
}

async function relayOne(s, i, isRetry) {
  const it = s.item
  const f = s.parts[i] // 续传时是剩下的那段
  const max = (tx.config.relay_mb || 0) * 1024 * 1024
  if (f.size > max) {
    signal(s.tid, 'failed').catch(() => {})
    return finish(s, 'failed', max ? t('no.direct.big', { name: f.name, mb: tx.config.relay_mb }) : t('no.direct.off'))
  }
  if (isRetry) setRoute(it, 'server')
  it.curName = f.name
  it.curIndex = i
  // 分块并发上传（8 MB 一块、3 块同时传、失败重试），传齐后交给这次传输
  const base = it.done
  let counted = 0
  const onProgress = (n) => { if (!isRetry) { it.done = base + n; counted = n } }
  const path = `/transfer/relay/${s.tid}/${i}`
  if (!host.uploadFile) { // 站点没有分块上传：一次传完
    await host.put(path, { device_id: deviceId() }, f, onProgress)
    if (!isRetry) it.done = base + f.size
    return
  }
  const uid = await host.uploadFile(f, {
    onProgress,
    onNote: (m) => { it.note = m }
  })
  if (!isRetry && counted < f.size) it.done = base + f.size
  await host.post(`${path}/staged`, { device_id: deviceId(), upload_id: uid })
}

// 上传带进度（fetch 拿不到上传进度，用 XHR；访问 http 内网节点时要 fetch 的 targetAddressSpace，就只按文件算进度）
function putWithProgress(url, file, headers, it, local) {
  if (local) {
    return fetch(url, { method: 'PUT', body: file, mode: 'cors', targetAddressSpace: 'local' })
      .then((r) => r.json()).then((env) => {
        if (env.code !== 0) throw new Error(env.msg)
        if (it) it.done += file.size
      })
  }
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest()
    x.open('PUT', url)
    for (const [k, v] of Object.entries(headers || {})) x.setRequestHeader(k, v)
    let sent = 0
    x.upload.onprogress = (e) => { if (it) { it.done += e.loaded - sent; sent = e.loaded } }
    x.onload = () => {
      try {
        const env = JSON.parse(x.responseText)
        if (env.code !== 0) return reject(new Error(env.msg))
      } catch { return reject(new Error(t('up.http', { status: x.status }))) }
      if (it) it.done += file.size - sent
      resolve()
    }
    x.onerror = () => reject(new Error(t('up.net')))
    x.send(file)
  })
}

export function cancel(it) {
  clearTimeout(resumeTimers.get(it.id))
  resumeTimers.delete(it.id)
  const s = sessions.get(it.tid)
  if (ACTIVE.includes(it.state)) signal(it.tid, 'cancel').catch(() => {})
  if (s) return finish(s, 'cancelled', t('canceled'))
  it.state = 'cancelled'
  it.error = t('canceled')
  dropIncomplete(it)
  save(it, true)
}
