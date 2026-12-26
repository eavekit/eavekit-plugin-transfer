"""快传接口。前缀是 /transfer，挂在哪由站点定。

长轮询会挂 25 秒，所以这里的接口都是 async；登录用 host.short_user，查完就把数据库连接还掉。
出错一律抛 HTTPException，站点有自己的响应格式就在外面统一转换。
"""

import errno
import hashlib
import hmac
import os
import secrets
import tempfile
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from starlette.background import BackgroundTask

from .state import DEVICE_ID, KINDS, TID, DeviceTaken, Transfer, guess_kind, new_tid

if TYPE_CHECKING:
    from . import RelayNode, TransferPlugin


class HelloIn(BaseModel):
    device_id: str = Field(pattern=DEVICE_ID.pattern)
    name: str = Field(default="", max_length=40)
    kind: str = ""
    net: str = Field(default="", max_length=16)  # navigator.connection.type


class ByeIn(BaseModel):
    device_id: str


class FileMeta(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    size: int = Field(ge=0)
    type: str = Field(default="", max_length=120)


class InviteIn(BaseModel):
    device_id: str
    to: str
    to_user: int | None = None  # 发送方看到的收件人账号；设备换了人登录就不发，旧页面不带
    files: list[FileMeta] = Field(default_factory=list, max_length=500)
    note: str = Field(default="", max_length=20000)  # 没有文件时就是「发一段文字」，经服务器直接送到
    resume: str = Field(default="", max_length=40, pattern=r"^[A-Za-z0-9_-]*$")  # 续传号：断了以后接着发同一批文件


class SignalIn(BaseModel):
    device_id: str
    tid: str = Field(pattern=TID.pattern)
    type: str
    data: dict[str, Any] | list[Any] | str | None = None


class StagedIn(BaseModel):
    device_id: str
    upload_id: str


class NodeLinksIn(BaseModel):
    device_id: str
    tid: str


# 双方都能发的；accept / reject / done 只能接收方发；relay 只能发送方发
SIGNALS = {"accept", "reject", "cancel", "sdp", "ice", "done", "failed", "route", "relay", "retry"}
TERMINAL = {"reject": "rejected", "cancel": "cancelled", "failed": "failed", "done": "done"}


def relay_sig(key: bytes, op: str, tid: str, index: int, size: int, exp: int) -> str:
    return hmac.new(key, f"t|{op}|{tid}|{index}|{size}|{exp}".encode(), hashlib.sha256).hexdigest()[:32]


def _node_link(n: "RelayNode", base: str, op: str, t: Transfer, index: int) -> str:
    exp = int(time.time()) + 3600
    size = t.part_size(index)
    return f"{base}/t/{t.tid}/{index}?z={size}&e={exp}&s={relay_sig(n.key, op, t.tid, index, size, exp)}"


def build_router(plugin: "TransferPlugin") -> APIRouter:
    host, hub = plugin.kit.host, plugin.hub
    router = APIRouter(prefix="/transfer", tags=["快传"])
    login = host.short_user(*plugin.perms)  # 只用给出的人的 id，显示名问 plugin.name_of

    def _device(me, device_id: str):
        d = hub.get(device_id, me.id)
        if d is None:
            raise HTTPException(409, "这台设备还没报到，请刷新页面")
        return d

    @router.post("/hello")
    async def hello(body: HelloIn, request: Request, me=login):
        """报到（打开后台、改设备名时调用）。返回自己的设备信息和传输配置。"""
        ua = request.headers.get("user-agent") or ""
        kind = body.kind if body.kind in KINDS else guess_kind(ua)
        name = body.name.strip() or {"phone": "手机", "tablet": "平板", "pc": "电脑"}[kind]
        try:
            d = hub.hello(body.device_id, me.id, plugin.name_of(me), name, kind, host.client_ip(request), body.net)
        except DeviceTaken:
            raise plugin.device_taken() from None
        hub.sweep()
        return {"device": {"id": d.id, "name": d.name, "kind": d.kind, "user_name": d.user_name, "cellular": d.cellular},
                "config": plugin.config()}

    @router.get("/peers")
    async def peers(request: Request, device_id: str, all: bool = False, net: str | None = None, me=login):  # noqa: A002
        """同一个局域网里的设备（自己的、成员的）；all=true 时也列出其他网络、移动网络的。
        每次顺便记下这台设备现在的出口地址和网络类型（手机切网后马上更新）。"""
        d = _device(me, device_id)
        d.saw(host.client_ip(request), net)
        return {"items": hub.peers(d, everyone=all), "me": {"cellular": d.cellular}}

    @router.get("/poll")
    async def poll(request: Request, device_id: str, timeout: float = Query(25, ge=0, le=25),
                   net: str | None = None, me=login):
        """长轮询收消息（邀请、对方的应答、SDP、ICE 候选、中转通知）。没有消息时最多等 timeout 秒。"""
        d = _device(me, device_id)
        d.saw(host.client_ip(request), net)
        msgs = await hub.poll(d, timeout, gone=request.is_disconnected)
        return {"items": msgs}

    @router.post("/bye")
    async def bye(body: ByeIn, me=login):
        """关页面时（pagehide）调用：马上从别人的设备列表里消失。"""
        d = hub.get(body.device_id, me.id)
        if d is not None:
            hub.bye(d)
        return {"ok": True}

    @router.post("/invite")
    async def invite(body: InviteIn, me=login):
        src = _device(me, body.device_id)
        dst = hub.online(body.to)
        if dst is None:
            raise HTTPException(404, "对方已离线，关了页面或锁屏超过两分钟")
        if body.to_user is not None and body.to_user != dst.user_id:
            raise HTTPException(409, "这台设备换了账号登录，请刷新设备列表后重新选择")
        if dst.id == src.id:
            raise HTTPException(400, "不能发给自己这台设备")
        if not body.files and not body.note.strip():
            raise HTTPException(400, "没有要发的文件或文字")
        files = [f.model_dump() for f in body.files]
        for f in files:
            f["name"] = os.path.basename(f["name"].replace("\\", "/")).replace("\r", "").replace("\n", "") or "未命名"
        t = Transfer(tid=new_tid(), src=src.id, dst=dst.id, src_user=me.id, dst_user=dst.user_id, files=files,
                     created=time.time(), resume=body.resume if files else "")
        hub.transfers[t.tid] = t
        hub.stats["invites"] += 1
        if not files:
            t.route = "server"
            hub.finish(t, "done")
        hub.push(dst, {"type": "invite", "tid": t.tid, "from": src.public(dst), "files": files, "total": t.total,
                       "note": body.note, "resume": t.resume})
        return {"tid": t.tid, "total": t.total}

    @router.post("/signal")
    async def signal(body: SignalIn, me=login):
        d = _device(me, body.device_id)
        t = hub.transfer(body.tid)
        # 同时核对设备和账号：设备 id 被别的账号顶替（换号登录）后，旧传输不能被新账号接手
        if t is None or (d.id, me.id) not in ((t.src, t.src_user), (t.dst, t.dst_user)):
            raise HTTPException(404, "没有这次传输，可能已过期")
        if body.type not in SIGNALS:
            raise HTTPException(400, "消息类型不对")
        is_src = d.id == t.src
        if body.type in ("accept", "reject", "done") and is_src:
            raise HTTPException(400, "只有接收方能这样回")
        if body.type == "relay" and not is_src:
            raise HTTPException(400, "只有发送方能发中转通知")
        if len(str(body.data or "")) > 64 * 1024:
            raise HTTPException(413, "消息太大")
        data = body.data
        if body.type == "accept":
            if t.state != "invited":
                raise HTTPException(409, "这次传输已经结束")
            # 续传：接收方说每个文件已经有多少字节，中转时只收后面那段
            have = data.get("have") if isinstance(data, dict) else None
            if isinstance(have, list) and len(have) == len(t.files):
                if not all(isinstance(h, int) and 0 <= h <= int(f["size"]) for h, f in zip(have, t.files, strict=True)):
                    raise HTTPException(400, "续传位置不对")
                t.offsets = have
            t.state = "accepted"
        elif body.type == "route" and isinstance(data, dict) and data.get("route") in ("direct", "node", "server"):
            t.route = data["route"]
        elif body.type == "relay":
            data = _node_get(t, data)
        if body.type in TERMINAL:
            hub.finish(t, TERMINAL[body.type])
        peer = hub.devices.get(t.dst if is_src else t.src)
        if peer is not None:
            hub.push(peer, {"type": body.type, "tid": t.tid, "data": data})
        return {"ok": True, "state": t.state}

    # ---- 服务器中转 ----

    def _transfer_for(me, device_id: str, tid: str, sender: bool):
        d = _device(me, device_id)
        t = hub.transfer(tid)
        if t is None or (d.id, me.id) != ((t.src, t.src_user) if sender else (t.dst, t.dst_user)):
            raise HTTPException(404, "没有这次传输，可能已过期")
        if t.state in ("rejected", "cancelled", "failed", "done"):
            raise HTTPException(409, "这次传输已经结束")
        return d, t

    @router.put("/relay/{tid}/{index}")
    async def relay_put(tid: str, index: int, request: Request, device_id: str, me=login):
        """经服务器中转：发送方上传第 index 个文件，传完自动通知接收方来取；取走后立即删除。"""
        _, t = _transfer_for(me, device_id, tid, sender=True)
        if t.state != "accepted":
            raise HTTPException(409, "对方还没接收")
        if not 0 <= index < len(t.files):
            raise HTTPException(404, "没有这个文件")
        relay_mb = plugin.relay_mb
        limit = relay_mb * 1024 * 1024
        want = t.part_size(index)
        if limit <= 0:
            raise HTTPException(403, "服务器中转已关闭")
        if want > limit:
            raise HTTPException(413, f"文件超过服务器中转上限 {relay_mb} MB")
        fd, name = tempfile.mkstemp(dir=hub.relay_dir(), prefix=f"{tid}-{index}-", suffix=".part")
        path, size = Path(name), 0
        try:
            with os.fdopen(fd, "wb") as out:
                async for chunk in request.stream():
                    size += len(chunk)
                    if size > want:
                        raise HTTPException(413, "文件比声明的大")
                    out.write(chunk)
            if size != want:
                raise HTTPException(400, "文件没传完整")
        except OSError as e:
            path.unlink(missing_ok=True)
            if e.errno in (errno.ENOSPC, errno.EDQUOT):
                raise HTTPException(507, "服务器磁盘满了，暂时存不下，请联系管理员清理空间") from None
            raise
        except BaseException:
            path.unlink(missing_ok=True)
            raise
        hub.drop_relay(t, index)
        t.relay[index] = path
        t.route = t.route or "server"
        peer = hub.devices.get(t.dst)
        if peer is not None:
            hub.push(peer, {"type": "relay", "tid": t.tid, "data": {"via": "server", "index": index}})
        return {"ok": True, "size": size}

    @router.post("/relay/{tid}/{index}/staged")
    async def relay_staged(tid: str, index: int, body: StagedIn, me=login):
        """经服务器中转，分块版：发送方用站点的分块上传传完后调这个，把那份文件交给这次传输。"""
        _, t = _transfer_for(me, body.device_id, tid, sender=True)
        if t.state != "accepted":
            raise HTTPException(409, "对方还没接收")
        if not 0 <= index < len(t.files):
            raise HTTPException(404, "没有这个文件")
        if plugin.take_upload is None:
            raise HTTPException(404, "这里不支持分块上传")
        size = t.part_size(index)
        dest = hub.relay_dir() / f"{tid}-{index}-{secrets.token_hex(4)}.bin"
        plugin.take_upload(body.upload_id, me.id, size, dest)
        hub.drop_relay(t, index)
        t.relay[index] = dest
        t.route = t.route or "server"
        peer = hub.devices.get(t.dst)
        if peer is not None:
            hub.push(peer, {"type": "relay", "tid": t.tid, "data": {"via": "server", "index": index}})
        return {"ok": True, "size": size}

    @router.get("/relay/{tid}/{index}")
    async def relay_get(tid: str, index: int, device_id: str, me=login):
        """接收方取服务器中转的文件；取完就删。"""
        _, t = _transfer_for(me, device_id, tid, sender=False)
        path = t.relay.get(index)
        if path is None or not path.is_file():
            raise HTTPException(404, "中转文件不在了，可能已被取走或过期")
        t.relay.pop(index, None)
        return FileResponse(path, media_type="application/octet-stream", filename=t.files[index]["name"],
                            background=BackgroundTask(path.unlink, missing_ok=True))

    # ---- 经节点中转 ----
    # 节点在局域网里，发送方 PUT 上去、接收方 GET 下来，不经过服务器。链接用 RelayNode.key 签名，节点拿同一把钥匙核对。

    @router.post("/node-links")
    async def node_links(body: NodeLinksIn, me=login):
        """发送方要经节点中转时调用：每台在线节点、每个地址给一组上传链接。浏览器探测连得上哪台就传哪台。"""
        _, t = _transfer_for(me, body.device_id, body.tid, sender=True)
        if not plugin.node_relay:
            return {"items": []}
        out = []
        for n in plugin.relay_nodes():
            for base, secure in n.bases:
                out.append({"node": n.name, "base": base, "https": secure, "ping": f"{base}/ping",
                            "put": [_node_link(n, base, "put", t, i) for i in range(len(t.files))]})
        out.sort(key=lambda x: not x["https"])
        return {"items": out}

    def _node_get(t, data: Any) -> dict[str, Any]:
        """发送方说「第 i 个文件已传到节点 X 的某个地址」：由服务器签下载链接转给接收方（不转发发送方给的网址）。"""
        if not isinstance(data, dict):
            raise HTTPException(400, "中转通知格式不对")
        index = data.get("index")
        if not isinstance(index, int) or not 0 <= index < len(t.files):
            raise HTTPException(400, "没有这个文件")
        if data.get("via") != "node":
            raise HTTPException(400, "服务器中转由上传接口自动通知")
        name, base = str(data.get("node", "")), str(data.get("base", ""))
        for n in plugin.relay_nodes():
            if n.name == name:
                for b, secure in n.bases:
                    if b == base:
                        t.route = "node"
                        return {"via": "node", "index": index, "node": name, "base": b, "https": secure,
                                "ping": f"{b}/ping", "url": _node_link(n, b, "get", t, index)}
        raise HTTPException(404, "这台节点不在线了")

    @router.get("/stats")
    async def stats(me=login):
        """在线设备数和本次运行以来的传输统计（给运维看）。"""
        now = time.time()
        return {"online": sum(1 for d in hub.devices.values() if d.online(now)),
                "active": sum(1 for t in hub.transfers.values() if t.state in ("invited", "accepted")), **hub.stats}

    return router
