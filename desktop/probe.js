// 托盘状态机 — 复刻 LanShareTray.Probe / RescheduleProbe / SetState
//
// 与面板的 state.js 是两套东西：面板状态说的是「服务/局域网现在什么情况」，
// 这里说的是「这个服务活没活」，只看 /healthz。
//
// 三态判定（旧壳 TryProbe）：
//   HTTP 2xx        → healthy  「运行正常」
//   HTTP 4xx/5xx    → unhealthy「响应异常」
//   连不上/超时     → down     「服务未运行」
//
// 退避（RescheduleProbe）：healthy 5s；fail≤1 10s；fail≤3 20s；再往后 30s。
// 挂着不探会让托盘一直显示旧状态，但高频探在服务真挂时纯属白烧。
const https = require('https');
const http = require('http');

const LABELS = {
  healthy: '运行正常',
  unhealthy: '响应异常',
  down: '服务未运行',
  unknown: '正在检查…',
};

function tryProbe(url, timeoutMs) {
  return new Promise((resolve) => {
    const mod = url.startsWith('https') ? https : http;
    const req = mod.get(url, {
      timeout: timeoutMs,
      // 本机 Caddy 用 tls internal 自签，C# 侧是全局放行（WebPanel 早期注释），
      // Node 这里必须显式关掉校验，否则 HTTPS 那一步永远失败。
      rejectUnauthorized: false,
    }, (res) => {
      res.resume(); // 读掉 body 才能释放连接
      resolve(res.statusCode >= 200 && res.statusCode < 300 ? 'healthy' : 'unhealthy');
    });
    req.on('error', () => resolve('down'));
    req.on('timeout', () => { req.destroy(); resolve('down'); });
  });
}

// ProbeCore：先 HTTPS（新装一律 HTTPS，先探它省一次超时），失败换 HTTP
async function probeOnce(cfg) {
  const httpsUrl = `https://localhost:${cfg.webPort}/healthz`;
  let state = await tryProbe(httpsUrl, 4000);
  if (state !== 'healthy') {
    const httpUrl = `http://localhost:${cfg.webPort}/healthz`;
    const alt = await tryProbe(httpUrl, 4000);
    // 只有 HTTPS 明确失败、HTTP 才算数时才认 HTTP（老部署兼容）
    if (alt === 'healthy') state = 'healthy';
    else if (state === 'down' && alt === 'unhealthy') state = 'unhealthy';
  }
  return state;
}

function startProbeLoop(cfgPromise, onState) {
  let failCount = 0;
  let state = 'unknown';
  let timer = null;
  let probing = false;   // 对应旧壳 _probing：探到天荒地老也不叠加

  const schedule = () => {
    let want;
    if (state === 'healthy') want = 5000;
    else if (failCount <= 1) want = 10000;
    else if (failCount <= 3) want = 20000;
    else want = 30000;
    clearTimeout(timer);
    timer = setTimeout(tick, want);
  };

  const tick = async () => {
    if (probing) return schedule();
    probing = true;
    try {
      const cfg = await cfgPromise;
      const next = await probeOnce(cfg);
      failCount = next === 'healthy' ? 0 : failCount + 1;
      // 只在状态变化时回调 —— 托盘每 5 秒收到同样的值没有意义
      if (next !== state) {
        state = next;
        if (onState) onState(state, LABELS[state]);
      }
    } catch (e) {
      console.error('probe failed:', e.message);
    } finally {
      probing = false;
      schedule();
    }
  };

  // 手动「重新检查状态」：清零 failCount 立即探（旧壳菜单项语义）
  const force = () => { failCount = 0; clearTimeout(timer); tick(); };

  tick();
  return { force, get state() { return state; } };
}

module.exports = { startProbeLoop, LABELS };
