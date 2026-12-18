// 浏览器 IndexedDB。自 SQLite 存储上线起，它不再是数据的「正本」（正本在服务器 SQLite，见 storage.ts / docs/STORAGE.md），只承担：
//   1. 旧版数据来源：首次运行新版时整体导入服务器（migrateLocal.ts），导入成功前绝不删除；
//   2. 离线镜像：服务器暂时连不上时读写这里，界面照常可用；
//   3. 待同步队列 outbox：离线期间的改动按顺序排队，服务器恢复后自动补发。
//
// 版本历史（升级只新增对象库，绝不删除或清空已有数据）：
//   1：boards、snapshots、meta
//   2：新增 papers（组卷，keyPath id）
//   3：新增 assets（插图本体 Blob，keyPath id）。板书元素只存 assetId，撤销历史与板书 JSON 中不含图片数据
//   4：新增 outbox（待同步到服务器的改动，keyPath key：同一对象的多次改动合并为最后一次）
import { inferBoardSubject } from '../subjects/subjects';
import type { Board } from '../board/store';
import type { ExamPaper } from '../exam/types';
import { htmlPreviewCacheNamespace } from '../lib/backend';

const DB_NAME = htmlPreviewCacheNamespace ? `weduboard-html-${htmlPreviewCacheNamespace}` : 'weduboard';
const DB_VERSION = 4;
const BOARDS = 'boards';
const SNAPSHOTS = 'snapshots';
const META = 'meta';
const PAPERS = 'papers';
const ASSETS = 'assets';
const OUTBOX = 'outbox';

/** 插图资源记录。blob 在极少数不支持存 Blob 的环境下退化为 ArrayBuffer。 */
export interface AssetRecord {
  id: string;
  blob: Blob | ArrayBuffer;
  mime: string;
  width: number;
  height: number;
  bytes: number;
  createdAt: number;
}

/** 等待数据库打开的上限。超时只让本次调用失败，底层打开请求继续等待，不会重复排队。 */
export const OPEN_TIMEOUT_MS = 2500;
const BLOCKED_GRACE_MS = 800;

export class DbUnavailableError extends Error {
  constructor(
    message: string,
    readonly reason: 'blocked' | 'timeout' | 'unsupported' | 'failed',
  ) {
    super(message);
    this.name = 'DbUnavailableError';
  }
}

const BLOCKED_MSG =
  '本地数据库正在升级，但被另一个仍打开的旧版 WeduBoard 标签页占用。请关闭或刷新其他 WeduBoard 标签页，然后点「重试读取」。你的板书仍完整保存在本机。';

// 同一时刻只保留一个底层 open 请求。
// 旧实现在 blocked 时 reject 并丢弃该请求，但请求本身仍在浏览器的连接队列里等待；
// 之后每次 open 都排在它后面、收不到任何事件，导致启动永远停在「正在读取」。
let conn: Promise<IDBDatabase> | null = null;
let blocked = false;
const blockedWaiters = new Set<() => void>();

function startOpen(): Promise<IDBDatabase> {
  if (conn) return conn;
  const p: Promise<IDBDatabase> = new Promise((resolve, reject) => {
    if (!('indexedDB' in globalThis) || !globalThis.indexedDB) {
      reject(new DbUnavailableError('当前浏览器不支持 IndexedDB，无法本地保存', 'unsupported'));
      return;
    }
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (e) {
      reject(new DbUnavailableError(`打开本地数据库失败：${e instanceof Error ? e.message : String(e)}`, 'failed'));
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(BOARDS)) db.createObjectStore(BOARDS, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(SNAPSHOTS)) db.createObjectStore(SNAPSHOTS);
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META);
      // v2：组卷。只新增，不触碰已有板书
      if (!db.objectStoreNames.contains(PAPERS)) db.createObjectStore(PAPERS, { keyPath: 'id' });
      // v3：插图资源。只新增，不触碰已有板书与试卷
      if (!db.objectStoreNames.contains(ASSETS)) db.createObjectStore(ASSETS, { keyPath: 'id' });
      // v4：待同步队列。只新增
      if (!db.objectStoreNames.contains(OUTBOX)) db.createObjectStore(OUTBOX, { keyPath: 'key' });
    };
    req.onsuccess = () => {
      blocked = false;
      const db = req.result;
      const drop = () => {
        if (conn === p) conn = null;
      };
      // 其他标签页需要升级数据库时，主动关闭本连接（下次操作自动重开）
      db.onversionchange = () => {
        db.close();
        drop();
      };
      db.onclose = drop;
      resolve(db);
    };
    req.onerror = () => {
      blocked = false;
      reject(new DbUnavailableError(`打开本地数据库失败：${req.error?.message ?? '未知错误'}`, 'failed'));
    };
    // 不 reject：请求仍然有效，占用方关闭后会自动继续升级并成功。等待中的调用由超时/blocked 通知各自失败。
    req.onblocked = () => {
      blocked = true;
      for (const w of [...blockedWaiters]) w();
    };
  });
  conn = p;
  p.catch(() => {
    if (conn === p) conn = null;
  });
  return p;
}

