// 站点给快传的东西。configureTransfer(host) 之后才能用其他函数，要的字段见 index.js 开头。
import { words } from './text.js'

const DEFAULTS = {
  lang: () => '',
  userId: '',
  canUse: () => true,
  signedIn: () => true,
  errorKind: () => '',
  onBlocked: () => {},
  icon: '',
  uploadFile: null,
  storagePrefix: 'transfer',
  lockName: 'transfer',
  shareCache: 'share-inbox',
  nodeLabel: '',
  nodeApp: 'eavekit-node'
}

export const host = { ...DEFAULTS }
export const configureHost = (h) => Object.assign(host, h)
/** 快传自己的提示，语言看 host.lang() */
export const t = words({ get lang() { return host.lang() } })
