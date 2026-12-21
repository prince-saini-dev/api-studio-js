import { AppState, Platform, Share } from 'react-native';
import {
  createApiStudio,
  instrumentXhr,
  type ApiStudioClient,
  type ApiStudioOptions,
  type DeviceInfo,
  type PlatformAdapter,
  type SupportReport,
  type SupportReportOptions,
} from '@api-studio-core/core';

export * from '@api-studio-core/core';

export const SDK_VERSION = '0.2.0';

export interface ReactNativeOptions extends ApiStudioOptions {
  /**
   * Pass `AsyncStorage` (from `@react-native-async-storage/async-storage`) so the
   * offline queue and fatal crashes survive an app restart. Without it,
   * a fatal crash is sent only if the upload finishes before the app closes.
   */
  storage?: ApiStudioOptions['storage'];
  /**
   * Pass `NetInfo` (from `@react-native-community/netinfo`) so the activity
   * trail shows when the internet was missing. Used only with `activityTrail`.
   */
  netInfo?: NetInfoLike;
  /** How long a fatal crash may wait for its upload before the app closes. Default 1500 ms. */
  fatalFlushTimeoutMs?: number;
}

export interface NetInfoLike {
  addEventListener(listener: (state: { type: string; isConnected: boolean | null; isInternetReachable?: boolean | null }) => void): () => void;
}

export interface ShareReportOptions extends SupportReportOptions {
  /**
   * Shares the report as a file, e.g. a PDF made from `report.html` with
   * `expo-print`. Without it the report is shared as plain text, because
   * React Native itself cannot share files.
   */
  shareFile?: (report: SupportReport) => Promise<void>;
}

type ErrorHandler = (error: unknown, isFatal?: boolean) => void;
interface ErrorUtilsShape {
  getGlobalHandler(): ErrorHandler;
  setGlobalHandler(handler: ErrorHandler): void;
}
interface HermesShape {
  enablePromiseRejectionTracker?: (options: {
    allRejections: boolean;
    onUnhandled: (id: number, rejection: unknown) => void;
    onHandled?: (id: number) => void;
  }) => void;
}

// Captured before anything is wrapped. On React Native fetch is built on
// XMLHttpRequest, which is what gets instrumented; uploads are skipped by URL.
const uploadFetch: typeof fetch = (...args) => globalThis.fetch(...args);

function describeDevice(): DeviceInfo {
  const constants = (Platform as unknown as { constants?: Record<string, unknown> }).constants ?? {};
  const model =
    (constants.Model as string | undefined) ??
    (Platform.OS === 'ios' ? ((Platform as unknown as { isPad?: boolean }).isPad ? 'iPad' : 'iPhone') : undefined);
  return {
    os: Platform.OS,
    os_version: String(Platform.Version ?? ''),
    ...(model ? { model } : {}),
    ...(constants.Manufacturer ? { manufacturer: String(constants.Manufacturer) } : {}),
    runtime: (globalThis as { HermesInternal?: unknown }).HermesInternal ? 'hermes' : 'jsc',
  };
}

function installErrorHandlers(client: ApiStudioClient, timeoutMs: number): () => void {
  const errorUtils = (globalThis as { ErrorUtils?: ErrorUtilsShape }).ErrorUtils;
  const undo: Array<() => void> = [];

  if (errorUtils) {
    const previous = errorUtils.getGlobalHandler();
    const handler: ErrorHandler = (error, isFatal) => {
      client.captureException(error, { fatal: Boolean(isFatal), handled: false });
      if (!isFatal) {
        previous?.(error, isFatal);
        return;
      }
      // Save, try to send, then let React Native close the app as usual.
      const done = () => previous?.(error, isFatal);
      const timer = setTimeout(done, timeoutMs);
      client
        .persist()
        .then(() => client.flush(true))
        .finally(() => {
          clearTimeout(timer);
          done();
        });
    };
    errorUtils.setGlobalHandler(handler);
    undo.push(() => errorUtils.setGlobalHandler(previous));
  }

  const hermes = (globalThis as { HermesInternal?: HermesShape }).HermesInternal;
  if (hermes?.enablePromiseRejectionTracker) {
    hermes.enablePromiseRejectionTracker({
      allRejections: true,
      onUnhandled: (_id, rejection) => {
        client.captureException(rejection, { fatal: false, handled: false, tags: { mechanism: 'unhandledrejection' } });
        if (__DEV__) console.warn('Possible unhandled promise rejection:', rejection);
      },
    });
  }

  return () => undo.forEach((fn) => fn());
}

