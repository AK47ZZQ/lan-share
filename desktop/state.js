// 状态构建 — 复刻 C# BuildLocalPayload（WebPanel.cs:363）
//
// 取数分工（与旧壳一致，2026-11-02 定的「状态刷新不碰 CLI」）：
//   服务状态   → sc query 查 SCM（旧壳 ServiceController）
//   局域网开关 → 8765 是否 0.0.0.0 监听（旧壳 LanListeningOnAll）
//   局域网地址 → dgram 选路拿出口 IP（旧壳 UDP connect 223.5.5.5:53）
//   二维码     → GET /local/qr（30s 退避 + 按地址校验缓存）
//   公网地址   → GET /local/public-url（只在 force 时刷，其余读缓存）
//   健康快照   → GET /local/health（disk/cert/backup 都在里面）
//   磁盘/证书  → /local/health 已给，不重复算
const { execFile } = require('child_process');
const dgram = require('dgram');
const net = require('net');

const API_BASE = 'http://127.0.0.1'; // ApiPort 来自注册表
const PUSH_INTERVAL_MS = 4000;       // 旧壳 Timer.Interval = 4000（WebPanel.cs OnLoad）；buildState 按它节流
const QR_BACKOFF_MS = 30000;         // 二维码 30 秒退避

// ── 注册表配置（HKLM\SOFTWARE\LANShare，与 InstallConfig.Load 同源） ──
// 必须始终返回 Promise：缓存命中时若直接 return _cfg，调用方第二次
// .then(...) 会报 "loadConfig(...).then is not a function"（实测炸在 updateProbe）。
let _cfg = null;
function loadConfig() {
  if (_cfg) return Promise.resolve(_cfg);
  return new Promise((resolve) => {
    execFile('reg', ['query', 'HKLM\\SOFTWARE\\LANShare'], { timeout: 3000 }, (err, stdout) => {
      const get = (k) => {
        const m = stdout.match(new RegExp('^\\s*' + k + '\\s+REG_\\w+\\s+(.+)$', 'm'));
        return m ? m[1].trim() : null;
      };
      _cfg = {
        webPort: parseInt(get('WebPort') || '8765', 10),
        apiPort: parseInt(get('ApiPort') || '8766', 10),
        pgPort: parseInt(get('PgPort') || '5433', 10),
        prefix: get('ServicePrefix') || 'lanshare',
        dataFolder: get('DataFolder') || '',
        installFolder: get('InstallFolder') || '',
        version: get('Version') || '',
      };
      // LogFolder 与 C# 同规则：InstallFolder\logs（LanShareCore.cs:578）
      _cfg.logFolder = _cfg.installFolder ? `${_cfg.installFolder}\\logs` : '';
      resolve(_cfg);
    });
  });
}

// ── 服务状态（旧壳 BuildServiceRows:1268） ──
function queryService(name) {
  return new Promise((resolve) => {
    execFile('sc', ['query', name], { timeout: 3000, windowsHide: true }, (err, stdout) => {
      const out = String(stdout || '');
      // 注意：服务不存在时 sc 退出码仍是 0，只能认输出里的 1060
      if (out.includes('1060')) return resolve({ exists: false, status: '未安装' });
      if (!err && /STATE\s*:\s*4\s+RUNNING/.test(out)) return resolve({ exists: true, status: 'Running' });
      if (!err && /STATE\s*:\s*1\s+STOPPED/.test(out)) return resolve({ exists: true, status: 'Stopped' });
      if (!err && /STATE\s*:\s*\d+\s+(\w+)/.test(out)) {
        return resolve({ exists: true, status: out.match(/STATE\s*:\s*\d+\s+(\w+)/)[1] });
      }
      resolve({ exists: true, status: err ? '未知' : '未知' });
    });
  });
}

