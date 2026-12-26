import { definePlugin } from 'eavekit-web'

// 装插件用。和 index.js 分开：站点清单只引用这一个小文件，快传的逻辑等用到时再加载。
// 可以做成顶栏按钮加抽屉，就不用给；做成单独页面的站点把那一块传进来
export const transferPlugin = ({ blocks = [] } = {}) => definePlugin({ name: 'transfer', protocol: '0.1', blocks })
