// 站点给快传的东西。configureTransfer(host) 之后才能用其他函数，要的字段见 index.js 开头。
const DEFAULTS = {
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
  nodeLabel: '节点中转',
  nodeApp: 'eavekit-node'
}

export const host = { ...DEFAULTS }
export const configureHost = (h) => Object.assign(host, h)