/**
 * 不设超时地等待底层 open 请求完成（例如占用方关闭后升级终于完成）。
 * 用于临时画布模式下「数据库稍后可读时自动恢复」，不会新增排队请求。
 */
export function whenDbOpen(): Promise<void> {
  return startOpen().then(() => undefined);
}

/** 本地数据库是否正被旧连接阻塞升级（供界面提示）。 */
export const isDbBlocked = () => blocked;

function openDb(timeoutMs = OPEN_TIMEOUT_MS): Promise<IDBDatabase> {
  const p = startOpen();
  return new Promise<IDBDatabase>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      blockedWaiters.delete(onBlocked);
      fn();
    };
    // 升级被阻塞时稍等片刻再失败：占用方可能刚刚关闭，升级马上就会完成
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const onBlocked = () => {
      blockedWaiters.delete(onBlocked);
      graceTimer = setTimeout(() => finish(() => reject(new DbUnavailableError(BLOCKED_MSG, 'blocked'))), BLOCKED_GRACE_MS);
    };
    const timer = setTimeout(
      () =>
        finish(() =>
          reject(
            blocked
              ? new DbUnavailableError(BLOCKED_MSG, 'blocked')
              : new DbUnavailableError('打开本地数据库超时。请关闭其他 WeduBoard 标签页后点「重试读取」；你的板书仍保存在本机。', 'timeout'),
          ),
        ),
      timeoutMs,
    );
    if (blocked) onBlocked();
    else blockedWaiters.add(onBlocked);
    p.then(
      (db) => finish(() => resolve(db)),
      (e) => finish(() => reject(e)),
    );
  });
}

function runTx<T>(db: IDBDatabase, storeName: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = db.transaction(storeName, mode);
    const s = t.objectStore(storeName);
    const req = fn(s);
    let result: T;
    if (req) req.onsuccess = () => (result = req.result);
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error ?? new Error('本地数据库操作失败'));
    t.onabort = () => reject(t.error ?? new Error('本地数据库操作被中止（可能是存储空间不足）'));
  });
}

