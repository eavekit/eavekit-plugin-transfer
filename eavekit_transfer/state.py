"""局域网快传：浏览器之间直接传文件（WebRTC），服务器只牵线；连不上时经节点或服务器中转。

服务器这边只有内存里的一张「在线设备」表和每台设备的消息队列，不建表、不落库：
- 每个打开后台的浏览器（一个设备 id，存在 localStorage）报到后长轮询 /transfer/poll 收消息；
- 发起方发 invite，接收方同意后，双方经 /transfer/signal 交换 SDP 和 ICE 候选，建好 DataChannel 后文件直接走局域网；
- 「附近」= 服务器看到的出口 IP 相同（同一个局域网出去一般是同一个公网 IP）。

只适合单进程运行（现在 uvicorn 就一个进程）；重启后在线表清空，浏览器下一次轮询会自动重新报到。
"""

import asyncio
import ipaddress
import re
import secrets
import shutil
import time
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

ONLINE_SECONDS = 10  # 两次轮询之间只隔几十毫秒；不在轮询、又超过这么久没来，就不算「在线」
IDLE_SECONDS = 120  # 手机锁屏、切到别的 App 时页面会被冻结：这段时间内仍列出（灰色「休眠中」），邀请会排队等它回来
NET_KEEP = 10 * 60  # 设备最近用过的出口网络记多久（双栈时一会儿走 IPv4 一会儿走 IPv6）
NETS = {"wifi", "ethernet", "cellular", "bluetooth", "wimax", "other", "none", "unknown", "mixed", ""}
QUEUE_MAX = 400
TRANSFER_TTL = 2 * 3600  # 一次传输最长保留多久（含中转文件）
RELAY_TTL = 30 * 60  # 服务器中转文件：传上来以后没人取多久后删
DEVICE_ID = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
TID = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
KINDS = {"pc", "phone", "tablet"}


@dataclass
class Device:
    id: str
    user_id: int
    user_name: str
    name: str
    kind: str
    ip: str
    net: str = ""  # 浏览器报的网络类型（navigator.connection.type，安卓 Chrome 有）；cellular = 移动网络
    nets: dict = field(default_factory=dict)  # 出口网络标识 → 最后一次见到的时间
    seen: float = 0.0
    polling: int = 0
    turn: int = 0  # 第几次轮询，只有最新的能取消息
    closed: bool = False  # 关了页面（bye 或长轮询时发现断开）；再报到时清掉
    queue: deque = field(default_factory=deque)
    event: asyncio.Event | None = None

    def online(self, now: float) -> bool:
        return not self.closed and (self.polling > 0 or now - self.seen < ONLINE_SECONDS)

    def reachable(self, now: float) -> bool:
        """在线，或者刚休眠（手机锁屏）：发过去的消息会排队，它一回来就收到。"""
        return not self.closed and (self.polling > 0 or now - self.seen < IDLE_SECONDS)

    def saw(self, ip: str, net: str | None = None) -> None:
        now = time.time()
        if ip:
            self.ip = ip
            self.nets[net_key(ip)] = now
        if net is not None and net in NETS:
            self.net = net
        for k in [k for k, t in self.nets.items() if now - t > NET_KEEP]:
            del self.nets[k]

    @property
    def cellular(self) -> bool:
        return self.net == "cellular"

    def near(self, other: "Device") -> bool:
        """同一个局域网：最近用过的出口网络有重合，并且两边都不在移动网络上（移动网络出口是运营商的大 NAT，
        同一个公网 IP 后面可能是毫不相干的人）。"""
        if self.cellular or other.cellular:
            return False
        return bool(set(self.nets) & set(other.nets))

    def public(self, me: "Device", now: float | None = None) -> dict[str, Any]:
        now = now or time.time()
        return {"id": self.id, "name": self.name, "kind": self.kind, "user_id": self.user_id,
                "user_name": self.user_name, "mine": self.user_id == me.user_id, "nearby": self.near(me),
                "cellular": self.cellular, "idle": not self.online(now)}


