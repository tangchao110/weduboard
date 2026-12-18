import { useState } from 'react';
import type { HealthInfo } from './types';
import { ApiFailure, getAccessCode, setAccessCode } from './api';
import { askChoice } from '../ui/ChoiceDialog';
import { ui } from '../ui/uiStore';
import { isHtmlPreview } from '../lib/backend';

export type HealthState = { status: 'checking' } | { status: 'ok'; info: HealthInfo } | { status: 'error'; failure: ApiFailure };

/** AI 是否可用及其原因（中文）。 */
export function aiAvailability(
  h: HealthState,
  online: boolean,
): { ok: boolean; reason?: string; detail?: string; kind?: 'config' | 'net' | 'auth'; imageModel?: string | null } {
  if (!online) return { ok: false, kind: 'net', reason: '当前离线', detail: 'AI 出题需要网络；白板可继续书写，内容会自动保存在本机。' };
  if (h.status === 'checking') return { ok: false, reason: '正在检查 AI 服务…' };
  if (h.status === 'error') return { ok: false, kind: 'net', reason: 'AI 服务不可用', detail: h.failure.message };
  const imageModel = h.info.slots?.image ?? null;
  if (isHtmlPreview && !h.info.modelConfigured) {
    return { ok: false, kind: 'net', reason: '试用 AI 暂未就绪', detail: '请稍后重试或联系提供试用文件的人。', imageModel };
  }
  if (!h.info.modelConfigured)
    return {
      ok: false,
      kind: 'config',
      reason: '尚未配置 AI 模型',
      detail: '可以跟着引导开通 AI，也可以自行配置模型。白板书写与导出不受影响。',
      imageModel,
    };
  if (h.info.authRequired && !getAccessCode()) return { ok: false, kind: 'auth', reason: '需要体验码', detail: '请输入体验码后使用 AI 出题。', imageModel };
  return { ok: true, imageModel };
}

export async function chooseAiSetup() {
  if (isHtmlPreview) return;
  const mode = await askChoice({
    title: '你有使用 API 的经验吗？',
    message: '如果你还没申请或填写过 API 密钥，可以跟着引导一步步操作。',
    options: [
      { value: 'setup', label: '没用过，跟着引导', kind: 'primary' },
      { value: 'manual', label: '用过，自己配置' },
    ],
  });
  if (mode) ui.openSettings(mode);
}

export function AiNotice({ health, online, onRetry }: { health: HealthState; online: boolean; onRetry: () => void }) {
  const a = aiAvailability(health, online);
  const [code, setCode] = useState(getAccessCode());
  if (a.ok) return null;
  return (
    <div className={`notice ${a.kind === 'config' ? 'info' : 'warn'}`}>
      <b>{a.reason}</b>
      {a.detail && <p>{a.detail}</p>}
      {a.kind === 'auth' && (
        <form
          className="code-form"
          onSubmit={(e) => {
            e.preventDefault();
            setAccessCode(code.trim());
            onRetry();
          }}
        >
          <input className="field" value={code} placeholder="体验码" autoComplete="off" onChange={(e) => setCode(e.target.value)} />
          <button className="btn-plain btn-sm" type="submit">
            确定
          </button>
        </form>
      )}
      {a.kind === 'config' && (
        <div className="actions" style={{ marginTop: 8 }}>
          <button type="button" className="btn-primary btn-sm" onClick={chooseAiSetup}>
            打开 AI 设置与开通引导
          </button>
          <button type="button" className="link-btn" onClick={onRetry}>
            重新检查
          </button>
        </div>
      )}
      {a.kind !== 'auth' && a.kind !== 'config' && health.status !== 'checking' && (
        <button className="link-btn" onClick={onRetry}>
          重新检查
        </button>
      )}
    </div>
  );
}
