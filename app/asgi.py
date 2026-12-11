"""FastAPI 应用对象与全局安全中间件（07 审查 §5.2 批次 2：消循环前置）。

本模块是依赖图的最底层之一：只允许 import config/db/security，
绝不 import 任何 api 模块或 app.main——历史包袱是各 api 模块
`from app.main import app` 与 main.py 底部反向 import 形成 11 对循环，
app 对象无法工厂化；现在 app 住在这里，路由模块改用 APIRouter，
main.py 作为组装根统一 include_router，循环消除。
"""
from fastapi import FastAPI, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse
from urllib.parse import urlsplit
import posixpath
import re
import time

from app.config import (API_RATE_LIMIT, API_RATE_LIMIT_PUB, AUTHCHECK_RATE_LIMIT,
                        DAV_RATE_LIMIT, DAV_RATE_LIMIT_PUB, DROP_RATE_LIMIT,
                        FEEDBACK_MAX_ATTACHMENT_MB,
                        LOGIN_RATE_LIMIT, LOGIN_RATE_LIMIT_PUB, MAX_CHUNK_SIZE,
                        MAX_UPLOAD_SIZE, MEDIA_RATE_LIMIT, MEDIA_RATE_LIMIT_PUB,
                        SHARE_RATE_LIMIT, UPLOAD_RATE_LIMIT)
from app.security import (allow_rate, client_ip, get_bearer_user, get_session_user,
                          is_public_entry, public_netlocs, set_audit_user)
from app.services import metrics as _metrics

app = FastAPI(title="LAN Share", version="3.8.0")


def _healthz_blocked(request: Request) -> bool:
    """healthz 兜底管控：公网地址漏配（public_netlocs 为空、is_public_entry 恒
    False）时，按 Host 判定——只有私网 IP/loopback/localhost 放行，其余当公网拦下。"""
    if public_netlocs():
        return False   # 已配置：交给 is_public_entry 判定
    # urlsplit().hostname 同时解决 IPv6 字面量与纯主机名（nas:8765）两种形态
    host = (urlsplit(f"//{request.headers.get('host') or ''}").hostname or "").lower()
    if not host:
        return True
    import ipaddress
    try:
        ip = ipaddress.ip_address(host)
        return not (ip.is_private or ip.is_loopback)
    except ValueError:
        return host not in ("localhost",)


