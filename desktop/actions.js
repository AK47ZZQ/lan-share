'use strict';
/**
 * desktop/actions.js — 面板动作实现（复刻 WebPanel.cs:1514-1625 的 25 个 case）
 *
 * ⚠️ 方向字段名不同（踩过一次）：
 *   页面 → 壳   { action: 'copy', which: 'lan' }   （WebPanel.cs:1511 读 msg["action"]）
 *   壳 → 页面   { type: 'state', payload }         （页面 640 行按 m.type 分发）
 *
 * A 批（本文件）：服务控制 / 局域网 / 备份 / 简单 UI
 * B 批（待接）：更新链路 checkUpdate/downloadUpdate/applyUpdate/saveUpdateSource、
 *              公网隧道 setWanUrl/cfProbe/tunnelStart/tunnelStop/wanAttach/wanTest/wanClear、
 *              exportDiag / trustCert / pushUpdateSource
 */

const { shell, clipboard, dialog } = require('electron');
const { execFile, execFileSync, spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const net = require('net');
const state = require('./state');

const WAN_HELP = [
  '公网访问 = 内网穿透：把一个公网地址映射到这台电脑的 8765 端口。',
  '',
  '【以樱花 FRP 为例】',
  '1. 注册 sakurafrp.com，下载客户端并登录',
  '2. 建隧道：',
  '     · 类型：TCP',
  '     · 本地地址：127.0.0.1',
  '     · 本地端口：8765（就是本机 Web 端口）',
  '     · 远程端口：随便挑一个没被占的，比如 35123',
  '3. 启动隧道，记下节点域名，拼起来形如：',
  '     cn-bj.frp.one:35123',
  '',
  '【回到这个面板】',
  '4. 把上面那串粘进「隧道域名」，点「一键接入」',
  '     —— 程序会写配置、重签证书、自检，成功后自动填好公网地址',
  '5. 用手机流量（别连家里 WiFi）打开那个地址验证',
  '',
  '⚠ 为什么不能只填地址：',
  '   本机证书只对 localhost / 局域网 IP 签发。陌生域名直接填进去，',
  '   客户端在 TLS 握手阶段就被拒，连错误页都看不到。',
  '   所以必须先用「一键接入」让本机认这个域名。',
  '',
  '⚠ 自签证书：公网地址会提示不受信任，家庭自建属正常。',
  '   手机 App 第一次连接会弹「信任此服务器」，核对后点信任即可。',
  '',
  '⚠ 换了节点/换了隧道 → 域名变了，要重新接入一次。',
].join('\r\n');

const STOP_ALL_TEXT = [
  '确定要关闭网盘服务吗？',
  '',
  '• 三个服务会停止，局域网和公网都访问不了',
  '• 数据不会丢，服务只是停了',
  '• 重新打开托盘或点「重启服务」就能恢复',
].join('\r\n');

// ── HTTP（API 口 127.0.0.1:ApiPort 是纯 HTTP） ──

function apiRequest(cfg, method, p, body, timeoutMs) {
  return new Promise((resolve) => {
    const payload = body == null ? null
      : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    let req;
    try {
      req = http.request({
        host: '127.0.0.1',
        port: cfg.apiPort,
        path: p,
        method,
        timeout: timeoutMs,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': payload.length }
          : {},
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          try { resolve({ status: res.statusCode, json: JSON.parse(raw) }); }
          catch (e) { resolve({ status: res.statusCode, json: null, raw }); }
        });
      });
    } catch (e) { return resolve({ status: 0, json: null }); }
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, json: null }); });
    req.on('error', () => resolve({ status: 0, json: null }));
    if (payload) req.write(payload);
    req.end();
  });
}

const apiGet = (cfg, p, t) => apiRequest(cfg, 'GET', p, null, t || 5000);
const apiPost = (cfg, p, body, t) => apiRequest(cfg, 'POST', p, body, t || 15000);

// ── TCP 探测 ──

function tcpConnects(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (v) => { if (done) return; done = true; try { sock.destroy(); } catch (e) {} resolve(v); };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
    try { sock.connect(port, host); } catch (e) { finish(false); }
  });
}

// 轮询用的轻量判据：只连一次局域网地址（不跑本地端口枚举）。
// C# 那边同一个坑：LanReachableNow 最坏 3.7 秒，20 次轮询 74 秒把面板冻死；
// 这里只做单次 TCP，1.2 秒封顶。
async function lanUp(cfg) {
  const ip = await state.localLanIp();
  if (!ip) return false;
  return tcpConnects(ip, cfg.webPort, 1200);
}

// ── Python 运行时（LanShareCore.cs:541-562 的候选顺序） ──

function pythonPath(cfg) {
  const cands = [
    path.join(cfg.installFolder, 'runtime', 'python.exe'),
    path.join(cfg.installFolder, '.venv', 'Scripts', 'python.exe'),
    path.join(cfg.installFolder, 'venv', 'Scripts', 'python.exe'),
  ];
  for (const c of cands) {
    try { if (fs.statSync(c).isFile()) return c; } catch (e) { /* 下一个 */ }
  }
  return 'python';
}

// 跑 CLI：python -m lanshare_cli <args> --json --service-prefix <prefix>
// 环境变量同旧壳：子进程必须 UTF-8，否则 stderr 中文是 GBK 乱码。
function cliRun(cfg, args, timeoutMs) {
  return new Promise((resolve) => {
    const py = pythonPath(cfg);
    // 调用方可能已经带了 --json（ReadCli 风格的历史写法），别重复追加：
    // argparse 对重复的 store_true 是宽容的，但重复的字符串选项会真的吃掉下一个参数。
    const tail = [];
    if (!args.includes('--json')) tail.push('--json');
    if (!args.includes('--service-prefix')) tail.push('--service-prefix', cfg.prefix);
    const full = args.concat(tail);
    execFile(py, full, {
      cwd: cfg.installFolder,
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }),
    }, (err, stdout, stderr) => {
      const out = String(stdout || '').trim();
      const errOut = String(stderr || '').trim();
      let json = null;
      if (out) { try { json = JSON.parse(out); } catch (e) { /* 非 JSON */ } }
      resolve({
        ok: !err && !!out,
        json,
        raw: out,
        error: err ? (err.killed ? `命令超时（${Math.round(timeoutMs / 1000)} 秒）` : (errOut || err.message)) : null,
      });
    });
  });
}

