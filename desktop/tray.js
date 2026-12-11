// 托盘 — 复刻 LanShareTray.cs 的 9 项菜单与左键行为
//
// 菜单结构与旧壳逐项对齐（LanShareTray.cs:361-385，含 4 条分隔线）：
//   打开控制面板(加粗) / 打开网盘 / ─ / 状态(disabled) / ─ /
//   复制局域网地址 / 打开数据文件夹 / 打开日志文件夹 / ─ /
//   重启服务 / 重新检查状态 / ─ / 退出托盘（服务继续运行）
// 左键单击托盘 = 打开控制面板（旧壳 MouseClick 左键 ShowPanel）。
const { Tray, Menu, shell, clipboard, dialog, app, nativeImage } = require('electron');
const { spawn, execFile } = require('child_process');
const path = require('path');
const state = require('./state');

const ICON_PATH = path.join(__dirname, 'tray-icon.png');

function createTray(getWindow, actions) {
  // actions = { refreshState(force), forceProbe() }
  const image = nativeImage.createFromPath(ICON_PATH);
  const tray = new Tray(image.isEmpty() ? nativeImage.createEmpty() : image);
  tray.setToolTip('LAN Share');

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
      click: () => state.loadConfig().then((c) => {
        const p = state.cache.lastPayload;
        const url = (p && p.lanUrl) || '';
        if (url) clipboard.writeText(url);
      }),
    },
    { label: '打开数据文件夹', click: () => state.loadConfig().then((c) => c.dataFolder && shell.openPath(c.dataFolder)) },
    { label: '打开日志文件夹', click: () => state.loadConfig().then((c) => c.logFolder && shell.openPath(c.logFolder)) },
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

// 旧壳 RestartServices：确认框 → UAC 起 cmd 重启两个服务 → 10 秒后重新探测。
// ⚠️ 必须是 createTray 的内部函数：原来放在模块级却引用 actions 参数，
// 点「重启服务」直接 ReferenceError: actions is not defined。
function restartServices(actions) {
  const choice = dialog.showMessageBoxSync({
    type: 'question',
    buttons: ['重启', '取消'],
    defaultId: 1,
    cancelId: 1,
    title: 'LAN Share',
    message: '重启 LAN Share 服务？\n\n正在上传/下载的文件会中断，几十秒后恢复。',
  });
  if (choice !== 0) return;

  // 与旧壳同一串命令：先停 caddy 再停 api，然后按反序拉起
  const cmd = 'net stop lanshare-caddy & net stop lanshare-api & net start lanshare-api & net start lanshare-caddy';
  try {
    // runas = 触发 UAC（旧壳 Verb="runas"）；用 PowerShell 转一道才有 -Verb RunAs
    spawn('powershell', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass',
      '-Command', `Start-Process -FilePath cmd -ArgumentList '/c ${cmd}' -Verb RunAs -WindowStyle Hidden`,
    ], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    // 10 秒后重新探测（旧壳 Timer 10000ms + _failCount=0）
    setTimeout(() => actions.forceProbe(), 10000);
  } catch (e) {
    console.error('restart failed:', e.message);
  }
}

module.exports = { createTray };
