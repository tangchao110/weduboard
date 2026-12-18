// 前端 → 自家后端 /api。前端不持有任何模型密钥；只可能携带老师输入的体验码。
import { store } from '../board/store';
import { apiFetch, htmlPreviewCode, isHtmlPreview } from '../lib/backend';
import type { ConfirmedUnderstanding, GenParams, HealthInfo, Question, Recognition, UsageInfo } from './types';
import type { FigureSpec } from '../figures/ai/dsl';

export class ApiFailure extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 0) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const CODE_KEY = 'wb:accessCode';
export function getAccessCode() {
  if (isHtmlPreview) return htmlPreviewCode;
  try {
    return localStorage.getItem(CODE_KEY) ?? '';
  } catch {
    return '';
  }
}
export function setAccessCode(code: string) {
  if (isHtmlPreview) return;
  try {
    if (code) localStorage.setItem(CODE_KEY, code);
    else localStorage.removeItem(CODE_KEY);
  } catch {
    /* ignore */
  }
}

/** 演示教程白板上一律禁止识别/出题/生图请求（双保险：教程逻辑本身也不会调用）。 */
function assertNotTutorial() {
  if (store.board.tutorial) throw new ApiFailure('TUTORIAL', '演示教程中不会发送任何识别/出题请求。');
}

function headers(): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json' };
  const code = getAccessCode();
  if (code) h['X-Access-Code'] = code;
  return h;
}

function networkFailure(e: unknown): ApiFailure {
  if (e instanceof DOMException && e.name === 'AbortError') return new ApiFailure('ABORTED', '已取消');
  if (e instanceof ApiFailure) return e;
  if (!navigator.onLine) return new ApiFailure('OFFLINE', '当前处于离线状态，AI 出题需要网络。白板可继续正常使用。');
  return new ApiFailure('NETWORK', '无法连接 AI 服务（后端未启动或网络中断）。白板可继续正常使用。');
}

async function readError(res: Response): Promise<ApiFailure> {
  try {
    const j = await res.json();
    if (j?.error?.code) return new ApiFailure(j.error.code, j.error.message ?? '请求失败', res.status);
  } catch {
    /* ignore */
  }
  if (res.status === 502 || res.status === 504 || res.status === 503)
    return new ApiFailure('NETWORK', `AI 服务暂不可用（HTTP ${res.status}）。`, res.status);
  return new ApiFailure('HTTP_' + res.status, `请求失败（HTTP ${res.status}）`, res.status);
}

export async function getHealth(): Promise<HealthInfo> {
  try {
    const res = await apiFetch('/api/health', { signal: AbortSignal.timeout(5000), cache: 'no-store' });
    if (!res.ok) throw await readError(res);
    const j = (await res.json()) as HealthInfo;
    if (typeof j?.modelConfigured !== 'boolean') throw new ApiFailure('NETWORK', '无法连接 AI 服务（响应异常）。');
    return j;
  } catch (e) {
    throw networkFailure(e);
  }
}

export interface LatestVersionInfo {
  ok: boolean;
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  releaseUrl: string;
}

export async function checkLatestVersion(): Promise<LatestVersionInfo | null> {
  try {
    const res = await apiFetch('/api/version/latest', { signal: AbortSignal.timeout(5000), cache: 'no-store' });
    if (!res.ok) return null;
    return (await res.json()) as LatestVersionInfo;
  } catch {
    return null;
  }
}

export async function getUsage(): Promise<UsageInfo> {
  try {
    const res = await apiFetch('/api/usage', { headers: headers(), cache: 'no-store' });
    if (!res.ok) throw await readError(res);
    return res.json();
  } catch (e) {
    throw networkFailure(e);
  }
}

export interface RecognizeInput {
  requestId: string;
  image: string;
  snapshot: { width: number; height: number };
  regions: { id: string; bbox: [number, number, number, number]; elementCount: number }[];
  hints?: { subject?: string; grade?: string };
}

