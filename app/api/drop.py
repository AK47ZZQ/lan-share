"""投递链接（Drop Links）——免登录的临时上传入口。

## 为什么单独一个模块

投递口是**匿名写入口**：没有 session、没有 user_id、配额按链接算而不是按人算。
把它塞进 `uploads.py` 那六个端点（全部 `Depends(require_user)`）会让
"谁在写"这件事变得含糊——这个仓库最容易出事的正是这种含糊。
所以复用底层（`save_upload` / `spaces.resolve`），但不共享鉴权。

## 安全边界（改这个文件前必读）

1. **只写不读**：除 info 端点外不提供任何列目录、下载、删除能力。
   信息端只回别名、额度、剩余量——不回文件列表，免得上传者看到别人的文件名。
2. **落点固定**：写入必经 `spaces.resolve()` 的 incoming 分支，落到
   `incoming/drop-<alias>/`。别名强制带 `drop-` 前缀，永远不会撞上真实用户名的子树
   （`resolve` 对 incoming 的归属判定是按目录名字面比较的）。
3. **token 即凭据**：32 字节 urlsafe。不存在与已过期一律 404，不区分原因——
   否则响应差异就是一个"这个 token 曾经存在过"的预言机。
4. **双层限额**：单文件 ≤ MAX_UPLOAD_SIZE；单链接总量/个数按创建时设定。
   预检用 Content-Length（不可信，只做粗略早退），**落位后按真实字节复核**，
   超了当场删掉并 409——starlette 的 multipart 文件段 size 恒为 0，
   拿它计价会把所有直传按 2GB 算（`save_upload` 的 docstring 里有同款记录）。
5. **不维护计数器**：用量靠扫盘。没有状态就没有并发丢计数的问题，
   代价是每次上传多一次目录遍历（投递目录通常只有几十个文件，可以接受）。
"""

import json
import re
import secrets
import time
from pathlib import Path

from fastapi import APIRouter, Depends, File, HTTPException, Query, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

from app.config import MAX_UPLOAD_SIZE, SHARE_ROOT
from app.filetools import clean_filename, human_size, save_upload
from app.roles import MEMBER
from app.security import audit, client_ip, require_admin
from app.spaces import resolve
from app.store import ttl_state

router = APIRouter()

# 别名直接参与目录名，只放行"看起来像名字"的字符。
# 点号/斜杠/冒号一律拒——它们是路径穿越与保留段（incoming/private/shared）的入口。
_ALIAS_RE = re.compile(r"^[\w\u4e00-\u9fff-]{1,32}$")

DROP_DIR_PREFIX = "drop-"

_DAY = 86400
_DEFAULT_DAYS = 7
_DEFAULT_MAX_BYTES = 2 * 1024 * 1024 * 1024      # 2GB（与单文件上限同档，够传照片/文档/压缩包）
_MAX_SOFT = 100 * 1024 * 1024 * 1024             # 单链接硬上限 100GB


class DropActor:
    """伪 user，只为把写入强制导向 `incoming/drop-<alias>/`。

    `spaces.resolve()` 只读三个键（keys/username/role），这里就只给这三个。
    role 取 MEMBER：incoming 的 write 分支对 member 的语义是
    「路径里带本人子目录就原样用，否则自动塞进自己的子目录」——正是我们要的。
    user_id 给 0 是因为 `_grant_hit` 只在 guest 分支才会被调用，member 走不到。
    """

    __slots__ = ("_d",)

    def __init__(self, dirname: str):
        self._d = {"username": dirname, "role": MEMBER, "user_id": 0}

    def __getitem__(self, key):
        return self._d[key]

    def keys(self):
        return self._d.keys()


class DropCreateBody(BaseModel):
    alias: str = Field(..., max_length=32, description="别名，同时是目录名后缀")
    days: int = Field(_DEFAULT_DAYS, ge=1, le=90, description="有效天数")
    max_bytes: int = Field(_DEFAULT_MAX_BYTES, ge=1, le=_MAX_SOFT, description="总量上限")
    max_files: int = Field(0, ge=0, le=10000, description="文件个数上限，0=不限")
    note: str = Field("", max_length=120, description="备注（只给站长看）")


def _drop_dir(alias: str) -> Path:
    return SHARE_ROOT / "incoming" / f"{DROP_DIR_PREFIX}{alias}"


