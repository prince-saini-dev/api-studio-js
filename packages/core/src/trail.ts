import { PersistentQueue } from './queue';
import type { Redactor } from './redaction';
import type { ApiLog, KeyValueStorage } from './types';

/**
 * The activity trail: an on-device record of screens, taps, API calls, app
 * pauses, internet outages and crashes. It survives restarts and is what a
 * problem report is built from. Nothing in it leaves the device by itself.
 */
export interface ActivityTrailOptions {
  /** Entries kept, across launches; the oldest go first. Default 1000. */
  maxEntries?: number;
  /** Entries older than this are dropped. Default 7 days. */
  maxAgeMs?: number;
  /** Browser: record clicks on buttons, links and fields. Default true. */
  trackTaps?: boolean;
  /**
   * Use a clicked control's visible text as its label. Turn it off if your
   * lists show personal data. Typed text is never recorded. Default true.
   */
  recordTapText?: boolean;
  /** Note when the internet was missing and when it came back. Default true. */
  trackConnectivity?: boolean;
  /**
   * Your app's own details for every report (last sync, pending orders, …).
   * Gets 3 seconds; a failure is noted in the report. Redacted like bodies.
   */
  reportContext?: () => Record<string, unknown> | Promise<Record<string, unknown>>;
}

export interface TrailEntry {
  timestamp: string;
  session_id: string;
  /** `navigation`, `tap`, `http`, `app`, `network`, `crash`, or your own breadcrumb category. */
  category: string;
  message: string;
  level?: string;
  screen?: string;
  data?: Record<string, unknown>;
}

/** API calls kept for a report. A report never holds more. */
export const MAX_REPORT_API_CALLS = 50;

const DEFAULT_MAX_ENTRIES = 1000;
const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_MESSAGE = 300;
const MAX_STACK = 20_000;
/** Bodies are cut to this in the stored calls, so 50 of them fit in localStorage / AsyncStorage. */
const MAX_STORED_BODY = 8_000;
/** The whole list is rewritten on each save, so saves are grouped. Crashes save at once. */
const WRITE_DELAY_MS = 2_000;

export class ActivityTrail {
  currentScreen?: string;
  private online?: boolean;
  private offlineSince?: number;
  private paused = false;
  private readonly entriesQueue: PersistentQueue<TrailEntry>;
  private readonly callsQueue: PersistentQueue<ApiLog>;

  constructor(
    readonly options: ActivityTrailOptions,
    private readonly sessionId: string,
    private readonly redactor: Redactor,
    storage?: KeyValueStorage,
    onError?: (error: unknown) => void,
  ) {
    const max = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.entriesQueue = new PersistentQueue('apistudio.trail', max, storage, onError, WRITE_DELAY_MS);
    this.callsQueue = new PersistentQueue('apistudio.trail_calls', MAX_REPORT_API_CALLS, storage, onError, WRITE_DELAY_MS);
  }

  record(entry: { category: string; message: string; level?: string; data?: Record<string, unknown>; timestamp?: string }): void {
    const screen = entry.category === 'navigation' ? undefined : this.currentScreen;
    this.entriesQueue.push({
      timestamp: entry.timestamp && !Number.isNaN(Date.parse(entry.timestamp)) ? entry.timestamp : new Date().toISOString(),
      session_id: this.sessionId,
      category: entry.category,
      message: cut(this.redactor.redactText(entry.message), MAX_MESSAGE),
      ...(entry.level ? { level: entry.level } : {}),
      ...(screen ? { screen } : {}),
      ...(entry.data ? { data: this.redactData(entry.data) } : {}),
    });
  }

  /** Query strings are dropped: a page address can carry personal data. */
  screen(name: string, timestamp?: string): void {
    const to = name.split('?')[0]!;
    if (!to || to === this.currentScreen) return;
    const from = this.currentScreen;
    this.currentScreen = to;
    this.record({ category: 'navigation', message: from ? `${from} → ${to}` : to, data: { from: from ?? null, to }, timestamp });
  }

  apiCall(log: ApiLog): void {
    const path = log.url.split('?')[0]!;
    this.record({
      category: 'http',
      message: `${log.method} ${path} ${log.status_code || 'failed'}`,
      level: log.status === 'success' ? 'info' : log.status === 'cancelled' ? 'warning' : 'error',
      timestamp: log.timestamp,
      data: {
        method: log.method,
        url: path,
        status_code: log.status_code,
        duration_ms: log.duration_ms,
        ...(log.error ? { error: log.error.slice(0, 200) } : {}),
      },
    });
    this.callsQueue.push({
      ...log,
      request: log.request && { ...log.request, body: cutBody(log.request.body) },
      response: log.response && { ...log.response, body: cutBody(log.response.body) },
    });
  }

