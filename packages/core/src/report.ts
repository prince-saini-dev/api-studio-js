import { formatDuration, MAX_REPORT_API_CALLS, type TrailEntry } from './trail';
import type { ApiLog, AppInfo, DeviceInfo, SdkInfo, UserInfo } from './types';

export interface SupportReportOptions {
  /** What the user said went wrong. */
  note?: string;
  /** Only the last this many milliseconds. Default: everything stored. */
  sinceMs?: number;
  /** API calls to include with request and response, at most 50. Default 50. */
  maxApiLogs?: number;
  /** Set false to leave request and response bodies out. Default true. */
  includeBodies?: boolean;
  /** More of your app's details, on top of `activityTrail.reportContext`. */
  extra?: Record<string, unknown>;
}

/** A problem report, ready to send to your support or development team. */
export interface SupportReport {
  /** One self-contained page: no scripts, no external files, printable to PDF. */
  html: string;
  text: string;
  /** Every detail, machine-readable. */
  json: string;
  /** The main problems, most important first. */
  findings: string[];
  /** E.g. `api_studio_report_20261214_104201` (add your extension). */
  fileName: string;
  generatedAt: Date;
  apiCalls: number;
  failedApiCalls: number;
  crashes: number;
}

export interface ReportInput {
  entries: TrailEntry[];
  calls: ApiLog[];
  context: { session_id: string; device?: DeviceInfo; app?: AppInfo; user?: UserInfo; sdk?: SdkInfo; custom?: Record<string, unknown> };
  options: SupportReportOptions;
  generatedAt: Date;
  /** Whether app pauses were recorded; only then can a launch that stopped while in use be told apart. */
  lifecycleTracked: boolean;
}

interface Period {
  from: number;
  to: number;
}

export interface Launch {
  session_id: string;
  started_at: string;
  ended_at: string;
  events: number;
  crashes: number;
  failed_api_calls: number;
  last_screen?: string;
  ended: 'current' | 'background' | 'after_crash' | 'in_use' | 'unknown';
}

export interface ScreenStats {
  screen: string;
  visits: number;
  time_on_screen_ms: number;
  taps: number;
  api_calls: number;
  failed_api_calls: number;
  crashes: number;
}

type Block = { kind: 'title' | 'heading' | 'text' | 'bullet' | 'code'; text: string };

const MAX_FINDINGS = 5;
const time = (iso: string) => Date.parse(iso);

export function buildReport(input: ReportInput): SupportReport {
  const { context, options, generatedAt } = input;
  const from = options.sinceMs && options.sinceMs > 0 ? generatedAt.getTime() - options.sinceMs : undefined;
  const within = (item: { timestamp: string }) => from === undefined || time(item.timestamp) >= from;
  const allEntries = input.entries.filter(within);
  const outages = offlinePeriods(allEntries, generatedAt.getTime());
  const entries = allEntries.map((entry) =>
    entry.category === 'http' && entry.level === 'error' && hadNoInternet(outages, entry.timestamp, entry.data)
      ? { ...entry, no_internet: true }
      : entry,
  );
  const max = Math.min(MAX_REPORT_API_CALLS, Math.max(0, Math.floor(options.maxApiLogs ?? MAX_REPORT_API_CALLS)));
  const calls = input.calls
    .filter(within)
    .reverse()
    .slice(0, max)
    .map(({ session_id, device: _d, app: _a, user: _u, sdk: _s, ...log }) => ({
      ...log,
      session_id,
      request: payload(log.request, options.includeBodies),
      response: payload(log.response, options.includeBodies),
      ...(log.status === 'error' && hadNoInternet(outages, log.timestamp, log as unknown as Record<string, unknown>) ? { no_internet: true } : {}),
    }));
  const crashes = entries.filter((e) => e.category === 'crash');
  const launches = launchStats(entries, context.session_id, input.lifecycleTracked);
  const screens = screenStats(entries);
  const findings = findProblems({ entries, crashes, launches, screens, outages, calls, context });
  const failedCalls = calls.filter((c) => c.status === 'error').length;
  const note = options.note?.trim();

  const json = {
    report: {
      format: 'api_studio_support_report',
      version: 2,
      generated_at: generatedAt.toISOString(),
      ...(note ? { note } : {}),
      ...(from !== undefined ? { since: new Date(from).toISOString() } : {}),
      sdk: context.sdk,
    },
    app: context.app,
    device: context.device,
    user: context.user,
    session_id: context.session_id,
    custom: context.custom,
    findings,
    launches,
    screens,
    timeline: entries,
    crashes,
    api_logs: calls,
  };

  const blocks = layout({ note, generatedAt, from, context, findings, launches, screens, entries, crashes, calls });
  return {
    html: toHtml(blocks),
    text: toText(blocks),
    json: JSON.stringify(json, null, 2),
    findings,
    fileName: fileName(generatedAt),
    generatedAt,
    apiCalls: calls.length,
    failedApiCalls: failedCalls,
    crashes: crashes.length,
  };
}

