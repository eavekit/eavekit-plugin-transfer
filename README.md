<img src="docs/banner.svg" width="100%" alt="快传：同一个网里，递过去就到">

# 快传

在设备之间传输文件和文字，只需浏览器。

## 做什么

浏览器之间直接传文件和文字，服务器只牵线。连不上时依次经节点、经服务器中转，断了自动续传。没有数据表，不用数据库。

仓库里 `examples/site.py` 和 `examples/site.html` 是能直接跑的例子，开头写了怎么跑。

## 安装和开关

需要协议 0.1，不用数据库，不用装额外的包，参数都可以不给。

```python
kit = Kit(Site(), [TransferPlugin()])
app.include_router(kit.router(), prefix="/api")
kit.start()     # 关闭时 kit.stop()，长轮询会立刻返回
```

`TransferPlugin` 的参数都可以不给：

| 参数 | 作用 |
|---|---|
| `perms` | 用快传要有的权限点，不给就是登录了都能用 |
| `name_of` | 设备列表里显示的人名，不给就显示「用户 1」这样的编号 |
| `relay_dir` | 中转文件放哪，不给就用站点的 `data_dir` |
| `take_upload` | 接上站点的分块上传 |
| `relay_nodes` | 现在能中转的节点，没有节点就不传 |
| `device_taken` | 设备号正被别的账号用着时抛的错误 |

不要它：没有单独的开关，从清单里去掉，重启。只想关掉中转的，把 `transfer_relay_mb` 设成 0，把 `transfer_node_relay` 关上，这时只剩浏览器直连。

## 依赖

站点的 `Host` 要有：

| 函数 | 要求 |
|---|---|
| `short_user(*perms)` | 给出的人要有整数 `id`，别的插件不看，原样交给 `name_of`。长轮询一挂 25 秒，查完登录要把数据库连接还掉。没写时用 `user` |
| `client_ip(request)` | 浏览器的出口 IP，用来认同一个局域网。前面有反向代理时要取转来的真实地址，不然所有人都会被当成在一起 |
| `data_dir(plugin)` | 不传 `relay_dir` 时才要，对应 `storage` 能力 |

部署上：

- **只能单进程**。在线设备在内存里，开多个进程时，两台设备可能互相看不见。
- 反向代理的读超时要大于 30 秒，不然长轮询会一直断。
- `kit.polls` 里有长轮询，记调用日志的站点，成功的可以抽样或不记，出错的要留，也不要当成慢请求。
- `kit.large_bodies` 里有中转上传，限制请求体大小的站点要放行，上限由插件自己管。
- 节点中转要节点那边认得 `/t/` 开头的上传下载地址和签名，前端靠 `/ping` 回的 `app` 认出是自己的节点，默认是 `eavekit-node`，不一样就在 `configureTransfer` 里传 `nodeApp`。

不依赖别的插件。

## 设置

| 键 | 名字 | 默认 | 说明 |
|---|---|---|---|
| `transfer_relay_mb` | 快传经服务器中转上限 | 50 | 服务器中转的单个文件上限，单位 MB，0 表示不使用服务器中转 |
| `transfer_node_relay` | 快传经节点中转 | 开 | 直连失败时先试经节点中转 |
| `transfer_ice_servers` | 快传 STUN 服务器 | 空 | 额外的 STUN 服务器，多个用逗号分隔，同一局域网内无需使用 |

## 权限

没有自己的权限点。站点用参数 `perms` 指定要有哪些，不给就是登录了都能用。

## 接口

| 接口 | 谁能调 | 做什么 |
|---|---|---|
| `POST /transfer/hello` | 登录 | 报到，打开页面、改设备名时调。返回自己的设备信息和传输配置 |
| `GET /transfer/peers` | 登录 | 同一个局域网里的设备，`all` 为真时也列其他网络的 |
| `GET /transfer/poll` | 登录 | 长轮询收消息：邀请、应答、连接信息、中转通知 |
| `POST /transfer/bye` | 登录 | 关页面时调，马上从别人的列表里消失 |
| `POST /transfer/invite` | 登录 | 请对方接收，可以带续传号接着上次的传 |
| `POST /transfer/signal` | 登录 | 给同一次传输的另一方带话 |
| `PUT /transfer/relay/{tid}/{index}` | 登录 | 发送方经服务器中转，上传一个文件 |
| `POST /transfer/relay/{tid}/{index}/staged` | 登录 | 同上，文件已经用站点的分块上传传好 |
| `GET /transfer/relay/{tid}/{index}` | 登录 | 接收方取中转的文件，取完就删 |
| `POST /transfer/node-links` | 登录 | 发送方要经节点中转时，取每台节点的上传链接 |
| `GET /transfer/stats` | 登录 | 在线设备数和这次启动以来的统计 |

## 数据表

没有。在线设备和传输都在内存里，重启后浏览器会重新报到、接着传。

经服务器中转的文件临时放在 `relay_dir`，取走即删，不用备份。收到的文件和传输记录在各人的浏览器里。

## 前端

页面用现成的：`import transfer from 'eavekit-transfer-web/page.js'`，把 `transfer(host)` 放进 `createKit` 的 `plugins`。装了插件管理的站点，在后台装上就有。有人发文件过来时，菜单项的 `badge()` 是等着接收的个数。

“接收文件”也能放在提示条、侧边栏和首页。站点自己做连接时，用 `transfer(host, { store })` 传进来，`store` 用 `createStore` 做。最后放哪，站点里可以调。

