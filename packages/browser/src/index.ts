import {
  createApiStudio,
  instrumentFetch,
  instrumentXhr,
  type ApiStudioClient,
  type ApiStudioOptions,
  type DeviceInfo,
  type KeyValueStorage,
  type PlatformAdapter,
  type SupportReportOptions,
} from '@api-studio-core/core';

export * from '@api-studio-core/core';

export const SDK_VERSION = '0.2.0';

export interface BrowserOptions extends ApiStudioOptions {
  /** Record page changes (history pushState / popstate) as breadcrumbs. Default true. */
  captureNavigation?: boolean;
}

// Taken before instrumentFetch wraps it, so uploads are never logged.
const nativeFetch: typeof fetch | undefined = typeof fetch === 'function' ? fetch.bind(globalThis) : undefined;

/** localStorage, or nothing in private mode / when storage is blocked. */
function localStorageAdapter(): KeyValueStorage | undefined {
  try {
    const storage = globalThis.localStorage;
    const probe = '__apistudio_probe__';
    storage.setItem(probe, '1');
    storage.removeItem(probe);
    return {
      getItem: (key) => storage.getItem(key),
      setItem: (key, value) => {
        try {
          storage.setItem(key, value);
        } catch {
          // Quota exceeded: keep going in memory.
        }
      },
      removeItem: (key) => storage.removeItem(key),
    };
  } catch {
    return undefined;
  }
}

function describeDevice(): DeviceInfo {
  const nav = (globalThis as { navigator?: Navigator & { userAgentData?: { platform?: string; mobile?: boolean } } }).navigator;
  const ua = nav?.userAgent ?? '';
  return {
    os: 'web',
    os_version: nav?.userAgentData?.platform || platformFromUa(ua),
    model: browserFromUa(ua),
    ...(nav?.language ? { locale: nav.language } : {}),
    ...(typeof location !== 'undefined' ? { page: location.origin + location.pathname } : {}),
  };
}

function platformFromUa(ua: string): string {
  if (/android/i.test(ua)) return 'Android';
  if (/iphone|ipad|ipod/i.test(ua)) return 'iOS';
  if (/mac os x/i.test(ua)) return 'macOS';
  if (/windows/i.test(ua)) return 'Windows';
  if (/linux/i.test(ua)) return 'Linux';
  return 'unknown';
}

function browserFromUa(ua: string): string {
  const match =
    /(Edg|OPR|SamsungBrowser|Firefox|Chrome|CriOS|FxiOS)\/(\d+)/.exec(ua) ?? (/Version\/(\d+).*Safari/.test(ua) ? ['', 'Safari', /Version\/(\d+)/.exec(ua)![1]] : null);
  if (!match) return 'Browser';
  const names: Record<string, string> = { Edg: 'Edge', OPR: 'Opera', CriOS: 'Chrome', FxiOS: 'Firefox', SamsungBrowser: 'Samsung Internet' };
  return `${names[match[1]!] ?? match[1]} ${match[2]}`;
}

function installErrorHandlers(client: ApiStudioClient): () => void {
  const onError = (event: ErrorEvent) => {
    // Resource load errors (img/script 404) have no error object; skip them.
    if (!event.error && !event.message) return;
    client.captureException(event.error ?? { name: 'Error', message: event.message, stack: `at ${event.filename}:${event.lineno}:${event.colno}` }, {
      fatal: true,
      handled: false,
    });
  };
  const onRejection = (event: PromiseRejectionEvent) => {
    client.captureException(event.reason, { fatal: false, handled: false, tags: { mechanism: 'unhandledrejection' } });
  };
  addEventListener('error', onError);
  addEventListener('unhandledrejection', onRejection);
  return () => {
    removeEventListener('error', onError);
    removeEventListener('unhandledrejection', onRejection);
  };
}

function installNavigation(client: ApiStudioClient): () => void {
  let previous = location.pathname + location.search;
  client.trail?.screen(location.pathname);
  // Analytics screens are paths, without the query, so /item?id=1 and /item?id=2 count as one screen.
  client.trackAnalyticsScreen(location.pathname);
  const record = () => {
    const current = location.pathname + location.search;
    if (current === previous) return;
    client.addBreadcrumb({ category: 'navigation', message: `${previous} → ${current}`, data: { from: previous, to: current } });
    client.trackAnalyticsScreen(location.pathname);
    previous = current;
  };
  const { pushState, replaceState } = history;
  history.pushState = function (...args) {
    const result = pushState.apply(this, args);
    record();
    return result;
  };
  history.replaceState = function (...args) {
    const result = replaceState.apply(this, args);
    record();
    return result;
  };
  addEventListener('popstate', record);
  return () => {
    history.pushState = pushState;
    history.replaceState = replaceState;
    removeEventListener('popstate', record);
  };
}

const TAPPABLE = 'button, a, input, select, textarea, summary, label, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="checkbox"], [role="switch"], [onclick]';

