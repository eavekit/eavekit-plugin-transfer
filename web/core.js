// 局域网快传的状态、本机设备和长轮询。总说明在 index.js 开头。
import { reactive } from 'vue'
import { setOffset } from './clock.js'
import { configureHost, host, t } from './host.js'
import { nudgeSenders, pause, restoreRecords } from './records.js'
import { resumeAllNow } from './send.js'
import { onInvite } from './receive.js'

// 存在 localStorage 里的键：device 设备号、name 本机名称、texts 文字收发记录、recent 最近发给过的设备、autocopy 自动复制开关
export const key = (name) => `${host.storagePrefix}_${name}`
// 收发记录按账号分开放：一台电脑常有几个人轮流登录，后登录的不能看到前一个人收到的文字和文件
export let owner = ''
export const textsKey = () => `${key('texts')}:${owner}`
export const TEXT_MAX = 20000 // 再长就当成 .txt 文件发
export const TEXTS_KEEP = 50
export const CHUNK = 256 * 1024 // DataChannel 单条消息；Chrome / Safari / Firefox 互通的安全上限
export const HIGH_WATER = 8 * 1024 * 1024
export const CONNECT_MS = 10000
export const ANSWER_MS = 2 * 60 * 1000
export const BIG_TO_DISK = 512 * 1024 * 1024 // 超过这么大且浏览器支持时，先选文件夹再收
export const PROBE_MS = 1500
export const LINK_MS = 30000 // 接收方点了接收后，等对方开始连接的最长时间

export const tx = reactive({
  supported: typeof RTCPeerConnection !== 'undefined',
  online: false,
  failed: false, // 上一次没连上，正在隔一会儿再试
  cellular: false, // 本机在移动网络上（只有安卓 Chrome 能知道）
  otherTab: false, // 另一个标签页在线
  me: null,
  config: { ice_servers: [], relay_mb: 50, node_relay: true },
  peers: [],
  everyone: false,
  items: [], // 传输记录（存在本机，刷新后还在）
  incoming: [], // 等我点接收的邀请
  texts: [], // 文字收发记录 {dir:'in'|'out', peer, text, at, copied}
  autoCopy: true, // 自己其他设备发来的文字自动放进剪贴板
  open: false,
  shared: [], // 从系统分享菜单带进来的文件
  sharedText: '' // 从系统分享菜单带进来的文字、链接
})

export function loadJson(key, dflt) {
  try { return JSON.parse(localStorage.getItem(key) || 'null') ?? dflt } catch { return dflt }
}

// 站点在用快传之前调一次
export function configureTransfer(h) {
  configureHost(h)
  owner = String(host.userId || '')
  const old = localStorage.getItem(key('texts')) // 分账号之前存下的，归这时登录的人
  if (old) {
    if (!localStorage.getItem(textsKey())) localStorage.setItem(textsKey(), old)
    localStorage.removeItem(key('texts'))
  }
  tx.texts = loadJson(textsKey(), [])
  tx.autoCopy = localStorage.getItem(key('autocopy')) !== '0'
}

export const sessions = new Map() // tid → 会话（RTCPeerConnection 等，不放进响应式）
let running = false

// ---------- 设备 ----------
export function deviceId() {
  let id = localStorage.getItem(key('device'))
  if (!id) {
    const b = crypto.getRandomValues(new Uint8Array(12))
    id = btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    localStorage.setItem(key('device'), id)
  }
  return id
}

