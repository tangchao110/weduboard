// 全局模型调用失败提醒弹窗：在任意 AI 任务（编排、识图、出题、配图、换一道、补知识点、知识图谱、题库导入等）
// 调用模型失败时，弹出不可忽略的清晰错误详情，支持一键复制错误信息或跳转「模型与路由」排查。
import { useEffect, useSyncExternalStore } from 'react';
import { ApiFailure, friendlyHint } from '../ai/api';
import { isHtmlPreview } from '../lib/backend';
import { ui } from './uiStore';

export interface ModelErrorNotice {
  /** 失败的任务名，例如「教研编排任务」「板书识别」「AI 出题」「AI 配图」 */
  task: string;
  /** 原始错误对象或错误消息 */
  error: unknown;
  /** 可选明细列表（例如批量导入时各失败文件及原因） */
  details?: string[];
  /** 可选附加排查提示 */
  hint?: string;
}

interface ActiveModelError {
  id: number;
  task: string;
  code: string;
  status: number;
  message: string;
  details: string[];
  hint: string;
  at: number;
}

const IGNORED_CODES = new Set(['ABORTED', 'JOB_CANCELLED', 'TUTORIAL']);

const CODE_LABELS: Record<string, string> = {
  MODEL_NOT_CONFIGURED: '未配置模型',
  IMAGE_MODEL_NOT_CONFIGURED: '未配置生图模型',
  VISION_NOT_SUPPORTED: '当前模型不支持识图',
  MODEL_UPSTREAM_ERROR: '模型服务返回错误',
  MODEL_TIMEOUT: '模型响应超时',
  MODEL_IDLE_TIMEOUT: '模型输出超时',
  MODEL_UPSTREAM_CANCELED: '模型网关中断请求',
  MODEL_OUTPUT_TRUNCATED: '模型输出被截断',
  MODEL_EMPTY_OUTPUT: '模型返回空内容',
  SCHEMA_INVALID: '模型输出格式异常',
  JOB_TIMEOUT: '任务总时长超时',
  RATE_LIMITED: '请求过于频繁',
  QUOTA_EXCEEDED: '额度已用尽',
  ACCESS_CODE_REQUIRED: '需要体验码',
  ACCESS_CODE_INVALID: '体验码无效',
  OFFLINE: '网络离线',
  NETWORK: '连接 AI 服务失败',
};

let seq = 0;
let current: ActiveModelError | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

function extractError(error: unknown): { code: string; status: number; message: string; aborted: boolean } {
  if (error instanceof DOMException && error.name === 'AbortError') {
    return { code: 'ABORTED', status: 0, message: '', aborted: true };
  }
  if (error instanceof ApiFailure) {
    return { code: error.code, status: error.status, message: error.message || '模型调用失败', aborted: IGNORED_CODES.has(error.code) };
  }
  if (error instanceof Error) {
    if (error.name === 'AbortError') return { code: 'ABORTED', status: 0, message: '', aborted: true };
    const extra = error as Error & { code?: unknown; status?: unknown };
    const code = typeof extra.code === 'string' ? extra.code : '';
    const status = typeof extra.status === 'number' ? extra.status : 0;
    return { code, status, message: error.message || String(error), aborted: IGNORED_CODES.has(code) };
  }
  if (error && typeof error === 'object') {
    const obj = error as { code?: unknown; status?: unknown; message?: unknown };
    const code = typeof obj.code === 'string' ? obj.code : '';
    const status = typeof obj.status === 'number' ? obj.status : 0;
    const message = typeof obj.message === 'string' && obj.message.trim() ? obj.message.trim() : String(error);
    return { code, status, message, aborted: IGNORED_CODES.has(code) };
  }
  const message = typeof error === 'string' ? error.trim() : String(error ?? '');
  return { code: '', status: 0, message: message || '模型调用失败', aborted: false };
}

function defaultHint(code: string): string {
  if (isHtmlPreview && ['MODEL_NOT_CONFIGURED', 'MODEL_UPSTREAM_ERROR', 'VISION_NOT_SUPPORTED', 'IMAGE_MODEL_NOT_CONFIGURED', 'ACCESS_CODE_REQUIRED', 'ACCESS_CODE_INVALID'].includes(code)) {
    return '请重试，或把这条错误信息发给提供试用文件的人。';
  }
  const fromApi = friendlyHint(code);
  if (fromApi) return fromApi;
  if (code === 'IMAGE_MODEL_NOT_CONFIGURED') return '请前往「设置 → 模型与路由」添加生图服务并绑定到生图槽位。';
  if (code === 'VISION_NOT_SUPPORTED') return '当前主模型不支持图片输入，请在「设置 → 模型与路由」中为「视觉识图」槽位绑定多模态模型。';
  if (code === 'MODEL_UPSTREAM_ERROR') return '可点击下方「检查模型设置」核对接口地址、API Key、账户余额或切换模型后重试。';
  return '';
}