async function tx<T>(storeName: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T> {
  const db = await openDb();
  try {
    return await runTx(db, storeName, mode, fn);
  } catch (e) {
    // 连接刚被 versionchange 关闭：重开一次再试
    if (e instanceof Error && e.name === 'InvalidStateError') {
      if (conn) conn = null;
      return runTx(await openDb(), storeName, mode, fn);
    }
    throw e;
  }
}

/** 待同步到服务器的一条改动（同一 key 只保留最后一次）。payload 视 kind 而定。 */
export interface OutboxRecord {
  key: string;
  seq: number;
  kind: 'board' | 'board-del' | 'paper' | 'paper-del' | 'meta' | 'snapshot' | 'asset' | 'asset-del';
  id: string;
  payload?: unknown;
  at: number;
}

export interface BoardSummary {
  id: string;
  title: string;
  updatedAt: number;
  elementCount: number;
  cardCount: number;
  /** 学科 id；旧记录 / 旧服务器没有 → 列表处按 inferBoardSubject 推断 */
  subject?: string;
}

export const db = {
  getBoard: (id: string) => tx<Board | undefined>(BOARDS, 'readonly', (s) => s.get(id)),
  putBoard: (b: Board) => tx<IDBValidKey>(BOARDS, 'readwrite', (s) => s.put(b)).then(() => undefined),
  deleteBoard: (id: string) => tx<undefined>(BOARDS, 'readwrite', (s) => s.delete(id)),
  async listBoards(): Promise<BoardSummary[]> {
    const all = await tx<unknown[]>(BOARDS, 'readonly', (s) => s.getAll());
    // 旧数据/脏数据不得让列表整体失败
    return all
      .filter((b): b is Partial<Board> & { id: string } => !!b && typeof b === 'object' && typeof (b as Board).id === 'string')
      .map((b) => ({
        id: b.id,
        title: typeof b.title === 'string' ? b.title : '（无标题）',
        updatedAt: typeof b.updatedAt === 'number' ? b.updatedAt : 0,
        elementCount: Array.isArray(b.elements) ? b.elements.length : 0,
        cardCount: Array.isArray(b.cards) ? b.cards.length : 0,
        subject: inferBoardSubject(b),
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  },
  /** 全部板书原始记录（启动时在 lastBoardId 丢失/损坏时挑选最近的有效板书）。 */
  allBoards: () => tx<unknown[]>(BOARDS, 'readonly', (s) => s.getAll()),
  getMeta: <T>(key: string) => tx<T | undefined>(META, 'readonly', (s) => s.get(key)),
  setMeta: (key: string, v: unknown) => tx<IDBValidKey>(META, 'readwrite', (s) => s.put(v, key)).then(() => undefined),
  getSnapshot: (hash: string) => tx<string | undefined>(SNAPSHOTS, 'readonly', (s) => s.get(hash)),
  putSnapshot: (hash: string, dataUrl: string) =>
    tx<IDBValidKey>(SNAPSHOTS, 'readwrite', (s) => s.put(dataUrl, hash)).then(() => undefined),
  getPaper: (id: string) => tx<ExamPaper | undefined>(PAPERS, 'readonly', (s) => s.get(id)),
  putPaper: (p: ExamPaper) => tx<IDBValidKey>(PAPERS, 'readwrite', (s) => s.put(p)).then(() => undefined),
  deletePaper: (id: string) => tx<undefined>(PAPERS, 'readwrite', (s) => s.delete(id)),
  listPapers: () => tx<unknown[]>(PAPERS, 'readonly', (s) => s.getAll()),
  getAsset: (id: string) => tx<AssetRecord | undefined>(ASSETS, 'readonly', (s) => s.get(id)),
  putAsset: (a: AssetRecord) => tx<IDBValidKey>(ASSETS, 'readwrite', (s) => s.put(a)).then(() => undefined),
  /** 只列出 id 与创建时间（用于清理无引用资源），不把图片读进内存 */
  listAssetKeys: () => tx<IDBValidKey[]>(ASSETS, 'readonly', (s) => s.getAllKeys()),
  deleteAsset: (id: string) => tx<undefined>(ASSETS, 'readwrite', (s) => s.delete(id)),
  /** 全部快照（导入服务器用）：[hash, dataUrl] */
  async listSnapshots(): Promise<[string, string][]> {
    const keys = await tx<IDBValidKey[]>(SNAPSHOTS, 'readonly', (s) => s.getAllKeys());
    const out: [string, string][] = [];
    for (const k of keys) {
      if (typeof k !== 'string') continue;
      const v = await tx<string | undefined>(SNAPSHOTS, 'readonly', (s) => s.get(k));
      if (typeof v === 'string') out.push([k, v]);
    }
    return out;
  },
  putOutbox: (op: OutboxRecord) => tx<IDBValidKey>(OUTBOX, 'readwrite', (s) => s.put(op)).then(() => undefined),
  listOutbox: () => tx<OutboxRecord[]>(OUTBOX, 'readonly', (s) => s.getAll()),
  deleteOutbox: (key: string) => tx<undefined>(OUTBOX, 'readwrite', (s) => s.delete(key)),
  async clearAll() {
    for (const name of [BOARDS, SNAPSHOTS, META, PAPERS, ASSETS, OUTBOX]) await tx<undefined>(name, 'readwrite', (s) => s.clear());
  },
};
