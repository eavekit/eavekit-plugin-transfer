"""局域网快传插件：浏览器之间直接传文件，服务器只牵线，连不上时经节点或服务器中转。接法见 README.md。

在线设备、消息和传输都在内存里，没有表，只适合单进程。重启后浏览器会自己重新报到、接着传。
"""

from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from eavekit import Plugin, Setting, i18n
from fastapi import HTTPException

from .routes import build_router, relay_sig
from .state import Hub
from .text import T

__all__ = ["RelayNode", "TransferPlugin", "relay_sig"]


@dataclass(frozen=True)
class RelayNode:
    """一台能中转的在线节点。"""

    name: str
    bases: Sequence[tuple[str, bool]]  # 节点的地址，是不是 https
    key: bytes  # 给上传、下载链接签名的钥匙，节点上有同一把


def _name(user: Any) -> str:
    return T("user", id=user.id)


def _taken() -> Exception:
    return HTTPException(403, {"message": i18n.local(T("taken")), "device_taken": True})


class TransferPlugin(Plugin):
    """参数都可以不给：
    perms         用快传要有的权限点，不给就是登录了都能用
    name_of       这个人在设备列表里显示的名字，收到的是 short_user 给出的对象，不给就显示「用户 编号」
    relay_dir     中转文件放哪，不给就用站点的 data_dir，这时站点要有 storage 能力
    take_upload   取走分块上传好的文件：(上传编号, 用户编号, 应有的字节数, 目标路径)，不对就抛 HTTPException
    relay_nodes   现在能中转的节点
    device_taken  设备号正被别的账号用着时抛的错误，站点有自己的响应格式时换掉。错误数据里要有 device_taken
    """

    name = "transfer"
    title = "快传"
    tags = ("文件", "工具")
    protocol = "0.1"
    version = "0.2.2"
    project = "eavekit/eavekit-plugin-transfer"
    settings = (
        Setting("transfer_relay_mb", T("set.relay"), 50, T("set.relay.help"), unit="MB", least=0),
        Setting("transfer_node_relay", T("set.node"), True, T("set.node.help")),
        Setting("transfer_ice_servers", T("set.ice"), "", T("set.ice.help")),
    )
    polls = ("/transfer/poll",)
    large_bodies = (("PUT", "/transfer/relay/{tid}/{index}"),)

    def __init__(self, *, perms: Sequence[str] = (), name_of: Callable[[Any], str] = _name,
                 relay_dir: Callable[[], Path] | None = None,
                 take_upload: Callable[[str, int, int, Path], None] | None = None,
                 relay_nodes: Callable[[], list[RelayNode]] = list,
                 device_taken: Callable[[], Exception] = _taken) -> None:
        self.perms = tuple(perms)
        self.name_of = name_of
        self.needs = () if relay_dir else ("storage",)
        self.take_upload = take_upload
        self.relay_nodes = relay_nodes
        self.device_taken = device_taken
        self.hub = Hub(relay_dir or (lambda: self.kit.host.data_dir(self.name)))

    @property
    def relay_mb(self) -> int:
        return int(self.kit.host.setting("transfer_relay_mb"))

    @property
    def node_relay(self) -> bool:
        return bool(self.kit.host.setting("transfer_node_relay"))

    def config(self) -> dict[str, Any]:
        """报到时给浏览器的配置。"""
        ahead = self.kit.host.now().utcoffset()  # 站点的时区，日期都按它写。站点给的时间没带时区就由设备自己来
        ice = (u.strip() for u in str(self.kit.host.setting("transfer_ice_servers")).split(","))
        return {"ice_servers": [{"urls": u} for u in ice if u.startswith(("stun:", "stuns:"))],
                "relay_mb": self.relay_mb, "node_relay": self.node_relay, "poll_seconds": 25,
                "utc_offset": None if ahead is None else ahead.total_seconds() / 60}

    def routers(self):
        return [build_router(self)]

    def stop(self) -> None:
        self.hub.wake_all()  # 长轮询立刻返回，免得关机等 25 秒