function shouldOfferSettings(code: string): boolean {
  if (!code) return true;
  if (code === 'OFFLINE' || code === 'ACCESS_CODE_REQUIRED' || code === 'ACCESS_CODE_INVALID' || code === 'BAD_REQUEST') {
    return false;
  }
  return true;
}

/** 弹出全局模型错误提醒弹窗；用户主动取消（ABORTED / JOB_CANCELLED）会自动忽略。 */
export function showModelError(notice: ModelErrorNotice) {
  const parsed = extractError(notice.error);
  if (parsed.aborted) return;
  const details = (notice.details ?? []).map((s) => s.trim()).filter(Boolean);
  current = {
    id: ++seq,
    task: notice.task,
    code: parsed.code,
    status: parsed.status,
    message: parsed.message,
    details,
    hint: notice.hint?.trim() || defaultHint(parsed.code),
    at: Date.now(),
  };
  emit();
}

export function dismissModelError() {
  if (!current) return;
  current = null;
  emit();
}

export function ModelErrorHost({ notify }: { notify: (msg: string, kind?: 'info' | 'error') => void }) {
  const err = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );

  useEffect(() => {
    if (!err) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      dismissModelError();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [err]);

  if (!err) return null;

  const codeLabel = err.code ? CODE_LABELS[err.code] : '';
  const showSettings = !isHtmlPreview && shouldOfferSettings(err.code);

  const copyDetail = async () => {
    const lines = [
      `任务：${err.task}`,
      ...(err.code || err.status ? [`错误码：${[err.code, err.status ? `HTTP ${err.status}` : ''].filter(Boolean).join(' · ')}`] : []),
      `错误信息：${err.message}`,
      ...(err.details.length ? ['明细：', ...err.details.map((d) => `- ${d}`)] : []),
    ];
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      notify('已复制错误信息');
    } catch {
      notify('无法自动复制，请直接选中弹窗中的错误内容复制', 'error');
    }
  };

  return (
    <div
      className="choice-backdrop choice-backdrop--error"
      role="presentation"
      onPointerDown={(e) => e.target === e.currentTarget && dismissModelError()}
    >
      <div className="choice-dialog model-error-dialog" role="alertdialog" aria-modal="true" aria-labelledby="model-error-title">
        <div className="model-error-head">
          <span className="model-error-icon" aria-hidden="true">!</span>
          <div className="model-error-title-wrap">
            <h3 id="model-error-title">{err.task}失败</h3>
            {(codeLabel || err.code || err.status > 0) && (
              <div className="model-error-badges">
                {codeLabel && <span className="model-error-badge is-label">{codeLabel}</span>}
                {err.code && <span className="model-error-badge is-code">{err.code}</span>}
                {err.status > 0 && <span className="model-error-badge is-code">HTTP {err.status}</span>}
              </div>
            )}
          </div>
        </div>

        <div className="model-error-box" role="region" aria-label="具体错误信息">
          {err.message}
        </div>

        {err.details.length > 0 && (
          <ul className="choice-list model-error-list">
            {err.details.slice(0, 12).map((d, i) => (
              <li key={i}>{d}</li>
            ))}
            {err.details.length > 12 && <li>……共 {err.details.length} 条失败记录</li>}
          </ul>
        )}

        {err.hint && <p className="model-error-hint">{err.hint}</p>}

        <div className="actions">
          <button type="button" className="btn-ghost btn-sm" onClick={() => void copyDetail()}>
            复制错误信息
          </button>
          {showSettings && (
            <button
              type="button"
              className="btn-plain btn-sm"
              onClick={() => {
                dismissModelError();
                ui.openSettings('models');
              }}
            >
              检查模型设置
            </button>
          )}
          <button type="button" className="btn-primary btn-sm" onClick={dismissModelError}>
            我知道了
          </button>
        </div>
      </div>
    </div>
  );
}