async function buildServiceRows(cfg) {
  const defs = [
    { label: 'API', name: `${cfg.prefix}-api`, port: cfg.apiPort },
    { label: 'Caddy', name: `${cfg.prefix}-caddy`, port: cfg.webPort },
    { label: '数据库', name: `${cfg.prefix}-postgresql`, port: cfg.pgPort },
  ];
  const rows = await Promise.all(defs.map(async (d) => {
    const s = await queryService(d.name);
    return {
      label: d.label,
      exists: s.exists,
      status: s.status,
      detail: s.exists ? `127.0.0.1:${d.port}  ·  ${s.status}` : '服务未安装',
    };
  }));
  return rows;
}

// ── 局域网出口 IP（旧壳 LocalLanIp:478 —— UDP connect 不发包，按路由表选出口） ──
function localLanIp() {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    try {
      // 签名是 connect(port, address) —— 不是把 IPv4 拆成 4 个数字
      sock.connect(53, '223.5.5.5'); // 223.5.5.5:53，UDP connect 不发包，按路由表选出口
      sock.once('connect', () => {
        try {
          const addr = sock.address().address;
          sock.close();
          resolve(addr && addr !== '0.0.0.0' ? addr : null);
        } catch (e) { resolve(null); }
      });
      sock.once('error', () => { try { sock.close(); } catch (e) {} resolve(null); });
    } catch (e) { resolve(null); }
  });
}

// ── 局域网可达性（复刻 WebPanel.cs:1065 LanReachableProbe 第三版判据） ──
//
// 🔴 别退回「netstat 看 0.0.0.0」那版：C# 注释（1050-1062）记了两次翻车——
// 3.90 起 Caddy 逐 IP 绑定，监听地址里根本没有通吃地址，永远判 false；
// 另一台机器 netstat 只给 CLOSED 行，枚举压根拿不到 LISTENING。
// 第三版最终判据是「服务活着 + 从局域网 IP 真连一次」，不依赖端口枚举。
function tcpConnects(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (v) => { if (done) return; done = true; try { sock.destroy(); } catch (e) {} resolve(v); };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
    sock.connect(port, host);
  });
}

// 快路径：有没有非回环地址在听这个端口（不可靠，只为省一次真连）
function anyNonLoopbackListener(port) {
  return new Promise((resolve) => {
    execFile('netstat', ['-ano'], { timeout: 4000, windowsHide: true }, (err, stdout) => {
      if (err) return resolve(false);
      const lines = String(stdout).split('\n').filter((l) => l.includes('LISTENING') && l.includes(`:${port}`));
      const hit = lines.some((l) => {
        const local = l.trim().split(/\s+/)[1] || '';
        // 回环不算：127.0.0.1 / ::1 / IPv4-mapped ::ffff:127.x
        if (/^127\./.test(local)) return false;
        // netstat 的 IPv6 行形如 [::1]:8765 —— 只精确比 '::1' / '[::1]:'
        // 会把回环听漏成「有非回环在听」，局域网明明关着却显示开着。
        if (local === '::1' || local.startsWith('[::1]:')) return false;
        if (/^::ffff:127\./i.test(local)) return false;
        return /^0\.0\.0\.0:|^:::|^\[::\]:|^\d+\.\d+\.\d+\.\d+:/.test(local);
      });
      resolve(hit);
    });
  });
}

async function lanReachable(cfg) {
  // ① 服务本身活着吗？连不上 = 服务没跑 → null（上层显示「正在启动/未运行」）
  if (!(await tcpConnects('127.0.0.1', cfg.webPort, 1200))) return null;
  // ② 有非回环监听 → 直接就是开着（快路径，常见情况）
  if (await anyNonLoopbackListener(cfg.webPort)) return true;
  // ③ 枚举不到 ≠ 没开：连一次真实局域网地址，这才是最终判据
  const ip = await localLanIp();
  if (ip && (await tcpConnects(ip, cfg.webPort, 2500))) return true;
  // ④ 连不上 → 确实是关的（服务活着但只对本机开放）
  return false;
}

