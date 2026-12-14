import { describe, expect, it, vi } from 'vitest';
import { ApiStudioClient, buildReport, type ApiStudioOptions, type KeyValueStorage, type TrailEntry } from '../src/index';

function memoryStorage(): KeyValueStorage & { data: Record<string, string> } {
  const data: Record<string, string> = {};
  return { data, getItem: async (k) => data[k] ?? null, setItem: async (k, v) => void (data[k] = v), removeItem: async (k) => void delete data[k] };
}

function makeClient(options: Partial<ApiStudioOptions> = {}) {
  const fetchMock = vi.fn(async () => new Response('{}', { status: 202 }));
  const client = new ApiStudioClient(
    { activityTrail: true, app: { version: '2.4.0', build: '118' }, ...options },
    { sdk: { name: 't', version: '1', platform: 'test' }, fetch: fetchMock as unknown as typeof fetch, device: () => ({ os: 'ios' }), tracksLifecycle: true },
  );
  return { client, fetchMock };
}

const call = (url: string, statusCode = 200, body: unknown = { ok: true }) => ({
  method: 'GET',
  url,
  startedAt: Date.now(),
  durationMs: 5,
  statusCode,
  responseBody: { body, sizeBytes: 10, truncated: false },
});

const at = (seconds: number) => new Date(Date.UTC(2026, 11, 14, 10, 0, seconds)).toISOString();
const entry = (seconds: number, category: string, message: string, more: Partial<TrailEntry> = {}): TrailEntry => ({
  timestamp: at(seconds), session_id: 's1', category, message, ...more,
});
const report = (entries: TrailEntry[], session = 's1') =>
  buildReport({ entries, calls: [], context: { session_id: session, app: { version: '1' } }, options: {}, generatedAt: new Date(at(100)), lifecycleTracked: true });

describe('activity trail', () => {
  it('needs an API key only when the trail is off', () => {
    expect(() => makeClient({ activityTrail: false })).toThrow(/apiKey/);
    expect(() => makeClient()).not.toThrow();
  });

  it('works without an API key and sends nothing', async () => {
    const { client, fetchMock } = makeClient();
    client.start();
    client.trackScreen('Cart');
    client.trackTap('Pay');
    client.recordRequest(call('https://shop.test/orders?token=sEcReT', 500));
    client.captureException(new TypeError('boom'));
    const result = await client.buildSupportReport({ note: 'Nothing loads' });
    await client.close();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({ apiCalls: 1, failedApiCalls: 1, crashes: 1 });
    const json = JSON.parse(result.json);
    expect(json.timeline.map((e: TrailEntry) => e.category)).toEqual(['app', 'navigation', 'tap', 'http', 'crash']);
    expect(json.timeline[3].screen).toBe('Cart');
    expect(result.findings[0]).toContain('TypeError: boom on Cart');
    expect(result.findings[1]).toContain('GET https://shop.test/orders → 500 failed');
    expect(result.json).not.toContain('sEcReT');
  });

  it('is off by default', async () => {
    const { client } = makeClient({ apiKey: 'k', activityTrail: undefined });
    expect(client.trail).toBeUndefined();
    await expect(client.buildSupportReport()).rejects.toThrow(/activityTrail/);
  });

  it('survives a restart, keeps the newest 50 calls, and can be cleared', async () => {
    const storage = memoryStorage();
    const first = makeClient({ storage }).client;
    first.trackScreen('Home');
    for (let i = 0; i < 60; i++) first.recordRequest(call(`https://shop.test/${i}`));
    await first.persist();
    const second = makeClient({ storage }).client;
    const result = await second.buildSupportReport({ maxApiLogs: 500 });
    expect(result.apiCalls).toBe(50);
    expect(JSON.parse(result.json).api_logs[0].url).toBe('https://shop.test/59');
    expect(JSON.parse(result.json).launches[0].session_id).toBe(first.sessionId);
    await second.trail!.clear();
    expect((await makeClient({ storage }).client.buildSupportReport()).apiCalls).toBe(0);
  });

  it('drops entries past maxAgeMs', async () => {
    const { client } = makeClient();
    client.addBreadcrumb({ category: 'log', message: 'old', timestamp: new Date(Date.now() - 8 * 86_400_000).toISOString() });
    client.addBreadcrumb({ category: 'log', message: 'new' });
    expect((await client.trail!.read()).entries.map((e) => e.message)).toEqual(['new']);
  });

  it('respects beforeSendLog, so a dropped call is not in a report either', async () => {
    const { client } = makeClient({ beforeSendLog: () => null });
    client.recordRequest(call('https://shop.test/private'));
    expect((await client.buildSupportReport()).json).not.toContain('private');
  });

  it('redacts messages, app details and page addresses, and escapes HTML', async () => {
    const { client } = makeClient({ activityTrail: { reportContext: async () => ({ last_sync: 'never', password: 'hunter2' }) } });
    client.trackScreen('/cart?email=a@b.c');
    client.captureException(new Error('Bad reply {"token":"abc123"} <script>alert(1)</script>'));
    const result = await client.buildSupportReport();
    const all = result.html + result.text + result.json;
    for (const secret of ['hunter2', 'abc123', 'a@b.c']) expect(all).not.toContain(secret);
    expect(result.text).toContain('last_sync: never');
    expect(result.html).not.toContain('<script');
  });

  it('still builds a report when reportContext fails', async () => {
    const { client } = makeClient({ activityTrail: { reportContext: () => { throw new Error('db locked'); } } });
    expect((await client.buildSupportReport()).text).toContain('db locked');
  });
});

describe('problem report', () => {
  it('tells an app that stopped in use from one closed in the background', () => {
    const stopped = report([entry(0, 'app', 'App started'), entry(1, 'tap', 'Tapped Pay')], 's2');
    expect(stopped.findings[0]).toContain('App stopped while in use');
    const closed = report([entry(0, 'app', 'App started'), entry(2, 'app', 'App paused')], 's2');
    expect(closed.findings[0]).toContain('No crashes');
    const backgroundCall = report([entry(0, 'tap', 'Tapped Pay'), entry(2, 'app', 'App paused'), entry(3, 'http', 'GET /sync 200')], 's2');
    expect(backgroundCall.findings[0]).toContain('No crashes');
  });

  it('marks API calls that failed while the internet was missing', () => {
    const result = report([
      entry(0, 'network', 'No internet', { data: { online: false } }),
      entry(5, 'http', 'GET /a failed', { level: 'error', data: { method: 'GET', url: '/a', status_code: 0, duration_ms: 10 } }),
      entry(20, 'network', 'Internet back', { data: { online: true } }),
      entry(30, 'http', 'GET /a failed', { level: 'error', data: { method: 'GET', url: '/a', status_code: 0, duration_ms: 10 } }),
    ]);
    expect(result.findings[0]).toBe('No internet once, for about 20s in all: 1 API call failed during that time.');
    expect(JSON.parse(result.json).timeline.filter((e: any) => e.no_internet)).toHaveLength(1);
  });

  it('counts time on screen without the time in the background', () => {
    const result = report([
      entry(0, 'navigation', 'Cart', { data: { to: 'Cart' } }),
      entry(10, 'app', 'App paused'),
      entry(50, 'app', 'App resumed'),
      entry(55, 'navigation', 'Cart → Pay', { data: { to: 'Pay' } }),
    ]);
    expect(JSON.parse(result.json).screens.find((s: any) => s.screen === 'Cart')).toMatchObject({ visits: 1, time_on_screen_ms: 15_000 });
  });
});
