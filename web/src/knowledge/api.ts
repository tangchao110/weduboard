import { apiFetch } from '../lib/backend';
import { ApiFailure, getAccessCode } from '../ai/api';
import { getJson, sendJson } from '../persistence/api';
import type { SubjectId } from '../subjects/subjects';
export {
  KG_NODE_H,
  KG_NODE_W,
  KG_RELATIONS,
  KG_RELATION_META,
  type KgEdgeOrigin,
  type KgNodeStatus,
  type KgRelation,
  type KnowledgeGraphEdge,
  type KnowledgeGraphNode,
  type KnowledgeGraphSnapshot,
} from '../../../server/src/shared/knowledgeGraph.js';
import type { KgRelation, KnowledgeGraphEdge, KnowledgeGraphNode, KnowledgeGraphSnapshot } from '../../../server/src/shared/knowledgeGraph.js';

export type KnowledgeLibrarySource =
  | 'manual'
  | 'ai_generate'
  | 'ai_recognize'
  | 'ai_infer'
  | 'bank'
  | 'board'
  | 'catalog';

export interface GlobalKnowledgeItem {
  id: string;
  point: string;
  subject: SubjectId;
  grade: string;
  source: KnowledgeLibrarySource;
  note: string;
  pinned: boolean;
  usageCount: number;
  cardCount: number;
  bankCount: number;
  boardCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface BoardKnowledgeItem {
  boardId: string;
  point: string;
  subject: SubjectId;
  grade: string;
  source: KnowledgeLibrarySource | 'card';
  cardCount: number;
  inGlobal: boolean;
  createdAt: number;
  updatedAt: number;
}

function qs(params: Record<string, string | number | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === '') continue;
    sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

export function listGlobalKnowledge(filter: {
  subject?: SubjectId | '';
  source?: KnowledgeLibrarySource | '';
  q?: string;
  limit?: number;
} = {}): Promise<{ items: GlobalKnowledgeItem[]; total: number; subjectCounts: Record<string, number> }> {
  return getJson(`/knowledge-library${qs({ scope: 'global', subject: filter.subject || undefined, source: filter.source || undefined, q: filter.q?.trim() || undefined, limit: filter.limit })}`);
}

export function listBoardKnowledge(
  boardId: string,
  filter: { source?: string; q?: string } = {},
): Promise<{ items: BoardKnowledgeItem[]; total: number }> {
  return getJson(`/knowledge-library${qs({ scope: 'board', boardId, source: filter.source || undefined, q: filter.q?.trim() || undefined })}`);
}

export function upsertKnowledgeLibrary(input: {
  points: readonly string[];
  subject?: string;
  grade?: string;
  source?: KnowledgeLibrarySource;
  note?: string;
  boardId?: string;
  addToGlobal?: boolean;
  addToBoard?: boolean;
}): Promise<{ addedGlobal: number; addedBoard: number; points: string[] }> {
  return sendJson('/knowledge-library/upsert', 'POST', input);
}

export function updateGlobalKnowledge(
  id: string,
  patch: { point?: string; subject?: SubjectId; grade?: string; note?: string; pinned?: boolean },
): Promise<{ item: GlobalKnowledgeItem }> {
  return sendJson(`/knowledge-library/${encodeURIComponent(id)}`, 'PATCH', patch);
}

export function deleteGlobalKnowledge(id: string): Promise<{ deleted: boolean }> {
  return sendJson(`/knowledge-library/${encodeURIComponent(id)}`, 'DELETE');
}

export function bulkDeleteGlobalKnowledge(ids: readonly string[]): Promise<{ deleted: number }> {
  return sendJson('/knowledge-library/bulk-delete', 'POST', { ids });
}

export function updateBoardKnowledge(
  boardId: string,
  body: { oldPoint: string; point?: string; grade?: string },
): Promise<{ ok: boolean }> {
  return sendJson(`/knowledge-library/board/${encodeURIComponent(boardId)}`, 'PATCH', body);
}

export function deleteBoardKnowledge(boardId: string, points: readonly string[]): Promise<{ deleted: number }> {
  return sendJson(`/knowledge-library/board/${encodeURIComponent(boardId)}/delete`, 'POST', { points });
}

// ==================== 知识图谱 API ====================

export function getKnowledgeGraph(subject: SubjectId): Promise<KnowledgeGraphSnapshot> {
  return getJson(`/knowledge-graph${qs({ subject })}`);
}

export function updateKnowledgeGraphNode(
  id: string,
  patch: { cluster?: string; x?: number | null; y?: number | null; pinnedPos?: boolean; status?: 'pending' | 'linked' },
): Promise<{ node: KnowledgeGraphNode }> {
  return sendJson(`/knowledge-graph/nodes/${encodeURIComponent(id)}`, 'PATCH', patch);
}

export function batchUpdateKnowledgeGraphPositions(
  items: readonly { id: string; x: number; y: number; pinnedPos?: boolean }[],
): Promise<{ updated: number }> {
  return sendJson('/knowledge-graph/positions', 'POST', { items });
}

export function upsertKnowledgeGraphEdge(input: {
  fromId: string;
  toId: string;
  relation: KgRelation;
  label?: string;
  weight?: number;
}): Promise<{ edge: KnowledgeGraphEdge }> {
  return sendJson('/knowledge-graph/edges', 'POST', input);
}

export function updateKnowledgeGraphEdge(
  id: string,
  patch: { relation?: KgRelation; label?: string; weight?: number; reverse?: boolean },
): Promise<{ edge: KnowledgeGraphEdge }> {
  return sendJson(`/knowledge-graph/edges/${encodeURIComponent(id)}`, 'PATCH', patch);
}

export function deleteKnowledgeGraphEdge(id: string): Promise<{ deleted: boolean }> {
  return sendJson(`/knowledge-graph/edges/${encodeURIComponent(id)}`, 'DELETE');
}

export function autoLayoutKnowledgeGraph(subject: SubjectId, respectPinned = false): Promise<KnowledgeGraphSnapshot> {
  return sendJson('/knowledge-graph/layout', 'POST', { subject, respectPinned });
}

export interface BuildKnowledgeGraphResult {
  snapshot: KnowledgeGraphSnapshot;
  usedAi: boolean;
  clustersUpdated: number;
  edgesAdded: number;
  nodesLinked: number;
  targetCount: number;
}

export async function buildKnowledgeGraph(
  input: { subject: SubjectId; mode: 'incremental' | 'rebuild' },
  signal?: AbortSignal,
): Promise<BuildKnowledgeGraphResult> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const code = getAccessCode();
  if (code) headers['X-Access-Code'] = code;
  let res: Response;
  try {
    res = await apiFetch('/api/knowledge/graph/build', {
      method: 'POST',
      headers,
      body: JSON.stringify(input),
      signal,
      cache: 'no-store',
    });
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw new ApiFailure('ABORTED', '已取消');
    throw new ApiFailure('NETWORK', navigator.onLine ? '无法连接 AI 服务，请稍后重试。' : '当前处于离线状态，AI 构建知识图谱需要网络。');
  }
  if (!res.ok) {
    let code = `HTTP_${res.status}`;
    let msg = `AI 构建知识图谱失败（HTTP ${res.status}）`;
    try {
      const j = (await res.json()) as { error?: { code?: string; message?: string } };
      if (j?.error?.code) code = j.error.code;
      if (j?.error?.message) msg = j.error.message;
    } catch {
      /* ignore */
    }
    throw new ApiFailure(code, msg, res.status);
  }
  return (await res.json()) as BuildKnowledgeGraphResult;
}
