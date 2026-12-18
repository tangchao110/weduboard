import { apiFetch } from '../lib/backend';
import { ApiFailure, getAccessCode } from '../ai/api';
import type { VisionCapability } from '../ai/types';
import { store } from '../board/store';
import { getJson, sendJson } from '../persistence/api';
import type {
  BankExtractResult,
  BankFilter,
  BankImportConfig,
  BankImportItem,
  BankImportJob,
  BankImportScanResult,
  BankListResult,
  BankOrigin,
  BankPickResult,
  BankQuestion,
} from './types';

function qs(params: Record<string, string | number | boolean | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === '' || v === false) continue;
    sp.set(k, v === true ? '1' : String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

export function listBank(filter: BankFilter = {}): Promise<BankListResult> {
  return getJson<BankListResult>(`/bank${qs(filter as Record<string, string | number | boolean | undefined>)}`);
}

export function matchBank(opts: { subject?: string; grade?: string; points?: string[]; type?: string; difficulty?: string; limit?: number }): Promise<{ items: BankQuestion[] }> {
  return getJson<{ items: BankQuestion[] }>(
    `/bank/match${qs({
      subject: opts.subject,
      grade: opts.grade,
      points: opts.points?.length ? opts.points.join(',') : undefined,
      type: opts.type,
      difficulty: opts.difficulty,
      limit: opts.limit,
    })}`,
  );
}

export function pickBank(opts: {
  origin?: BankOrigin | '';
  subject?: string;
  grade?: string;
  points?: string[];
  types: string[];
  typeMix?: Partial<Record<string, number>>;
  difficulty?: string;
  count: number;
  reviewedOnly?: boolean;
  excludeIds?: string[];
}): Promise<BankPickResult> {
  const { origin, ...rest } = opts;
  return sendJson<BankPickResult>('/bank/pick', 'POST', { ...rest, ...(origin ? { origin } : {}) });
}

export async function extractBankFromImage(
  input: { requestId: string; image: string; allowLocalOcr?: boolean; hints?: { subject?: string; grade?: string; difficulty?: string } },
  signal: AbortSignal,
): Promise<BankExtractResult> {
  if (store.board.tutorial) throw new ApiFailure('TUTORIAL', '演示教程中不会发送识别请求。');
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const code = getAccessCode();
  if (code) headers['X-Access-Code'] = code;
  let res: Response;
  try {
    res = await apiFetch('/api/bank/extract', { method: 'POST', headers, body: JSON.stringify(input), signal });
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw new ApiFailure('ABORTED', '已取消');
    throw new ApiFailure('NETWORK', navigator.onLine ? '无法连接 AI 服务，请稍后重试。' : '当前处于离线状态，图片识别需要网络。');
  }
  if (!res.ok) {
    try {
      const j = (await res.json()) as { error?: { code?: string; message?: string } };
      if (j?.error?.code) throw new ApiFailure(j.error.code, j.error.message ?? '识别失败', res.status);
    } catch (err) {
      if (err instanceof ApiFailure) throw err;
    }
    throw new ApiFailure(`HTTP_${res.status}`, `识别失败（HTTP ${res.status}）`, res.status);
  }
  return (await res.json()) as BankExtractResult;
}

export function putBankQuestion(item: BankQuestion): Promise<{ id: string; created: boolean; updatedAt: number }> {
  return sendJson(`/bank/${encodeURIComponent(item.id)}`, 'PUT', item);
}

export function bulkPutBankQuestions(items: BankQuestion[]): Promise<{ added: number; updated: number; invalid: number }> {
  return sendJson('/bank/bulk', 'POST', { items });
}

export function deleteBankQuestion(id: string): Promise<{ deleted: boolean }> {
  return sendJson(`/bank/${encodeURIComponent(id)}`, 'DELETE');
}

export function bumpBankUsage(ids: string[]): Promise<{ ok: boolean }> {
  if (!ids.length) return Promise.resolve({ ok: true });
  return sendJson('/bank/usage', 'POST', { ids });
}

export async function listBankAssetIds(): Promise<string[]> {
  const res = await getJson<{ ids: string[] }>('/bank/assets');
  return res.ids;
}

// ==================== 文件夹批量导入与断点续读 API ====================

async function bankImportFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const code = getAccessCode();
  if (code) headers.set('X-Access-Code', code);
  let res: Response;
  try {
    res = await apiFetch(`/api/bank/import-jobs${path}`, { ...init, headers, cache: 'no-store' });
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw new ApiFailure('ABORTED', '已取消');
    throw new ApiFailure('NETWORK', '无法连接本地服务，请稍后重试。');
  }
  if (!res.ok) {
    try {
      const j = (await res.json()) as { error?: { code?: string; message?: string } };
      if (j?.error?.code) throw new ApiFailure(j.error.code, j.error.message ?? '请求失败', res.status);
    } catch (err) {
      if (err instanceof ApiFailure) throw err;
    }
    throw new ApiFailure(`HTTP_${res.status}`, `请求失败（HTTP ${res.status}）`, res.status);
  }
  return (await res.json()) as T;
}

export function listBankImportJobs(): Promise<{ jobs: BankImportJob[]; runningIds: string[]; visionCapability?: VisionCapability }> {
  return bankImportFetch('');
}

export function getBankImportJob(jobId: string): Promise<{ job: BankImportJob; items: BankImportItem[]; running: boolean; visionCapability?: VisionCapability }> {
  return bankImportFetch(`/${encodeURIComponent(jobId)}`);
}