function payload(value: ApiLog['request'], includeBodies?: boolean): ApiLog['request'] {
  if (!value || includeBodies !== false) return value;
  const { body: _body, ...rest } = value;
  return rest;
}

/** When the internet was missing. An outage still open when a launch ends stops with its last entry. */
export function offlinePeriods(entries: TrailEntry[], now: number): Period[] {
  const periods: Period[] = [];
  let from: number | undefined;
  let last = now;
  let session: string | undefined;
  const close = (to: number) => {
    if (from !== undefined) periods.push({ from, to: Math.max(from, to) });
    from = undefined;
  };
  for (const entry of entries) {
    const at = time(entry.timestamp);
    if (entry.session_id !== session) {
      close(last);
      session = entry.session_id;
    }
    if (entry.category === 'network') {
      if (entry.data?.online === false) from ??= at;
      if (entry.data?.online === true) close(at);
    }
    last = at;
  }
  close(now);
  return periods;
}

function hadNoInternet(outages: Period[], timestamp: string, data?: Record<string, unknown>): boolean {
  if (data?.status_code) return false;
  const start = time(timestamp);
  const end = start + (typeof data?.duration_ms === 'number' ? data.duration_ms : 0);
  return outages.some((o) => end >= o.from && start <= o.to);
}

const navigationTarget = (entry: TrailEntry): string =>
  typeof entry.data?.to === 'string' ? entry.data.to : entry.message.split('→ ').pop()!.trim();

export function launchStats(entries: TrailEntry[], currentSession: string, lifecycleTracked: boolean): Launch[] {
  const groups: TrailEntry[][] = [];
  for (const entry of entries) {
    const group = groups[groups.length - 1];
    if (group && group[0]!.session_id === entry.session_id) group.push(entry);
    else groups.push([entry]);
  }
  return groups.map((group) => {
    // A network change can be noted just after the app was paused; it says nothing about the end.
    const last = [...group].reverse().find((e) => e.category !== 'network') ?? group[group.length - 1]!;
    const lastScreen = [...group].reverse().find((e) => e.category === 'navigation');
    const session = group[0]!.session_id;
    // API calls and notes can still arrive in the background, so only these say where the app was.
    const state = [...group].reverse().find((e) => ['app', 'navigation', 'tap'].includes(e.category));
    const ended: Launch['ended'] =
      session === currentSession
        ? 'current'
        : last.category === 'crash'
          ? 'after_crash'
          : state?.message === 'App paused'
            ? 'background'
            : lifecycleTracked && state && state.message !== 'App started'
              ? 'in_use'
              : 'unknown';
    return {
      session_id: session,
      started_at: group[0]!.timestamp,
      ended_at: last.timestamp,
      events: group.length,
      crashes: group.filter((e) => e.category === 'crash').length,
      failed_api_calls: group.filter((e) => e.category === 'http' && e.level === 'error').length,
      ...(lastScreen ? { last_screen: navigationTarget(lastScreen) } : {}),
      ended,
    };
  });
}

