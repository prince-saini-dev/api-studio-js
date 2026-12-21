import { ApiStudioClient, type RecordedRequest } from './client';
import type { SupportReport, SupportReportOptions } from './report';
import type { ApiStudioOptions, AppInfo, Breadcrumb, CaptureContext, PlatformAdapter, UserInfo } from './types';

/** The public `ApiStudio` object each platform package exports. Every call is safe before `init`. */
export interface ApiStudioSdk<O extends ApiStudioOptions = ApiStudioOptions> {
  /** Starts the SDK. Call once, as early as possible. */
  init(options: O): void;
  setUser(user: UserInfo | null): void;
  setApp(app: AppInfo): void;
  /** Reports an error you caught (`handled: true` unless you say otherwise). */
  captureException(error: unknown, context?: CaptureContext): void;
  captureMessage(message: string, context?: CaptureContext): void;
  addBreadcrumb(breadcrumb: Breadcrumb): void;
  /**
   * Records the screen the user is on, for the portal's Analytics page and problem reports.
   * `trackNavigation` and the browser SDK do this for you. A repeat of the screen on top is ignored by analytics.
   */
  trackScreen(name: string, parameters?: Record<string, unknown>): void;
  /**
   * Records one of your app's own events for the portal's Analytics page, e.g.
   * `ApiStudio.trackEvent('purchase', { plan: 'pro' })`. Names are cut at 100 characters;
   * `parameters` keep the first 25 keys, with numbers, booleans and strings (cut at 500
   * characters). Do not put personal data in them. Needs an API key.
   */
  trackEvent(name: string, parameters?: Record<string, unknown>): void;
  /** Records a tap. The browser SDK does this for you when `activityTrail` is on. */
  trackTap(label: string): void;
  /** Builds a problem report from the activity trail, for your own upload. Rejects when `activityTrail` is off. */
  buildSupportReport(options?: SupportReportOptions): Promise<SupportReport>;
  /** Deletes the activity trail, e.g. on sign-out. */
  clearActivityTrail(): Promise<void>;
  /** Records a request made by an HTTP client the SDK does not instrument. */
  recordRequest(request: RecordedRequest): void;
  /** Sends everything queued now. */
  flush(): Promise<void>;
  /** Removes instrumentation and sends what is left. */
  close(): Promise<void>;
  readonly client: ApiStudioClient | undefined;
}

export function createApiStudio<O extends ApiStudioOptions>(adapter: (options: O) => PlatformAdapter): ApiStudioSdk<O> {
  let client: ApiStudioClient | undefined;
  return {
    init(options) {
      if (client) {
        client.debug('init() called again; ignoring.');
        return;
      }
      try {
        client = new ApiStudioClient(options, adapter(options));
        client.start();
      } catch (error) {
        client = undefined;
        console.warn('[API Studio] Not started:', error instanceof Error ? error.message : error);
      }
    },
    setUser: (user) => client?.setUser(user),
    setApp: (app) => client?.setApp(app),
    captureException: (error, context) => client?.captureException(error, context),
    captureMessage: (message, context) => client?.captureMessage(message, context),
    addBreadcrumb: (breadcrumb) => client?.addBreadcrumb(breadcrumb),
    trackScreen: (name, parameters) => client?.trackScreen(name, parameters),
    trackEvent: (name, parameters) => client?.trackEvent(name, parameters),
    trackTap: (label) => client?.trackTap(label),
    buildSupportReport: (options) =>
      client?.buildSupportReport(options) ?? Promise.reject(new Error('API Studio: call init() with `activityTrail` first.')),
    clearActivityTrail: () => client?.trail?.clear() ?? Promise.resolve(),
    recordRequest: (request) => client?.recordRequest(request),
    flush: () => client?.flush(true) ?? Promise.resolve(),
    async close() {
      const current = client;
      client = undefined;
      await current?.close();
    },
    get client() {
      return client;
    },
  };
}
