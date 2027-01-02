<img src="docs/banner.svg" width="100%" alt="快传：同一个网里，递过去就到">

# 快传

简体中文 | [English](README.en.md)

[![版本](https://img.shields.io/github/v/release/eavekit/eavekit-plugin-transfer?label=%E7%89%88%E6%9C%AC)](https://github.com/eavekit/eavekit-plugin-transfer/releases/latest)
[![测试](https://img.shields.io/github/actions/workflow/status/eavekit/eavekit-plugin-transfer/check.yml?event=pull_request&label=%E6%B5%8B%E8%AF%95)](https://github.com/eavekit/eavekit-plugin-transfer/actions/workflows/check.yml)
[![框架](https://img.shields.io/badge/dynamic/regex?url=https%3A%2F%2Fraw.githubusercontent.com%2Feavekit%2Feavekit-plugin-transfer%2Fmain%2Fpyproject.toml&search=eavekit%3E%3D%28%5B0-9.%5D%2B%29&replace=%E2%89%A5%20$1&label=%E6%A1%86%E6%9E%B6&color=blue)](https://github.com/eavekit/eavekit/releases)
[![Python](https://img.shields.io/python/required-version-toml?tomlFilePath=https%3A%2F%2Fraw.githubusercontent.com%2Feavekit%2Feavekit-plugin-transfer%2Fmain%2Fpyproject.toml&label=Python)](https://www.python.org/downloads/)
[![许可证](https://img.shields.io/github/license/eavekit/eavekit-plugin-transfer?label=%E8%AE%B8%E5%8F%AF%E8%AF%81)](LICENSE)

在设备之间传输文件和文字，只需浏览器。

## 做什么

- 在浏览器之间直接传输文件和文字，服务器只负责建立连接。
- 无法直连时，依次通过节点和服务器中转，中断后自动续传。
- 不使用数据库，没有数据表。
- 界面支持简体中文和英文。

`examples/site.py` 和 `examples/site.html` 是可以直接运行的例子，运行方法见文件开头。

## 安装和开关

需要协议 0.1、框架 0.1.32，不需要数据库和额外的包。

```python
kit = Kit(Site(), [TransferPlugin()])
app.include_router(kit.router(), prefix="/api")
kit.start()     # 关闭时调用 kit.stop()，长轮询立即返回
```

`TransferPlugin` 的参数均为可选：

| 参数 | 作用 |
|---|---|
| `perms` | 使用快传需要的权限，不提供时登录后即可使用 |
| `name_of` | 设备列表中显示的用户名称，不提供时显示“用户 1”等编号 |
| `relay_dir` | 中转文件的存放目录，不提供时使用站点的 `data_dir` |
| `take_upload` | 接入站点的分块上传 |
| `relay_nodes` | 当前可以中转的节点，没有节点时不提供 |
| `device_taken` | 设备号正被其他账号使用时抛出的错误 |

停用：没有单独的开关，从清单中移除插件，然后重启。只停用中转时，将 `transfer_relay_mb` 设为 0，并关闭 `transfer_node_relay`，此时只使用浏览器直连。

### 显示页面

安装了插件管理的站点，在后台安装后即可使用。自行接入时：

```js
import transfer from 'eavekit-transfer-web/page.js'
```

将 `transfer(host)` 放进 `createKit` 的 `plugins`。有人发送文件时，菜单项的 `badge()` 为等待接收的数量。

“接收文件”可放在提示条、侧边栏和首页，位置在站点中调整。站点自行建立连接时，使用 `createStore` 创建 `store`，并通过 `transfer(host, { store })` 传入。

内置页面只需要 `host.api` 即可直连。需要通过服务器中转时，站点还要提供 `host.transfer`，其中包含 `put` 和 `download`，也可以包含下文 `configureTransfer` 的其他字段。

### 自行编写页面

逻辑在安装包 `eavekit-transfer-web` 中，依赖 Vue 3.5 和 `eavekit-web`。先提供站点的请求函数，再启动，页面读取 `tx`：

```js
import { configureTransfer, sendFiles, startTransfer, tx } from 'eavekit-transfer-web'

configureTransfer({ userId, get, post, poll, download, beacon, put, errorKind })
startTransfer()
```

每个函数的要求见 `index.js` 开头。常用的有：

| 名称 | 作用 |
|---|---|
| `tx.peers`、`refreshPeers()` | 可以发送的设备。列表不会自动刷新，打开页面时调用一次，之后每隔几秒调用一次 |
| `sendFiles(设备, 文件)`、`sendText(设备, 文字)` | 发送文件和文字 |
| `tx.incoming`、`accept`、`reject` | 等待确认的接收邀请，需要在站点的每个页面都能弹出 |
| `tx.items` | 传输记录，包含进度、速度、传输方式和出错原因 |
| `openResult`、`saveResult`、`resultFile` | 打开、保存和读取收到的文件 |

`errorKind` 在后端返回 409 时需要返回 `gone`，插件据此在服务器重启后重新登记。缺少时，服务器重启后需要刷新页面才能继续使用。

使用 `createKit` 汇总插件的站点，在清单中引用 `eavekit-transfer-web/plugin.js` 的 `transferPlugin()`。该文件很小，快传的逻辑可以在使用时再加载。

也可以不使用这份前端，直接调用 `/transfer` 下的接口。每个接口的参数和返回值见站点的接口文档页面，由 FastAPI 自动生成。直连时的分块和确认方式由两端浏览器约定，自行编写的页面需要与内置逻辑互传时，按照 `send.js` 和 `receive.js` 实现。

### 部署要求

- **只支持单进程**。在线设备保存在内存中，多个进程之间可能互相看不到设备。
- 反向代理的读取超时需要大于 30 秒，否则长轮询会不断中断。
- `kit.polls` 中包含长轮询。记录调用日志的站点，成功的请求可以抽样或不记录，出错的需要保留，也不要视为慢请求。
- `kit.large_bodies` 中包含中转上传，限制请求体大小的站点需要允许，上限由插件控制。
- 节点中转需要节点支持 `/t/` 开头的上传下载地址和签名。前端通过 `/ping` 返回的 `app` 识别自己的节点，默认为 `eavekit-node`，不同时在 `configureTransfer` 中传入 `nodeApp`。

### 尚未验证

- 拆分为独立的包之后，没有重新测试过节点中转和真实的手机。
- 部分无线网络不允许设备互相连接，此时无法直连，会改用中转，没有在这类网络中实际测试过。

## 依赖

没有必须安装的插件。站点的 `Host` 需要提供：

| 函数 | 要求 |
|---|---|
| `short_user(*perms)` | 返回的用户需要有整数 `id`，其他内容原样传给 `name_of`。长轮询每次持续 25 秒，查询登录状态后需要释放数据库连接。没有提供时使用 `user` |
| `client_ip(request)` | 浏览器的出口 IP，用于识别同一个局域网。使用反向代理时需要取转发的真实地址，否则所有设备都会被视为在同一个网络中 |
| `data_dir(plugin)` | 没有传入 `relay_dir` 时需要，对应 `storage` 能力 |

## 设置

| 键 | 名称 | 默认 | 说明 |
|---|---|---|---|
| `transfer_relay_mb` | 服务器中转上限 | 50 | 服务器中转的单个文件上限，单位 MB，0 表示不使用服务器中转 |
| `transfer_node_relay` | 节点中转 | 开 | 直连失败时先尝试通过节点中转 |
| `transfer_ice_servers` | STUN 服务器 | 空 | 额外的 STUN 服务器，多个用逗号分隔，同一局域网内无需使用 |

## 权限

没有自己的权限。站点通过参数 `perms` 指定需要的权限，不提供时登录后即可使用。

## 接口

| 接口 | 谁能调 | 做什么 |
|---|---|---|
| `POST /transfer/hello` | 登录 | 登记设备，在打开页面和修改设备名称时调用。返回当前设备的信息和传输配置 |
| `GET /transfer/peers` | 登录 | 列出同一个局域网中的设备，`all` 为真时包含其他网络的设备 |
| `GET /transfer/poll` | 登录 | 通过长轮询接收消息：邀请、应答、连接信息和中转通知 |
| `POST /transfer/bye` | 登录 | 关闭页面时调用，立即从其他设备的列表中移除 |
| `POST /transfer/invite` | 登录 | 请求对方接收，可以携带续传编号继续上次的传输 |
| `POST /transfer/signal` | 登录 | 向同一次传输的另一方转发消息 |
| `PUT /transfer/relay/{tid}/{index}` | 登录 | 发送方通过服务器中转，上传一个文件 |
| `POST /transfer/relay/{tid}/{index}/staged` | 登录 | 同上，文件已通过站点的分块上传完成 |
| `GET /transfer/relay/{tid}/{index}` | 登录 | 接收方下载中转的文件，下载后删除 |
| `POST /transfer/node-links` | 登录 | 发送方需要通过节点中转时，获取每个节点的上传链接 |
| `GET /transfer/stats` | 登录 | 返回在线设备数和本次启动以来的统计 |

## 数据表

没有。在线设备和传输状态都保存在内存中，重启后浏览器会重新登记并继续传输。

通过服务器中转的文件临时存放在 `relay_dir` 中，下载后立即删除，无需备份。收到的文件和传输记录保存在各自的浏览器中。

## 停用和移除

- **停用**：正在通过服务器中转的传输会中断。已完成的文件都在各自的浏览器中，不受影响。没有数据表需要处理。
- **移除**：删除 `relay_dir` 或 `data_dir` 指定的目录，其中只有尚未下载的中转文件。浏览器中的记录由各用户自行清除。

## 升级记录

### 0.2.2

各版本的更新内容、升级方法和能否回退，见 [CHANGELOG.md](CHANGELOG.md)。

## 开发

```bash
pip install vendor/*.whl
pip install --find-links vendor -e '.[dev]'
pytest && (cd web && node --test)
```

[测试方法](https://github.com/eavekit/eavekit/blob/main/docs/test-a-plugin.md) · [发版方法](https://github.com/eavekit/eavekit/blob/main/docs/release.md)

## 许可证

[Apache-2.0](LICENSE)