/**
 * Saves and sends everything queued when the app leaves the foreground: the
 * OS may kill a background app at any time, and logs otherwise wait for the
 * next flush interval.
 */
function flushInBackground(client: ApiStudioClient): () => void {
  try {
    const subscription = AppState?.addEventListener?.('change', (state) => {
      // iOS passes through 'inactive' for a call or Control Center: the app is still in use.
      if (state === 'background') {
        client.trail?.setPaused(true);
        client.onBackground();
      }
      if (state === 'active') {
        client.trail?.setPaused(false);
        client.onForeground();
      }
      if (state === 'background' || state === 'inactive') {
        void client.persist().then(() => client.flush(true));
      }
    });
    return () => subscription?.remove();
  } catch {
    return () => {};
  }
}

function watchConnectivity(client: ApiStudioClient, netInfo: NetInfoLike): () => void {
  return netInfo.addEventListener((state) => {
    if (state.isConnected === null) return; // not known yet
    client.trail?.setOnline(state.isConnected && state.isInternetReachable !== false, state.type === 'none' ? undefined : state.type);
  });
}

function adapter(options: ReactNativeOptions): PlatformAdapter {
  return {
    sdk: { name: 'api_studio.react_native', version: SDK_VERSION, platform: 'react-native' },
    fetch: uploadFetch,
    device: describeDevice,
    storage: options.storage,
    tracksLifecycle: true,
    install(client) {
      const undo: Array<() => void> = [];
      if (options.captureNetwork !== false) undo.push(instrumentXhr(client));
      if (options.captureErrors !== false) undo.push(installErrorHandlers(client, options.fatalFlushTimeoutMs ?? 1500));
      undo.push(flushInBackground(client));
      if (client.trail && options.netInfo) undo.push(watchConnectivity(client, options.netInfo));
      return () => undo.forEach((fn) => fn());
    },
  };
}

const sdk = createApiStudio<ReactNativeOptions>(adapter);

export const ApiStudio = Object.assign(sdk, {
  /**
   * Builds a problem report and opens the share sheet. Ask the user what went
   * wrong first and pass it as `note`. Needs `activityTrail` in `init`.
   */
  async shareSupportReport({ shareFile, ...options }: ShareReportOptions = {}): Promise<SupportReport> {
    const report = await sdk.buildSupportReport(options);
    if (shareFile) await shareFile(report);
    else await Share.share({ title: 'Problem report', message: report.text });
    return report;
  },
});
export default ApiStudio;

/**
 * Records screen changes as breadcrumbs for React Navigation:
 *
 * ```tsx
 * const navigationRef = useNavigationContainerRef();
 * const track = useMemo(() => trackNavigation(navigationRef), []);
 * <NavigationContainer ref={navigationRef} onReady={track} onStateChange={track}>
 * ```
 */
export function trackNavigation(navigationRef: { getCurrentRoute(): { name: string } | undefined }): () => void {
  let previous: string | undefined;
  return () => {
    try {
      const current = navigationRef.getCurrentRoute()?.name;
      if (!current || current === previous) return;
      ApiStudio.addBreadcrumb({
        category: 'navigation',
        message: previous ? `${previous} → ${current}` : current,
        data: { from: previous ?? null, to: current },
      });
      ApiStudio.client?.trackAnalyticsScreen(current);
      previous = current;
    } catch {
      // Never break navigation.
    }
  };
}
