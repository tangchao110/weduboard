import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

const code = randomBytes(24).toString('base64url');
const vendorKey = `test-vendor-${randomBytes(16).toString('hex')}`;
const upstreamDetail = `mock-upstream-detail: rejected credential ${vendorKey}`;
let replyStream = false;
const mock = createServer((req, res) => {
  req.resume();
  if (replyStream) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ error: { status: 401, message: upstreamDetail } })}\n\n`);
    return;
  }
  res.writeHead(401, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: { message: upstreamDetail } }));
});
mock.listen(0, '127.0.0.1');
await once(mock, 'listening');
mock.unref();

process.env.WEDUBOARD_ACCESS_CODES = code;
process.env.WEDUBOARD_HTML_PREVIEW_DATA_DIR = '';
process.env.WEDUBOARD_DB_PATH = '/never-use-this-db/ordinary.sqlite';
process.env.WEDUBOARD_AI_BASE_URL = `http://127.0.0.1:${(mock.address() as AddressInfo).port}/v1`;
process.env.WEDUBOARD_AI_API_KEY = vendorKey;
process.env.WEDUBOARD_AI_MODEL = 'test-vision';
process.env.WEDUBOARD_AI_STREAM = '1';
process.env.WEDUBOARD_RATE_PER_MINUTE = '4';

const { startServer } = await import('../server/src/start.js');
const { hitRate } = await import('../server/src/usage.js');
const { getHtmlPreviewDatabase } = await import('../server/src/htmlPreview.js');

assert.throws(() => getHtmlPreviewDatabase('0.0.0.0'), /回环地址/);
assert.equal(getHtmlPreviewDatabase('127.0.0.1'), ':memory:');
process.env.WEDUBOARD_HTML_PREVIEW_DATA_DIR = '/tmp/weduboard-preview-check';
assert.match(getHtmlPreviewDatabase('127.0.0.1'), /weduboard-preview-check\/weduboard-html-preview-[a-f\d]{24}\.sqlite$/);
process.env.WEDUBOARD_HTML_PREVIEW_DATA_DIR = '';

const headers = { Origin: 'null', 'X-Access-Code': code };
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+WvJ8AAAAASUVORK5CYII=';
const recognize = (base: string, requestId: string) => fetch(`${base}/api/recognize`, {
  method: 'POST',
  headers: { ...headers, 'Content-Type': 'application/json' },
  body: JSON.stringify({ requestId, image: `data:image/png;base64,${png}`, snapshot: { width: 1, height: 1 }, regions: [] }),
});

const normal = await startServer({ host: '127.0.0.1', port: 0, dbPath: ':memory:', logger: false });
try {
  const base = `http://127.0.0.1:${normal.port}`;
  const health = await fetch(`${base}/api/health`, { headers: { Origin: 'null' } });
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('Access-Control-Allow-Origin'), null);
  const error = await recognize(base, 'normal-error-check');
  assert.equal(error.status, 502);
  assert.match((await error.json()).error.message, /mock-upstream-detail/);
} finally {
  await normal.close();
}

const preview = await startServer({ host: '127.0.0.1', port: 0, htmlPreview: true, logger: false });
try {
  const base = `http://127.0.0.1:${preview.port}`;

  const preflight = await fetch(`${base}/api/data/assets/a_preview`, {
    method: 'OPTIONS',
    headers: {
      Origin: 'null',
      'Access-Control-Request-Method': 'PUT',
      'Access-Control-Request-Headers': 'content-type, x-access-code',
      'Access-Control-Request-Private-Network': 'true',
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), 'null');
  assert.equal(preflight.headers.get('Access-Control-Allow-Private-Network'), 'true');
  assert.equal(preflight.headers.get('Access-Control-Allow-Credentials'), null);

  const noCode = await fetch(`${base}/api/health`, { headers: { Origin: 'null' } });
  assert.equal(noCode.status, 401);
  assert.equal(noCode.headers.get('Access-Control-Allow-Origin'), 'null');
  const wrongCode = await fetch(`${base}/api/data/boards`, { headers: { ...headers, 'X-Access-Code': 'wrong' } });
  assert.equal(wrongCode.status, 401);
  const anotherSite = await fetch(`${base}/api/health`, { headers: { ...headers, Origin: 'https://example.test' } });
  assert.equal(anotherSite.status, 403);
  assert.equal(anotherSite.headers.get('Access-Control-Allow-Origin'), null);

  const health = await fetch(`${base}/api/health`, { headers });
  assert.equal(health.status, 200);
  assert.equal((await health.json()).modelConfigured, true);
  const storage = await fetch(`${base}/api/data/status`, { headers });
  assert.deepEqual(await storage.json(), { ok: true });

  for (const path of ['/', '/api/settings/models', '/api/bank/import-jobs', '/api/data/backup', '/api/version/latest']) {
    const forbidden = await fetch(`${base}${path}`, { headers });
    assert.equal(forbidden.status, 404, path);
  }

  const uploaded = await fetch(`${base}/api/data/assets/a_preview?w=1&h=1`, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'image/png' },
    body: Uint8Array.from(Buffer.from(png, 'base64')),
  });
  assert.equal(uploaded.status, 200);
  const asset = await fetch(`${base}/api/data/assets/a_preview`, { headers });
  assert.equal(asset.headers.get('X-Asset-Width'), '1');
  assert.match(asset.headers.get('Access-Control-Expose-Headers') ?? '', /X-Asset-Width/);
  assert.equal(Buffer.from(await asset.arrayBuffer()).toString('base64'), png);

  const stream = await fetch(`${base}/api/usage/live`, { headers });
  assert.equal(stream.headers.get('Access-Control-Allow-Origin'), 'null');
  assert.match(stream.headers.get('Content-Type') ?? '', /text\/event-stream/);
  const reader = stream.body!.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /^data:/);
  await reader.cancel();

  const jsonError = await recognize(base, 'preview-http-error-check');
  const jsonText = await jsonError.text();
  assert.equal(jsonError.status, 502);
  assert.equal(JSON.parse(jsonText).error.code, 'MODEL_UPSTREAM_ERROR');
  assert.equal(jsonText.includes(vendorKey), false);
  assert.doesNotMatch(jsonText, /mock-upstream-detail/);

  replyStream = true;
  const generate = await fetch(`${base}/api/generate`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      idempotencyKey: 'preview-sse-error-check',
      confirmed: { regions: [{ id: 'r1', kind: 'text', content: '2 + 3 = ?' }], adoptedAssumptions: [], rejectedAssumptions: [], topics: [], teacherNote: '', manual: true },
      params: { grade: '小学一年级', subject: 'math', type: '填空', difficulty: '基础', count: 1, goal: '' },
    }),
  });
  assert.equal(generate.status, 200);
  assert.match(generate.headers.get('Content-Type') ?? '', /text\/event-stream/);
  const events = await generate.text();
  assert.match(events, /^event: error\ndata: \{"code":"MODEL_UPSTREAM_ERROR"/m);
  assert.equal(events.includes(vendorKey), false);
  assert.doesNotMatch(events, /mock-upstream-detail/);

  const identity = 'code-' + createHash('sha256').update(code).digest('hex').slice(0, 10);
  hitRate(identity);
  const limited = await recognize(base, 'preview-rate-check');
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).error.code, 'RATE_LIMITED');
} finally {
  await preview.close();
  mock.close();
  mock.closeAllConnections();
}

console.log('单文件试用检查通过：独立数据库、CORS/预检、体验码、受限接口、图片、SSE、限流、上游错误脱敏与普通模式。');
