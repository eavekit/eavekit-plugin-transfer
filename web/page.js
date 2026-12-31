// 现成的快传页，在后台安装时由插件管理加载。站点也可以不用它，照 index.js 自己写
import { h, shallowReactive } from 'vue'
import { ago, inZone, page, size } from './parts.js'
import { transferPlugin } from './plugin.js'

const STATES = { waiting: '等待对方接收', connecting: '正在连接', finishing: '等待对方接收完成' }
const left = n => n > 90 ? `剩余 ${Math.round(n / 60)} 分钟` : `剩余 ${Math.max(1, Math.round(n))} 秒`
const many = files => files.length > 1 ? `${files[0].name} 等 ${files.length} 个` : files[0]?.name

/** 收发的逻辑用到时才加载。wire 是 configureTransfer 要的那些，站点放在 host.transfer 里，少的这里补上 */
export const createStore = (host, { wire = host.transfer, load = () => import('./index.js') } = {}) => {
  const s = shallowReactive({ kit: null })
  let away = false
  const out = e => { if (e.status === 401) away = true; throw e } // 退出登录就停下，下次打开这一页再接着
  const none = async () => { throw new Error('后台未配置中转') }
  const start = async () => {
    const kit = await load()
    away = false
    if (!s.kit) {
      kit.configureTransfer({
        get: host.api.get, post: host.api.post, put: none, download: none, signedIn: () => !away,
        poll: (path, params, signal) => host.api.get(path, params, { signal }).catch(out),
        beacon: (path, data) => { host.api.post(path, data).catch(() => {}) },
        errorKind: e => e.status === 409 ? 'gone' : e.status === 429 ? 'blocked' : '', ...wire
      })
      s.kit = kit
    }
    kit.startTransfer()
  }
  return { s, start }
}

