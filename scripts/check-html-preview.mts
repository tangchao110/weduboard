import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout } from 'node:timers/promises';
import type { JobEvent } from '../server/src/jobs.js';

const code = randomBytes(24).toString('base64url');
const vendorKey = `test-vendor-${randomBytes(16).toString('hex')}`;
const upstreamDetail = `mock-upstream-detail: rejected credential ${vendorKey}`;
let mockMode: 'http-error' | 'stream-error' | 'question' | 'pending' = 'http-error';
let mockCalls = 0;
const mock = createServer((req, res) => {
  req.resume();
  mockCalls++;
  if (mockMode === 'http-error') {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: upstreamDetail } }));
  } else {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (mockMode === 'stream-error') {
      res.end(`data: ${JSON.stringify({ error: { status: 401, message: upstreamDetail } })}\n\n`);
    } else if (mockMode === 'question') {
      const question = { type: '填空', stem: '2 + 4 = ____', answer: '6', explanation: '把 2 和 4 相加。', knowledgePoints: ['两数相加'] };
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify(question) }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    } else {
      res.flushHeaders();
    }
  }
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
process.env.WEDUBOARD_AI_SELF_CHECK = '0';
process.env.WEDUBOARD_RATE_PER_MINUTE = '8';

const { startServer } = await import('../server/src/start.js');
const { hitRate } = await import('../server/src/usage.js');
const { createJob } = await import('../server/src/jobs.js');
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
const generate = (base: string, idempotencyKey: string, accept?: string) => fetch(`${base}/api/generate`, {
  method: 'POST',
  headers: { ...headers, 'Content-Type': 'application/json', ...(accept ? { Accept: accept } : {}) },
  body: JSON.stringify({
    idempotencyKey,
    confirmed: { regions: [{ id: 'r1', kind: 'text', content: '2 + 3 = ?' }], adoptedAssumptions: [], rejectedAssumptions: [], topics: [], teacherNote: '', manual: true },
    params: { grade: '小学一年级', subject: 'math', type: '填空', difficulty: '基础', count: 1, goal: '' },
  }),
});

async function pollEvents(base: string, jobId: string, from = 0) {
  const allEvents: JobEvent[] = [];
  let after = from;
  for (let i = 0; i < 60; i++) {
    const response = await fetch(`${base}/api/jobs/${jobId}?after=${after}`, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), 'null');
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    const batch = await response.json() as { events: JobEvent[]; next: number };
    assert.equal(batch.next, after + batch.events.length);
    allEvents.push(...batch.events);
    after = batch.next;
    if (allEvents.some((event) => event.event === 'done' || event.event === 'error')) return { events: allEvents, next: after };
    await setTimeout(20);
  }
  assert.fail('生成任务没有返回结束事件');
}