export async function recognize(input: RecognizeInput, signal: AbortSignal): Promise<Recognition> {
  assertNotTutorial();
  try {
    const res = await apiFetch('/api/recognize', { method: 'POST', headers: headers(), body: JSON.stringify(input), signal });
    if (!res.ok) throw await readError(res);
    return (await res.json()) as Recognition;
  } catch (e) {
    throw networkFailure(e);
  }
}

export async function cancelJob(jobId: string) {
  try {
    await apiFetch(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', headers: headers(), body: '{}' });
  } catch {
    /* 服务端也会清理断开连接或停止轮询的任务。 */
  }
}

export interface GenerateInput {
  idempotencyKey: string;
  recognitionId?: string;
  image?: string;
  /** 从板书出题 */
  confirmed?: ConfirmedUnderstanding;
  /** 基于已有题继续出题（与 confirmed 二选一） */
  branch?: BranchRequest;
  /** 按知识点出题 / 综合题 */
  compose?: import('./compose').ComposeRequest;
  /** 从题库出题 */
  bank?: { ids: string[]; mode: 'variant' | 'synthesis' | 'style' };
  /** 附带的题库母题参考 */
  bankRefs?: { ids?: string[]; autoMatch?: boolean };
  params: GenParams;
  avoidStems?: string[];
}

export interface BranchRequest {
  question: { type: Question['type']; stem: string; options: Question['options']; knowledgePoints: string[] };
  figureConditions: string;
  adoptedAssumptions: string[];
  rejectedAssumptions: string[];
  depth: number;
}

export type GenEvent =
  | { event: 'job'; data: { jobId: string } }
  | { event: 'progress'; data: { stage: string; index: number; total: number; message: string } }
  | { event: 'question'; data: { index: number; question: Question; autoFigure?: FigureResponse } }
  | { event: 'warning'; data: { index?: number; message: string } }
  | { event: 'done'; data: { count: number; repaired?: number; figured?: number } }
  | { event: 'error'; data: { code: string; message: string } };

const PREVIEW_POLL_INTERVAL_MS = 1000;

function waitForPreviewPoll(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new ApiFailure('ABORTED', '已取消'));
  return new Promise((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer);
      reject(new ApiFailure('ABORTED', '已取消'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, PREVIEW_POLL_INTERVAL_MS);
    signal.addEventListener('abort', cancel, { once: true });
  });
}

async function requestPreviewJob<T>(path: string, options: RequestInit, signal: AbortSignal): Promise<T> {
  const starting = options.method === 'POST';
  for (let retries = 2; ; retries--) {
    if (signal.aborted) throw new ApiFailure('ABORTED', '已取消');
    const request = new AbortController();
    const cancel = () => request.abort();
    signal.addEventListener('abort', cancel, { once: true });
    const timeout = setTimeout(cancel, starting ? 25_000 : 10_000);
    try {
      const response = await apiFetch(path, { ...options, cache: 'no-store', signal: request.signal });
      if (!response.ok) throw await readError(response);
      if (response.status !== (starting ? 202 : 200)) {
        void response.body?.cancel().catch(() => {});
        throw new ApiFailure('PREVIEW_UPDATE_REQUIRED', '试用后台尚未启用断线恢复，请联系试用版提供者。');
      }
      return await response.json() as T;
    } catch (error) {
      if (signal.aborted) throw new ApiFailure('ABORTED', '已取消');
      const failure = request.signal.aborted ? new ApiFailure('NETWORK', '获取出题进度超时，请稍后重试。') : networkFailure(error);
      if (!retries || !['NETWORK', 'OFFLINE'].includes(failure.code)) throw failure;
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', cancel);
    }
    // 沿用原出题请求的幂等键，或从相同游标续读，避免重新计费或重复落题。
    await waitForPreviewPoll(signal);
  }
}