export const createPage = (host, store = createStore(host)) => {
  inZone(host)
  let box, then, timer
  const { s } = store
  const look = () => { if (!document.hidden) s.kit?.refreshPeers() }
  const pick = next => { then = next; box.click() }
  const picked = k => e => { const files = [...e.target.files]; e.target.value = ''; if (files.length) k.run(() => then(files)) }

  const asks = (k, { incoming }) => incoming.length > 0 && h('ul', { class: 'asks', role: 'alert' }, incoming.map(a => k.row(a.tid, many(a.files), `来自“${a.from.name}”，${size(a.total)}`,
    [k.act('拒绝', () => s.kit.reject(a)), k.main('接收', () => s.kit.accept(a, s.kit.wantsDisk(a)))])))

  const me = k => k.s.naming === null
    ? h('p', { class: 'acts' }, [`当前设备：“${s.kit.tx.me?.name || s.kit.deviceName()}”`, k.button('重命名', () => { k.s.naming = s.kit.deviceName() })])
    : h('form', { class: 'acts', onSubmit: e => { e.preventDefault(); k.run(async () => { await s.kit.rename(k.s.naming); k.s.naming = null }) } }, [
      h('input', { value: k.s.naming, maxlength: 40, 'aria-label': '设备名称', onInput: e => { k.s.naming = e.target.value } }),
      h('button', { class: 'main', disabled: k.s.busy }, '保存'), k.button('取消', () => { k.s.naming = null })])

  const write = (k, p) => h('div', { class: 'write' }, [
    h('textarea', { rows: 4, value: k.s.words, 'aria-label': `发给“${p.name}”的文字`, onInput: e => { k.s.words = e.target.value }, onVnodeMounted: v => v.el.focus() }),
    h('div', { class: 'acts' }, [k.main('发送', async () => { await s.kit.sendText(p, k.s.words); Object.assign(k.s, { to: '', words: '' }); k.say('已发送') }, { disabled: !k.s.words.trim() }), k.button('取消', () => { k.s.to = '' })])])

  const peer = (k, p) => {
    const send = files => s.kit.sendFiles(p, files)
    return h('li', { key: p.id, onDragover: e => e.preventDefault(), onDrop: e => { e.preventDefault(); const files = [...e.dataTransfer.files]; if (files.length) k.run(() => send(files)) } }, [
      h('div', { class: 'what' }, [h('b', p.name), h('small', p.idle ? '休眠中，唤醒后可接收' : p.nearby ? '同一网络' : '其他网络')]),
      h('div', { class: 'acts' }, [k.button('发文字', () => { k.s.to = k.s.to === p.id ? '' : p.id }), k.button('发文件', () => pick(send), { class: 'main' })]),
      k.s.to === p.id && write(k, p)
    ])
  }

  const item = (k, it) => {
    const { kit } = s, busy = kit.ACTIVE.includes(it.state), part = it.total ? Math.min(1, it.done / it.total) : 0
    const said = STATES[it.state] || (busy ? [`${Math.floor(part * 100)}%`, it.speed && `${size(it.speed)}/s`, it.eta && left(it.eta)] : it.error ? [it.error] : [size(it.total), it.routeText, ago(it.ended || it.started)]).filter(Boolean).join('，')
    const got = it.dir === 'in' ? it.results.filter(r => r.complete) : []
    return h('li', { key: it.id }, [
      h('div', { class: 'what' }, [h('b', many(it.files)), h('small', `${it.dir === 'in' ? '来自' : '发给'}“${it.peer.name}”，${said}`), busy && h('progress', { value: part, 'aria-label': '传输进度' })]),
      h('div', { class: 'acts' }, busy ? [k.sure(it.id, '取消传输', '取消后，需要重新发送', '取消传输', () => kit.cancel(it))] : [
        it.state === 'paused' && it.dir === 'out' && k.button('继续传输', () => kit.hasFiles(it) ? k.run(() => kit.resumeSend(it)) : pick(files => kit.resumeSend(it, files)), { class: 'main' }),
        k.act('移除', () => kit.removeItem(it), { 'aria-label': `移除 ${many(it.files)} 的记录` })]),
      got.length > 0 && h('div', { class: 'got' }, got.map(r => h('div', { key: r._i, class: 'acts' }, [
        it.results.length > 1 && h('span', r.name),
        r.gone ? h('small', '占用空间过大，已自动清理') : [
          r.needsDisk && k.act('保存到文件夹', () => kit.writeOut(r)),
          kit.canPreview(r) && k.act('打开', () => kit.openResult(r)),
          r.onDisk ? h('small', `已保存到“${r.dirName}”`) : k.act('保存', () => kit.saveResult(r))]])))
    ])
  }

  const check = (text, on, flip) => h('label', [h('input', { type: 'checkbox', role: 'switch', checked: on, onChange: flip }), text])
  return page('transfer', '快传', {
    state: { naming: null, to: '', words: '' },
    load: async () => { await store.start(); look(); clearInterval(timer); timer = setInterval(look, 4000) },
    leave: () => clearInterval(timer),
    view: k => {
      const { kit } = s, { tx } = kit
      return [
        tx.otherTab ? h('p', '快传已在其他标签页中打开。关闭该标签页后，可在此继续使用。') : [
          asks(k, tx), me(k),
          tx.peers.length ? h('ul', tx.peers.map(p => peer(k, p))) : tx.failed ? h('div', { class: 'acts' }, [h('span', { class: 'bad', role: 'alert' }, '连接失败，正在自动重试'), k.act('重试', kit.rescan)])
            : k.none(tx.online ? '暂无设备。在其他设备上打开后台后，将显示在此处' : '正在连接'),
          check('显示其他网络的设备', tx.everyone, () => { tx.everyone = !tx.everyone; look() })],
        tx.items.length > 0 && [h('h3', '文件记录'), h('ul', tx.items.map(it => item(k, it)))],
        tx.texts.length > 0 && [h('h3', '文字记录'),
          h('ul', tx.texts.map((t, i) => k.row(`${t.at} ${i}`, h('span', { class: 'words' }, t.text), `${t.dir === 'in' ? '来自' : '发给'}“${t.peer.name}”，${ago(t.at)}`, [k.act('复制', async () => { await kit.copyText(t); k.say('已复制') })]))),
          check('收到文字时自动复制', tx.autoCopy, () => kit.setAutoCopy(!tx.autoCopy)), k.sure('texts', '清空记录', '将删除全部文字记录，无法恢复', '清空', () => kit.clearTexts())],
        h('input', { ref: el => { box = el }, type: 'file', multiple: true, hidden: true, 'aria-label': '选择文件', onChange: picked(k) })
      ]
    }
  })
}

/** 有人发文件过来时的提示，没有就不出现。收到文字只说一声 */
export const createAsk = (host, store) => {
  const tx = () => store.s.kit?.tx, last = () => tx()?.texts[0]
  let seen
  return page('transfer', '接收文件', {
    small: true, again: () => last()?.at,
    load: async () => {
      const now = last()
      if (seen && now?.at > seen && now.dir === 'in') host.say?.(`“${now.peer.name}”发来一段文字${now.copied ? '，已复制' : ''}`)
      seen = now?.at ?? Date.now()
    },
    view: k => {
      const asks = tx()?.incoming || []
      if (!asks.length) return !k.strip && k.none('暂无待接收的文件')
      return h('ul', { class: 'asks', role: 'alert' }, asks.map(a => k.row(a.tid, many(a.files), `来自“${a.from.name}”，${size(a.total)}`, [
        k.act('拒绝', () => store.s.kit.reject(a)),
        k.main('接收', async () => { if (await store.s.kit.accept(a, store.s.kit.wantsDisk(a))) { k.shut(); host.go?.('/transfer') } })])))
    }
  })
}

/** 一装上就报到，别的设备随时能发过来。有人发文件时菜单上有数字 */
export default (host, { store = createStore(host) } = {}) => {
  store.start().catch(() => {}) // 没加载出来，打开这一页时会再试
  return transferPlugin({ blocks: [
    { id: 'transfer', path: '/transfer', title: '快传', component: createPage(host, store), fits: ['page'], badge: () => store.s.kit?.tx.incoming.length || 0 },
    { id: 'ask', title: '接收文件', component: createAsk(host, store), fits: ['notice', 'side', 'home'], at: ['notice'], order: 10 }
  ] })
}