def net_key(ip: str) -> str:
    """出口网络标识：IPv4 用完整地址（局域网出去是同一个公网地址）；IPv6 每台设备地址不同，取 /64 前缀（同一个局域网共用）。"""
    try:
        a = ipaddress.ip_address(ip.strip())
    except ValueError:
        return ip
    if isinstance(a, ipaddress.IPv6Address):
        if a.ipv4_mapped:
            return str(a.ipv4_mapped)
        return str(ipaddress.ip_network(f"{a}/64", strict=False))
    return str(a)


@dataclass
class Transfer:
    tid: str
    src: str  # 设备 id
    dst: str
    src_user: int
    dst_user: int
    files: list[dict[str, Any]]
    created: float
    state: str = "invited"  # invited → accepted → done / rejected / cancelled / failed
    route: str = ""  # direct / node / server
    relay: dict[int, Path] = field(default_factory=dict)  # 服务器中转：文件序号 → 临时文件
    resume: str = ""  # 续传：发送方给的续传号，同一批文件断了再发时不变
    offsets: list[int] = field(default_factory=list)  # 续传：接收方已有的字节数，中转只传后面那段

    def part_size(self, index: int) -> int:
        """第 index 个文件这次实际要传的字节数（续传时扣掉对方已有的）。"""
        size = int(self.files[index].get("size") or 0)
        off = self.offsets[index] if index < len(self.offsets) else 0
        return size - off

    @property
    def total(self) -> int:
        return sum(int(f.get("size") or 0) for f in self.files)


class DeviceTaken(Exception):
    """这个设备号正被别的账号用着。"""


