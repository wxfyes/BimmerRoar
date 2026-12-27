import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { isNativeAppShell } from './monetization/accessManager';
import './styles/app.css';

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  if (isNativeAppShell()) {
    // 原生 App（iOS/Android Capacitor）所有资产均在本地磁盘，严禁 Service Worker 劫持缓存导致热更新回退旧版！
    navigator.serviceWorker
      .getRegistrations()
      .then((regs) => Promise.all(regs.map((r) => r.unregister())))
      .catch(() => {});
    if ('caches' in window) {
      caches
        .keys()
        .then((keys) => Promise.all(keys.filter((k) => k.startsWith('bimmer-roar')).map((k) => caches.delete(k))))
        .catch(() => {});
    }
  } else {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(() => {
        // 忽略本地非 HTTPS 环境注册失败
      });
    });
  }
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
