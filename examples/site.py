"""只装快传的最小站点，页面自己写，见 site.html。没有登录，谁来的看网址里的 me。

在仓库目录下跑起来：
  pip install vendor/*.whl && pip install --find-links vendor -e '.[dev]' uvicorn
  uvicorn examples.site:app
然后开两个浏览器窗口，其中一个用无痕窗口：
  http://127.0.0.1:8000/?me=1
  http://127.0.0.1:8000/?me=2

页面从 jsdelivr 取 Vue，要能上网。
换成局域网的其他设备来试要用 https，浏览器在 http 的局域网地址上不给用剪贴板和标签页锁，直接传文件不受影响。
"""

import tempfile
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path

from eavekit import Host, Kit
from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from eavekit_transfer import TransferPlugin

HERE = Path(__file__).resolve().parent
WEB = HERE.parent / "web"
FILES = Path(tempfile.mkdtemp(prefix="transfer-"))


@dataclass
class Me:
    id: int


def current(authorization: str = Header(default="")) -> Me:
    """有登录的站点在这里认人。"""
    who = authorization.removeprefix("Demo ")
    if not who.isdigit():
        raise HTTPException(401, "网址里要带 ?me=1")
    return Me(int(who))


class Site(Host):
    capabilities = frozenset({"storage"})

    def user(self, *perms: str):
        return Depends(current)

    def data_dir(self, plugin: str) -> Path:
        return FILES


# 没有数据表，不用数据库，所以也不调 kit.prepare()
kit = Kit(Site(), [TransferPlugin()])


@asynccontextmanager
async def lifespan(_: FastAPI):
    kit.start()
    yield
    kit.stop()


app = FastAPI(lifespan=lifespan)
app.include_router(kit.router(), prefix="/api")
app.mount("/transfer", StaticFiles(directory=WEB))


@app.get("/")
def page():
    return FileResponse(HERE / "site.html")