export function defaultName() {
  const ua = navigator.userAgent
  if (/iPad/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'iPad'
  if (/iPhone/.test(ua)) return 'iPhone'
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? t('name.phone') : t('name.tablet')
  if (/Windows/.test(ua)) return t('name.windows')
  if (/Mac OS X/.test(ua)) return 'Mac'
  if (/Linux/.test(ua)) return t('name.linux')
  return t('name.this')
}

export const deviceName = () => localStorage.getItem(key('name')) || defaultName()

export async function rename(name) {
  localStorage.setItem(key('name'), name.trim().slice(0, 40) || defaultName())
  await hello()
}

// 浏览器知道的网络类型（安卓 Chrome 有；iPhone、电脑上没有，由服务器按出口网络判断）
const netType = () => navigator.connection?.type || ''

// 同一个浏览器开了多个标签页时只有一个在线收消息（Web Locks）。别的标签页不能报到、不能发：
// 设备号是共用的，对方的回复只会送到在线的那个标签页，这边发出去的就会一直卡在「等对方 / 正在连接」
let leader = false

async function hello() {
  if (!leader) return
  const post = () => host.post('/transfer/hello', { device_id: deviceId(), name: deviceName(), net: netType() })
  let r
  try { r = await post() } catch (e) {
    // 设备号还挂在另一个账号名下，多半是这个浏览器刚换了账号：换一个新的，不去顶替
    if (!e.data?.device_taken) throw e
    localStorage.removeItem(key('device'))
    r = await post()
  }
  tx.me = r.device
  tx.config = r.config
  setOffset(r.config.utc_offset)
  tx.cellular = !!r.device.cellular
  tx.online = true
  tx.failed = false
  restoreRecords().then(nudgeSenders)
}

// 手动刷新、切回前台、换了网络：重新报到并立刻重新挂长轮询（手机休眠后原来那个请求常常已经死了）
let pollCtl = null
export async function rescan() {
  if (!leader) return
  pollCtl?.abort()
  try { await hello() } catch { /* 下面的循环会重试 */ }
  await refreshPeers()
  resumeAllNow()
}

export async function refreshPeers() {
  if (!tx.online) return
  try {
    const r = await host.get('/transfer/peers', { device_id: deviceId(), all: tx.everyone || undefined, net: netType() })
    tx.cellular = !!r.me?.cellular
    const recent = loadJson(key('recent'), {})
    // 同一网络的在前，其次在线的、自己的、最近发给过的
    tx.peers = r.items.map((p, i) => ({ ...p, recent: recent[p.id] || 0, _i: i }))
      .sort((a, b) => (b.nearby - a.nearby) || (a.idle - b.idle) || (b.mine - a.mine) || (b.recent - a.recent) || (a._i - b._i))
  } catch { /* 下次再试 */ }
}

// ---------- 启动与长轮询 ----------
export function startTransfer() {
  if (running || !host.canUse()) return
  running = true
  restoreRecords()
  listen()
  // 退出登录后轮询会停下，这时让出位置，重新登录再调一次就接上
  const run = async () => {
    leader = true
    try { await loop() } catch { /* 停下就好 */ }
    leader = running = tx.online = false
  }
  if (navigator.locks?.request) {
    // 拿不到锁说明别的标签页在线；一直等，那个标签页关掉后这里接上
    navigator.locks.request(host.lockName, { ifAvailable: true }, (lock) => {
      if (lock) return run()
      tx.otherTab = true
      return navigator.locks.request(host.lockName, () => { tx.otherTab = false; return run() })
    })
  } else {
    run()
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 关页面时马上下线（keepalive 的请求在页面关掉后也会发出去）
function bye() {
  if (!tx.online || !host.signedIn()) return
  host.beacon('/transfer/bye', { device_id: deviceId() })
}

// 长轮询：带超时（手机锁屏再打开后，挂着的请求可能永远不回来）
async function pollOnce() {
  pollCtl = new AbortController()
  const timer = setTimeout(() => pollCtl.abort(), 35000)
  try {
    return (await host.poll('/transfer/poll', { device_id: deviceId(), timeout: 25, net: netType() }, pollCtl.signal)).items
  } finally {
    clearTimeout(timer)
  }
}

let listening = false
function listen() {
  if (listening) return
  listening = true
  window.addEventListener('pagehide', bye)
  document.addEventListener('visibilitychange', () => { if (!document.hidden) rescan() })
  window.addEventListener('online', () => rescan())
  navigator.connection?.addEventListener?.('change', () => rescan())
}

async function loop() {
  let backoff = 1000
  let banned = false
  for (;;) {
    if (!host.signedIn()) return
    try {
      if (!tx.online) await hello()
      const items = await pollOnce()
      backoff = 1000
      banned = false
      for (const m of items) onMessage(m)
    } catch (e) {
      if (e.name === 'AbortError') continue // 超时或 rescan 主动打断：马上重挂
      const kind = host.errorKind(e)
      if (kind === 'gone') { tx.online = false; serverRestarted(); continue } // 服务器重启过：重新报到
      tx.online = false
      tx.failed = true
      if (kind === 'blocked') { // 后台轮询被封了只提示一次，并且慢点重试
        if (!banned) host.onBlocked(e)
        banned = true
        await sleep(60000)
        continue
      }
      await sleep(backoff)
      backoff = Math.min(backoff * 2, 15000)
    }
  }
}

// 服务器重启后内存里的传输都没了：还在等服务器转消息的传输标成中断（发送方会自动续传）；
// 已经直连上、正在传的不受影响（不经过服务器），传完由对方经直连确认
function serverRestarted() {
  for (const s of [...sessions.values()]) {
    if (s.dc?.readyState === 'open' && s.direct !== false && ['sending', 'receiving', 'finishing'].includes(s.item.state) && s.item.route !== 'server' && s.item.route !== 'node') continue
    pause(s, s.item.dir === 'out' ? t('restart.out') : t('restart.in'))
  }
}

export function signal(tid, type, data) {
  return host.post('/transfer/signal', { device_id: deviceId(), tid, type, data })
}

function onMessage(m) {
  if (m.type === 'invite') return onInvite(m)
  const s = sessions.get(m.tid)
  if (s) s.on(m)
}
