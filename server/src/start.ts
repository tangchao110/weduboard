import type { FastifyInstance } from 'fastify';
import { config } from './config.js';
import { openDatabase } from './storage/sqlite.js';
import { Repo } from './storage/repo.js';
import { buildApp } from './app.js';
import { getHtmlPreviewDatabase } from './htmlPreview.js';

export interface StartServerOptions {
  port?: number;
  host?: string;
  dbPath?: string;
  webDist?: string;
  desktopToken?: string;
  htmlPreview?: boolean;
  appVersion?: string;
  logger?: boolean;
  onRegisterRoutes?: (app: FastifyInstance, repo: Repo) => void;
}

export async function startServer(opts: StartServerOptions = {}) {
  const host = opts.host ?? config.host;
  const dbPath = opts.htmlPreview ? getHtmlPreviewDatabase(host) : opts.dbPath ?? config.dbPath;
  const port = opts.port ?? config.port;

  // 数据库：启动时打开并执行迁移；打不开就不启动（避免「看起来能用但什么都没保存」）
  const sqlite = openDatabase(dbPath);
  const repo = new Repo(sqlite, { dbPath });

  let closed = false;
  const closeDb = () => {
    try {
      sqlite.close();
    } catch {
      /* 已关闭 */
    }
  };

  let app: Awaited<ReturnType<typeof buildApp>>;
  try {
    app = await buildApp(repo, {
      logger: opts.logger,
      webDist: opts.webDist,
      desktopToken: opts.desktopToken,
      htmlPreview: opts.htmlPreview,
      appVersion: opts.appVersion,
      onRegisterRoutes: opts.onRegisterRoutes,
    });
    await app.listen({ port, host });
  } catch (err) {
    closeDb();
    throw err;
  }

  const addr = app.server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;

  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      const closePromise = app.close();
      app.server.closeIdleConnections?.();
      app.server.closeAllConnections?.();
      await closePromise;
    } finally {
      closeDb();
    }
  };

  return {
    app,
    repo,
    dbPath,
    host,
    port: actualPort,
    close,
  };
}
