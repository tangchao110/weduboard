import type { SubjectId } from '../subjects/subjects';
import { useCallback, useEffect, useRef, useState } from 'react';
import { store, newBoard } from '../board/store';
import { db, probe, syncStatus } from './storage';
import { db as localDb } from './db';
import { httpImportApi, importLocalData, importNotice, type ImportOutcome } from './migrateLocal';
import { whenDbOpen } from './db';
import { persistBoardAssets } from '../images/assets';
import { isHtmlPreview } from '../lib/backend';
import { LAST_BOARD_KEY, lateArrival, loadStartupBoard, normalizeBoard, rescueTempBoard, waitForReadable, type StartupResult } from './startup';

export type SaveState =
  | { kind: 'loading'; message?: string }
  | { kind: 'restored'; at: number; note?: string }
  | { kind: 'fresh' }
  | { kind: 'dirty' }
  | { kind: 'saving' }
  | { kind: 'saved'; at: number }
  | { kind: 'error'; message: string }
  /** 原数据未能读取：临时画布可书写，但不自动保存、不改 lastBoardId，等待重试 */
  | { kind: 'unavailable'; message: string; ready?: boolean };

const SAVE_DELAY = 700;
/** 启动读取的总上限：任何情况下都不能让画布一直停在只读的「正在读取」 */
const STARTUP_TIMEOUT_MS = 10_000;

let flusher: (() => Promise<void>) | null = null;
/**
 * 是否允许把当前画布写入 IndexedDB。只有在原数据成功读取（或确认本机无板书并新建）之后才为 true；
 * 读取失败时保持 false，防止临时画布覆盖尚未加载的原数据或改掉 lastBoardId。
 */
let persistEnabled = false;
let onPersistRestored: ((s: SaveState) => void) | null = null;

/** 立即写入尚未保存的改动（进入演示教程前调用，确保原板书已落盘）。 */
export async function flushAutosave() {
  if (flusher) await flusher();
}

export { normalizeBoard, LAST_BOARD_KEY };

/** 现在插入的图片能否立即写入本机数据库（原数据已读取且不在演示教程中）。 */
export const persistAllowed = () => persistEnabled && !store.board.tutorial;

/** 临时画布模式下切换/新建板书前，先把临时内容另存为新板书（失败则中止切换，避免丢内容）。 */
async function leaveTempMode() {
  if (persistEnabled || store.board.tutorial) return;
  // 临时画布上插入的图片只在内存里：先写图片，再另存板书（任一失败则中止切换）
  await persistBoardAssets(store.board.elements, store.board.cards);
  await rescueTempBoard(db, store.board);
}

function markPersistent(s: SaveState) {
  persistEnabled = true;
  onPersistRestored?.(s);
}

export async function switchToBoard(id: string) {
  await flushAutosave();
  const raw = await db.getBoard(id);
  if (!raw) throw new Error('找不到该板书');
  const b = normalizeBoard(raw);
  await leaveTempMode();
  store.load(b);
  await db.setMeta(LAST_BOARD_KEY, id);
  markPersistent({ kind: 'restored', at: b.updatedAt });
}

export async function createBoard(title?: string, subject?: SubjectId) {
  await flushAutosave();
  await leaveTempMode();
  const b = newBoard(title, subject);
  await db.putBoard(b);
  store.load(b);
  await db.setMeta(LAST_BOARD_KEY, b.id);
  markPersistent({ kind: 'fresh' });
}

