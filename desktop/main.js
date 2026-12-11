// LAN Share Electron 壳 — 任务2：接管 installer/tray/ui/index.html
// 安全默认值从第一天就定死（坑清单 #3），后续任务只往上加，不回头改。
const { app, BrowserWindow, Menu, shell, ipcMain } = require('electron');
const path = require('path');
const state = require('./state');

// 旧壳（WebView2）加载的就是这个文件：单文件 57KB、零外部资源、全内联。
// 开发期从 desktop/ 指过去；打包时由 electron-builder extraResources 带上，
// 届时改成相对 process.resourcesPath（任务7 处理）。
const PANEL_HTML = path.join(__dirname, '..', 'installer', 'tray', 'ui', 'index.html');

// 旧壳是 WinForms 窗口，本来就没有菜单栏；Electron 默认带 File/Edit/View，
// 全局去掉。放模块级而不是 createWindow 里 —— 这是应用级设置。
Menu.setApplicationMenu(null);

// 单实例：托盘类应用开两个会互相抢托盘图标和服务探测。
// ⚠️ app.whenReady() 必须等拿到锁之后再注册（见文件末尾）：quit() 是异步的，
// 先把 whenReady 挂上，第二个实例照样会建出窗口+托盘再退出 ——
// 实测日志里能看到第二次 [tray] menu，用户看到的是托盘图标闪一下。
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  // 已有实例被拉起（双击桌面图标/开始菜单）→ 把面板叫出来。
  // 不处理的话用户点完毫无反应，以为程序没启动。
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1080,
    height: 720,
    title: 'LAN Share',
    show: false, // ready-to-show 再显示，避免白屏闪一下
    webPreferences: {
      // contextIsolation 必须关：Chromium 内置 window.chrome 对象，
      // contextBridge.exposeInMainWorld('chrome', ...) 撞已存在 key 会失败
      // （实测 chromeKeys=[] 但 webview:false，polyfill 没挂上，页面全静默 no-op）。
      // 关掉后 preload 与页面同世界，直接挂 window.chrome.webview ——
      // 这正是 WebView2 的模型（API 本来就长在页面世界），风险与旧壳等价。
      // nodeIntegration 仍为 false：页面拿不到 Node。
      contextIsolation: false,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      // 页面用的是 WebView2 的 window.chrome.webview，preload 里挂 polyfill
      preload: path.join(__dirname, 'preload.js'),
      // 旧壳 ZoomFactor 钉 1.0（坑清单 #1），Electron 等价物
      zoomFactor: 1.0,
    },
  });

  win.once('ready-to-show', () => win.show());
  mainWindow = win;    // ipcMain 校验动作来源用


  // 导航护栏（复刻 WebPanel.cs:225）：只放行自己的 file:// 页面。
  // 桥上 25 个动作全是服务控制类，页面被换源等于交出控制权。
  // ⚠️ 必须用 pathToFileURL 生成基准：手拼 'file://' + 'C:/...' 得到的是
  // file://C:/...（少一个斜杠），真实 URL 是 file:///C:/...，两边永远不相等，
  // 结果连 location.reload() 都被自己拦掉 —— 面板从此无法重载（实测 2026-12-11）。
  const selfUrl = require('url').pathToFileURL(PANEL_HTML).href;
  win.webContents.on('will-navigate', (e, url) => {
    const base = String(url).split('#')[0].split('?')[0];
    if (base !== selfUrl) {
      console.warn('[guard] BLOCKED', url);
      e.preventDefault();
    }
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    // 外链一律走系统浏览器（与旧壳 openWeb 行为一致），不给页面开新窗口
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  // 缩放锁死（坑清单 #1：旧壳 ZoomFactor=1.0，150% DPI 下二次放大会把视口压扁）
  // 这个 API 返回 Promise，且首次调用时 frame 可能还没建好 —— 不 catch 会抛
  // UnhandledPromiseRejection("Render frame was disposed")，日志里很吓人。
  win.webContents.setVisualZoomLevelLimits(1, 1).catch(() => {});
  // 生产态关掉调试入口：旧壳 AreDevToolsEnabled=false / 禁右键 / 禁状态栏
  win.webContents.on('before-input-event', (e, input) => {
    const k = String(input.key || '').toLowerCase();
    const ctrl = input.control || input.meta;
    if (ctrl && (k === '+' || k === '-' || k === '=' || k === '0')) { e.preventDefault(); return; }
    // F12 / Ctrl+Shift+I 开发者工具、Ctrl+Shift+J 控制台、Ctrl+Shift+C 元素选择器：
    // 旧壳 AreDevToolsEnabled=false，这几个口子打包后一个都不留。
    if (app.isPackaged && (k === 'f12' || (ctrl && input.shift && (k === 'i' || k === 'j' || k === 'c')))) e.preventDefault();
  });
  win.webContents.on('context-menu', (e) => e.preventDefault());

  // 防缓存：旧壳 WebView2 用 ?v=时间戳（WebPanel.cs:167）。
  // 实测 Electron 的 file:// 同样吃缓存 —— 改了 index.html 再重启壳，
  // 页面跑的还是旧代码，控制台零报错，只有对比 DOM 才看得出来。
  win.loadFile(PANEL_HTML, { query: { v: String(Date.now()) } });

  // 关面板 ≠ 退出：旧壳是 Application.Run(new TrayApp(...))，TrayApp 继承
  // ApplicationContext，主 context 是托盘而不是面板 —— 面板 Close() 之后进程照跑，
  // 托盘还在。这里等价：close 改 hide，只有托盘菜单「退出托盘」才真 quit。
  // （原写法 window-all-closed → app.quit() 会让 X 一下面板托盘图标就没了）
  win.on('close', (e) => {
    if (!app.isQuitting) {
      e.preventDefault();
      win.hide();
    }
  });
  // 真被销毁（renderer 崩溃 / 退出流程）时清引用，别让 ipcMain 和
  // second-instance 拿着一个 isDestroyed 的对象继续用。
  win.on('closed', () => { if (mainWindow === win) mainWindow = null; });

  // 托盘（任务5+6）：9 项菜单 + Probe 状态机（状态行/tooltip 随健康探测变）
  // 先起循环再挂托盘：首帧回调可能早于 createTray 返回，用可变引用 + 判空兜底
  const { createTray } = require('./tray');
  const { startProbeLoop } = require('./probe');
  let trayApi = null;
  // probe 必须前置声明成 let：createTray 的菜单回调里引用了它，
  // 若用 const 在下方声明，回调若被同步调用会撞 TDZ（暂时性死区）。
  let probe = null;
  const loop = state.startStateLoop(win, null);            // 面板状态（state.js）
  trayApi = createTray(() => win, {
    refreshState: (force) => loop.refresh(force),
    forceProbe: () => { if (probe) probe.force(); },
    // 托盘「重启服务」复用面板那条链路。延迟读 actionsApi：
    // 它在本函数末尾才赋值，而菜单回调是点击时才跑的，那时已经就绪。
    restartServices: () => {
      if (!actionsApi) { console.warn('[tray] 动作实例尚未就绪，重启请求被忽略'); return; }
      return actionsApi.restartAll();
    },
  });
  // 托盘状态机（probe.js）：/healthz 探测 + 退避，只在变化时更新托盘
  probe = startProbeLoop(state.loadConfig(), (st, label) => {
    console.log(`[probe] ${st} (${label})`);
    if (trayApi) trayApi.updateProbe(label);
  });

  // 面板动作（actions.js）：25 个桥动作的实现，页面点了什么在这里落
  const { createActions } = require('./actions');
  actionsApi = createActions({
    getWindow: () => win,
    push: (m) => { if (win && !win.isDestroyed()) win.webContents.send('panel:push', m); },
    refreshState: (force) => loop.refresh(force),
    forceProbe: () => { if (probe) probe.force(); },
  });

}

// 面板动作实例（createWindow 里创建，ipcMain 只做转发）
let actionsApi = null;
// 主窗口引用：ipcMain 用它确认动作真的来自自己那个页面
let mainWindow = null;

// 页面 → 壳的动作分发（旧壳 WebPanel.cs:1511 的 25 个 case）。
// ⚠️ 方向字段名不同：页面→壳是 { action: '...' }（msg["action"]，1511 行），
// 壳→页面是 { type: 'state', payload }（页面 640 行按 m.type 分发）。
// 初版按 msg.type 判断，所有动作被 if (!msg.type) 静默丢掉、连日志都不打。
ipcMain.on('panel:action', (e, msg) => {
  // 只收主窗口自己发的：桥上全是服务控制类动作，将来若多开窗口或页面里嵌了
  // 第三方 frame，不能让别的 webContents 也能重启/关闭服务。
  if (!mainWindow || e.sender !== mainWindow.webContents) {
    console.warn('[panel:action] 拒绝非主窗口来源');
    return;
  }
  if (!msg || !msg.action) return;
  console.log('[panel:action]', msg.action, JSON.stringify(msg).slice(0, 160));
  if (!actionsApi) { console.warn('[panel:action] 动作实例未就绪，忽略:', msg.action); return; }
  actionsApi.handle(msg).catch((e) => console.error('[panel:action] 处理失败:', msg.action, e.message));
});

// ⚠️ 只在拿到单实例锁时才建窗口：没拿到锁的进程已经 quit() 了，
// 这里再挂 whenReady 会让它短暂地建出窗口和托盘再退出。
if (gotLock) app.whenReady().then(createWindow);

// 退出标志：win.close 拦截用。app.quit() 会先发 before-quit，这里置位后
// 窗口的 close 拦截放行，否则托盘「退出托盘」点了退不掉。
app.on('before-quit', () => { app.isQuitting = true; });

// 托盘应用的主 context 是托盘，不是窗口：窗口全没了（renderer 崩溃被销毁、
// 或者将来有第二个窗口被关）也不该退出，否则托盘图标和探测循环一起消失，
// 用户会以为程序崩了。真退出只有一条路：托盘菜单「退出托盘」→ app.quit()。
// （旧壳 ApplicationContext 的主 context 是 TrayApp，语义等价）
app.on('window-all-closed', () => {
  console.log('[app] 所有窗口已关闭，托盘继续运行');
});