现成的页面只靠 `host.api` 就能直连。要经服务器中转，站点再给 `host.transfer`，里面放 `put` 和 `download`，也可以放下面 `configureTransfer` 的其他字段。

自己写页面，逻辑在安装包 `eavekit-transfer-web`，只依赖 Vue 3.5。先给它站点的请求函数，再启动，页面读 `tx`：

```js
import { configureTransfer, sendFiles, startTransfer, tx } from 'eavekit-transfer-web'

configureTransfer({ userId, get, post, poll, download, beacon, put, errorKind })
startTransfer()
```

每个函数的要求写在 `index.js` 开头。常用的有：

| 名字 | 作用 |
|---|---|
| `tx.peers`、`refreshPeers()` | 能发的设备。列表不会自己刷新，打开页面时调一次，开着时隔几秒调一次 |
| `sendFiles(设备, 文件)`、`sendText(设备, 文字)` | 发送 |
| `tx.incoming`、`accept`、`reject` | 等对方点接收的邀请，要在站点每个页面都能弹出来 |
| `tx.items` | 传输记录，有进度、速度、走的哪条路和出错原因 |
| `openResult`、`saveResult`、`resultFile` | 打开、保存、取出收到的文件 |

`errorKind` 在后端回 409 时要返回 `gone`，插件靠它在服务器重启后重新报到。漏了的话，重启后要刷新页面才能再用。

用 `createKit` 汇总插件的站点，清单里引用 `eavekit-transfer-web/plugin.js` 的 `transferPlugin()`，这个文件很小，快传的逻辑可以等用到时再加载。

也可以完全不用这份前端，直接调 `/transfer` 下的接口，地址见上面「接口」，每个的参数和返回在站点的接口文档页，FastAPI 会自动生成。直连时文件怎么分块、怎么确认收齐是两边浏览器之间约定的，自己写的页面要和同一套逻辑互传，得照 `send.js` 和 `receive.js` 来。

## 停用和移除

- **从清单里去掉**：正在经服务器中转的传输会断。已经传完的文件都在各人的浏览器里，不受影响。没有数据表要管。
- **彻底删除**：删掉 `relay_dir` 或 `data_dir` 给的那个目录，里面只有没取走的中转文件。浏览器里的记录由各人自己清。

## 没验证的

- 搬成单独的包以后，没有重新试过经节点中转和真手机。
- 有些无线网不让设备互相连，这种网络下直连走不通，会退到中转，没在这种网络里实测。

## 升级记录

### 0.2.1

后台的按钮、提示、报错和设置名换成软件里通行的说法，例如“接着传”改成“继续传输”。设置的键、存着的值和接口都没有变，不用重新填。

最低要求没有变，没有升级步骤，能直接退回 0.2.0。

### 0.2.0

要框架 0.1.23。前端照新写法登记，带上市场里用的两张截图。长文字存成的文件名、记录上的日期，按站点的时区，不跟着设备走。站点自己传菜单的，`transferPlugin({ menus })` 改成 `transferPlugin({ blocks })`，每一项加 `id` 和 `fits: ['page']`，`path` 不变，挪过的位置还在。没有升级步骤，能直接退回 0.1.7，退回时把站点那一处也改回去。

### 0.1.7

两个勾选换成开关（`role="switch"`），站点有开关的样式就用站点的。没有升级步骤，能直接退回 0.1.6。

### 0.1.6

写上了标签，简介换成好懂的一句，插件管理 0.3.2 起看得到。功能没变，没有升级步骤，能直接退回 0.1.5。

### 0.1.5

“有人发文件来”能放在提示条、侧边栏和首页，默认在提示条，在哪一页都看得到。旧框架不认识这几块，照旧只有整页。没有升级步骤，能直接退回 0.1.4。

### 0.1.4

- 后台有现成的一页。直连不用站点做什么，中转要站点给 `host.transfer`，见“前端”。
- 修好：打开收到的文件时，当前页也被换成了那个文件。
- 没有升级步骤，能直接退回 0.1.3。

### 0.1.3

写明了自己是哪个项目。要框架 0.1.10。没有升级步骤，能直接退回 0.1.2。

### 0.1.2

- 退出登录再登录，不用刷新页面也能接着用。以前退出后轮询停了就不再开始，要刷新才行。站点在重新登录后再调一次 `startTransfer()`。
- `transfer_relay_mb` 写明了单位，不能填负数，所以要框架 0.1.5。
- 没有升级步骤，能直接退回 0.1.1。

### 0.1.1

代码没变。依赖写清要框架 0.1.3 以上，用 0.1.5 测过；说明搬到仓库最外层；写上入口点，能在后台安装。没有升级步骤，能直接退回 0.1.0。

### 0.1.0

单独成包的第一版，没有数据库升级步骤。原来用框架里自带的那份时，改三处：

- 后端从 `eavekit_transfer` 引入，前端从 `eavekit-transfer-web` 引入。
- 用节点中转的，前端给 `nodeApp`，写自己的节点在 `/ping` 里回的 `app`。
- `storagePrefix` 和 `lockName` 照旧，改了的话浏览器里的旧记录就看不到。
- 修好一处丢消息：切回前台或换网络时，旧的轮询会把刚到的邀请取走，对方就一直收不到。

## 动手改

```bash
pip install vendor/*.whl
pip install --find-links vendor -e '.[dev]'
pytest && (cd web && node --test)
```

[怎么测](https://github.com/eavekit/eavekit/blob/main/docs/test-a-plugin.md) · [怎么发版](https://github.com/eavekit/eavekit/blob/main/docs/release.md)

许可证：[Apache-2.0](LICENSE)。