// ── 本地 HTTP（纯 http，API 只监听环回，无证书问题） ──
function fetchLocal(cfg, path, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const url = `${API_BASE}:${cfg.apiPort}${path}`;
    const mod = require('http');
    const req = mod.get(url, { timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve(res.statusCode === 200 ? JSON.parse(body) : null); }
        catch (e) { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

// ── 会话缓存（对应 C# 的 _wanCached / _lastQrSrc / _lastPayload） ──
const cache = {
  wanUrl: '', wanMode: '', wanSaved: null, wanFrp: null,
  qrSrc: null, qrUrl: null, qrAt: 0,
  lastPayload: null,
  busy: false,          // 对应 _busy：动作进行中不叠刷新
  inFlight: false,      // 对应 _stateInFlight
  lastPush: 0,
};

async function refreshWanCache(cfg) {
  const d = await fetchLocal(cfg, '/local/public-url');
  if (d) {
    cache.wanUrl = d.url || '';
    if (d.mode !== undefined) cache.wanMode = d.mode;
    if (d.saved !== undefined) cache.wanSaved = d.saved;
    if (d.frp !== undefined) cache.wanFrp = d.frp;
  }
  // 读不到保留旧值 —— 服务短暂不可用不该把已配好的地址显示成「未配置」
}

// 二维码接口返回的是**裸 PNG 字节**，不是 JSON（实测首字节 0x89 50 4E 47）——
// 走 fetchLocal 的 JSON.parse 必失败，所以单独开一条二进制通道，
// 转成 data URI（与旧壳 FetchQrFor 一致，页面 qr.src 直接吃）。
function fetchQrDataUrl(cfg, targetUrl) {
  return new Promise((resolve) => {
    const url = `${API_BASE}:${cfg.apiPort}/local/qr?format=png&text=${encodeURIComponent(targetUrl)}`;
    const req = require('http').get(url, { timeout: 4000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        // PNG 魔数校验，防止错误页也被当成图片塞进 src
        const isPng = buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
        resolve(res.statusCode === 200 && isPng ? `data:image/png;base64,${buf.toString('base64')}` : null);
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

async function buildState(force) {
  const cfg = await loadConfig();
  const now = Date.now();
  if (cache.busy || cache.inFlight) return null;            // 动作中不叠刷新
  if (!force && now - cache.lastPush < PUSH_INTERVAL_MS) return null;
  cache.inFlight = true;

  try {
    if (force) await refreshWanCache(cfg);

    const [services, ip, reachable, health, backup] = await Promise.all([
      buildServiceRows(cfg),
      localLanIp(),
      lanReachable(cfg),
      fetchLocal(cfg, '/local/health'),
      fetchLocal(cfg, '/local/backup'),
    ]);

    const p = {
      apiPort: cfg.apiPort,
      webPort: cfg.webPort,
      dataPath: cfg.dataFolder,
      services,
      healthy: false,
      lanOn: false,
      lanUrl: '',
      lanHint: '正在读取局域网状态…',
      wanUrl: cache.wanUrl,
      wanMode: cache.wanMode,
      wanSaved: cache.wanSaved,
      wanFrp: cache.wanFrp,
      qr: null,
      certTrusted: true,
      backup: null,
      certDaysLeft: null,
      disk: null,
      health,
    };

    if (ip) p.__localIp = ip;

    // health → 页面字段（页面读 s.disk.usedPct / s.certDaysLeft / s.certTrusted，
    // 缺了磁盘卡片直接 display:none、备份显示「还没备份过」）
    if (health) {
      if (typeof health.disk_used_pct === 'number' && typeof health.disk_free_gb === 'number') {
        const pct = health.disk_used_pct;
        const free = health.disk_free_gb;
        p.disk = {
          usedPct: pct,
          freeGb: free,
          // health 没给 total，按 free/(1-pct) 反推（页面要显示「共 N GB」）
          // health 直接给了 disk_total_gb 就用它（实测 238.4）；
          // 老版本后端没这个字段时才按 free/(1-pct/100) 反推 —— 反推有舍入误差
          // （58.9/0.2466 算出来 238.8），pct 逼近 100 时还会放大成天文数字。
          totalGb: typeof health.disk_total_gb === 'number'
            ? health.disk_total_gb
            : (pct > 0 && pct < 99 ? Math.round(free / (1 - pct / 100)) : null),
        };
      }
      if (typeof health.cert_days_left === 'number') {
        p.certDaysLeft = health.cert_days_left;
        p.certTrusted = health.cert_days_left > 0;
      }
    }
    // /local/backup 的结构（dir/last/keep/is_default/same_volume_as_data）与页面一致，直接用
    if (backup) p.backup = backup;

    if (reachable === true) {
      p.lanOn = true;
      p.healthy = true;
      p.lanHint = ip ? '同一个 WiFi 下的手机、平板都能访问' : '已开启，但没检测到有网关的网卡';
      if (ip) {
        p.lanUrl = `https://${ip}:${cfg.webPort}/`;
        // 二维码按地址校验 + 30 秒退避（API 没起来时别每帧同步 HTTP）
        if (cache.qrUrl !== p.lanUrl) { cache.qrAt = 0; }
        if (now - cache.qrAt >= QR_BACKOFF_MS) {
          cache.qrSrc = await fetchQrDataUrl(cfg, p.lanUrl);
          cache.qrUrl = p.lanUrl;
          cache.qrAt = now;
        }
        if (cache.qrSrc) p.qr = cache.qrSrc;
      }
    } else if (reachable === false) {
      p.lanHint = '现在只有这台电脑能访问。开启后同一个 WiFi 下的手机也能用';
    } else {
      p.lanHint = '服务正在启动或暂时不可用（刚装完等几秒）；一直这样点「重启服务」';
    }

    // 上一次结果只补「本地判断不出来」的字段（旧壳 _lastPayload 回填规则）。
    // certTrusted 不回填：health.cert_days_left 能直接判断，回填会把新算的值
    // 盖回上一帧的旧值。
    // wanUrl 同样不能回填：它每帧都从 /local/public-url 现取（见上面
    // p.wanUrl = cache.wanUrl），再拿上一帧覆盖就等于「一键接入 / 保存 / 清除
    // 成功后界面纹丝不动」——实测 2026-12-11 抓到的就是这个。
    const last = cache.lastPayload;
    if (last) {
      for (const k of ['lanBlocked', 'noNetwork']) {
        if (k in last) p[k] = last[k];
      }
      if (reachable === null) {
        for (const k of ['healthy', 'lanOn', 'lanUrl', 'lanHint', 'qr']) {
          if (k in last) p[k] = last[k];
        }
      }
    }

    cache.lastPayload = p;
    cache.lastPush = now;
    return p;
  } finally {
    cache.inFlight = false;
  }
}

// ── 循环推送 ──
function startStateLoop(win, onState) {
  const tick = async (force) => {
    if (win.isDestroyed()) return;
    try {
      const payload = await buildState(force);
      if (payload && !win.isDestroyed()) {
        win.webContents.send('panel:push', { type: 'state', payload });
        if (onState) onState(payload);
        const svc = (payload.services || []).map((s) => `${s.label}:${s.status}`).join(' ');
        console.log(`[state] pushed healthy=${payload.healthy} lanOn=${payload.lanOn} lanUrl=${payload.lanUrl || '-'} | ${svc}`);
      } else if (!payload) {
        // 被 busy/inFlight/节流挡下 —— 只在 force 时才值得吭一声
        if (force) console.log('[state] tick skipped (busy/inFlight/throttle)');
      }
    } catch (e) {
      console.error('state push failed:', e.message);
    }
  };

  tick(true);                                     // 首帧强制
  // 间隔取节流的一半：既保证节流窗口一开就有人推（不会因为几毫秒抖动被挡成
  // 8 秒一次），也不像 1 秒那样每 4 秒白跑 3 次。
  setInterval(() => tick(false), PUSH_INTERVAL_MS / 2);
  return { refresh: () => tick(true) };
}

module.exports = { loadConfig, buildState, startStateLoop, cache, localLanIp, fetchLocal, lanReachable };
