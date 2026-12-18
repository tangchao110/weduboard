import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { identify } from './auth.js';
import { config, missingModelEnv } from './config.js';
import { ApiError } from './errors.js';

const FILE_ORIGIN = 'null';
const ALLOWED_HEADERS = ['accept', 'content-type', 'x-access-code'];
const EXPOSED_HEADERS = 'X-Asset-Width, X-Asset-Height, X-Asset-Created';
const previewRequests = new AsyncLocalStorage<boolean>();
const routes: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/^\/api\/(?:health|usage(?:\/live)?)$/, ['GET']],
  [/^\/api\/(?:recognize|generate|knowledge|figure(?:\/sketch)?)$/, ['POST']],
  [/^\/api\/jobs\/[\w-]+$/, ['GET']],
  [/^\/api\/jobs\/[\w-]+\/cancel$/, ['POST']],
  [/^\/api\/settings\/contexts$/, ['GET', 'PUT']],
  [/^\/api\/settings\/contexts\/activate$/, ['POST']],
  [/^\/api\/settings\/contexts\/[\w-]+$/, ['DELETE']],
  [/^\/api\/data\/(?:status|boards(?:\/full)?|papers|assets|knowledge|knowledge-library)$/, ['GET']],
  [/^\/api\/data\/(?:boards|papers|assets)\/[\w-]+$/, ['GET', 'PUT', 'DELETE']],
  [/^\/api\/data\/boards\/[\w-]+\/history(?:\/\d+)?$/, ['GET']],
  [/^\/api\/data\/(?:meta|snapshots)\/[\w-]+$/, ['GET', 'PUT']],
  [/^\/api\/data\/(?:assets\/exists|knowledge-library\/upsert)$/, ['POST']],
];

export function getHtmlPreviewDatabase(host: string): string {
  if (!['127.0.0.1', '::1', 'localhost'].includes(host)) {
    throw new Error('单文件试用后台须监听回环地址。');
  }
  const [code] = config.accessCodes;
  if (config.accessCodes.length !== 1 || !/^[A-Za-z0-9_-]{16,}$/.test(code)) {
    throw new Error('单文件试用后台须通过 WEDUBOARD_ACCESS_CODES 配置一个至少 16 位的随机体验码。');
  }
  const missing = missingModelEnv();
  if (missing.length) throw new Error(`请先配置试用后台模型：${missing.join(', ')}`);

  const directory = process.env.WEDUBOARD_HTML_PREVIEW_DATA_DIR?.trim();
  if (!directory) return ':memory:';
  const workspace = createHash('sha256').update(code).digest('hex').slice(0, 24);
  return resolve(directory, `weduboard-html-preview-${workspace}.sqlite`);
}

export function isHtmlPreviewRequest(): boolean {
  return previewRequests.getStore() === true;
}

export function registerHtmlPreview(app: FastifyInstance) {
  app.addHook('onRequest', async (req, reply) => {
    const path = req.url.split('?', 1)[0];
    const method = req.method === 'OPTIONS' ? req.headers['access-control-request-method'] : req.method;
    if (!method || !routes.some(([pattern, methods]) => pattern.test(path) && methods.includes(method))) {
      throw new ApiError('NOT_FOUND', '单文件试用版未开放此接口。', 404);
    }

    const origin = req.headers.origin;
    if (origin !== undefined && origin !== FILE_ORIGIN) {
      throw new ApiError('FORBIDDEN', '请在浏览器中直接打开单文件试用版。', 403);
    }
    if (origin === FILE_ORIGIN) {
      // 两个流式接口通过 reply.hijack() 写原始响应，需在 Node 的响应对象上设置头。
      reply.raw.setHeader('Access-Control-Allow-Origin', FILE_ORIGIN);
      reply.raw.setHeader('Access-Control-Expose-Headers', EXPOSED_HEADERS);
    }
    reply.raw.setHeader('Vary', 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers, Access-Control-Request-Private-Network');

    if (req.method === 'OPTIONS') {
      const headers = String(req.headers['access-control-request-headers'] ?? '')
        .split(',')
        .map((header) => header.trim().toLowerCase())
        .filter(Boolean);
      if (origin !== FILE_ORIGIN || !headers.every((header) => ALLOWED_HEADERS.includes(header))) {
        throw new ApiError('FORBIDDEN', '单文件试用请求头不受支持。', 403);
      }
      reply.header('Access-Control-Allow-Methods', method);
      reply.header('Access-Control-Allow-Headers', ALLOWED_HEADERS.join(', '));
      // 仅允许已通过上面的文件来源、接口和请求头检查的回环预检。
      if (req.headers['access-control-request-private-network'] === 'true') {
        reply.header('Access-Control-Allow-Private-Network', 'true');
      }
      return reply.code(204).send();
    }

    identify(req);
    if (path === '/api/data/status') return reply.send({ ok: true });
  });

  app.addHook('preHandler', (_req, _reply, done) => {
    previewRequests.run(true, done);
  });

  app.options('/api/*', async (_req, reply) => reply.code(204).send());
}