  crash(event: {
    exception_type: string;
    message?: string;
    stack_trace?: string;
    fatal: boolean;
    handled: boolean;
    timestamp: string;
    tags?: Record<string, string>;
    extra?: Record<string, unknown>;
  }): void {
    this.record({
      category: 'crash',
      level: event.fatal ? 'fatal' : 'error',
      message: event.message ? `${event.exception_type}: ${event.message}` : event.exception_type,
      timestamp: event.timestamp,
      data: {
        exception_type: event.exception_type,
        fatal: event.fatal,
        handled: event.handled,
        ...(event.stack_trace ? { stack_trace: cut(event.stack_trace, MAX_STACK) } : {}),
        ...(event.tags ? { tags: event.tags } : {}),
        ...(event.extra ? { extra: event.extra } : {}),
      },
    });
    void this.persist();
  }

  /** The app left or came back to the foreground. */
  setPaused(paused: boolean): void {
    if (paused === this.paused) return;
    this.paused = paused;
    this.record({ category: 'app', message: paused ? 'App paused' : 'App resumed' });
    if (paused) void this.persist();
  }

  setOnline(online: boolean, connection?: string): void {
    if (this.options.trackConnectivity === false || online === this.online) return;
    const known = this.online !== undefined;
    this.online = online;
    const via = connection ? { connection } : {};
    if (!online) {
      this.offlineSince = Date.now();
      this.record({ category: 'network', level: 'warning', message: 'No internet', data: { online: false, ...via } });
    } else if (known) {
      const ms = Date.now() - (this.offlineSince ?? Date.now());
      this.record({
        category: 'network',
        message: `Internet back${connection ? ` (${connection})` : ''} after about ${formatDuration(ms)}`,
        data: { online: true, offline_ms: ms, ...via },
      });
    }
  }

  get isOnline(): boolean | undefined {
    return this.online;
  }

  /** Everything stored, oldest first. */
  async read(): Promise<{ entries: TrailEntry[]; calls: ApiLog[] }> {
    await Promise.all([this.entriesQueue.load(), this.callsQueue.load()]);
    const cutoff = Date.now() - (this.options.maxAgeMs ?? DEFAULT_MAX_AGE_MS);
    const recent = <T extends { timestamp: string }>(items: T[]) =>
      items
        .filter((item) => Date.parse(item.timestamp) >= cutoff)
        .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    return { entries: recent(this.entriesQueue.all()), calls: recent(this.callsQueue.all()) };
  }

  /** Drops what is older than `maxAgeMs` from storage. Called at start. */
  async prune(): Promise<void> {
    const cutoff = Date.now() - (this.options.maxAgeMs ?? DEFAULT_MAX_AGE_MS);
    await Promise.all([this.entriesQueue.load(), this.callsQueue.load()]);
    const fresh = (item: { timestamp: string }) => Date.parse(item.timestamp) >= cutoff;
    this.entriesQueue.retain(fresh);
    this.callsQueue.retain(fresh);
  }

  async clear(): Promise<void> {
    await Promise.all([this.entriesQueue.clear(), this.callsQueue.clear()]);
  }

  persist(): Promise<void> {
    return Promise.all([this.entriesQueue.persistNow(), this.callsQueue.persistNow()]).then(() => undefined);
  }

  private redactData(data: Record<string, unknown>): Record<string, unknown> {
    const redacted = this.redactor.redactBody(data) as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(redacted).map(([key, value]) => [key, typeof value === 'string' ? this.redactor.redactText(value) : value]),
    );
  }
}

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function cutBody(body: unknown): unknown {
  if (body === null || body === undefined) return body;
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return text.length > MAX_STORED_BODY ? `${text.slice(0, MAX_STORED_BODY)}…[cut for the report: ${text.length} characters in all]` : body;
}

/** `2h 05m`, `3m 10s`, `12s`. */
export function formatDuration(ms: number): string {
  const seconds = Math.max(1, Math.floor(ms / 1000));
  const two = (n: number) => String(n).padStart(2, '0');
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60);
  if (hours > 0) return `${hours}h ${two(minutes % 60)}m`;
  if (minutes > 0) return `${minutes}m ${two(seconds % 60)}s`;
  return `${seconds}s`;
}
