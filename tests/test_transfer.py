"""快传插件单独装：不接节点、不接分块上传，报到、邀请、经服务器中转都能用。"""

import asyncio

import pytest
from eavekit import Host, Kit, KitError
from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.testclient import TestClient

from eavekit_transfer import TransferPlugin
from eavekit_transfer.state import Hub


class Person:
    def __init__(self, uid: int) -> None:
        self.id = uid


class Site(Host):
    def __init__(self, folder=None, **settings):
        self.folder, self.settings = folder, settings
        self.capabilities = frozenset({"storage"} if folder else ())

    def user(self, *perms):
        def current(x_user: int = Header(default=0)) -> Person:
            if not x_user:
                raise HTTPException(401)
            return Person(x_user)

        return Depends(current)

    def setting(self, key, default=None):
        return self.settings.get(key, default)

    def data_dir(self, plugin):
        return self.folder


A, B = {"X-User": "1"}, {"X-User": "2"}


def connect(site, **kw):
    """装好插件，两台设备报到，1 号向 2 号发一个 2 字节的文件，2 号点了接收。"""
    kit = Kit(site, [TransferPlugin(**kw)])
    app = FastAPI()
    app.include_router(kit.router())
    c = TestClient(app)
    for h, dev in ((A, "device-a"), (B, "device-b")):
        assert c.post("/transfer/hello", json={"device_id": dev}, headers=h).status_code == 200
    tid = c.post("/transfer/invite", json={"device_id": "device-a", "to": "device-b", "files": [{"name": "x", "size": 2}]},
                 headers=A).json()["tid"]
    assert c.post("/transfer/signal", json={"device_id": "device-b", "tid": tid, "type": "accept"}, headers=B).status_code == 200
    return kit, c, tid


def test_minimal_site(tmp_path):
    kit, c, tid = connect(Site(tmp_path))
    assert c.get("/transfer/peers?device_id=device-a").status_code == 401
    peers = c.get("/transfer/peers?device_id=device-a", headers=A).json()["items"]
    assert [(p["id"], p["user_name"], p["nearby"]) for p in peers] == [("device-b", "用户 2", True)]
    r = c.post("/transfer/hello", json={"device_id": "device-a"}, headers=B)
    assert r.status_code == 403 and r.json()["detail"]["device_taken"] is True
    assert c.post("/transfer/node-links", json={"device_id": "device-a", "tid": tid}, headers=A).json() == {"items": []}
    staged = {"device_id": "device-a", "upload_id": "x"}
    assert c.post(f"/transfer/relay/{tid}/0/staged", json=staged, headers=A).status_code == 404
    assert c.put(f"/transfer/relay/{tid}/0?device_id=device-a", content=b"hi", headers=A).status_code == 200
    assert len(list(tmp_path.iterdir())) == 1
    assert c.get(f"/transfer/relay/{tid}/0?device_id=device-b", headers=B).content == b"hi"
    assert not list(tmp_path.iterdir())  # 取走就删
    kit.stop()


def test_settings_and_uploads(tmp_path):
    took = []

    def take(upload_id, user_id, size, dest):
        took.append((upload_id, user_id, size))
        dest.write_bytes(b"ok")

    site = Site(transfer_relay_mb=0, transfer_ice_servers="stun:a:1, http://b")
    kit, c, tid = connect(site, relay_dir=lambda: tmp_path / "relay", take_upload=take)
    conf = c.post("/transfer/hello", json={"device_id": "device-a"}, headers=A).json()["config"]
    assert conf["utc_offset"] == site.now().utcoffset().total_seconds() / 60
    assert conf["relay_mb"] == 0 and conf["ice_servers"] == [{"urls": "stun:a:1"}]
    assert c.put(f"/transfer/relay/{tid}/0?device_id=device-a", content=b"hi", headers=A).status_code == 403
    r = c.post(f"/transfer/relay/{tid}/0/staged", json={"device_id": "device-a", "upload_id": "u1"}, headers=A)
    assert r.status_code == 200 and took == [("u1", 1, 2)]
    assert c.get(f"/transfer/relay/{tid}/0?device_id=device-b", headers=B).content == b"ok"


def test_needs_a_folder():
    with pytest.raises(KitError):
        Kit(Site(), [TransferPlugin()])


def test_name_of(tmp_path):
    _, c, _ = connect(Site(tmp_path), name_of=lambda u: f"同学{u.id}")
    assert c.get("/transfer/peers?device_id=device-a", headers=A).json()["items"][0]["user_name"] == "同学2"


def test_old_poll_does_not_take_messages(tmp_path):
    """浏览器断开旧的轮询再挂新的，消息要给新的。"""
    async def run():
        hub = Hub(lambda: tmp_path)
        d = hub.hello("device-a", 1, "甲", "电脑", "pc", "1.1.1.1")
        old = asyncio.create_task(hub.poll(d, 5))
        await asyncio.sleep(0)
        new = asyncio.create_task(hub.poll(d, 5))
        await asyncio.sleep(0)
        hub.push(d, {"n": 1})
        assert await asyncio.gather(old, new) == [[], [{"n": 1}]] and d.polling == 0

        async def gone():
            return True

        hub.push(d, {"n": 2})
        assert await hub.poll(d, 5, gone) == []  # 已经断开的，不取走
        assert await hub.poll(d, 5) == [{"n": 2}]

    asyncio.run(run())


def test_in_english(tmp_path):
    """同一台设备，没起名的部分按看的人的语言写。"""
    site = Site(tmp_path)
    site.languages = ("zh-CN", "en")
    kit, c, _ = connect(site)
    seen = [c.get("/transfer/peers?device_id=device-a", headers={**A, "accept-language": x}).json()["items"][0] for x in ("zh-CN", "en")]
    assert [(p["user_name"], p["name"]) for p in seen] == [("用户 2", "电脑"), ("User 2", "Computer")]
    r = c.get("/transfer/peers?device_id=device-x", headers={**A, "accept-language": "en"})
    assert (r.status_code, r.json()["detail"]) == (409, "This device isn't registered. Refresh the page")
    kit.stop()