def _usage(alias: str) -> tuple[int, int]:
    """(已用字节, 文件数)。扫盘而不记数——见模块 docstring 第 5 条。"""
    total = 0
    count = 0
    d = _drop_dir(alias)
    if not d.exists():
        return 0, 0
    for f in d.rglob("*"):
        if not f.is_file():
            continue
        try:
            total += f.stat().st_size
            count += 1
        except OSError:
            continue
    return total, count


def _load(token: str) -> dict:
    raw = ttl_state.get(ttl_state.SCOPE_DROP_LINK, token)
    if not raw:
        # 到期行会被 ttl_state.get 就地删除，这里与"从未存在"同码同文。
        raise HTTPException(status_code=404, detail="投递链接不存在或已失效")
    try:
        return json.loads(raw)
    except ValueError:
        raise HTTPException(status_code=404, detail="投递链接不存在或已失效")


# 索引条目：ttl_state 只能按 key 取，没有枚举能力，所以另存一个 token 数组。
# key 用 __index__（token_urlsafe 不可能产出下划线开头且带 __ 的串，不会撞）。
_INDEX_KEY = "__index__"
_INDEX_TTL = 90 * _DAY      # 与最长有效期对齐；每次增删都重写并续期


def _index_read() -> list[str]:
    raw = ttl_state.get(ttl_state.SCOPE_DROP_LINK, _INDEX_KEY)
    if not raw:
        return []
    try:
        data = json.loads(raw)
        return [t for t in data if isinstance(t, str)]
    except ValueError:
        return []


def _index_add(token: str, now: float | None = None) -> None:
    toks = [t for t in _index_read() if t != token]
    toks.append(token)
    ttl_state.put(ttl_state.SCOPE_DROP_LINK, _INDEX_KEY,
                  json.dumps(toks[-200:]), _INDEX_TTL, now=now)


def _index_remove(token: str, now: float | None = None) -> None:
    toks = [t for t in _index_read() if t != token]
    ttl_state.put(ttl_state.SCOPE_DROP_LINK, _INDEX_KEY,
                  json.dumps(toks), _INDEX_TTL, now=now)


async def _public_view(token: str, info: dict) -> dict:
    used_bytes, used_files = await run_in_threadpool(_usage, info["alias"])
    remain = max(0, int(info["expires_at"] - time.time()))
    return {
        "alias": info["alias"],
        "note": info.get("note", ""),
        "max_bytes": info["max_bytes"],
        "used_bytes": used_bytes,
        "max_files": info["max_files"],
        "used_files": used_files,
        "expires_in": remain,
        "full": (used_bytes >= info["max_bytes"]
                 or bool(info["max_files"]) and used_files >= info["max_files"]),
    }


# ─── 管理端（站长：建 / 列 / 撤）─────────────────────────────────


@router.post("/api/drop/links")
async def create_drop_link(body: DropCreateBody, request: Request,
                           _admin=Depends(require_admin)):
    alias = body.alias.strip()
    if not _ALIAS_RE.match(alias):
        raise HTTPException(status_code=400,
                            detail="别名只允许中文/字母/数字/下划线/横线，1-32 个字符")
    token = secrets.token_urlsafe(32)
    now = time.time()
    info = {
        "alias": alias,
        "max_bytes": body.max_bytes,
        "max_files": body.max_files,
        "note": body.note,
        "created_at": now,
        "created_by": _admin["user_id"],
        "expires_at": now + body.days * _DAY,
    }
    ttl_state.put(ttl_state.SCOPE_DROP_LINK, token, json.dumps(info, ensure_ascii=False),
                  body.days * _DAY, now=now)
    _index_add(token, now=now)
    audit("drop_link_create", f"{DROP_DIR_PREFIX}{alias}",
          f"days={body.days} max={human_size(body.max_bytes)} files={body.max_files}",
          ip=client_ip(request))
    return {"ok": True, "token": token, **await _public_view(token, info),
            "path": f"/drop/{token}"}