// ── 服务控制（sc.exe；旧壳托盘本身提权运行，这里直连 SCM） ──

const SERVICE_LABELS = ['API', 'Caddy', '数据库'];

function serviceName(cfg, index) {
  return [cfg.prefix + '-api', cfg.prefix + '-caddy', cfg.prefix + '-postgresql'][index] || null;
}

function scRun(args, timeoutMs) {
  return new Promise((resolve) => {
    execFile('sc.exe', args, { timeout: timeoutMs || 60000, windowsHide: true }, (err, stdout, stderr) => {
      const out = (String(stdout || '') + String(stderr || '')).trim();
      const denied = /拒绝访问|Access is denied|1072/i.test(out);
      resolve({ ok: !err && !denied, out, denied });
    });
  });
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// 下载到文件（跟旧壳 WebClient.DownloadFile 等价）。
// 重定向要跟：GitHub Release 会跳到 objects.githubusercontent.com。
// TLS 关校验是为了兼容自签更新源 —— 旧壳走系统信任库，Node 不读系统库，
// 不关就永远连不上内网自签源。安全性由后面的 sha256 硬校验兜底。
function downloadTo(url, dest, hop) {
  hop = hop || 0;
  // 重定向上限：不加这道闸，一个永远 302 到自己（或 A→B→A）的地址会把
  // 递归打到底、堆栈和内存一起爆掉，而这条链路是提权进程在跑。
  if (hop > 5) return Promise.reject(new Error('重定向次数过多（超过 5 次），已停止下载'));
  return new Promise((resolve, reject) => {
    const mod = String(url).startsWith('https:') ? https : http;
    const f = fs.createWriteStream(dest);
    let settled = false;
    const fail = (e) => {
      if (settled) return;
      settled = true;
      try { f.destroy(); } catch (x) { /* 忽略 */ }
      try { fs.unlinkSync(dest); } catch (x) { /* 忽略 */ }
      reject(e);
    };
    const req = mod.get(url, { timeout: 60000, rejectUnauthorized: false }, (res) => {
      const code = res.statusCode || 0;
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume();
        settled = true;
        try { f.close(); } catch (x) { /* 忽略 */ }
        try { fs.unlinkSync(dest); } catch (x) { /* 忽略 */ }
        return downloadTo(new URL(res.headers.location, url).toString(), dest, hop + 1)
          .then(resolve, reject);
      }
      if (code !== 200) {
        res.resume();
        return fail(new Error('HTTP ' + code));
      }
      res.pipe(f);
      f.on('finish', () => {
        if (settled) return;
        settled = true;
        f.close(() => resolve());
      });
      f.on('error', fail);
      res.on('error', fail);
    });
    req.on('timeout', () => { req.destroy(); fail(new Error('下载超时（60 秒）')); });
    req.on('error', fail);
  });
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// ── 动作集合 ──

function createActions(deps) {
  // deps = { push(msg), refreshState(force), forceProbe(), getWindow() }
  const push = deps.push;
  const toast = (text) => push({ type: 'toast', text });
  const busyMsg = (on, text) => push({ type: 'busy', on, text: text || '' });

  // 对话框宿主：Electron 的 show*Dialog([browserWindow,] options) 是重载写法，
  // 传 undefined 当第一个参数会被当成 options 解析而抛错，所以必须显式分支。
  // ⚠️ 一律走异步版本（返回 Promise）。showMessageBoxSync 会阻塞主进程 ——
  // 主进程一卡，状态推送、所有 IPC、连 DevTools 端点都停摆，整个面板变砖，
  // 只能杀进程。旧壳的 MessageBox.Show 只卡 UI 线程，托盘与 WebView2 照跑，
  // 用 sync 版等于把这个能力弄丢。
  function owner() {
    const w = deps.getWindow && deps.getWindow();
    try { return (w && !w.isDestroyed()) ? w : null; } catch (e) { return null; }
  }
  function messageBox(opts) {
    const w = owner();
    return w ? dialog.showMessageBox(w, opts) : dialog.showMessageBox(opts);
  }
  function openDialog(opts) {
    const w = owner();
    return w ? dialog.showOpenDialog(w, opts) : dialog.showOpenDialog(opts);
  }

  // RunBusy 骨架（WebPanel.cs:2398）：
  //  - 120 秒自愈：上一个操作卡死超两分钟就强制放行，否则所有按钮永久静默失效
  //  - 代数检查：被放弃的旧任务跑完只留日志，不碰界面
  //  - 先放 busy 再刷状态：PushStateAsync 开头就是 if (_busy) return
  let busy = false;
  let busySince = 0;
  let busySeq = 0;

  function runBusy(hint, work) {
    const now = Date.now();
    if (busy && now - busySince > 120000) {
      console.warn('[actions] 上一个操作超过 120 秒未结束，强制放弃并放行新的操作');
      busy = false;
    }
    if (busy) { toast('上一个操作还在进行中，请等它结束'); return; }
    busy = true; busySince = now;
    // 与 C# 的 _busy 同一个开关：state.buildState 开头 `if (cache.busy) return null`，
    // 动作期间不推状态，免得面板在遮罩后面还在刷旧值。
    state.cache.busy = true;
    const mySeq = ++busySeq;
    busyMsg(true, hint);

    // 返回这条链：托盘菜单「重启服务」要等到真正结束才知道该怎么提示。
    return Promise.resolve()
      .then(work)
      .catch((e) => '出错：' + (e && e.message ? e.message : String(e)))
      .then((msg) => {
        if (mySeq !== busySeq) { console.log('[actions] 旧任务结束（已被放弃），结果丢弃'); return; }
        busy = false; state.cache.busy = false; busyMsg(false, null);
        toast(msg || '操作已结束（没有返回信息）');
        if (deps.refreshState) deps.refreshState(true);
        if (deps.forceProbe) deps.forceProbe();
      })
      .catch((e) => console.warn('[actions] RunBusy 收尾失败：' + e.message))
      .finally(() => {
        if (mySeq === busySeq) { busy = false; state.cache.busy = false; busyMsg(false, null); }
      });
  }

  // ── copy（WebPanel.cs:2246）──
  async function copyAddress(cfg, which) {
    let text = '';
    if (which === 'wan') {
      const r = await apiGet(cfg, '/local/public-url', 4000);
      if (r.json && r.json.url) text = String(r.json.url);
    } else if (which === 'backup') {
      const r = await apiGet(cfg, '/local/backup', 4000);
      if (r.json && r.json.dir) text = String(r.json.dir);
    } else {
      // lan：用本机网卡算，不调 CLI（点一下就该有反应，等 Python 冷启动不合理）
      const ip = await state.localLanIp();
      if (ip) text = `https://${ip}:${cfg.webPort}/`;
    }
    if (!text) { toast('没有可复制的地址'); return; }
    clipboard.writeText(text);
    toast('地址已复制');
  }

  // ── restartService(index)（WebPanel.cs:2279）──
  function restartOne(cfg, index) {
    const name = serviceName(cfg, index);
    const label = SERVICE_LABELS[index];
    if (!name) return Promise.resolve();
    return runBusy('正在重启 ' + label + '…', async () => {
      const r = await scRun(['stop', name], 40000);
      if (r.denied) return `${label}：需要管理员权限，请以管理员身份运行托盘`;
      // 等 SCM 真正停下来（最多 20 秒），直接 start 会撞 "服务正在停止"
      for (let i = 0; i < 20; i++) {
        const q = await scRun(['query', name], 8000);
        if (/STOPPED/i.test(q.out)) break;
        await sleep(1000);
      }
      const s = await scRun(['start', name], 40000);
      if (s.denied) return `${label}：需要管理员权限，请以管理员身份运行托盘`;
      return /FAILED|错误/i.test(s.out) ? `${label}：${s.out.split(/\r?\n/).filter(Boolean).slice(-1)[0]}` : `${label} 已重启`;
    });
  }

  // ── restartAll（WebPanel.cs:1538 → ServiceControl.Restart）──
  // 顺序不能反：数据库 → API → Web。反了会出现「端口在听、后端没起」的 502。
  function restartAll(cfg) {
    return runBusy('正在重启服务…', async () => {
      const steps = [
        { name: cfg.prefix + '-postgresql', label: '数据库', port: cfg.pgPort },
        { name: cfg.prefix + '-api', label: 'API', port: cfg.apiPort },
        { name: cfg.prefix + '-caddy', label: 'Caddy', port: cfg.webPort },
      ];
      for (const st of steps) {
        const r = await scRun(['stop', st.name], 60000);
        if (r.denied) return '重启失败：\n\n需要管理员权限，请以管理员身份运行托盘/面板';
        for (let i = 0; i < 30; i++) {
          const q = await scRun(['query', st.name], 8000);
          if (/STOPPED/i.test(q.out)) break;
          await sleep(1000);
        }
        const s = await scRun(['start', st.name], 60000);
        if (s.denied) return '重启失败：\n\n需要管理员权限';
        // 服务 RUNNING 不等于端口在听：PG replay WAL、API 连库、Caddy 加载证书都要几秒
        let listening = false;
        for (let i = 0; i < 60; i++) {
          if (await tcpConnects('127.0.0.1', st.port, 800)) { listening = true; break; }
          await sleep(1000);
        }
        if (!listening) {
          return `重启失败：\n\n${st.label} 服务显示在运行，但 ${st.port} 端口 60 秒内没有开始监听。\n\n看日志：${path.join(cfg.logFolder, st.label === '数据库' ? 'postgres.log' : (st.label === 'API' ? 'api-stderr.log' : 'caddy-stderr.log'))}`;
        }
      }
      return '服务已重启';
    });
  }

  // ── stopAll（WebPanel.cs:2293）──
  async function stopAll(cfg) {
    const res = await messageBox({
      type: 'warning',
      title: '关闭服务',
      message: STOP_ALL_TEXT,
      buttons: ['关闭服务', '取消'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    if (!res || res.response !== 0) return;

    runBusy('正在关闭服务…', async () => {
      const errors = [];
      // 逆序停：先断入口（caddy），再 api，最后库
      for (const name of [cfg.prefix + '-caddy', cfg.prefix + '-api', cfg.prefix + '-postgresql']) {
        const r2 = await scRun(['stop', name], 60000);
        if (r2.denied) { errors.push(`${name}：需要管理员权限`); continue; }
        if (/FAILED|错误/i.test(r2.out) && !/STOP_PENDING|STOPPED/i.test(r2.out)) {
          errors.push(`${name}：${r2.out.split(/\r?\n/).filter(Boolean).slice(-1)[0]}`);
        }
      }
      return errors.length ? '部分服务停不掉：\n\n' + errors.join('\n') : '服务已关闭';
    });
  }

  // ── toggleLan（WebPanel.cs:2311）──
  // 走 CLI：改的是 Caddy 站点绑定，前端复刻这套配置改写不值得。
  function toggleLan(cfg, on) {
    runBusy(on ? '正在开启局域网访问…' : '正在关闭局域网访问…', async () => {
      const sub = on ? 'enable' : 'disable';   // 子命令只认 enable/disable
      console.log(`[actions] ToggleLan: ${sub} 开始`);
      const r = await cliRun(cfg, ['-m', 'lanshare_cli', 'lan', sub], 120000);
      console.log(`[actions] ToggleLan: CLI ok=${r.ok} err=${r.error || '(null)'} data=${(r.raw || '').slice(0, 400)}`);

      // CLI 返回 0 只代表命令跑完了，Caddy 重启要几秒 —— 等状态真的切过来
      const want = !!on;
      if ((await lanUp(cfg)) === want) return on ? '局域网已开启' : '局域网已关闭';

      for (let i = 0; i < 20; i++) {
        await sleep(500);
        if ((await lanUp(cfg)) === want) return on ? '局域网已开启' : '局域网已关闭';
      }
      if (r.error) return `${on ? '开启' : '关闭'}失败：${r.error}`;
      return on ? '局域网没有开起来（10 秒内端口仍不可达），看日志' : '局域网没有关掉（端口还在监听），看日志';
    });
  }

  // ── openWeb / openLogs / feedback ──
  function openWeb(cfg) {
    const url = `https://localhost:${cfg.webPort}/`;   // WebUrl，与旧壳一致（Caddy 只听 HTTPS）
    shell.openExternal(url).catch((e) => toast('打不开浏览器：' + e.message));
  }

  function openLogs(cfg) {
    const p = (cfg.logFolder || '').trim();
    // 注册表缺 InstallFolder 时 logFolder 是空的：以前直接 return，
    // 用户点下去像没反应。跟其它空值分支一样给句话。
    if (!p) { toast('没读到日志目录（注册表 HKLM\\SOFTWARE\\LANShare 缺 InstallFolder）'); return; }
    try { if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true }); } catch (e) { /* shell.openPath 会报 */ }
    shell.openPath(p).then((err) => { if (err) toast('打不开目录：' + err); });
  }

  async function feedback(cfg) {
    if (await tcpConnects('127.0.0.1', cfg.webPort, 800)) {
      const base = `https://localhost:${cfg.webPort}`;
      shell.openExternal(base + '/feedback').catch((e) => toast('打不开浏览器：' + e.message));
    } else {
      toast('网盘服务没在运行，先点「导出诊断包」，把文件发给开发者');
    }
  }

  // ── pickBackupDir（WebPanel.cs:932）──
  async function pickBackupDir(cfg) {
    const cur = await apiGet(cfg, '/local/backup', 4000);
    const dlg = await openDialog({
      title: '选择备份保存到哪个文件夹（建议选一块和数据盘不同的硬盘）',
      defaultPath: cur.json && cur.json.dir ? cur.json.dir : undefined,
      properties: ['openDirectory', 'createDirectory'],
      buttonLabel: '选这个文件夹',
    });
    if (dlg.canceled || !dlg.filePaths || !dlg.filePaths.length) return;
    const chosen = dlg.filePaths[0];
    const r = await apiPost(cfg, '/local/backup/dir', { dir: chosen }, 10000);
    if (!r.json || r.status >= 400) { toast('设置备份目录失败，看日志'); return; }
    console.log('[actions] 备份目录已设置: ' + chosen);
    toast('备份目录已改为 ' + chosen);
    if (deps.refreshState) deps.refreshState(true);
  }

  // ── runBackup（WebPanel.cs:960）──
  function runBackupNow(cfg) {
    runBusy('正在备份…', async () => {
      console.log('[actions] 手动备份开始');
      // 备份几秒到几十秒（看数据量），超时给足
      const r = await apiPost(cfg, '/local/backup/run', {}, 300000);
      if (!r.json) return '备份失败：服务没有响应';
      const last = r.json.last || null;
      if (last) {
        const ok = last.ok === true;
        const detail = last.detail ? String(last.detail) : '';
        console.log(`[actions] 手动备份结果 ok=${ok} detail=${detail}`);
        return ok ? ('备份完成' + (detail ? '：' + detail : '')) : ('备份失败：' + detail);
      }
      return '备份已执行';
    });
  }

  // ── wanHelp（WebPanel.cs:2478，纯说明文字）──
  function wanHelp() {
    messageBox({
      type: 'info',
      title: '怎么配置公网访问',
      message: WAN_HELP,
      buttons: ['知道了'],
      noLink: true,
    }).catch((e) => console.warn('[actions] 帮助对话框失败：' + e.message));
  }

  // ── 公网访问（WebPanel.cs:741-931 / 2506-2689）──

  // ProbeOk：HTTPS GET，<500 就算通（4xx 也说明链路到了服务，只是路径被拒）
  function probeOk(url) {
    return new Promise((resolve) => {
      let req;
      try {
        req = https.get(url, { timeout: 3000, rejectUnauthorized: false }, (res) => {
          res.resume();
          resolve((res.statusCode || 0) < 500);
        });
      } catch (e) { return resolve(false); }
      req.on('timeout', () => { req.destroy(); resolve(false); });
      req.on('error', () => resolve(false));
    });
  }

  // DiagnoseWanFailure：明文探一下对面是谁。
  // 判据来自实机：隧道建成 HTTPS/HTTP 类型时由穿透服务端接管 TLS，它拿不到我们的
  // 自签证书 → 握手直接断；此时发明文 HTTP，回的是「501 + Server: SakuraFrp」。
  // 而 TCP 类型隧道会把 TLS 原样透传到本机 Caddy，握手正常。
  function diagnoseWanFailure(host, port) {
    return new Promise((resolve) => {
      const sock = new net.Socket();
      let done = false;
      const finish = (v) => { if (done) return; done = true; try { sock.destroy(); } catch (e) {} resolve(v); };
      sock.setTimeout(6000, () => finish('TCP 都连不上，检查隧道是否在运行'));
      sock.once('error', () => finish('TCP 都连不上，检查隧道是否在运行'));
      sock.once('data', (chunk) => {
        const head = chunk.toString('binary');
        let server = '';
        for (const line of head.split('\n')) {
          if (line.toLowerCase().startsWith('server:')) server = line.slice(7).trim();
        }
        if (!server) return finish('明文探测也没拿到响应，检查隧道本地端口是否指向 Web 端口');
        const low = server.toLowerCase();
        if (low.includes('frp') || low.includes('sakura')) {
          return finish(`穿透服务端直接应答了（${server}），说明这条隧道建成了 HTTPS/HTTP 类型。`
            + '到穿透面板改成 TCP 类型（本地地址 127.0.0.1，本地端口填 Web 端口）后再验证。');
        }
        finish(`对面是 ${server}，不是本机的 Web 服务，检查转发目标`);
      });
      sock.connect(port, host, () => {
        sock.write(`GET /healthz HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
      });
    });
  }

  // setWanUrl（WebPanel.cs:815）
  async function setWanUrl(cfg, url) {
    url = String(url || '').trim();
    if (url && !/^https?:\/\//i.test(url)) return toast('地址要以 http:// 或 https:// 开头');
    const r = await apiPost(cfg, '/local/public-url', { url, mode: 'frp' }, 8000);
    if (r.status === 0 || r.status >= 400) return toast('保存失败：服务没有响应');
    console.log('[actions] 公网地址已保存: ' + (url || '(清空)'));
    toast(url ? '公网地址已保存' : '公网地址已清除');
    if (deps.refreshState) deps.refreshState(true);
  }

  // cfProbe（WebPanel.cs:741）：检测 → 通过则启用
  function cfProbe(cfg, url) {
    url = String(url || '').trim();
    if (!url) return toast('先填域名，例如 https://lanshareapi.example.com');
    if (!/^https:\/\//i.test(url)) return toast('必须以 https:// 开头（Cloudflare 只走 443）');

    runBusy('正在检测公网域名（解析 → 连通 → 同源），最多 30 秒…', async () => {
      const r = await apiPost(cfg, '/local/public-url/probe', { url }, 90000);
      if (!r.json) return '检测失败：服务没有响应';
      // 四步 + 环境检测逐条结果推给面板渲染
      push({ type: 'cfProbe', payload: r.json });
      if (r.json.ok !== true) {
        const hint = r.json.hint ? String(r.json.hint) : '';
        console.log('[actions] Cloudflare 检测未通过: ' + url + ' / ' + hint);
        return '检测未通过' + (hint ? '：' + hint : '');
      }
      const s = await apiPost(cfg, '/local/public-url', { url, mode: 'cloudflare' }, 8000);
      if (s.status === 0 || s.status >= 400) return '检测通过，但保存失败（服务没有响应）';
      console.log('[actions] Cloudflare 入口已启用: ' + url);
      return '已启用：' + url;
    });
  }

  // ControlTunnel（WebPanel.cs:791）
  function controlTunnel(cfg, start) {
    runBusy(start ? '正在启动隧道…' : '正在停止隧道…', async () => {
      const p = start ? '/local/tunnel/start' : '/local/tunnel/stop';
      const r = await apiPost(cfg, p, {}, 90000);
      if (!r.json) return '操作失败：服务没有响应';
      const ok = r.json.ok === true;
      const detail = r.json.detail ? String(r.json.detail) : '';
      console.log(`[actions] ${start ? '启动' : '停止'}隧道: ${ok ? '成功' : '失败'} / ${detail}`);
      return ok ? detail : ('失败：' + detail);
    });
  }

  // AttachWan（WebPanel.cs:846）：改配置 → 重启 Caddy 重签证书 → 自检 → 写地址
  function attachWan(cfg, host) {
    host = String(host || '').trim();
    if (!host) return toast('先填穿透工具给的地址，比如 cn-bj.frp.one:35123');

    runBusy('正在接入公网域名（改配置 + 重签证书，约 20 秒）…', async () => {
      const r = await cliRun(cfg, ['-m', 'lanshare_cli', 'lan', 'wan', host], 90000);
      console.log(`[actions] WanAttach: addr=${host} ok=${r.ok} err=${r.error || '(null)'} data=${(r.raw || 'null').slice(0, 1200)}`);
      const ret = r.json;
      if (!ret) return '接入失败：' + (r.error || '命令没有返回');

      const ok = ret.success === true;
      const pub = ret.public_url ? String(ret.public_url) : '';

      if (!ok) {
        // 把失败那一步点名 —— 「接入失败」四个字帮不了用户
        let detail = '';
        let sawFail = false;
        let onlyPublicFailed = true;
        for (const step of (Array.isArray(ret.steps) ? ret.steps : [])) {
          if (!step || step.ok === true) continue;
          sawFail = true;
          const nm = step.name ? String(step.name) : '';
          if (!detail) detail = nm + '：' + (step.detail ? String(step.detail) : '');
          if (nm !== '公网连通性') onlyPublicFailed = false;
        }
        // 「配置写对了、只是公网还没通」要和「配置就失败了」分开对待：
        // 前者最常见原因是隧道类型建错，Caddyfile 和证书都已就位，先把地址存下来，
        // 用户改完隧道类型不用回来再点一次「一键接入」。
        if (sawFail && onlyPublicFailed && pub) {
          const s = await apiPost(cfg, '/local/public-url', { url: pub }, 8000);
          if (s.status > 0 && s.status < 400) console.log('[actions] WanAttach: 地址已保存，等公网打通 ' + pub);
          return '地址已保存，但公网还不通 —— ' + detail;
        }
        return '接入失败' + (detail ? `（${detail}）` : '');
      }

      // 成功就地保存，省掉用户再点一次「保存」
      if (pub) {
        const s = await apiPost(cfg, '/local/public-url', { url: pub, mode: 'frp' }, 8000);
        if (s.status > 0 && s.status < 400) console.log('[actions] WanAttach: 已自动写入公网地址 ' + pub);
        else console.log('[actions] WanAttach: 自动保存失败（接口没响应），地址请手工点保存');
      }
      return '公网地址已接入：' + pub;
    });
  }

  // TestWan（WebPanel.cs:2506）
  function testWan(cfg) {
    runBusy('正在验证…', async () => {
      const r = await apiGet(cfg, '/local/public-url', 5000);
      let url = (r.json && r.json.url) ? String(r.json.url) : '';
      if (!url) return '还没有配置公网地址';
      if (!/^http/i.test(url)) url = 'https://' + url;
      if (await probeOk(url)) return '公网连通正常';

      let host;
      let port;
      try {
        const u = new URL(url);
        host = u.hostname;
        port = u.port ? parseInt(u.port, 10) : (u.protocol === 'https:' ? 443 : 80);
      } catch (e) { return '公网不通（地址解析失败）'; }
      return '公网不通：' + (await diagnoseWanFailure(host, port));
    });
  }

  // ClearWan（WebPanel.cs:2578）
  function clearWan(cfg) {
    runBusy('正在清除…', async () => {
      await apiPost(cfg, '/local/public-url', { url: '' }, 8000);
      return '公网地址已清除';
    });
  }

  // TrustCert（WebPanel.cs:1375）：certutil 把根证书装进 LocalMachine\Root。
  // 写系统证书库必须提权 —— Node 的 spawn 没有 runas verb，只能借 PowerShell
  // 的 Start-Process -Verb RunAs 弹 UAC。
  function trustCert(cfg) {
    let crt = path.join(cfg.installFolder, 'certs', 'caddy', 'pki', 'authorities', 'local', 'root.crt');
    if (!fs.existsSync(crt)) crt = path.join(cfg.installFolder, 'certs', 'cert.pem');
    if (!fs.existsSync(crt)) return toast('找不到本地证书文件');

    // 单引号包裹路径，PS 不做变量展开（路径里有 $ 也安全）。
    // ⚠️ $p / $p.ExitCode 里的美元符在这里是安全的：spawn 传的是参数数组，
    //    不经过 bash，所以不会被 shell 吃掉（只有手写 powershell -Command 才会）。
    // 必须 -PassThru 拿真实退出码：Start-Process -Wait 自己的退出码永远是 0，
    // certutil 失败（找不到文件/证书格式不对）会被误报成「证书已装好」。
    const ps = "$p = Start-Process -FilePath certutil.exe -ArgumentList '-addstore','-f','Root','"
      + crt.replace(/'/g, "''") + "' -Verb RunAs -WindowStyle Hidden -PassThru -Wait; exit $p.ExitCode";
    const child = spawn('powershell.exe', ['-NoProfile', '-Command', ps], { stdio: 'ignore', windowsHide: true });
    child.on('exit', (code) => {
      if (code === 0) {
        toast('证书已装好，浏览器不会再报警告页');
        if (deps.refreshState) deps.refreshState(true);
      } else {
        // UAC 框点了「否」，或者 certutil 失败
        toast('需要管理员权限才能修改系统证书库');
      }
    });
    child.on('error', (e) => toast('装证书失败：' + e.message));
  }

  // ── 更新链路 ──
  //
  // 状态放在闭包里：CheckUpdate 写、ApplyUpdate 读。C# 那几个 _update* 字段同理。
  // ⚠️ ApplyUpdate 下载要几十秒，中途用户再点「检查更新」会改写这些字段 ——
  // 所以真正开跑前先拷成局部变量（C# 的 wantUrl/wantSha/wantVer 就是为这个）。
  const updateState = { url: '', sha256: '', version: '', size: 0 };

  // UpdateMarker：%ProgramData%\LANShare\update-in-progress.txt
  // 为什么在 ProgramData 不是 LOCALAPPDATA：那是同用户任何进程都能写的地方，
  // 伪造一个「4.0.6」就能每次开机弹「更新没生效」、每 5 分钟挡检查更新。
  const MARK_DIR = path.join(process.env.ProgramData || 'C:\\ProgramData', 'LANShare');
  const MARK_FILE = path.join(MARK_DIR, 'update-in-progress.txt');

  function compareVersion(a, b) {
    const pa = String(a).split('.');
    const pb = String(b).split('.');
    const n = Math.max(pa.length, pb.length);
    for (let i = 0; i < n; i++) {
      const x = parseInt(pa[i] || '0', 10);
      const y = parseInt(pb[i] || '0', 10);
      if (isNaN(x) || isNaN(y)) return 0;   // 垃圾输入当相等，上层按「不比当前新」处理
      if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
  }

  const MARK_VERSION_RE = /^\d+\.\d+(\.\d+)?$/;

  function markerIsPending(current) {
    try {
      const v = fs.readFileSync(MARK_FILE, 'utf8').trim();
      if (!MARK_VERSION_RE.test(v) || !MARK_VERSION_RE.test(current || '')) return false;
      return compareVersion(v, current) > 0;
    } catch (e) { return false; }
  }

  function markerWrite(v) {
    try {
      fs.mkdirSync(MARK_DIR, { recursive: true });
      fs.writeFileSync(MARK_FILE, String(v || ''), 'utf8');
      return true;
    } catch (e) {
      console.warn('[actions] 更新标记写入失败：' + e.message);
      return false;
    }
  }

  function markerTake() {
    try { fs.unlinkSync(MARK_FILE); } catch (e) { /* 没有就算了 */ }
  }

  // ── pushUpdateSource（WebPanel.cs:1635）──
  function pushUpdateSource(cfg) {
    cliRun(cfg, ['-m', 'lanshare_cli', 'update-source', '--json'], 20000).then((r) => {
      const urls = [];
      if (r.json && Array.isArray(r.json.urls)) {
        for (const x of r.json.urls) urls.push(String(x == null ? '' : x));
      } else if (!r.ok) {
        console.warn('[actions] 读取更新地址失败：' + (r.error || '命令没有输出'));
      }
      push({ type: 'updateSource', payload: { urls } });
    }).catch((e) => console.warn('[actions] PushUpdateSource 失败：' + e.message));
  }

  // ── checkUpdate（WebPanel.cs:1759）──
  async function checkUpdate(cfg) {
    // 更新正跑到一半：这时的「当前版本」还是旧的，一查就说有新版本，
    // 用户再点一次又装一遍（2026-11-04 实机装两次就是这么来的）。
    if (markerIsPending(cfg.version)) {
      console.log('[actions] 检查更新已跳档：有一个更新正在进行中');
      push({ type: 'update', payload: { installing: true, notes: '正在安装更新，请稍候…' } });
      return;
    }
    push({ type: 'updateState', payload: { busy: true } });

    const r = await cliRun(cfg, ['-m', 'lanshare_cli', 'check-update', '--json', '--timeout', '10'], 25000);
    let json = r.raw;
    if (!json && r.error) {
      // 把真实错误带回去 —— 否则用户只看到「命令没有输出」，
      // 真正原因（找不到 python / 超时 / 没这子命令）全丢了
      json = JSON.stringify({ error: r.error });
    }
    console.log('[actions] 检查更新：CLI 返回 ' + (json ? json.length + ' 字符' : '(空)'));

    const p = {};
    if (!json) {
      p.error = '检查失败：命令没有输出';
      push({ type: 'update', payload: p });
      return;
    }
    let d = null;
    try { d = JSON.parse(json); } catch (e) { /* 下面统一报 */ }
    if (!d || typeof d !== 'object') {
      p.error = '检查失败：返回内容不是 JSON';
      push({ type: 'update', payload: p });
      return;
    }
    const s = (k) => (d[k] == null ? '' : String(d[k]));
    p.current = s('current');
    p.latest = s('latest');
    p.hasUpdate = d.has_update === true;
    p.url = s('url');
    p.notes = s('notes');
    p.published = s('published');
    p.error = s('error');
    p.stale = d.stale === true;                 // GitHub 限流/断网时的降级缓存，前端要标出来
    p.staleHours = typeof d.stale_hours === 'number' ? d.stale_hours : 0;
    p.source = s('source');
    p.sourceUrl = s('source_url');
    p.sourceError = s('source_error');
    p.history = Array.isArray(d.history) ? d.history : [];

    updateState.url = s('url');
    updateState.sha256 = s('sha256');
    updateState.version = s('latest');
    updateState.size = typeof d.size === 'number' ? d.size : 0;

    push({ type: 'update', payload: p });
  }

  // ── downloadUpdate（WebPanel.cs:2117）：只是「打开发布页」，不是自己下载 ──
  function downloadUpdate() {
    // 跟 applyUpdate 的空值提示保持一致：同一个「没有更新地址」的情况，
    // 两个按钮一个说话一个不吭声，用户会以为按钮坏了。
    if (!updateState.url) { toast('还没有查到更新，先点「检查更新」'); return; }
    // 不该成为 Process.Start 的唯一防线，但这里也没理由静默
    if (!/^https:\/\//i.test(updateState.url)) { toast('更新地址不是 https，已拒绝打开'); return; }
    shell.openExternal(updateState.url).catch((e) => console.warn('[actions] 打开下载页失败：' + e.message));
  }

  // 下载目录 ACL 收紧：去继承，只留 SYSTEM 和 Administrators 全权。
  // 用 SID 而不是账户名 —— 中文/其它语言的 Windows 上 "Administrators" 是
  // 「Administrators」还是「管理员」取决于系统语言，SID 永远不变。
  function ensurePrivateACL(dir) {
    try {
      execFileSync('icacls',
        [dir, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'],
        { windowsHide: true, timeout: 10000 });
    } catch (e) {
      // 收紧失败不阻断更新（多半是 icacls 被安全软件拦了），但要留痕
      console.warn('[actions] icacls 收紧下载目录失败：' + e.message);
    }
  }

  // 更新目录堆垃圾：每次下载都建一个随机子目录，装完的不清会一直留着。
  // 只删 7 天前的，正在看的那个肯定不会被误删。
  function cleanOldUpdateRuns(root) {
    try {
      const now = Date.now();
      for (const name of fs.readdirSync(root)) {
        const fp = path.join(root, name);
        try {
          if (now - fs.statSync(fp).mtimeMs > 7 * 24 * 3600 * 1000) fs.rmSync(fp, { recursive: true, force: true });
        } catch (e) { /* 单个失败不影响 */ }
      }
    } catch (e) { /* 目录还不存在就算了 */ }
  }

  // ── applyUpdate（WebPanel.cs:1911）：下载 → 校验 sha256 → 静默装 → 看护 ──
  async function applyUpdate() {
    if (!updateState.url) return toast('还没有查到更新');
    if (!/^https:\/\//i.test(updateState.url)) return toast('更新地址必须是 https');
    // fail closed：没有校验值就不许一键更新。
    // 这条链路本质是「下载一个 exe 然后静默安装」，而托盘是提权进程。
    if (!updateState.sha256) {
      return toast('这个版本没有校验值，已停止一键更新。请点「打开发布页」手动下载安装。');
    }

    busyMsg(true, '正在下载更新…');

    const wantUrl = updateState.url;
    const wantSha = updateState.sha256;
    const wantVer = updateState.version;

    // 版本号来自更新源清单，不能直接拼进文件路径：
    // 提权进程遇到 "..\..\" 会真的穿出临时目录（写任意 exe 到系统目录并执行）
    const ver = (wantVer || 'new').replace(/[^0-9A-Za-z._-]/g, '_');

    // 下载目录必须在「只有管理员能写」的地方。
    // 原来用 os.tmpdir()（= %LOCALAPPDATA%\Temp），同用户任何进程都能写：
    // 从 sha256 校验通过到 spawn 执行之间有个窗口，低权限进程可以把这个 exe
    // 换掉 —— 而托盘 manifest 是 requireAdministrator，等于一条本地提权路径。
    // %ProgramData%\LANShare 的 ACL 是 SYSTEM/Administrators 全权、Users 只读
    // （更新标记 update-in-progress.txt 放这儿也是同一个理由，见 MARK_DIR）。
    // 外面再套一层 mkdtemp 随机子目录：即便某台机器 ProgramData 继承了宽松 ACL，
    // 攻击者也得先猜中这个 6 位随机后缀才谈得上替换。
    const UPD_ROOT = path.join(process.env.ProgramData || 'C:\\ProgramData', 'LANShare', 'updates');
    let dir;
    try {
      fs.mkdirSync(UPD_ROOT, { recursive: true });
      ensurePrivateACL(UPD_ROOT);
      cleanOldUpdateRuns(UPD_ROOT);
      dir = fs.mkdtempSync(path.join(UPD_ROOT, 'run-'));
    } catch (e) {
      // 写不进去（非管理员 / ACL 异常）就退回临时目录，更新至少还能用，
      // 但要在日志里说清降级了。
      console.warn('[actions] ProgramData 下载目录不可用（' + e.message + '），退回临时目录，TOCTOU 风险升高');
      dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'LANShareUpdate-'));
    }
    const file = path.join(dir, 'LANShare-Setup-' + ver + '.exe');

    try {
      await downloadTo(wantUrl, file);
      const st = fs.statSync(file);
      if (!st.size) throw new Error('文件是空的');
      const actual = sha256File(file);
      if (actual.toLowerCase() !== String(wantSha).trim().toLowerCase()) {
        try { fs.unlinkSync(file); } catch (e) { /* 忽略 */ }
        throw new Error('下载的安装包校验失败（sha256 不一致），已丢弃');
      }
      console.log('[actions] 更新包已下载并校验通过: ' + file + ' (' + st.size + ' 字节)');
    } catch (e) {
      busyMsg(false, null);
      return toast('下载失败：' + e.message);
    }
    busyMsg(false, null);

    // 先把「我要去更新了」写下来，再启动安装器 —— 托盘这一退要 40 秒才回来，
    // 没有这个标记，下次启动根本不知道自己是被更新关掉的。
    if (!markerWrite(wantVer)) {
      return toast('更新标记写入失败，已取消更新。请重试或查看日志。');
    }

    let child;
    try {
      child = spawn(file, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART'], {
        stdio: 'ignore',
        windowsHide: false,
      });
      console.log('[actions] 更新安装器已启动，看护中');
    } catch (e) {
      markerTake();
      return toast('启动安装程序失败：' + e.message);
    }

    toast(`正在安装 ${wantVer ? 'v' + wantVer : '新版本'}，约 40 秒。托盘会自动回来，不用管它。`);

    // 看护（UpdateWatchdog）：安装器在 ssInstall 之前就中止时（降级拦截/包损坏/
    // 架构不符），ssPostInstall 里「拉起托盘」那行永远执行不到 —— 托盘不退、
    // 就地救回来，用户当场知道更新没成、系统没被改坏。
    child.on('exit', (code) => {
      if (code === 0) return;                    // 正常路径：安装器会拉起新托盘
      markerTake();
      console.log('[actions] 更新中止：安装器退出码 ' + code + '，托盘保留');
      toast(`更新没有完成：安装器退出码 ${code}。系统未做任何更改，可关闭本窗口稍后再试。`);
      const w = deps.getWindow && deps.getWindow();
      if (w) { w.show(); w.focus(); }
    });

    // 120 秒兜底：安装器还在跑就让它跑，成败交给它
    setTimeout(() => { markerTake(); }, 120000);
  }

  // ── saveUpdateSource（WebPanel.cs:1688）──
  function saveUpdateSource(cfg, msg) {
    const urls = [];
    if (msg && Array.isArray(msg.urls)) {
      for (const x of msg.urls) {
        const s = String(x == null ? '' : x).trim();
        if (s) urls.push(s);
      }
    }
    runBusy('正在保存更新地址…', async () => {
      const args = ['-m', 'lanshare_cli', 'update-source', '--json'];
      if (!urls.length) args.push('--clear');
      else { args.push('--save'); for (const u of urls) args.push(u); }

      const r = await cliRun(cfg, args, 30000);
      if (!r.raw) return '保存失败：' + (r.error || '命令没有输出');
      if (r.json && r.json.ok === false) return '保存失败：' + (r.json.error || '');
      console.log('[actions] 更新地址已保存：' + urls.length + ' 条');
      pushUpdateSource(cfg);                     // 立刻刷新界面上的列表
      return urls.length === 0
        ? '已恢复默认：以后只从 GitHub 检查更新'
        : `已保存 ${urls.length} 条更新地址（上面的优先）`;
    });
  }

  // ── exportDiag（WebPanel.cs:1860）──
  function exportDiag(cfg) {
    runBusy('正在收集诊断信息…', async () => {
      const r = await cliRun(cfg, ['-m', 'lanshare_cli', 'diagnose', '--json'], 90000);
      if (!r.raw) return '诊断包生成失败：' + (r.error || '命令没有输出');
      let d = r.json;
      if (!d) { try { d = JSON.parse(r.raw); } catch (e) { return '诊断包解析失败：' + e.message; } }
      if (d.ok === false) return '诊断包生成失败：' + (d.error || '');
      const p = d.path ? String(d.path) : '';
      if (!p || !fs.existsSync(p)) return '诊断包生成失败：文件没落地';
      console.log('[actions] 诊断包已导出: ' + p);
      // /select 打开资源管理器并选中该文件，用户直接拖进聊天窗口。
      // 路径必须加引号：explorer 的 /select,PATH 是以逗号切参数、以空格切词的，
      // 目录名带空格时（"AI Agent 共享空间" 就是）会只打开一半路径。
      spawn('explorer.exe', ['/select,"' + p + '"'], { stdio: 'ignore' });
      return '诊断包已生成并打开文件夹：' + p;
    });
  }

  // ── 入口 ──
  async function handle(msg) {
    const cfg = await state.loadConfig();
    switch (msg.action) {
      // 首帧：页面加载完主动要一次状态，别让用户对着「正在读取」等轮询。
      // 更新地址不是状态的一部分（它是配置），单独推一次。
      case 'ready':
        if (deps.refreshState) deps.refreshState(true);
        pushUpdateSource(cfg);
        break;
      case 'copy':
        await copyAddress(cfg, msg.which || 'lan');
        break;
      case 'restartService':
        restartOne(cfg, Number.isInteger(msg.index) ? msg.index : 0);
        break;
      case 'restartAll':
        restartAll(cfg);
        break;
      case 'stopAll':
        await stopAll(cfg);
        break;
      case 'toggleLan':
        toggleLan(cfg, !!msg.on);
        break;
      case 'openWeb':
        openWeb(cfg);
        break;
      case 'openLogs':
        openLogs(cfg);
        break;
      case 'feedback':
        await feedback(cfg);
        break;
      case 'pickBackupDir':
        await pickBackupDir(cfg);
        break;
      case 'runBackup':
        runBackupNow(cfg);
        break;
      case 'wanHelp':
        wanHelp();
        break;
      case 'checkUpdate':
        await checkUpdate(cfg);
        break;
      case 'downloadUpdate':
        downloadUpdate();
        break;
      case 'applyUpdate':
        await applyUpdate();
        break;
      case 'saveUpdateSource':
        saveUpdateSource(cfg, msg);
        break;
      case 'exportDiag':
        exportDiag(cfg);
        break;
      case 'setWanUrl':
        await setWanUrl(cfg, msg.url || '');
        break;
      case 'cfProbe':
        cfProbe(cfg, msg.url || '');
        break;
      case 'tunnelStart':
        controlTunnel(cfg, true);
        break;
      case 'tunnelStop':
        controlTunnel(cfg, false);
        break;
      case 'wanAttach':
        attachWan(cfg, msg.host || '');
        break;
      case 'wanTest':
        testWan(cfg);
        break;
      case 'wanClear':
        clearWan(cfg);
        break;
      case 'trustCert':
        trustCert(cfg);
        break;
      default:
        console.log('[actions] 未实现: ' + msg.action);
        break;
    }
  }

  return {
    handle,
    isBusy: () => busy,
    // 托盘菜单「重启服务」复用这条链路（sc stop/start + 等真 STOPPED + 等端口），
    // 不再走 net stop && powershell UAC 那一套。
    restartAll: () => state.loadConfig().then((cfg) => restartAll(cfg)),
  };
}

module.exports = { createActions };