// 首次运行新版：把这个浏览器 IndexedDB 里的旧数据导入服务器 SQLite（一次；服务器连不上则推迟到下次启动）
let importInflight: Promise<ImportOutcome> | null = null;
export function runLocalImport(onProgress?: (m: string) => void): Promise<ImportOutcome> {
  // A single-file trial must only use the workspace issued with this file.
  if (isHtmlPreview) return Promise.resolve({ kind: 'empty' });
  if (importInflight) return importInflight;
  importInflight = (async () => {
    const reach = await probe();
    if (reach !== 'online') return { kind: 'deferred', reason: reach === 'auth' ? '需要体验码' : '服务器暂时连不上' } as ImportOutcome;
    return importLocalData(localDb, httpImportApi, { device: typeof navigator !== 'undefined' ? navigator.userAgent.slice(0, 120) : '', onProgress });
  })().finally(() => {
    importInflight = null;
  });
  return importInflight;
}

// StrictMode 下 effect 会挂载两次：共用同一次启动读取，避免并发新建两块空板书
let startupInflight: Promise<StartupResult> | null = null;
function runStartup(): Promise<StartupResult> {
  if (startupInflight) return startupInflight;
  const p = new Promise<StartupResult>((resolve) => {
    const t = setTimeout(
      () => resolve({ kind: 'unavailable', message: '读取本地板书超时。请关闭其他 WeduBoard 标签页后点「重试读取」', retryable: true }),
      STARTUP_TIMEOUT_MS,
    );
    loadStartupBoard(db)
      .then(resolve, (e) => resolve({ kind: 'unavailable', message: e instanceof Error ? e.message : String(e), retryable: false }))
      .finally(() => clearTimeout(t));
  });
  startupInflight = p;
  void p.finally(() => {
    if (startupInflight === p) startupInflight = null;
  });
  return p;
}