/** Per screen: visits, time (background excluded), taps, API calls and crashes. Most visited first. */
export function screenStats(entries: TrailEntry[]): ScreenStats[] {
  const stats = new Map<string, ScreenStats>();
  const of = (screen: string) => {
    let s = stats.get(screen);
    if (!s) stats.set(screen, (s = { screen, visits: 0, time_on_screen_ms: 0, taps: 0, api_calls: 0, failed_api_calls: 0, crashes: 0 }));
    return s;
  };
  let current: string | undefined;
  let enteredAt: number | undefined;
  let last = 0;
  let session: string | undefined;
  const leave = (at: number) => {
    if (current !== undefined && enteredAt !== undefined) of(current).time_on_screen_ms += Math.max(0, at - enteredAt);
    enteredAt = undefined;
  };
  for (const entry of entries) {
    const at = time(entry.timestamp);
    if (entry.session_id !== session) {
      leave(last);
      current = undefined;
      session = entry.session_id;
    }
    if (entry.category === 'navigation') {
      leave(at);
      current = navigationTarget(entry);
      enteredAt = at;
      of(current).visits++;
    } else if (entry.category === 'app') {
      if (entry.message === 'App paused') leave(at);
      if (entry.message === 'App resumed' && current !== undefined) enteredAt = at;
    } else if (entry.screen) {
      const s = of(entry.screen);
      if (entry.category === 'tap') s.taps++;
      if (entry.category === 'http') {
        s.api_calls++;
        if (entry.level === 'error') s.failed_api_calls++;
      }
      if (entry.category === 'crash') s.crashes++;
    }
    last = at;
  }
  leave(last);
  return [...stats.values()].sort((a, b) => b.visits - a.visits || b.time_on_screen_ms - a.time_on_screen_ms);
}

function isEmptySuccess(log: ApiLog): boolean {
  if (log.status_code < 200 || log.status_code >= 300 || log.status_code === 204) return false;
  if (log.method === 'HEAD' || !log.response || !('body' in log.response)) return false;
  const { body, size_bytes: size } = log.response;
  // A null body with an unknown or non-zero size was not read (binary, or Node's http module).
  if (body === null || body === undefined) return size === 0;
  if (typeof body === 'string') return ['', '[]', '{}', 'null', '""'].includes(body.trim());
  return typeof body === 'object' && Object.keys(body).length === 0;
}