async function generatePreview(input: GenerateInput, signal: AbortSignal, onEvent: (e: GenEvent) => void): Promise<void> {
  const start = await requestPreviewJob<{ jobId: string } | null>('/api/generate', {
    method: 'POST',
    headers: { ...headers(), Accept: 'application/json' },
    body: JSON.stringify(input),
  }, signal);
  if (typeof start?.jobId !== 'string' || !start.jobId) throw new ApiFailure('NETWORK', '试用后台未返回出题任务。');
  const { jobId } = start;
  if (signal.aborted) {
    void cancelJob(jobId);
    throw new ApiFailure('ABORTED', '已取消');
  }
  onEvent({ event: 'job', data: { jobId } });
  const path = `/api/jobs/${encodeURIComponent(jobId)}`;
  let after = 0;
  try {
    for (;;) {
      const batch = await requestPreviewJob<{ events: GenEvent[]; next: number } | null>(`${path}?after=${after}`, {}, signal);
      if (!Array.isArray(batch?.events) || batch.next !== after + batch.events.length) {
        throw new ApiFailure('NETWORK', '试用后台返回的出题进度异常。');
      }
      for (const event of batch.events) {
        if (signal.aborted) throw new ApiFailure('ABORTED', '已取消');
        if (event.event === 'job') continue;
        if (event.event === 'error') throw new ApiFailure(event.data.code, event.data.message);
        onEvent(event);
        if (event.event === 'done') return;
      }
      after = batch.next;
      await waitForPreviewPoll(signal);
    }
  } catch (error) {
    if (error instanceof ApiFailure && ['NETWORK', 'OFFLINE'].includes(error.code)) void cancelJob(jobId);
    throw error;
  }
}

/** 逐个回调出题事件。单文件版用短请求读取进度，其他版本仍用 SSE。 */
export async function generateStream(input: GenerateInput, signal: AbortSignal, onEvent: (e: GenEvent) => void): Promise<void> {
  assertNotTutorial();
  if (isHtmlPreview) return generatePreview(input, signal, onEvent);
  let res: Response;
  try {
    res = await apiFetch('/api/generate', { method: 'POST', headers: headers(), body: JSON.stringify(input), signal });
  } catch (e) {
    throw networkFailure(e);
  }
  if (!res.ok || !res.body) throw await readError(res);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let finished = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        let ev = 'message';
        const data: string[] = [];
        for (const line of chunk.split('\n')) {
          if (line.startsWith('event:')) ev = line.slice(6).trim();
          else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
        }
        if (!data.length) continue;
        const parsed = JSON.parse(data.join('\n'));
        if (ev === 'error') {
          finished = true;
          throw new ApiFailure(parsed.code ?? 'ERROR', parsed.message ?? '出题失败');
        }
        if (ev === 'done') finished = true;
        onEvent({ event: ev, data: parsed } as GenEvent);
      }
    }
  } catch (e) {
    throw networkFailure(e);
  }
  if (!finished) throw new ApiFailure('NETWORK', '连接中断，已保留已生成的完整题目。');
}

export interface FigureRequestInput {
  parentSpec?: FigureSpec;
  referenceImage?: string;
  referenceKind?: 'parent';
  requestId: string;
  target: 'stem' | 'explanation';
  question: { type: Question['type']; stem: string; options: Question['options']; answer: string; explanation: string; knowledgePoints: string[] };
  subject: string;
  grade: string;
  figureConditions: string;
  instruction: string;
  /** 上一版绘图描述（调整时） */
  previous?: FigureSpec;
}

export interface FigureResponse {
  cannotDraw: boolean;
  reason: string;
  summary: string;
  assumptions: string[];
  spec?: unknown;
  issues: { level: 'strict' | 'info'; message: string }[];
}

/** AI 生图（规则矢量图）：返回绘图描述（JSON），由前端校验与渲染。 */
export async function generateFigure(input: FigureRequestInput, signal: AbortSignal): Promise<FigureResponse> {
  assertNotTutorial();
  try {
    const res = await apiFetch('/api/figure', { method: 'POST', headers: headers(), body: JSON.stringify(input), signal });
    if (!res.ok) throw await readError(res);
    return (await res.json()) as FigureResponse;
  } catch (e) {
    throw networkFailure(e);
  }
}

export type ImageFigureAspect = '4:3' | '1:1' | '16:9';

