// 局域网快传的前端逻辑：浏览器之间直接传文件（WebRTC DataChannel），服务器只牵线。依赖 Vue 和 eavekit-web 的 i18n.js，不带页面和样式。
//
// 发送：invite → 对方接收 → 交换 SDP / ICE → DataChannel 打开后按块发（256 KB 一块，缓冲区满了就等）。
// 直连 10 秒内连不上：先试经同一局域网的节点中转（浏览器 PUT 到节点、对方从节点 GET），
// 再不行经服务器中转（单个文件不超过设置里的上限，取走即删）。
// 接收：收到的内容按 4 MB 一段存进本机 IndexedDB（store.js），完成后可以打开、保存到本机；
// 电脑上的 Chrome / Edge 收大文件时先选一个文件夹，收齐后写进去。
//
// 记录保留与续传：收发记录和收到的文件存在本机，刷新后还在。传到一半断了（刷新、断网、直连掉线）：
// 发送方用同一个续传号重新邀请，接收方认出来后自动接收，并告诉发送方每个文件已有多少字节，只传剩下的。
// 发送方页面开着时自动重试 10 分钟；发送方刷新过的，要点「续传」重新选一下同样的文件（浏览器不让网页记住文件）。
//
// 同一个浏览器开了多个标签页时，只有一个标签页在线（Web Locks），关掉它后另一个自动接上。
//
// 站点先调 configureTransfer(host)，再调 startTransfer()，页面读 tx。host 里：
//   必填，请求都要带上登录，path 形如 /transfer/hello，前缀由站点加，返回数据本体，出错抛 Error，后端给的错误数据放在 e.data：
//     get(path, params)  post(path, json)
//     poll(path, params, signal)     长轮询，signal 中断时照样抛 AbortError
//     download(path, params)         返回成功的 Response，正文是文件
//     beacon(path, json)             关页面时发，不等结果，用 fetch 的 keepalive
//     put(path, params, file, onProgress(已传字节))   把文件整个传上去；给了 uploadFile 就用不到
//   选填：
//     uploadFile(file, { onProgress, onNote(提示) })   分块传到站点，返回后端 take_upload 认得的编号，大文件更稳
//     userId                         当前账号，一台电脑几个人轮流用时按它分开记录
//     canUse()  signedIn()           能不能用快传；是不是还登录着，退出后轮询停下
//     errorKind(e)                   'gone' 是设备没报到（后端回 409），'blocked' 是被封、要慢点重试；其他返回空
//     onBlocked(e)                   被封时提示一次
//     icon                           系统通知的图标
//     storagePrefix  lockName  shareCache   本机存储、标签页锁、系统分享暂存用的名字，上线后别改，改了旧记录就看不到
//     lang()                         现在用的语言，例如 zh-CN、en，不给就是中文
//     nodeLabel                      经节点中转时显示的字，不给就用默认的
//     nodeApp                        节点的 /ping 回的 app 是什么，用来认出真是自己的节点，默认 eavekit-node

export { configureTransfer, defaultName, deviceName, refreshPeers, rename, rescan, startTransfer, tx } from './core.js'
export { ACTIVE, clearItems, removeItem, restoreRecords } from './records.js'
export { NeedFiles, cancel, clearTexts, copyText, hasFiles, readClipboard, resend, resumeSend, sendClipboard, sendFiles, sendText, setAutoCopy } from './send.js'
export { accept, canPreview, canSaveToDisk, ensureBlob, fileType, markSaved, openResult, reject, resultFile, saveResult, takeShared, wantsDisk, writeOut } from './receive.js'
