import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import worker from '../injector/src/index';

// The remote telemetry tap (TELEMETRY_URL instead of a D1 binding) mints a
// `batchId` per POST and gets exactly one bounded retry on failure. These
// tests drive the real Worker end to end — no re-implementation of the retry
// logic — so a regression shows up as a wrong number/shape of fetch calls,
// not a passing copy of the bug.

function fakeCtx(): ExecutionContext {
  return { waitUntil: vi.fn((p: Promise<unknown>) => void p), passThroughOnException: vi.fn() } as unknown as ExecutionContext;
}

const baseEnv = { ORIGIN_HOST: 'origin.example.com', TELEMETRY_URL: 'https://collector.example.com/hits' };

function htmlOriginResponse() {
  return new Response('<html><head><title>t</title></head></html>', { status: 200, headers: { 'content-type': 'text/html' } });
}

/** Every fetch call the worker makes: [0] is always the origin proxy fetch
 *  (triggered by the page view itself); telemetry POSTs to TELEMETRY_URL
 *  follow after. */
function telemetryCalls(mock: ReturnType<typeof vi.fn>) {
  return mock.mock.calls.filter(([url]) => String(url).startsWith('https://collector.example.com'));
}

const BATCH_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

describe('remote telemetry tap — batchId + bounded retry', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('a successful POST sends exactly once, carrying a valid batchId', async () => {
    const fetchMock = vi.fn(async (url: string) => (String(url).startsWith('https://collector') ? new Response(null, { status: 200 }) : htmlOriginResponse()));
    vi.stubGlobal('fetch', fetchMock);
    const env = { ...baseEnv } as unknown as Env;
    await worker.fetch(new Request('https://example.com/page', { headers: { 'user-agent': 'Mozilla/5.0', referer: 'https://www.google.com/' } }), env, fakeCtx());
    await vi.runAllTimersAsync();

    const calls = telemetryCalls(fetchMock);
    expect(calls).toHaveLength(1);
    const body = JSON.parse(calls[0][1].body as string);
    expect(body.batchId).toMatch(BATCH_ID_RE);
  });

  it('a rejected fetch retries once, resending the SAME batchId, then gives up silently', async () => {
    let call = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).startsWith('https://collector')) {
        call++;
        if (call === 1) throw new Error('network down');
        return new Response(null, { status: 200 });
      }
      return htmlOriginResponse();
    });
    vi.stubGlobal('fetch', fetchMock);
    const env = { ...baseEnv } as unknown as Env;
    await worker.fetch(new Request('https://example.com/page', { headers: { 'user-agent': 'Mozilla/5.0', referer: 'https://www.google.com/' } }), env, fakeCtx());
    await vi.runAllTimersAsync();

    const calls = telemetryCalls(fetchMock);
    expect(calls).toHaveLength(2);
    const [firstBody, secondBody] = calls.map((c) => JSON.parse(c[1].body as string));
    expect(secondBody.batchId).toBe(firstBody.batchId);
  });

  it('a 5xx response retries once with the same batchId', async () => {
    let call = 0;
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).startsWith('https://collector')) {
        call++;
        return new Response(null, { status: call === 1 ? 503 : 200 });
      }
      return htmlOriginResponse();
    });
    vi.stubGlobal('fetch', fetchMock);
    const env = { ...baseEnv } as unknown as Env;
    await worker.fetch(new Request('https://example.com/page', { headers: { 'user-agent': 'Mozilla/5.0', referer: 'https://www.google.com/' } }), env, fakeCtx());
    await vi.runAllTimersAsync();

    const calls = telemetryCalls(fetchMock);
    expect(calls).toHaveLength(2);
    const [firstBody, secondBody] = calls.map((c) => JSON.parse(c[1].body as string));
    expect(secondBody.batchId).toBe(firstBody.batchId);
  });

  it('a 4xx response is NOT retried — client errors are not transient', async () => {
    const fetchMock = vi.fn(async (url: string) =>
      String(url).startsWith('https://collector') ? new Response(null, { status: 400 }) : htmlOriginResponse()
    );
    vi.stubGlobal('fetch', fetchMock);
    const env = { ...baseEnv } as unknown as Env;
    await worker.fetch(new Request('https://example.com/page', { headers: { 'user-agent': 'Mozilla/5.0', referer: 'https://www.google.com/' } }), env, fakeCtx());
    await vi.runAllTimersAsync();

    expect(telemetryCalls(fetchMock)).toHaveLength(1);
  });

  it('a second failure on retry is swallowed — telemetry never affects serving', async () => {
    const fetchMock = vi.fn(async (url: string) =>
      String(url).startsWith('https://collector') ? Promise.reject(new Error('still down')) : htmlOriginResponse()
    );
    vi.stubGlobal('fetch', fetchMock);
    const env = { ...baseEnv } as unknown as Env;
    const res = await worker.fetch(new Request('https://example.com/page', { headers: { 'user-agent': 'Mozilla/5.0', referer: 'https://www.google.com/' } }), env, fakeCtx());
    expect(res.status).toBe(200);
    await vi.runAllTimersAsync();
    expect(telemetryCalls(fetchMock)).toHaveLength(2);
  });
});
