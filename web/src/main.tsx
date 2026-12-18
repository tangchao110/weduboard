import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { isHtmlPreview } from './lib/backend';
import { installInputModality } from './ui/inputModality';
import 'katex/dist/katex.min.css';
import './styles.css';
import './ux.css';
import './controls.css';
import './workspace.css';
import './bank.css';
import './harness/harness.css';

installInputModality();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// 仅非桌面端的生产构建注册离线缓存（Service Worker 需要 https 或 localhost）
const isDesktop =
  typeof window !== 'undefined' &&
  Boolean((window as { weduboardDesktop?: { isDesktop?: boolean } }).weduboardDesktop?.isDesktop);
if (!isDesktop && !isHtmlPreview && import.meta.env.PROD && 'serviceWorker' in navigator && window.isSecureContext) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => undefined);
  });
}