export function scanLocalBankFolder(input: {
  rootPath: string;
  skipPreviouslyImported?: boolean;
  config?: Partial<BankImportConfig>;
}): Promise<BankImportScanResult> {
  return bankImportFetch('/scan', {
    method: 'POST',
    body: JSON.stringify({ mode: 'local_dir', ...input }),
  });
}

export function scanBrowserBankFolder(input: {
  folderName: string;
  skipPreviouslyImported?: boolean;
  config?: Partial<BankImportConfig>;
  files: { relPath: string; fileHash: string; fileSize: number; mtimeMs: number }[];
}): Promise<BankImportScanResult> {
  return bankImportFetch('/scan', {
    method: 'POST',
    body: JSON.stringify({ mode: 'browser_upload', ...input }),
  });
}

export function patchBankImportJob(
  jobId: string,
  patch: { config?: Partial<BankImportConfig>; selectedItemIds?: string[] },
): Promise<{ job: BankImportJob; items: BankImportItem[] }> {
  return bankImportFetch(`/${encodeURIComponent(jobId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export function startBankImportJob(jobId: string): Promise<{ job: BankImportJob; running: boolean }> {
  return bankImportFetch(`/${encodeURIComponent(jobId)}/start`, { method: 'POST', body: '{}' });
}

export function pauseBankImportJob(jobId: string): Promise<{ job: BankImportJob; running: boolean }> {
  return bankImportFetch(`/${encodeURIComponent(jobId)}/pause`, { method: 'POST', body: '{}' });
}

export function cancelBankImportJob(
  jobId: string,
  opts?: { rollback?: boolean },
): Promise<{ job: BankImportJob; items: BankImportItem[]; deletedQuestions: number; deletedAssets: number; running: boolean }> {
  return bankImportFetch(`/${encodeURIComponent(jobId)}/cancel`, {
    method: 'POST',
    body: JSON.stringify({ rollback: Boolean(opts?.rollback) }),
  });
}

export function retryBankImportFailed(
  jobId: string,
  opts?: { itemIds?: string[]; autoStart?: boolean },
): Promise<{ resetCount: number; job: BankImportJob; items: BankImportItem[]; running: boolean }> {
  return bankImportFetch(`/${encodeURIComponent(jobId)}/retry-failed`, {
    method: 'POST',
    body: JSON.stringify(opts ?? {}),
  });
}

export function uploadBankImportItem(
  jobId: string,
  payload: { itemId: string; contentBase64: string; auxAssets?: Record<string, string> },
  signal?: AbortSignal,
): Promise<{ item: BankImportItem; job: BankImportJob }> {
  return bankImportFetch(`/${encodeURIComponent(jobId)}/upload-item`, {
    method: 'POST',
    body: JSON.stringify(payload),
    signal,
  });
}

export function listBankImportJobQuestions(jobId: string, relPath?: string): Promise<{ items: BankQuestion[] }> {
  return bankImportFetch(`/${encodeURIComponent(jobId)}/questions${qs({ relPath })}`);
}

export function rollbackBankImportJob(
  jobId: string,
): Promise<{ deletedQuestions: number; deletedAssets: number; job: BankImportJob; items: BankImportItem[] }> {
  return bankImportFetch(`/${encodeURIComponent(jobId)}/rollback`, { method: 'POST', body: '{}' });
}

export function deleteBankImportJob(jobId: string): Promise<{ deleted: boolean }> {
  return bankImportFetch(`/${encodeURIComponent(jobId)}`, { method: 'DELETE' });
}

export type BankImportSseEvent =
  | { event: 'snapshot'; data: { job: BankImportJob; items: BankImportItem[]; running: boolean } }
  | { event: 'job_status'; data: BankImportJob }
  | { event: 'job_done'; data: BankImportJob }
  | { event: 'item_update'; data: BankImportItem }
  | { event: 'item_progress'; data: BankImportItem };

/** 订阅文件夹导入任务的 SSE 实时进度流（使用 fetch 以兼容体验码与桌面令牌注入）。 */
export function subscribeBankImportEvents(jobId: string, onEvent: (ev: BankImportSseEvent) => void): () => void {
  const ac = new AbortController();
  const headers: Record<string, string> = { Accept: 'text/event-stream' };
  const code = getAccessCode();
  if (code) headers['X-Access-Code'] = code;

  void (async () => {
    try {
      const res = await apiFetch(`/api/bank/import-jobs/${encodeURIComponent(jobId)}/events`, {
        headers,
        cache: 'no-store',
        signal: ac.signal,
      });
      if (!res.ok || !res.body) return;
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let evName = '';
      let dataLines: string[] = [];

      const flush = () => {
        if (!dataLines.length) {
          evName = '';
          return;
        }
        const raw = dataLines.join('\n');
        dataLines = [];
        const name = evName;
        evName = '';
        try {
          const data = JSON.parse(raw) as unknown;
          if (name === 'snapshot' || name === 'job_status' || name === 'job_done' || name === 'item_update' || name === 'item_progress') {
            onEvent({ event: name, data } as BankImportSseEvent);
          }
        } catch {
          /* ignore malformed event */
        }
      };

      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        buf += dec.decode(part.value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).replace(/\r$/, '');
          buf = buf.slice(nl + 1);
          if (line === '') flush();
          else if (line.startsWith('event:')) evName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
        }
      }
      flush();
    } catch {
      /* aborted or network closed */
    }
  })();

  return () => ac.abort();
}