@app.middleware("http")
async def security_middleware(request: Request, call_next):
    # 审计上下文：本请求的登录用户名（audit() 自动带上；未登录为空）。
    # Cookie 会话与 App Bearer 设备 Token 并存（APP-DESIGN §3）。
    # 会话/Token 校验含 DB 读写（过期删除、滑动续期），同步 PG 往返必须
    # 进线程池，否则每个请求都在事件循环里串行排队。
    try:
        u = await run_in_threadpool(
            lambda: get_session_user(request) or get_bearer_user(request))
        set_audit_user(u["username"] if u else "")
        # 认证结果挂 request.state：require_user 复用，省掉每请求第二次
        # 会话查询（R1-P3-3）
        request.state._ls_user = u or False
    except Exception:
        set_audit_user("")
    # CSRF：带 Origin 的请求必须与 Host 同源（SameSite=Lax 之外的第二道防线）
    #
    # 报错必须带实际值。
    #
    # 2026-11-02 用户装完 3.88 注册时 403 "CSRF check failed"，日志里只有这四个
    # 字，完全看不出 origin 和 host 分别是什么。我先猜是 Caddy 的
    # `header_up Host {host}` 把端口吃掉了，实测发现**猜错了** —— 那个写法在
    # 本机 Caddy 上后端收到的仍是带端口的 Host。没有证据的根因就是赌博。
    #
    # 现在把两个值原样回显（攻击者只发得出自己那份 origin，不构成泄露），
    # 下次一眼就能定位：是 Origin 为 null，还是端口不一致。
    origin = request.headers.get("origin")
    host_header = request.headers.get("host", "")
    if origin:
        o_netloc = urlsplit(origin).netloc
        # 同一主机、端口一方缺省时按浏览器习惯补默认端口再比。
        # 这一步不放松安全性：补的只是 HTTPS→443 / HTTP→80，不会把
        # 不同主机的请求放进来。
        def _norm(nl: str) -> str:
            if not nl:
                return ""
            if ":" in nl.rsplit("]", 1)[-1]:      # IPv6 字面量要绕开
                return nl.lower()
            scheme = urlsplit(origin).scheme or "https"
            return nl.lower() if nl.count(":") else f"{nl.lower()}:{443 if scheme == 'https' else 80}"

        if _norm(o_netloc) != _norm(host_header):
            return JSONResponse(
                {
                    "detail": "CSRF check failed",
                    "origin": origin[:200],
                    "host": host_header[:200],
                    "hint": "Origin 的站点和 Host 不一致。如果不是你自己发起的请求，"
                            "这就是被人跨站利用了 —— 请关掉那个页面再试。",
                },
                status_code=403,
            )
    path = request.url.path
    ip = client_ip(request)
    # 公网入口管控：healthz 不对公网暴露（磁盘水位信息泄露 + 探测面）。
    # 兜底：公网地址未配置时按 Host 判定——非私网 IP/localhost 的一律当公网
    #（漏配 public_base_url 时 healthz 也不会裸奔到公网域名上）
    if path == "/healthz" and (is_public_entry(request) or _healthz_blocked(request)):
        return JSONResponse({"detail": "Not Found"}, status_code=404)
    # 请求体大小上限（R2-P1）：Caddy 放行 25GB 且 starlette 会把 body 全量
    # 缓冲进内存后才交给端点校验——未认证端点（login/pair/prepare）灌巨包
    # 即内存 DoS。大体积白名单（R4-P0 收紧）：DAV 全部、分片收块
    # /api/upload/chunk/、直传 multipart（/api/upload 与 /api/upload/<文件名>）。
    # /api/upload/init、/state、/finish 是小 JSON 端点，必须留在检查内
    #（此前按 /api/upload 前缀整条豁免，init 被未认证灌 20GB body 在鉴权前
    # 全量缓冲——FastAPI 先读 body 后做依赖鉴权，单请求即 OOM）
    if request.method in ("POST", "PUT", "PATCH") and not path.startswith("/dav"):
        # 投递口（免登录直传）必须登记进来，否则一个几 MB 的文件就会被下面
        # 那条 1MB 的「小 JSON」闸打成 413 Payload too large（2026-11-27 实测：
        # 用户传一本 epub 直接失败）。
        # 形状判定必须精确：前缀匹配会放行 `/api/drop/x/upload/../../feedback`
        # 这类归一化后落到别处的请求——与下面 chunk 那段同一个洞。
        _drop_upload = (posixpath.normpath(path) == path and ".." not in path
                        and re.fullmatch(r"/api/drop/[^/]+/upload", path) is not None)
        big_body = (path == "/api/upload"
                    or path.startswith("/api/upload/chunk/")
                    or path == "/api/feedback"   # B6：反馈附件 multipart（端点内
                    or _drop_upload)
        # 有 FEEDBACK_MAX_ATTACHMENT_MB 单件校验 + 登录态 + 每日 20 条限速防刷；
        # 不豁免则 >1MB 真实截图被 413，原 12MB 上限从未真正生效——other·0069 深因）
        # 头像端点专用限额（review P1-1）：不能整条豁免——FastAPI 先收 body 后
        # 鉴权，未认证整条豁免 = 灌包洞在新端点复活。multipart 正常客户端都带
        # CL：≤10MB 放行（端点内还有 8MB 第二道闸），chunked 一律拒
        if path == "/api/auth/avatar":
            if request.headers.get("transfer-encoding"):
                return JSONResponse({"detail": "Transfer-Encoding not allowed"},
                                    status_code=413)
            cl = request.headers.get("content-length")
            if not cl or not cl.isdigit() or int(cl) > 10 * 1024 * 1024:
                return JSONResponse({"detail": "Payload too large"},
                                    status_code=413)
            big_body = True
        if not big_body and path.startswith("/api/upload/"):
            first = path[len("/api/upload/"):].split("/", 1)[0]
            big_body = first not in ("init", "state", "finish")
        if big_body and path != "/api/auth/avatar":
            # 大 body 白名单只豁免 1MB 通用闸，**不免除上限预检**（v3.67.4
            # 移植自分叉批 P1-①）：FastAPI 先收完 body 才做依赖鉴权，无上限
            # 的白名单让匿名请求把任意体积灌进 TEMP（实测匿名 POST
            # /api/feedback 挂起 = 服务器在等完整 body）。按各端点真实上限
            # + multipart/分片开销收口，chunked / 缺 CL 一律拒
            # 🔴 判定必须用**归一化后的精确形状**，不能用 startswith 前缀。
            #
            # 2026-11-18 review 抓到的洞：前缀匹配会放行
            # `/api/upload/chunk/../feedback`（或 %2e%2e 编码）—— 中间件看到
            # startswith("/api/upload/chunk/") 就放行 chunked，但路由层不做
            # dot-segment 归一化，请求落到 upload_file 兜底路由
            # （@router.post("/api/upload/{path:path}")）。而那条路由有
            # `file: UploadFile = File(...)`，FastAPI 会**先解析完 multipart
            # 再跑 require_user**，于是变成匿名、无体积上限、单请求可灌
            # Caddy 上限（25GB）的 TEMP 缓冲 —— 正好是这道闸当初要堵的洞。
            # 实测：POST /api/upload/chunk/../../healthz 返回 401（真 /healthz 是 200），
            # 证明 `..` 原样穿过了 Caddy。
            #
            # 修法：先 normpath 再 fullmatch 单段形状；归一化后与原串不一致的
            # （含 `..`、`//` 之类）一律不放行。
            #
            # 名字别叫 _norm：同一函数上方已有一个内部函数 _norm（Host 归一化），
            # 复用会让 mypy 把这里的 str 赋值报成「赋给 Callable」（2026-11-19 门禁）。
            _norm_path = posixpath.normpath(path)
            if (_norm_path == path and ".." not in path
                    and re.fullmatch(r"/api/upload/chunk/[^/]+", _norm_path)):
                cap = MAX_CHUNK_SIZE + 8 * 1024 * 1024
                # 🔴 分片端点**放行 chunked**（2026-11-18，实测驱动）
                #
                # 为什么必须放行：Cloudflare 会把请求体重新编码成
                # `Transfer-Encoding: chunked`。这道闸原来一律拒 chunked，
                # 结果走 CF 隧道时分片上传 100% 失败 —— 实测 1MB 就打回 413
                # （同一份客户端打本机 40MB/s、打 FRP 5.79MB/s，只有 CF 拒）。
                # 而 App 在公网只走 CF，等于大文件上传在门外彻底不可用。
                #
                # 为什么放行是安全的：这个端点在 uploads.py 里逐块读流时
                # 按 expected 硬卡 ——
                #     async for chunk in request.stream():
                #         size += len(chunk)
                #         if size > expected: overflow = True; break
                # 超发立即停止接收并拒收，**不依赖 Content-Length 也能拦住
                # 灌包**。而且逐块计数的强度**高于**原来的 CL 预检：
                # Content-Length 是客户端自报值，可以撒谎；累计字节数不会。
                # 其余端点保持「一律拒 chunked」：它们要么把 body 全量缓冲
                # （没有流式防线），要么体积上限依赖 CL 预判。
                allow_chunked = True
            elif path == "/api/feedback":
                # 3 件附件 × 25MB + multipart 开销（件数耦合 feedback
                # _MAX_ATTACHMENTS=3，改件数须同步这里）
                cap = FEEDBACK_MAX_ATTACHMENT_MB * 3 * 1024 * 1024 + 16 * 1024 * 1024
                allow_chunked = False
            else:
                cap = MAX_UPLOAD_SIZE + 64 * 1024 * 1024
                allow_chunked = False
            if request.headers.get("transfer-encoding") and not allow_chunked:
                return JSONResponse({"detail": "Transfer-Encoding not allowed"},
                                    status_code=413)
            # chunked 请求没有 CL 可查 —— 放行的那条（分片端点）靠端点内的
            # 逐块计数兜底；其余端点走到这里时 chunked 已经被上面拦掉了
            if not request.headers.get("transfer-encoding"):
                cl = request.headers.get("content-length")
                if not cl or not cl.isdigit() or int(cl) > cap:
                    return JSONResponse({"detail": "Payload too large"},
                                        status_code=413)
        if not big_body:
            # chunked 请求无 Content-Length（R3-P1）：正常 JSON API 客户端从不
            # 使用，直接拒绝，堵住"缺 CL 头绕过 1MB 检查"的口子
            if request.headers.get("transfer-encoding"):
                return JSONResponse({"detail": "Transfer-Encoding not allowed"},
                                    status_code=413)
            cl = request.headers.get("content-length")
            if not cl or not cl.isdigit():
                # 缺 Content-Length 一律 411（R3-P1）：无法预判体积就必须收完
                # body 才能校验，等于没有上限
                return JSONResponse({"detail": "Content-Length required"},
                                    status_code=411)
            if int(cl) > 1024 * 1024:
                return JSONResponse({"detail": "Payload too large"}, status_code=413)
    if path == "/api/login":
        # 登录限速按入口分桶：公网攻击者的流量挤占不了家人的配额（公网 IP 恒为 127.0.0.1）。
        # 公网侧全体共享一个 IP 桶，阈值放大防单人刷满卡死全家（R1-P2-3）
        limit = LOGIN_RATE_LIMIT_PUB if is_public_entry(request) else LOGIN_RATE_LIMIT
        bucket = "login@pub" if is_public_entry(request) else "login"
    elif path.startswith("/api/drop/"):
        # 投递口桶（免登录）：按 token 分账，公网下 IP 恒为 127.0.0.1 分不开人。
        # token 段缺失（如 /api/drop/）落到 "root" 桶，一并受限。
        _seg = path.split("/")
        _tok = _seg[3] if len(_seg) > 3 and _seg[3] else "root"
        limit, bucket = DROP_RATE_LIMIT, f"drop:{_tok}"
    elif path.startswith("/api/upload/chunk/"):
        limit, bucket = 0, None  # 分块上传按块数计频，不受常规限速（仍有会话认证保护）
    elif path == "/api/upload" or path.startswith("/api/upload/"):
        # 上传控制面独立桶（bug·882a）：init/state/finish 与直传 multipart
        # 此前计入 api:lan 交互桶，备份一批照片即可打满 120/min，把同一 IP 的
        # 照片墙/文件页/通知/SSE 全挤成 429（用户报「备份时并发加载失败」）。
        # 这些端点全程需登录 + 受配额与会话上限约束，与浏览桶隔离互不挤占。
        limit, bucket = UPLOAD_RATE_LIMIT, ("upload:pub" if is_public_entry(request) else "upload:lan")
    elif path.startswith("/api/share/") or path == "/api/share":
        limit, bucket = SHARE_RATE_LIMIT, "share"
    elif path.startswith("/dav"):
        # dav 桶（v3.67.2 移植自分叉批 P1）：原落"未列举即不限速"分支——
        # Basic 校验的 scrypt ~377ms/次，匿名洪泛可长期占满线程池。桶在
        # 认证**之前**计频，429 先于 KDF 发生
        pub = is_public_entry(request)
        limit = DAV_RATE_LIMIT_PUB if pub else DAV_RATE_LIMIT
        bucket = "dav:pub" if pub else "dav"
    elif (path.startswith("/thumb/") or path.startswith("/preview/")
          or path.startswith("/files/")):
        # media 桶（v3.67.2 同上）：批量冷缩略图/预览渲染可占满线程池与 CPU
        pub = is_public_entry(request)
        limit = MEDIA_RATE_LIMIT_PUB if pub else MEDIA_RATE_LIMIT
        bucket = "media:pub" if pub else "media:lan"
    elif path.startswith("/api/") or path == "/authcheck":
        # authcheck 是 Caddy forward_auth 子请求，跟随 /files 静态请求高频出现，
        # 单独桶；但外部客户端也能直打该未认证 DB 往返端点，必须节流（R1-P2-2）
        if path == "/authcheck":
            limit, bucket = AUTHCHECK_RATE_LIMIT, "authcheck"
        else:
            # 弱网加固（v0.10.1）：Caddy 反代使内外网 client_ip 都是 127.0.0.1，
            # 全家共享一个桶会让公网设备互相挤掉——按入口分账，
            # 家里三个人同时翻照片墙不再互相 429
            pub = is_public_entry(request)
            limit = API_RATE_LIMIT_PUB if pub else API_RATE_LIMIT
            bucket = "api:pub" if pub else "api:lan"
    else:
        limit, bucket = 0, None
    if limit and bucket and not allow_rate(f"{ip}:{bucket}", limit):
        # 桶级累计（v3.68 观测收口）：429 不进访问日志/审计——计数进 metrics
        # 才能事后回答"阈值有没有误伤家人"
        _metrics.record_rate_reject(bucket)
        return JSONResponse({"detail": "Too many requests"}, status_code=429,
                            headers={"Retry-After": "30"})
    _t0 = time.monotonic()   # B5：只记真正到达路由的请求（早退的安全拒绝不计）
    resp = await call_next(request)
    _metrics.record(resp.status_code, (time.monotonic() - _t0) * 1000)
    return resp