class Hub:
    def __init__(self, relay_dir: Callable[[], Path]) -> None:
        self._relay_dir = relay_dir  # 每次用时再取，设置改了马上生效
        self.devices: dict[str, Device] = {}
        self.transfers: dict[str, Transfer] = {}
        self.stats = {"invites": 0, "done": 0, "direct": 0, "node": 0, "server": 0, "bytes": 0}

    # ---- 设备 ----
    def hello(self, device_id: str, user_id: int, user_name: str, name: str, kind: str, ip: str,
              net: str = "") -> Device:
        d = self.devices.get(device_id)
        if d is None or d.user_id != user_id:
            if d is not None:
                # 设备号在「附近的设备」里谁都看得到：还在线、休眠的不许别的账号拿去报到，不然发给它的东西会被截走
                if d.reachable(time.time()):
                    raise DeviceTaken
                self._drop(d)  # 同一个浏览器换了账号登录：旧账号的消息作废
            d = Device(id=device_id, user_id=user_id, user_name=user_name, name=name, kind=kind, ip=ip)
            self.devices[device_id] = d
        d.name, d.kind, d.user_name = name, kind, user_name
        d.saw(ip, net)
        d.seen, d.closed = time.time(), False
        return d

    def _drop(self, d: Device) -> None:
        d.queue.clear()
        if d.event is not None:
            d.event.set()
        self.devices.pop(d.id, None)

    def get(self, device_id: str, user_id: int) -> Device | None:
        d = self.devices.get(device_id)
        return d if d is not None and d.user_id == user_id else None

    def peers(self, me: Device, everyone: bool = False) -> list[dict[str, Any]]:
        """默认只列同一个局域网里的设备（自己的也一样：手机走移动网络时不列）；everyone 时列出所有在线的。"""
        now = time.time()
        out = []
        for d in self.devices.values():
            if d.id == me.id or not d.reachable(now):
                continue
            if everyone or d.near(me):
                out.append(d.public(me, now))
        out.sort(key=lambda x: (not x["nearby"], x["idle"], not x["mine"], x["user_name"], x["name"]))
        return out

    def online(self, device_id: str) -> Device | None:
        """能发过去的设备（在线或刚休眠）。"""
        d = self.devices.get(device_id)
        return d if d is not None and d.reachable(time.time()) else None

    # ---- 消息 ----
    def push(self, d: Device, msg: dict[str, Any]) -> None:
        if len(d.queue) >= QUEUE_MAX:
            d.queue.popleft()
        d.queue.append(msg)
        if d.event is not None:
            d.event.set()

    async def poll(self, d: Device, timeout: float, gone=None) -> list[dict[str, Any]]:
        """等消息。gone() 返回 True 表示浏览器已断开（关了标签页），立刻算离线。

        同一台设备只有最新的一次轮询能取消息：切回前台、换网络时浏览器会断开旧的再挂新的，
        旧的在这边还没醒，要是让它取走，消息就跟着断掉的连接丢了。"""
        d.seen, d.closed = time.time(), False
        d.turn += 1
        turn = d.turn
        if d.event is not None:
            d.event.set()  # 让旧的马上返回
        if not d.queue and timeout > 0:
            d.event = d.event or asyncio.Event()
            d.event.clear()
            d.polling += 1
            end = time.time() + timeout
            try:
                while d.turn == turn and not d.queue and not d.closed and (left := end - time.time()) > 0:
                    try:
                        await asyncio.wait_for(d.event.wait(), min(2.0, left))
                    except TimeoutError:
                        if gone is not None and await gone() and d.turn == turn:
                            d.closed = True
                    if d.turn == turn:
                        d.event.clear()
            finally:
                d.polling -= 1
                if d.turn == turn:
                    d.seen = time.time()
        if d.queue and gone is not None and await gone():  # 断开了，留给下一次轮询
            return []
        if d.turn != turn:
            return []
        out = list(d.queue)
        d.queue.clear()
        return out

    def bye(self, d: Device) -> None:
        d.closed = True
        if d.event is not None:
            d.event.set()

    def wake_all(self) -> None:
        """关机时让所有长轮询立刻返回。"""
        for d in self.devices.values():
            if d.event is not None:
                d.event.set()

    # ---- 传输 ----
    def transfer(self, tid: str) -> Transfer | None:
        return self.transfers.get(tid)

    def finish(self, t: Transfer, state: str) -> None:
        if t.state in ("done", "rejected", "cancelled", "failed"):
            return
        t.state = state
        if state == "done":
            self.stats["done"] += 1
            self.stats["bytes"] += t.total
            if t.route in ("direct", "node", "server"):
                self.stats[t.route] += 1
        self.drop_relay(t)

    def drop_relay(self, t: Transfer, index: int | None = None) -> None:
        for i in [index] if index is not None else list(t.relay):
            p = t.relay.pop(i, None)
            if p is not None:
                p.unlink(missing_ok=True)

    def sweep(self) -> None:
        now = time.time()
        for d in [d for d in self.devices.values() if now - d.seen > 3600 and d.polling == 0]:
            self.devices.pop(d.id, None)
        for t in list(self.transfers.values()):
            age = now - t.created
            if age > TRANSFER_TTL:
                self.drop_relay(t)
                self.transfers.pop(t.tid, None)
            for i, p in list(t.relay.items()):  # 按每个文件传上来的时间算，不按整次传输开始的时间
                if not p.is_file() or now - p.stat().st_mtime > RELAY_TTL:
                    self.drop_relay(t, i)
        self.clean_relay_dir(keep={p for t in self.transfers.values() for p in t.relay.values()})

    # ---- 中转文件 ----
    def relay_dir(self) -> Path:
        d = self._relay_dir()
        d.mkdir(parents=True, exist_ok=True)
        return d

    def clean_relay_dir(self, keep: set[Path] | None = None) -> None:
        """删掉不属于任何进行中传输的中转文件（含上次运行留下的）。"""
        d = self._relay_dir()
        if not d.is_dir():
            return
        keep = keep or set()
        for p in d.iterdir():
            if p not in keep and time.time() - p.stat().st_mtime > 60:
                if p.is_dir():
                    shutil.rmtree(p, ignore_errors=True)
                else:
                    p.unlink(missing_ok=True)


def new_tid() -> str:
    return secrets.token_urlsafe(12)


def guess_kind(ua: str) -> str:
    u = ua.lower()
    if "ipad" in u or ("android" in u and "mobile" not in u):
        return "tablet"
    if "iphone" in u or "android" in u or "mobile" in u:
        return "phone"
    return "pc"
