/**
 * App analytics for the portal's Analytics page: users, sessions, screens and events.
 *
 * The same rules apply in every API Studio SDK (Flutter, Android, iOS, JavaScript), so the portal
 * counts them the same way:
 * - on whenever an API key is set; `analytics: false` turns it off (the Node SDK starts with it off:
 *   a server is not an app user);
 * - `session_start` on launch, and when the app comes back after 30 minutes or more in the background;
 * - `screen_view` for every screen change (page changes in the browser, `trackNavigation` in React
 *   Native, the rest with `trackScreen`), ignoring a repeat of the screen already on top;
 * - the app's own events from `ApiStudio.trackEvent`;
 * - users are counted by the install id, a random id kept on the device;
 * - events wait up to 30 s and go in batches of 50 to `/api/v1/analytics/events`, and everything is
 *   sent when the app goes to the background.
 */

export const ANALYTICS_BATCH = 50;
export const ANALYTICS_MAX_QUEUE = 1_000;
export const ANALYTICS_FLUSH_MS = 30_000;
export const ANALYTICS_SESSION_TIMEOUT_MS = 30 * 60 * 1_000;
export const ANALYTICS_MAX_EVENT_NAME = 100;
export const ANALYTICS_MAX_SCREEN_NAME = 200;
export const ANALYTICS_MAX_PARAMETERS = 25;
export const ANALYTICS_MAX_PARAMETER_KEY = 40;
export const ANALYTICS_MAX_PARAMETER_VALUE = 500;

export type AnalyticsValue = string | number | boolean | null;

/** One analytics event as the backend stores it. */
export interface AnalyticsEvent {
  id: string;
  event_name: string;
  screen_name?: string;
  anonymous_user_id?: string;
  session_id?: string;
  timestamp: string;
  parameters: Record<string, AnalyticsValue>;
}

/**
 * Keeps the first 25 keys; numbers, booleans and null stay, strings are cut at 500 characters and
 * anything else becomes its string form.
 */
export function cleanAnalyticsParameters(input?: Record<string, unknown> | null): Record<string, AnalyticsValue> {
  const out: Record<string, AnalyticsValue> = {};
  if (!input || typeof input !== 'object') return out;
  let count = 0;
  for (const [rawKey, value] of Object.entries(input)) {
    if (count >= ANALYTICS_MAX_PARAMETERS) break;
    const key = rawKey.trim().slice(0, ANALYTICS_MAX_PARAMETER_KEY);
    if (!key) continue;
    out[key] = cleanValue(value);
    count++;
  }
  return out;
}

function cleanValue(value: unknown): AnalyticsValue {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return value.slice(0, ANALYTICS_MAX_PARAMETER_VALUE);
  let text: string;
  try {
    text = typeof value === 'object' ? JSON.stringify(value) ?? String(value) : String(value);
  } catch {
    text = String(value);
  }
  return text.slice(0, ANALYTICS_MAX_PARAMETER_VALUE);
}

/** Session, current screen and event building. */
export class AnalyticsState {
  sessionId?: string;
  currentScreen?: string;
  private backgroundedAt?: number;

  constructor(
    private readonly newId: () => string,
    private readonly now: () => number = Date.now,
  ) {}

  newSession(): string {
    this.sessionId = this.newId();
    return this.sessionId;
  }

  onBackground(): void {
    this.backgroundedAt ??= this.now();
  }

  /** True when a new session should start: back after 30 minutes or more. */
  onForeground(): boolean {
    const since = this.backgroundedAt;
    this.backgroundedAt = undefined;
    return since !== undefined && this.now() - since >= ANALYTICS_SESSION_TIMEOUT_MS;
  }

  /** The screen to record, or undefined for an empty name or a repeat of the screen on top. */
  enterScreen(name: string): string | undefined {
    const clean = String(name ?? '').trim().slice(0, ANALYTICS_MAX_SCREEN_NAME);
    if (!clean || clean === this.currentScreen) return undefined;
    this.currentScreen = clean;
    return clean;
  }

  event(name: string, parameters?: Record<string, unknown> | null): AnalyticsEvent | undefined {
    const clean = String(name ?? '').trim().slice(0, ANALYTICS_MAX_EVENT_NAME);
    if (!clean) return undefined;
    return {
      id: this.newId(),
      event_name: clean,
      ...(this.currentScreen ? { screen_name: this.currentScreen } : {}),
      ...(this.sessionId ? { session_id: this.sessionId } : {}),
      timestamp: new Date(this.now()).toISOString(),
      parameters: cleanAnalyticsParameters(parameters),
    };
  }
}
