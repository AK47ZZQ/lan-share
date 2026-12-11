// preload.js — 把 WebView2 的 window.chrome.webview 挂进页面世界
//
// 为什么不用 contextBridge：Chromium 自带 window.chrome 对象，
// exposeInMainWorld('chrome', ...) 撞已存在 key 会失败（实测 chromeKeys=[]
// 但 webview:false，polyfill 没挂上，页面所有 post 静默 no-op 且不报错）。
// 所以 contextIsolation 关掉，preload 与页面同世界直接挂 —— 这正是
// WebView2 的模型（API 本来就长在页面世界），风险与旧壳等价。
// nodeIntegration 仍为 false：这里只暴露桥，绝不把 ipcRenderer 挂到 window。
//
// ⚠️ 页面的写法是 if (host) host.postMessage(msg) —— host 不存在时静默
// no-op，不抛错。验收靠行为（按钮有反应）不靠日志。
const { ipcRenderer } = require('electron');

const listeners = [];
// 硬上限：页面若是反复 addEventListener 却没 remove（reload 前没清理、
// 或者某个按钮每次渲染都挂一遍），这里会一路累积 —— 每帧状态推送都要
// 多调几十遍，久了就是肉眼可见的卡。超过就丢最旧的。
const MAX_LISTENERS = 20;

// 主进程推过来的状态（对应旧壳 PostWebMessageAsJson）
ipcRenderer.on('panel:push', (_e, data) => {
  for (const cb of listeners) {
    try {
      cb({ data });
    } catch (err) {
      console.error('panel listener error', err);
    }
  }
});

// WebView2 API 等价物 —— 挂到 Chromium 自带的 window.chrome 上（别整个覆盖）
const webview = {
  // 页面 → 壳（旧壳 25 个动作全走这里）
  postMessage(msg) {
    ipcRenderer.send('panel:action', msg);
  },
  // 壳 → 页面（state/toast/busy/update/updateState/updateSource/cfProbe）
  addEventListener(event, cb) {
    if (event !== 'message' || typeof cb !== 'function') return;
    if (listeners.indexOf(cb) >= 0) return;   // 同一个回调重复注册没有意义
    if (listeners.length >= MAX_LISTENERS) {
      console.warn('[preload] message 监听器已达上限 ' + MAX_LISTENERS + '，丢弃最旧的');
      listeners.shift();
    }
    listeners.push(cb);
  },
  removeEventListener(event, cb) {
    if (event === 'message') {
      const i = listeners.indexOf(cb);
      if (i >= 0) listeners.splice(i, 1);
    }
  },
};

window.chrome = window.chrome || {};
window.chrome.webview = webview;
