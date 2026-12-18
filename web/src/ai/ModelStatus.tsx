import { apiFetch } from '../lib/backend';
import { useEffect, useState } from 'react';
import { getAccessCode } from './api';
import type { HealthInfo } from './types';

interface Activity {
  model: string;
  speed: number | null;
  estimated: boolean;
  concurrent: number;
}

export function ModelStatus({ info }: { info: HealthInfo }) {
  const [activity, setActivity] = useState<Activity | null>(null);
  const code = info.authRequired ? getAccessCode() : '';
  const enabled = (!info.authRequired || !!code) && !!(info.modelConfigured || info.slots?.image);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const { signal } = controller;
    let retry: number;
    // 使用 fetch 携带体验码与桌面端令牌，避免把凭据写进 URL。
    async function connect() {
      try {
        const res = await apiFetch('/api/usage/live', { signal, cache: 'no-store', headers: code ? { 'X-Access-Code': code } : {} });
        if (!res.ok || !res.body) return;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (!signal.aborted) {
          const { done, value } = await reader.read();
          if (done || signal.aborted) break;
          const lines = (buffer + decoder.decode(value, { stream: true })).split('\n');
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            if (!line.startsWith('data: ')) continue;
            const next = JSON.parse(line.slice(6)) as Activity | null;
            setActivity(next?.concurrent ? next : null);
          }
        }
      } catch {
        // 服务重启或网络断开时清除旧读数，再尝试订阅。
      } finally {
        if (!signal.aborted) {
          setActivity(null);
          retry = window.setTimeout(connect, 3000);
        }
      }
    }
    void connect();
    return () => {
      controller.abort();
      window.clearTimeout(retry);
    };
  }, [enabled, code]);

  const model = activity?.model ?? info.activeModel?.model;
  if (!enabled || !model) return null;
  return (
    <div className="model-status">
      <span className="model-name">{model}</span>
      {activity && activity.concurrent > 1 && <span>+{activity.concurrent - 1}</span>}
      {activity?.speed != null && (
        <span className="model-speed">
          {activity.estimated ? '≈ ' : ''}{activity.speed.toFixed(1)} tok/s
        </span>
      )}
    </div>
  );
}
