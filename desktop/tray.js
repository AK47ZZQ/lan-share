// 托盘 — 复刻 LanShareTray.cs 的 9 项菜单与左键行为
//
// 菜单结构与旧壳逐项对齐（LanShareTray.cs:361-385，含 4 条分隔线）：
//   打开控制面板(加粗) / 打开网盘 / ─ / 状态(disabled) / ─ /
//   复制局域网地址 / 打开数据文件夹 / 打开日志文件夹 / ─ /
//   重启服务 / 重新检查状态 / ─ / 退出托盘（服务继续运行）
// 左键单击托盘 = 打开控制面板（旧壳 MouseClick 左键 ShowPanel）。
const { Tray, Menu, shell, clipboard, dialog, app, nativeImage } = require('electron');
const path = require('path');
const state = require('./state');

const ICON_PATH = path.join(__dirname, 'tray-icon.png');

function createTray(getWindow, actions) {
  // actions = { refreshState(force), forceProbe(), restartServices() }
  const image = nativeImage.createFromPath(ICON_PATH);
  const tray = new Tray(image.isEmpty() ? nativeImage.createEmpty() : image);
  tray.setToolTip('LAN Share');

  // 托盘菜单没有 toast 可用（面板可能压根没显示），需要说话时走系统气泡。
  // 气泡失败不抛：用户关掉通知是正当设置，不能因此搞崩菜单点击。
  function balloon(text) {
    try { tray.displayBalloon({ title: 'LAN Share', content: text }); }
    catch (e) { console.warn('[tray] 气泡提示失败：' + e.message); }
  }

  // 状态行（disabled）用 id 定位，Probe 一变就地改文字
  const menu = Menu.buildFromTemplate([
    { label: '打开控制面板', click: () => { const w = getWindow(); if (w) { w.show(); w.focus(); } }, },
    {
      label: '打开网盘',
      // 旧壳 OpenBrowser 走 _cfg.WebUrl = https://localhost:<port>/（LanShareCore.cs:573）。
      // 写成 http://127.0.0.1 是打不开的：Caddy 3.72 起只监听 HTTPS。
      click: () => state.loadConfig().then((c) => shell.openExternal(`https://localhost:${c.webPort}/`)),
    },
    { type: 'separator' },
    { id: 'status', label: '状态：正在检查…', enabled: false },
    { type: 'separator' },
    {
      label: '复制局域网地址',
      click: () => state.loadConfig().then(() => {
        const p = state.cache.lastPayload;
        const url = (p && p.lanUrl) || '';
        if (url) { clipboard.writeText(url); return; }
        // 局域网关着、或者服务刚起还没探到地址时这里就是空的，
        // 以前直接什么都不做，点下去像按钮坏了。
        balloon('现在没有局域网地址：局域网可能没开，或者服务刚启动还没探到。等两秒再点，或回面板把局域网打开。');
      }),
    },
    {
      label: '打开数据文件夹',
      click: () => state.loadConfig().then((c) => {
        if (!c.dataFolder) { balloon('注册表里没有数据目录（HKLM\\SOFTWARE\\LANShare 缺 DataFolder）。'); return; }
        shell.openPath(c.dataFolder).then((err) => { if (err) balloon('打不开数据目录：' + err); });
      }),
    },
    {
      label: '打开日志文件夹',
      click: () => state.loadConfig().then((c) => {
        if (!c.logFolder) { balloon('注册表里没有安装目录，定位不到日志。'); return; }
        shell.openPath(c.logFolder).then((err) => { if (err) balloon('打不开日志目录：' + err); });
      }),
    },
    { type: 'separator' },
    { label: '重启服务', click: () => restartServices(actions) },
    { label: '重新检查状态', click: () => actions.forceProbe() },
    { type: 'separator' },
    { label: '退出托盘（服务继续运行）', click: () => app.quit() },
  ]);

  tray.setContextMenu(menu);
  tray.on('click', () => { const w = getWindow(); if (w) { w.show(); w.focus(); } }); // 左键 = 打开面板

  // 结构验收：9 项 + 4 分隔线（与 LanShareTray.cs:361-385 逐项对齐）
  console.log('[tray] menu:', menu.items.map((i) => (i.type === 'separator' ? '──' : i.label)).join(' | '));

  // SetState 的等价物：状态行只给人话，tooltip 带地址（63 字符上限，NotifyIcon 硬限制）
  function updateProbe(label) {
    const item = menu.getMenuItemById('status');
    const next = '状态：' + label;
    if (item && item.label !== next) {
      item.label = next;
      tray.setContextMenu(menu);
    }
    state.loadConfig().then((c) => {
      const p = state.cache.lastPayload;
      const webUrl = (p && p.lanUrl) || `https://127.0.0.1:${c.webPort}`;
      let t = `LAN Share · ${label}\n${webUrl}`;
      if (t.length > 63) t = t.slice(0, 63);
      tray.setToolTip(t);
    });
  }

  return { tray, updateProbe };
}

// 托盘「重启服务」：确认 → 复用面板那条重启链路 → 结果用气泡回话。
//
// 旧实现（照抄 C#）有三个问题，这次一并换掉：
//   1. dialog.showMessageBoxSync 会冻住整个主进程 —— 面板同时失去响应，
//      跟 stopAll 那次是同一个坑；
//   2. 托盘 manifest 本来就是 requireAdministrator，再 powershell -Verb RunAs
//      等于每次多点一次 UAC；
//   3. `net stop A & net stop B & net start ...` 不等服务真停（下一条会撞
//      「正在停止」），`&` 还是无条件串联（失败也往下走），更别说
//      'lanshare-' 是硬编码的，ServicePrefix 换过就全废。
// 现在直接走 actions.restartAll：sc stop/start、等真实 STOPPED、等端口监听，
// 顺序也是 数据库 → API → Caddy。
async function restartServices(actions) {
  const res = await dialog.showMessageBox({
    type: 'question',
    buttons: ['重启', '取消'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    title: 'LAN Share',
    message: '重启 LAN Share 服务？\r\n\r\n正在上传/下载的文件会中断，几十秒后恢复。',
  });
  if (res.response !== 0) return;
  try {
    await actions.restartServices();
  } catch (e) {
    console.error('[tray] 重启失败:', e.message);
    // 面板没显示的时候 toast 看不见，这里补一句
    try { require('electron').dialog.showErrorBox('LAN Share', '重启失败：' + e.message); } catch (e2) { /* 忽略 */ }
  }
}

module.exports = { createTray };