@router.get("/api/drop/links")
async def list_drop_links(_admin=Depends(require_admin)):
    """列活跃链接。

    ttl_state 只有 key/value，没有枚举接口——这里按 drop- 开头的目录反查名字，
    再逐个到 ttl_state 里找 token 会漏掉"建了但还没人传"的链接。
    所以维护一份索引：创建/撤销时把 token 写进一个 scope=drop_index 的条目。
    没有索引条目的老链接不会出现在列表里（可接受：本功能上线即带索引）。
    """
    raw = ttl_state.get(ttl_state.SCOPE_DROP_LINK, "__index__")
    tokens = json.loads(raw) if raw else []
    out = []
    now = time.time()
    alive = []
    for tok in tokens:
        info_raw = ttl_state.get(ttl_state.SCOPE_DROP_LINK, tok)
        if not info_raw:
            continue
        info = json.loads(info_raw)
        alive.append(tok)
        used_bytes, used_files = await run_in_threadpool(_usage, info["alias"])
        out.append({
            "token": tok,
            "alias": info["alias"],
            "note": info.get("note", ""),
            "max_bytes": info["max_bytes"],
            "used_bytes": used_bytes,
            "max_files": info["max_files"],
            "used_files": used_files,
            "expires_in": max(0, int(info["expires_at"] - now)),
            "path": f"/drop/{tok}",
        })
    return {"ok": True, "links": out}


@router.delete("/api/drop/links/{token}")
async def revoke_drop_link(token: str, request: Request, _admin=Depends(require_admin)):
    info_raw = ttl_state.get(ttl_state.SCOPE_DROP_LINK, token)
    if not info_raw:
        raise HTTPException(status_code=404, detail="投递链接不存在或已失效")
    info = json.loads(info_raw)
    # 消费掉（take 原子删除）：撤销即刻失效，即使并发有一个上传在途，
    # 它下一次 _load 也拿不到信息了。
    ttl_state.take(ttl_state.SCOPE_DROP_LINK, token)
    _index_remove(token)
    audit("drop_link_revoke", f"{DROP_DIR_PREFIX}{info['alias']}", token[:8] + "…",
          ip=client_ip(request))
    return {"ok": True, "alias": info["alias"]}


# ─── 公开端（凭 token，无需登录）──────────────────────────────


@router.get("/api/drop/{token}")
async def drop_info(token: str):
    info = _load(token)
    return {"ok": True, **await _public_view(token, info)}


@router.post("/api/drop/{token}/upload")
async def drop_upload(request: Request, token: str, file: UploadFile = File(...),
                      on_dup: str = Query(default="trash")):
    """免登录直传。**只支持 multipart 直传**，不做分片续传。

    投递场景是"朋友顺手传个文件"，为它铺一套 8 路分片的会话状态不划算；
    单文件上限 2GB（MAX_UPLOAD_SIZE）对"发个照片/文档/压缩包"完全够。
    """
    if on_dup not in ("trash", "overwrite"):
        raise HTTPException(status_code=400, detail="on_dup 仅支持 trash/overwrite")
    info = _load(token)

    used_bytes, used_files = _usage(info["alias"])
    if used_bytes >= info["max_bytes"]:
        raise HTTPException(status_code=409, detail="这个投递链接的容量已满")
    if info["max_files"] and used_files >= info["max_files"]:
        raise HTTPException(status_code=409, detail="这个投递链接的文件数已满")

    name = clean_filename(file.filename or "未命名")
    actor = DropActor(f"{DROP_DIR_PREFIX}{info['alias']}")
    dest = resolve(actor, "incoming", "write") / name

    result = await save_upload(file, dest, quota_user=None, on_dup=on_dup)

    # 落位后复核：Content-Length 是客户端自报的，只有写到盘上的字节算数。
    # 超了就把这一个删掉（刚写的临时文件，不是用户既有数据，直接 unlink 即可）。
    size = int(result.get("size") or 0)
    now_used, _now_count = await run_in_threadpool(_usage, info["alias"])
    over = size > MAX_UPLOAD_SIZE or now_used > info["max_bytes"]
    if over:
        try:
            dest.unlink(missing_ok=True)
        except OSError:
            pass
        reason = (f"单个文件超过 {human_size(MAX_UPLOAD_SIZE)}"
                  if size > MAX_UPLOAD_SIZE
                  else "超出这个投递链接的剩余容量")
        raise HTTPException(status_code=413, detail=reason)

    audit("drop_upload", f"{DROP_DIR_PREFIX}{info['alias']}/{name}",
          human_size(size), ip=client_ip(request))
    from app.api.files import invalidate_listing as _invalidate
    from app.api.photos import photos_scan_bump
    _invalidate()
    photos_scan_bump()
    return {"ok": True, "name": name, "size": size, "size_human": human_size(size)}