export interface ImageFigureRequestInput {
  referenceImage?: string;
  referenceKind?: 'parent';
  requestId: string;
  target: 'stem' | 'explanation';
  question: { type: Question['type']; stem: string; options: Question['options']; answer: string; explanation: string; knowledgePoints: string[] };
  subject: string;
  grade: string;
  figureConditions: string;
  instruction: string;
  aspect?: ImageFigureAspect;
}

export interface ImageFigureResponse {
  imageDataUrl: string;
  prompt: string;
  model: string;
  summary: string;
}

/** AI 生图（生图模型）：调用已配置的图像生成模型，直接返回高清配图。 */
export async function generateImageFigure(input: ImageFigureRequestInput, signal: AbortSignal): Promise<ImageFigureResponse> {
  assertNotTutorial();
  try {
    const res = await apiFetch('/api/figure/image', { method: 'POST', headers: headers(), body: JSON.stringify(input), signal });
    if (!res.ok) throw await readError(res);
    return (await res.json()) as ImageFigureResponse;
  } catch (e) {
    throw networkFailure(e);
  }
}

/** 手绘转图：发送草图快照与图旁文字，返回绘图描述（同 AI 生图的校验与渲染）。 */
export async function generateSketchFigure(input: import('../figures/ai/boardFigure').SketchRequestInput, signal: AbortSignal): Promise<FigureResponse> {
  assertNotTutorial();
  try {
    const res = await apiFetch('/api/figure/sketch', { method: 'POST', headers: headers(), body: JSON.stringify(input), signal });
    if (!res.ok) throw await readError(res);
    return (await res.json()) as FigureResponse;
  } catch (e) {
    throw networkFailure(e);
  }
}

/** 补全知识点：为没有知识点的题目推断 1–4 个（只发题干与选项）。 */
export async function inferKnowledge(
  input: { requestId: string; subject: string; grade: string; known: string[]; questions: { id: string; type: Question['type']; stem: string; options: Question['options'] }[] },
  signal: AbortSignal,
): Promise<{ id: string; knowledgePoints: string[] }[]> {
  assertNotTutorial();
  try {
    const res = await apiFetch('/api/knowledge', { method: 'POST', headers: headers(), body: JSON.stringify(input), signal });
    if (!res.ok) throw await readError(res);
    return ((await res.json()) as { items: { id: string; knowledgePoints: string[] }[] }).items;
  } catch (e) {
    throw networkFailure(e);
  }
}

/** 把错误码翻译为对老师友好的提示（服务端 message 已是中文，这里只补充操作建议）。 */
export function friendlyHint(code: string): string {
  switch (code) {
    case 'MODEL_NOT_CONFIGURED':
      return '这是部署配置问题，白板功能不受影响。';
    case 'ACCESS_CODE_REQUIRED':
    case 'ACCESS_CODE_INVALID':
      return '请在下方输入体验码。';
    case 'QUOTA_EXCEEDED':
    case 'RATE_LIMITED':
      return '可稍后再试。';
    case 'SCHEMA_INVALID':
      return '可直接重试，或补充说明后再生成。';
    case 'MODEL_TIMEOUT':
    case 'MODEL_IDLE_TIMEOUT':
    case 'JOB_TIMEOUT':
      return '模型太慢：可以重试，或请管理员调大超时（WEDUBOARD_MODEL_TIMEOUT_MS / WEDUBOARD_MODEL_IDLE_TIMEOUT_MS）、换用更快的模型。';
    case 'MODEL_UPSTREAM_CANCELED':
      return '这不是你取消的，是模型网关中断了请求。可以重试；经常出现时请管理员调大网关超时或换用更快的模型。';
    case 'MODEL_OUTPUT_TRUNCATED':
    case 'MODEL_EMPTY_OUTPUT':
      return '模型的输出上限不够（推理模型的思考也计入）：可以重试，或请管理员调大 WEDUBOARD_AI_MAX_TOKENS / WEDUBOARD_AI_REASONING_HEADROOM。';
    default:
      return '';
  }
}