/** Names a control without ever using what the user typed or chose. */
function controlLabel(element: Element, useText: boolean): string {
  const tag = element.tagName.toLowerCase();
  const attribute = (name: string) => element.getAttribute(name)?.trim() || undefined;
  const isField = tag === 'input' || tag === 'select' || tag === 'textarea';
  const isButtonInput = tag === 'input' && /^(button|submit|reset)$/i.test(attribute('type') ?? '');
  const text = !useText
    ? undefined
    : isButtonInput
      ? attribute('value')
      : isField || (element as HTMLElement).isContentEditable
        ? undefined
        : element.textContent?.replace(/\s+/g, ' ').trim().slice(0, 80) || undefined;
  // One character is most likely a key of the page's own PIN pad.
  const readable = (value: string | undefined) => (value && value.length > 1 ? value : undefined);
  const label =
    attribute('data-testid') ?? readable(useText ? attribute('aria-label') : undefined) ?? readable(text) ?? attribute('id') ?? attribute('name') ?? (useText ? attribute('placeholder') ?? attribute('title') : undefined);
  const kind = attribute('role') ?? (tag === 'a' ? 'link' : isButtonInput ? 'button' : isField ? 'field' : tag);
  return label ? `${kind} "${label}"` : kind;
}

function installTaps(client: ApiStudioClient): () => void {
  const onClick = (event: Event) => {
    try {
      const target = event.target as Element | null;
      const control = target?.closest?.(TAPPABLE);
      if (control) client.trackTap(controlLabel(control, client.trail?.options.recordTapText !== false));
    } catch {
      // Never break the page's click.
    }
  };
  document.addEventListener('click', onClick, true);
  return () => document.removeEventListener('click', onClick, true);
}

function installConnectivity(client: ApiStudioClient): () => void {
  const update = () => client.trail?.setOnline(navigator.onLine !== false);
  update();
  addEventListener('online', update);
  addEventListener('offline', update);
  return () => {
    removeEventListener('online', update);
    removeEventListener('offline', update);
  };
}

function adapter(options: BrowserOptions): PlatformAdapter {
  if (!nativeFetch) throw new Error('fetch is not available in this browser.');
  return {
    sdk: { name: 'api_studio.browser', version: SDK_VERSION, platform: 'browser' },
    fetch: nativeFetch,
    device: describeDevice,
    storage: localStorageAdapter(),
    tracksLifecycle: true,
    install(client) {
      const undo: Array<() => void> = [];
      if (options.captureNetwork !== false) undo.push(instrumentFetch(client), instrumentXhr(client));
      if (options.captureErrors !== false) undo.push(installErrorHandlers(client));
      if (options.captureNavigation !== false && typeof history !== 'undefined') undo.push(installNavigation(client));
      if (client.trail) {
        if (client.trail.options.trackTaps !== false) undo.push(installTaps(client));
        undo.push(installConnectivity(client));
      }
      // Save the queue when the tab is hidden or closed; it is sent on the next visit.
      const onHide = () => {
        const hidden = document.visibilityState === 'hidden';
        client.trail?.setPaused(hidden);
        if (hidden) {
          client.onBackground();
          void client.persist().then(() => client.flush(true));
        } else {
          client.onForeground();
        }
      };
      const onPageHide = () => {
        client.trail?.setPaused(true);
        client.onBackground();
        void client.persist();
      };
      // A page restored from the back/forward cache is in use again.
      const onPageShow = () => {
        client.trail?.setPaused(document.visibilityState === 'hidden');
        if (document.visibilityState !== 'hidden') client.onForeground();
      };
      addEventListener('pageshow', onPageShow);
      document.addEventListener('visibilitychange', onHide);
      addEventListener('pagehide', onPageHide);
      undo.push(() => {
        document.removeEventListener('visibilitychange', onHide);
        removeEventListener('pagehide', onPageHide);
        removeEventListener('pageshow', onPageShow);
      });
      return () => undo.forEach((fn) => fn());
    },
  };
}

const sdk = createApiStudio<BrowserOptions>(adapter);

/**
 * Shares the report as one HTML file through the device's share sheet, or
 * downloads it where files cannot be shared (most desktop browsers).
 */
async function shareSupportReport(options: SupportReportOptions = {}): Promise<'shared' | 'downloaded' | 'cancelled'> {
  const report = await sdk.buildSupportReport(options);
  const file = new File([report.html], `${report.fileName}.html`, { type: 'text/html' });
  if (navigator.share && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: 'Problem report' });
      return 'shared';
    } catch (error) {
      if ((error as { name?: string }).name === 'AbortError') return 'cancelled';
      // The browser refused (e.g. the click was too long ago): download it instead.
    }
  }
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return 'downloaded';
}

export const ApiStudio = Object.assign(sdk, {
  shareSupportReport,
  /** Asks what went wrong, then shares or downloads the report. Put it behind a "Report a problem" button. */
  async reportProblem(options: Omit<SupportReportOptions, 'note'> = {}): Promise<'shared' | 'downloaded' | 'cancelled'> {
    const note = globalThis.prompt('What went wrong?');
    return note === null ? 'cancelled' : shareSupportReport({ ...options, note });
  },
});
export default ApiStudio;
