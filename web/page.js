// 现成的快传页，在后台安装时由插件管理加载。站点也可以不用它，照 index.js 自己写
import { h, shallowReactive } from 'vue'
import { ago, inZone, page, size, t } from './parts.js'
import { transferPlugin } from './plugin.js'
import { words } from './text.js'

const STATES = ['waiting', 'connecting', 'finishing']
const left = n => n > 90 ? t('left.min', { n: Math.round(n / 60) }) : t('left.sec', { n: Math.max(1, Math.round(n)) })
const whose = (dir, name, more) => dir === 'in' ? t('from', { name, more }) : t('to', { name, more })
const many = files => files.length > 1 ? t('many', { name: files[0].name, n: files.length }) : files[0]?.name

/** 收发的逻辑用到时才加载。wire 是 configureTransfer 要的那些，站点放在 host.transfer 里，少的这里补上 */
export const createStore = (host, { wire = host.transfer, load = () => import('./index.js') } = {}) => {
  const s = shallowReactive({ kit: null })
  let away = false
  const out = e => { if (e.status === 401) away = true; throw e } // 退出登录就停下，下次打开这一页再接着
  const none = async () => { throw new Error(t('no.relay')) }
  const start = async () => {
    const kit = await load()
    away = false
    if (!s.kit) {
      kit.configureTransfer({
        lang: () => host.lang,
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

  const asks = (k, { incoming }) => incoming.length > 0 && h('ul', { class: 'asks', role: 'alert' }, incoming.map(a => k.row(a.tid, many(a.files), whose('in', a.from.name, size(a.total)),
    [k.act(t('reject'), () => s.kit.reject(a)), k.main(t('accept'), () => s.kit.accept(a, s.kit.wantsDisk(a)))])))

  const me = k => k.s.naming === null
    ? h('p', { class: 'acts' }, [t('me', { name: s.kit.tx.me?.name || s.kit.deviceName() }), k.button(t('rename'), () => { k.s.naming = s.kit.deviceName() })])
    : h('form', { class: 'acts', onSubmit: e => { e.preventDefault(); k.run(async () => { await s.kit.rename(k.s.naming); k.s.naming = null }) } }, [
      h('input', { value: k.s.naming, maxlength: 40, 'aria-label': t('device.name'), onInput: e => { k.s.naming = e.target.value } }),
      h('button', { class: 'main', disabled: k.s.busy }, t('save')), k.button(t('cancel'), () => { k.s.naming = null })])

  const write = (k, p) => h('div', { class: 'write' }, [
    h('textarea', { rows: 4, value: k.s.words, 'aria-label': t('text.to', { name: p.name }), onInput: e => { k.s.words = e.target.value }, onVnodeMounted: v => v.el.focus() }),
    h('div', { class: 'acts' }, [k.main(t('send'), async () => { await s.kit.sendText(p, k.s.words); Object.assign(k.s, { to: '', words: '' }); k.say(t('sent')) }, { disabled: !k.s.words.trim() }), k.button(t('cancel'), () => { k.s.to = '' })])])

  const peer = (k, p) => {
    const send = files => s.kit.sendFiles(p, files)
    return h('li', { key: p.id, onDragover: e => e.preventDefault(), onDrop: e => { e.preventDefault(); const files = [...e.dataTransfer.files]; if (files.length) k.run(() => send(files)) } }, [
      h('div', { class: 'what' }, [h('b', p.name), h('small', p.idle ? t('asleep') : p.nearby ? t('near') : t('far'))]),
      h('div', { class: 'acts' }, [k.button(t('send.text'), () => { k.s.to = k.s.to === p.id ? '' : p.id }), k.button(t('send.files'), () => pick(send), { class: 'main' })]),
      k.s.to === p.id && write(k, p)
    ])
  }

  const item = (k, it) => {
    const { kit } = s, busy = kit.ACTIVE.includes(it.state), part = it.total ? Math.min(1, it.done / it.total) : 0
    const said = STATES.includes(it.state) ? t(`state.${it.state}`) : (busy ? [`${Math.floor(part * 100)}%`, it.speed && `${size(it.speed)}/s`, it.eta && left(it.eta)] : it.error ? [it.error] : [size(it.total), it.routeText, ago(it.ended || it.started)]).filter(Boolean).join(t('sep'))
    const got = it.dir === 'in' ? it.results.filter(r => r.complete) : []
    return h('li', { key: it.id }, [
      h('div', { class: 'what' }, [h('b', many(it.files)), h('small', whose(it.dir, it.peer.name, said)), busy && h('progress', { value: part, 'aria-label': t('progress') })]),
      h('div', { class: 'acts' }, busy ? [k.sure(it.id, t('stop'), t('stop.why'), t('stop'), () => kit.cancel(it))] : [
        it.state === 'paused' && it.dir === 'out' && k.button(t('resume'), () => kit.hasFiles(it) ? k.run(() => kit.resumeSend(it)) : pick(files => kit.resumeSend(it, files)), { class: 'main' }),
        k.act(t('remove'), () => kit.removeItem(it), { 'aria-label': t('remove.one', { name: many(it.files) }) })]),
      got.length > 0 && h('div', { class: 'got' }, got.map(r => h('div', { key: r._i, class: 'acts' }, [
        it.results.length > 1 && h('span', r.name),
        r.gone ? h('small', t('cleaned')) : [
          r.needsDisk && k.act(t('to.folder'), () => kit.writeOut(r)),
          kit.canPreview(r) && k.act(t('open'), () => kit.openResult(r)),
          r.onDisk ? h('small', t('in.folder', { name: r.dirName })) : k.act(t('save'), () => kit.saveResult(r))]])))
    ])
  }

  const check = (text, on, flip) => h('label', [h('input', { type: 'checkbox', role: 'switch', checked: on, onChange: flip }), text])
  return page('transfer', () => t('page.title'), {
    state: { naming: null, to: '', words: '' },
    load: async () => { await store.start(); look(); clearInterval(timer); timer = setInterval(look, 4000) },
    leave: () => clearInterval(timer),
    view: k => {
      const { kit } = s, { tx } = kit
      return [
        tx.otherTab ? h('p', t('other.tab')) : [
          asks(k, tx), me(k),
          tx.peers.length ? h('ul', tx.peers.map(p => peer(k, p))) : tx.failed ? h('div', { class: 'acts' }, [h('span', { class: 'bad', role: 'alert' }, t('lost')), k.act(t('retry'), kit.rescan)])
            : k.none(tx.online ? t('none') : t('state.connecting')),
          check(t('everyone'), tx.everyone, () => { tx.everyone = !tx.everyone; look() })],
        tx.items.length > 0 && [h('h3', t('files')), h('ul', tx.items.map(it => item(k, it)))],
        tx.texts.length > 0 && [h('h3', t('texts')),
          h('ul', tx.texts.map((x, i) => k.row(`${x.at} ${i}`, h('span', { class: 'words' }, x.text), whose(x.dir, x.peer.name, ago(x.at)), [k.act(t('copy'), async () => { await kit.copyText(x); k.say(t('copied')) })]))),
          check(t('auto.copy'), tx.autoCopy, () => kit.setAutoCopy(!tx.autoCopy)), k.sure('texts', t('clear'), t('clear.why'), t('clear.do'), () => kit.clearTexts())],
        h('input', { ref: el => { box = el }, type: 'file', multiple: true, hidden: true, 'aria-label': t('choose'), onChange: picked(k) })
      ]
    }
  })
}

/** 有人发文件过来时的提示，没有就不出现。收到文字只说一声 */
export const createAsk = (host, store) => {
  const tx = () => store.s.kit?.tx, last = () => tx()?.texts[0]
  let seen
  return page('transfer', () => t('ask.title'), {
    small: true, again: () => last()?.at,
    load: async () => {
      const now = last()
      if (seen && now?.at > seen && now.dir === 'in') host.say?.(t('got.text', { name: now.peer.name, copied: now.copied ? 'yes' : 'no' }))
      seen = now?.at ?? Date.now()
    },
    view: k => {
      const asks = tx()?.incoming || []
      if (!asks.length) return !k.strip && k.none(t('ask.none'))
      return h('ul', { class: 'asks', role: 'alert' }, asks.map(a => k.row(a.tid, many(a.files), whose('in', a.from.name, size(a.total)), [
        k.act(t('reject'), () => store.s.kit.reject(a)),
        k.main(t('accept'), async () => { if (await store.s.kit.accept(a, store.s.kit.wantsDisk(a))) { k.shut(); host.go?.('/transfer') } })])))
    }
  })
}

/** 一装上就报到，别的设备随时能发过来。有人发文件时菜单上有数字 */
export default (host, { store = createStore(host) } = {}) => {
  store.start().catch(() => {}) // 没加载出来，打开这一页时会再试
  // title 给旧版框架看，新版用 label，跟着语言变
  return transferPlugin({ blocks: [
    { id: 'transfer', path: '/transfer', title: '快传', label: () => words(host)('page.title'), // i18n: 旧版框架只认 title
      component: createPage(host, store), fits: ['page'], badge: () => store.s.kit?.tx.incoming.length || 0 },
    { id: 'ask', title: '接收文件', label: () => words(host)('ask.title'), // i18n: 同上
      component: createAsk(host, store), fits: ['notice', 'side', 'home'], at: ['notice'], order: 10 }
  ] })
}