function findProblems(input: {
  entries: Array<TrailEntry & { no_internet?: boolean }>;
  crashes: TrailEntry[];
  launches: Launch[];
  screens: ScreenStats[];
  outages: Period[];
  calls: ApiLog[];
  context: ReportInput['context'];
}): string[] {
  const { entries, crashes, launches, screens, outages, calls, context } = input;
  const out: string[] = [];
  for (const e of [...crashes].reverse().slice(0, MAX_FINDINGS)) {
    const kind = e.data?.fatal ? 'Crash' : e.data?.handled ? 'Reported error' : 'Error';
    out.push(`${kind}: ${e.message}${e.screen ? ` on ${e.screen}` : ''} at ${local(e.timestamp)}`);
  }
  if (crashes.length > MAX_FINDINGS) out.push(`…and ${crashes.length - MAX_FINDINGS} more crashes/errors.`);
  for (const l of launches.filter((l) => l.ended === 'in_use')) {
    out.push(
      `App stopped while in use at ${local(l.ended_at)}${l.last_screen ? ` on ${l.last_screen}` : ''}: no crash was caught, ` +
        'so likely a native crash, an out-of-memory kill or a force stop.',
    );
  }
  if (outages.length) {
    const total = outages.reduce((sum, o) => sum + o.to - o.from, 0);
    const failed = entries.filter((e) => e.no_internet).length;
    out.push(
      `No internet ${outages.length === 1 ? 'once' : `${outages.length} times`}, for about ${formatDuration(total)} in all` +
        `${failed ? `: ${failed} API ${failed === 1 ? 'call' : 'calls'} failed during that time` : ''}.`,
    );
  }
  const grouped = (items: Array<{ key: string; timestamp: string; error?: unknown }>, what: string) => {
    const groups = new Map<string, typeof items>();
    for (const item of items) groups.set(item.key, [...(groups.get(item.key) ?? []), item]);
    const sorted = [...groups.entries()].sort((a, b) => b[1].length - a[1].length);
    for (const [key, list] of sorted.slice(0, MAX_FINDINGS)) {
      const newest = list[0]!;
      out.push(
        `${key} ${what}${list.length > 1 ? ` ×${list.length}` : ''}, last at ${local(newest.timestamp)}${newest.error ? `: ${String(newest.error)}` : ''}`,
      );
    }
    if (sorted.length > MAX_FINDINGS) out.push(`…and ${sorted.length - MAX_FINDINGS} more endpoints.`);
  };
  grouped(
    entries
      .filter((e) => e.category === 'http' && e.level === 'error')
      .reverse()
      .map((e) => ({
        key: `${e.data?.method} ${e.data?.url} → ${e.data?.status_code || 'no response'}`,
        timestamp: e.timestamp,
        error: e.data?.error,
      })),
    'failed',
  );
  grouped(
    calls.filter(isEmptySuccess).map((c) => ({ key: `${c.method} ${c.url.split('?')[0]} → ${c.status_code}`, timestamp: c.timestamp })),
    'returned no data',
  );
  if (!out.length) out.push('No crashes, failed API calls, empty responses or unexpected stops in this period.');
  if (!context.app?.version) out.push('Setup: app version unknown. Pass `app: { version, build }` to ApiStudio.init.');
  if (!screens.some((s) => s.visits)) out.push('Setup: no screens recorded. Call ApiStudio.trackScreen(name), or use trackNavigation.');
  return out;
}

// ---- layout -------------------------------------------------------------