const normal = await startServer({ host: '127.0.0.1', port: 0, dbPath: ':memory:', logger: false });
try {
  const base = `http://127.0.0.1:${normal.port}`;
  const health = await fetch(`${base}/api/health`, { headers: { Origin: 'null' } });
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('Access-Control-Allow-Origin'), null);
  const error = await recognize(base, 'normal-error-check');
  assert.equal(error.status, 502);
  assert.match((await error.json()).error.message, /mock-upstream-detail/);
  const normalGenerate = await generate(base, 'normal-still-sse', 'application/json');
  assert.match(normalGenerate.headers.get('Content-Type') ?? '', /text\/event-stream/);
  await normalGenerate.text();
  assert.equal((await fetch(`${base}/api/jobs/job_not_open?after=0`, { headers })).status, 404);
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

  mockMode = 'stream-error';
  const legacy = await generate(base, 'preview-sse-error-check');
  assert.equal(legacy.status, 200);
  assert.match(legacy.headers.get('Content-Type') ?? '', /text\/event-stream/);
  const events = await legacy.text();
  assert.match(events, /^event: error\ndata: \{"code":"MODEL_UPSTREAM_ERROR"/m);
  assert.equal(events.includes(vendorKey), false);
  assert.doesNotMatch(events, /mock-upstream-detail/);

  const pollPreflight = await fetch(`${base}/api/generate`, {
    method: 'OPTIONS',
    headers: {
      Origin: 'null',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'accept, content-type, x-access-code',
    },
  });
  assert.equal(pollPreflight.status, 204);
  assert.match(pollPreflight.headers.get('Access-Control-Allow-Headers') ?? '', /\baccept\b/);

  mockMode = 'question';
  const callsBeforePoll = mockCalls;
  const started = await generate(base, 'preview-poll-check', 'application/json');
  assert.equal(started.status, 202);
  assert.equal(started.headers.get('Cache-Control'), 'no-store');
  assert.equal(started.headers.get('Access-Control-Allow-Origin'), 'null');
  const { jobId } = await started.json() as { jobId: string };
  assert.match(jobId, /^job_/);
  const jobUrl = `${base}/api/jobs/${jobId}`;
  const getPreflight = await fetch(jobUrl, {
    method: 'OPTIONS',
    headers: { Origin: 'null', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'x-access-code' },
  });
  assert.equal(getPreflight.status, 204);
  assert.equal((await fetch(jobUrl, { headers: { Origin: 'null' } })).status, 401);
  assert.equal((await fetch(jobUrl, { headers: { ...headers, 'X-Access-Code': 'wrong' } })).status, 401);
  const otherJob = createJob('other-identity', 'generate', 'other-key');
  assert.equal((await fetch(`${base}/api/jobs/${otherJob.id}`, { headers })).status, 404);
  assert.equal((await fetch(`${jobUrl}?after=-1`, { headers })).status, 400);
  assert.equal((await fetch(`${jobUrl}?after=99999`, { headers })).status, 400);
  const received = await pollEvents(base, jobId);
  assert.equal(received.events[0].event, 'job');
  assert.equal(received.events.at(-1)?.event, 'done');
  assert.ok(received.events.some((event) => event.event === 'question'));
  const replay = await pollEvents(base, jobId, received.next - 1);
  assert.deepEqual(replay, { events: received.events.slice(-1), next: received.next });
  const noMore = await fetch(`${jobUrl}?after=${received.next}`, { headers });
  assert.deepEqual(await noMore.json(), { events: [], next: received.next });
  const repeated = await generate(base, 'preview-poll-check', 'application/json');
  assert.equal(repeated.status, 202);
  assert.deepEqual(await repeated.json(), { jobId });
  assert.equal(mockCalls, callsBeforePoll + 1);

  mockMode = 'stream-error';
  const failed = await generate(base, 'preview-poll-error-check', 'application/json');
  assert.equal(failed.status, 202);
  const failedJob = await failed.json() as { jobId: string };
  const failedEvents = await pollEvents(base, failedJob.jobId);
  assert.equal(failedEvents.events.at(-1)?.event, 'error');
  const serializedFailure = JSON.stringify(failedEvents);
  assert.match(serializedFailure, /MODEL_UPSTREAM_ERROR/);
  assert.equal(serializedFailure.includes(vendorKey), false);
  assert.doesNotMatch(serializedFailure, /mock-upstream-detail/);
  const failedRetry = await generate(base, 'preview-poll-error-check', 'application/json');
  assert.equal(failedRetry.status, 202);
  assert.deepEqual(await failedRetry.json(), failedJob);

  mockMode = 'pending';
  const cancelling = await generate(base, 'preview-poll-cancellation', 'application/json');
  assert.equal(cancelling.status, 202);
  const cancellingJob = await cancelling.json() as { jobId: string };
  const cancelled = await fetch(`${base}/api/jobs/${cancellingJob.jobId}/cancel`, { method: 'POST', headers });
  assert.deepEqual(await cancelled.json(), { ok: true, status: 'cancelled' });
  assert.match(JSON.stringify(await pollEvents(base, cancellingJob.jobId)), /JOB_CANCELLED/);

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

console.log('单文件试用检查通过：独立数据库、CORS/预检、体验码、受限接口、图片、SSE、短请求进度与取消、限流、上游错误脱敏与普通模式。');
