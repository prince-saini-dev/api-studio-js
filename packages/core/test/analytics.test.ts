import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiStudioClient, cleanAnalyticsParameters, type KeyValueStorage } from '../src/index';

const BASE = 'https://ingest.test';

function backend(status = 201) {
  const posts: Array<{ url: string; body: any }> = [];
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    posts.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return new Response('{}', { status: backendStatus.value });
  });
  const backendStatus = { value: status };
  return {
    posts,
    status: backendStatus,
    fetch: fetchImpl as unknown as typeof fetch,
    events: () => posts.filter((p) => p.url === `${BASE}/api/v1/analytics/events`).flatMap((p) => p.body.events),
  };
}

function memoryStorage(): KeyValueStorage {
  const saved: Record<string, string> = {};
  return { getItem: (k) => saved[k] ?? null, setItem: (k, v) => void (saved[k] = v), removeItem: (k) => void delete saved[k] };
}

function startClient(b: ReturnType<typeof backend>, options: Record<string, unknown> = {}, storage = memoryStorage()) {
  const client = new ApiStudioClient(
    { apiKey: 'key', baseUrl: BASE, storage, ...options },
    {
      sdk: { name: 'api_studio.browser', version: '9.9.9', platform: 'browser' },
      fetch: b.fetch,
      device: () => ({ os: 'test', os_version: '1' }),
    },
  );
  client.start();
  return client;
}

describe('app analytics', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-21T10:00:00.000Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends a session, screens and the app’s own events with the API key', async () => {
    const b = backend();
    const client = startClient(b);
    client.trackScreen('/home');
    client.trackEvent('purchase', { plan: 'pro', amount: 499 });
    await client.close();

    const events = b.events();
    expect(events.map((e) => e.event_name)).toEqual(['session_start', 'screen_view', 'purchase']);
    expect(events[0].parameters).toMatchObject({ sdk: 'browser', sdk_version: '9.9.9', os_version: '1' });
    expect(events[1].screen_name).toBe('/home');
    expect(events[2]).toMatchObject({ screen_name: '/home', parameters: { plan: 'pro', amount: 499 } });
    for (const event of events) {
      expect(event.session_id).toBe(events[0].session_id);
      expect(event.anonymous_user_id).toBe(events[0].anonymous_user_id);
      expect(event.anonymous_user_id).toBeTruthy();
      expect(event.timestamp).toBe('2026-12-21T10:00:00.000Z');
      expect(event.id).toBeTruthy();
    }
    expect(b.posts.find((p) => p.url.endsWith('/analytics/events'))?.body.project_id).toBeUndefined();
  });

  it('keeps the same anonymous user across launches', async () => {
    const b = backend();
    const storage = memoryStorage();
    await startClient(b, {}, storage).close();
    await startClient(b, {}, storage).close();
    expect(new Set(b.events().map((e) => e.anonymous_user_id)).size).toBe(1);
  });

  it('sends nothing when turned off', async () => {
    const b = backend();
    const client = startClient(b, { analytics: false });
    client.trackEvent('purchase');
    await client.close();
    expect(b.events()).toEqual([]);
  });

  it('ignores a repeat of the screen on top and empty names', async () => {
    const b = backend();
    const client = startClient(b);
    for (const name of ['Home', 'Home', '  ', 'Cart', 'Home']) client.trackScreen(name);
    client.trackEvent('   ');
    await client.close();
    const screens = b.events().filter((e) => e.event_name === 'screen_view').map((e) => e.screen_name);
    expect(screens).toEqual(['Home', 'Cart', 'Home']);
    expect(b.events()).toHaveLength(4);
  });

  it('starts a new session only after 30 minutes in the background', async () => {
    const b = backend();
    const client = startClient(b);
    const first = client.analytics.sessionId;
    client.onBackground();
    vi.setSystemTime(Date.now() + 10 * 60_000);
    client.onForeground();
    expect(client.analytics.sessionId).toBe(first);

    client.onBackground();
    vi.setSystemTime(Date.now() + 30 * 60_000);
    client.onForeground();
    expect(client.analytics.sessionId).not.toBe(first);
    await client.close();
    expect(b.events().filter((e) => e.event_name === 'session_start')).toHaveLength(2);
  });

  it('waits up to 30 s, or sends a full batch of 50 at once', async () => {
    const b = backend();
    const client = startClient(b, { flushIntervalMs: 10_000 });
    await vi.advanceTimersByTimeAsync(0); // the launch flush sends the session
    const sizes = () => b.posts.filter((p) => p.url.endsWith('/analytics/events')).map((p) => p.body.events.length);
    expect(sizes()).toEqual([1]);

    client.trackEvent('a');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sizes()).toEqual([1]); // the 10 s log tick does not send analytics yet
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sizes()).toEqual([1, 1]);

    for (let i = 0; i < 50; i++) client.trackEvent(`e${i}`);
    await vi.advanceTimersByTimeAsync(0);
    expect(sizes()).toEqual([1, 1, 50]);
    await client.close();
  });

  it('keeps events after a server error and drops rejected ones', async () => {
    const b = backend(503);
    const client = startClient(b);
    client.trackEvent('a');
    await client.flush(true);
    expect(b.events().length).toBeGreaterThan(0);
    b.status.value = 422;
    const before = b.posts.length;
    await client.flush(true);
    expect(b.posts.length).toBeGreaterThan(before);
    b.status.value = 201;
    const sent = b.posts.length;
    await client.flush(true);
    expect(b.posts.slice(sent).filter((p) => p.url.endsWith('/analytics/events'))).toHaveLength(0); // nothing left
    await client.close();
  });

  it('cleans parameters', () => {
    const params = cleanAnalyticsParameters({
      n: 3,
      b: true,
      nil: null,
      inf: Infinity,
      long: 'x'.repeat(600),
      list: [1, 2],
      '  ': 'dropped',
      ...Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, i])),
    });
    expect(Object.keys(params)).toHaveLength(25);
    expect(params).toMatchObject({ n: 3, b: true, nil: null, inf: null, list: '[1,2]' });
    expect((params.long as string).length).toBe(500);
    expect('  ' in params).toBe(false);
  });
});