/** 启动时恢复上次板书，并在改动后短延迟写入 IndexedDB。 */
export function useAutosave(onRescued?: (title: string) => void, onImport?: (msg: string, kind?: 'info' | 'error') => void): { state: SaveState; retry: () => void } {
  const [state, setState] = useState<SaveState>({ kind: 'loading' });
  const retryRef = useRef<() => void>(() => undefined);
  const rescuedRef = useRef(onRescued);
  rescuedRef.current = onRescued;
  const importRef = useRef(onImport);
  importRef.current = onImport;

  useEffect(() => {
    let timer: number | undefined;
    let loaded = false;
    persistEnabled = false;
    let pending = false;
    let cancelled = false;

    let inflight: Promise<void> | null = null;

    const save = (): Promise<void> => {
      timer = undefined;
      if (inflight) {
        pending = true;
        return inflight;
      }
      const b = store.board;
      // 演示教程的临时白板只在内存中：不写入 IndexedDB，也不改 lastBoardId
      if (b.tutorial) return Promise.resolve();
      // 原数据尚未成功读取：临时画布绝不写库
      if (!persistEnabled) return Promise.resolve();
      setState({ kind: 'saving' });
      inflight = (async () => {
        try {
          // 先写板书引用的、尚只在内存中的图片，再写板书：不会出现「板书已存、图片丢失」
          await persistBoardAssets(b.elements, b.cards);
          await db.putBoard(b);
          await db.setMeta(LAST_BOARD_KEY, b.id);
          if (!cancelled) setState({ kind: 'saved', at: Date.now() });
        } catch (e) {
          if (!cancelled) setState({ kind: 'error', message: e instanceof Error ? e.message : String(e) });
        }
      })().finally(() => {
        inflight = null;
        if (pending) {
          pending = false;
          schedule();
        }
      });
      return inflight;
    };
    const schedule = () => {
      if (timer) clearTimeout(timer);
      timer = window.setTimeout(save, SAVE_DELAY);
    };
    flusher = async () => {
      for (let i = 0; i < 4 && (timer || inflight || pending); i++) {
        if (timer) {
          clearTimeout(timer);
          await save();
        } else if (inflight) await inflight;
        else if (pending) {
          pending = false;
          await save();
        }
      }
    };

    const unsub = store.subscribe((k) => {
      if (!loaded || !persistEnabled) return;
      if (store.board.tutorial) return;
      if (k === 'elements' || k === 'cards' || k === 'viewport' || k === 'meta') {
        if (k !== 'viewport') setState((s) => (s.kind === 'dirty' ? s : { kind: 'dirty' }));
        schedule();
      }
    });

    const flush = () => {
      if (timer) {
        clearTimeout(timer);
        void save();
      }
    };
    const onHide = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', flush);

    const load = async (isRetry: boolean) => {
      // 1. 旧数据导入（成功前不读不写服务器上的板书，避免导入前先新建一块空板书）
      const imp = await runLocalImport((m) => !cancelled && setState({ kind: 'loading', message: m }));
      if (cancelled) return;
      if (imp.kind === 'done') importRef.current?.(importNotice(imp));
      else if (imp.kind === 'failed') importRef.current?.(`浏览器旧数据导入服务器未完成：${imp.error}。原数据完整保留在浏览器里，下次打开时会自动重试。`, 'error');
      // 2. 打开板书（服务器连不上时读本机缓存）
      const r = await runStartup();
      if (cancelled) return;
      if (r.kind === 'unavailable') {
        // 临时画布：可书写，不保存；store 中保持当前内存内容（首次为空白临时板）
        persistEnabled = false;
        setState({ kind: 'unavailable', message: r.message });
        loaded = true;
        if (r.retryable) void watchLate();
        return;
      }
      if (isRetry && !store.board.tutorial) {
        // 数据库恢复后：先把临时画布上写的内容另存为新板书，再打开原板书
        try {
          await persistBoardAssets(store.board.elements, store.board.cards);
          const saved = await rescueTempBoard(db, store.board);
          if (saved) rescuedRef.current?.(saved.title);
        } catch (e) {
          if (!cancelled) setState({ kind: 'unavailable', message: `数据库已可读，但临时画布内容另存失败（${e instanceof Error ? e.message : String(e)}），为避免丢失暂不切换` });
          return;
        }
        if (cancelled) return;
      }
      store.load(r.board);
      persistEnabled = true;
      const offlineNote = syncStatus.get().mode === 'offline' ? '服务器暂时连不上：先用本机缓存打开，改动会在恢复连接后自动同步' : undefined;
      const note = [r.kind === 'restored' ? r.note : undefined, offlineNote].filter(Boolean).join('；') || undefined;
      setState(r.kind === 'restored' ? { kind: 'restored', at: r.board.updatedAt, note } : { kind: 'fresh' });
      loaded = true;
    };
    // 数据库稍后变得可读（例如占用的旧标签页关闭）：空白临时画布直接换成原板书；已写内容则只提示，不自动切换
    let watching = false;
    const watchLate = async () => {
      if (watching) return;
      watching = true;
      try {
        const r = await waitForReadable(db, whenDbOpen, () => cancelled || persistEnabled);
        if (!r || cancelled || persistEnabled) return;
        if (r.kind === 'unavailable') {
          setState({ kind: 'unavailable', message: r.message });
          return;
        }
        if (lateArrival(store.board) === 'apply') {
          store.load(r.board);
          persistEnabled = true;
          setState({ kind: 'restored', at: r.board.updatedAt, note: '本机数据库刚刚可用，已打开原板书' });
        } else {
          setState({
            kind: 'unavailable',
            ready: true,
            message: '本机原数据现在可以读取了。点「打开原板书」：临时画布上的内容会先另存为一块新板书，原板书原样打开。',
          });
        }
      } finally {
        watching = false;
      }
    };
    retryRef.current = () => {
      if (persistEnabled) return;
      setState({ kind: 'loading' });
      void load(true);
    };
    onPersistRestored = (st) => {
      if (!cancelled) setState(st);
    };
    void load(false);

    return () => {
      cancelled = true;
      flusher = null;
      onPersistRestored = null;
      retryRef.current = () => undefined;
      unsub();
      flush();
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', flush);
    };
  }, []);

  const retry = useCallback(() => retryRef.current(), []);
  return { state, retry };
}