function layout(input: {
  note?: string;
  generatedAt: Date;
  from?: number;
  context: ReportInput['context'];
  findings: string[];
  launches: Launch[];
  screens: ScreenStats[];
  entries: Array<TrailEntry & { no_internet?: boolean }>;
  crashes: TrailEntry[];
  calls: Array<ApiLog & { no_internet?: boolean }>;
}): Block[] {
  const { context } = input;
  const blocks: Block[] = [];
  const add = (kind: Block['kind'], text: string) => blocks.push({ kind, text });
  const fields = (value: object | undefined) =>
    Object.entries(value ?? {})
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
      .join('\n');

  add('title', 'Problem report');
  if (input.note) add('text', `“${input.note}”`);
  add('text', `Made ${local(input.generatedAt)}, covering ${input.from === undefined ? 'everything stored on the device' : `the time since ${local(input.from)}`}.`);
  add('heading', 'Key findings');
  input.findings.forEach((f) => add('bullet', f));
  if (context.custom && Object.keys(context.custom).length) {
    add('heading', 'App details');
    add('code', fields(context.custom));
  }
  add('heading', 'App, device and user');
  add('code', [fields(context.app), fields(context.device), fields(context.user), `session: ${context.session_id}`, fields({ sdk: context.sdk && `${context.sdk.name} ${context.sdk.version}` })].filter(Boolean).join('\n'));
  add('heading', `Launches (${input.launches.length}, oldest first)`);
  const ended = {
    current: 'this report was made here',
    background: 'closed from the background',
    after_crash: 'ended right after a crash or error',
    in_use: 'STOPPED WHILE IN USE',
    unknown: 'end not known',
  };
  input.launches.forEach((l) =>
    add(
      'bullet',
      `${local(l.started_at)} to ${local(l.ended_at)}: ${l.events} events, ${l.crashes} crashes/errors, ${l.failed_api_calls} failed API calls` +
        `${l.last_screen ? `, last screen ${l.last_screen}` : ''}; ${ended[l.ended]}`,
    ),
  );
  add('heading', `Screens (${input.screens.length}, most visited first)`);
  input.screens.forEach((s) =>
    add(
      'bullet',
      `${s.screen}: ${s.visits} visits, ${s.time_on_screen_ms ? formatDuration(s.time_on_screen_ms) : '0s'}, ${s.taps} taps, ` +
        `${s.api_calls} API calls (${s.failed_api_calls} failed), ${s.crashes} crashes/errors`,
    ),
  );
  add('heading', `Timeline (${input.entries.length}, oldest first)`);
  if (input.entries.length) {
    add(
      'code',
      input.entries
        .map((e) => `${local(e.timestamp)}  ${e.category.padEnd(10)}  ${e.message}${e.screen ? `  [${e.screen}]` : ''}${e.no_internet ? '  (no internet)' : ''}`)
        .join('\n'),
    );
  }
  if (input.crashes.length) add('heading', `Crashes and errors (${input.crashes.length})`);
  for (const e of input.crashes) {
    add('text', `${local(e.timestamp)}${e.screen ? ` on ${e.screen}` : ''}: ${e.message}`);
    const { stack_trace: stack, tags, extra } = e.data ?? {};
    const details = [stack, tags && `tags: ${JSON.stringify(tags)}`, extra && `extra: ${JSON.stringify(extra)}`].filter(Boolean).join('\n');
    if (details) add('code', details);
  }
  add('heading', `API calls (newest ${input.calls.length})`);
  for (const c of input.calls) {
    add('text', `${local(c.timestamp)}  ${c.method} ${c.url} → ${c.status_code || 'no response'} (${c.duration_ms} ms)${c.no_internet ? ' (no internet)' : ''}`);
    const part = (name: string, p: ApiLog['request']) => {
      const headers = p?.headers && Object.keys(p.headers).length ? `${name} headers: ${JSON.stringify(p.headers)}` : '';
      const body = p?.body === null || p?.body === undefined ? '' : `${name} body: ${typeof p.body === 'string' ? p.body : JSON.stringify(p.body, null, 2)}`;
      return [headers, body];
    };
    const details = [c.error ? `error: ${c.error}` : '', ...part('request', c.request), ...part('response', c.response)].filter(Boolean).join('\n');
    if (details) add('code', details);
  }
  return blocks;
}

function toText(blocks: Block[]): string {
  return blocks
    .map(({ kind, text }) => {
      if (kind === 'title') return `API Studio: ${text}\n${'='.repeat(60)}`;
      if (kind === 'heading') return `\n${text.toUpperCase()}\n${'-'.repeat(60)}`;
      return kind === 'bullet' ? `• ${text}` : text;
    })
    .join('\n');
}

const escapeHtml = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function toHtml(blocks: Block[]): string {
  const tags = { title: 'h1', heading: 'h2', text: 'p', bullet: 'li', code: 'pre' } as const;
  let body = '';
  let inList = false;
  for (const { kind, text } of blocks) {
    if ((kind === 'bullet') !== inList) {
      body += inList ? '</ul>' : '<ul>';
      inList = !inList;
    }
    body += `<${tags[kind]}>${escapeHtml(text)}</${tags[kind]}>\n`;
  }
  if (inList) body += '</ul>';
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>Problem report</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:860px;margin:0 auto;padding:16px;color:#1a1d21;background:#fff}h1{font-size:24px}h2{font-size:17px;margin-top:28px;border-bottom:1px solid #dde1e6;padding-bottom:4px}p,li{overflow-wrap:anywhere}pre{font:12px/1.5 ui-monospace,monospace;background:#f5f6f8;padding:10px;border-radius:6px;white-space:pre-wrap;overflow-wrap:anywhere}</style>
</head><body>
${body}</body></html>`;
}

function local(value: string | number | Date): string {
  const d = new Date(value);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

function fileName(at: Date): string {
  return `api_studio_report_${local(at).replace(/[-:]/g, '').replace(' ', '_')}`;
}
