# Changelog

All packages share one version.

## Unreleased

### Added
- **App analytics for the portal's Analytics page.** With an API key, the SDKs send `session_start` (on launch, and after 30 minutes or more in the background), a `screen_view` for every screen and your own events from the new `ApiStudio.trackEvent(name, parameters)`. Browser: every page path, automatically. React Native: every route `trackNavigation` sees. `trackScreen(name)` now also feeds analytics. Users are counted by the install id. Events go in batches every 30 s and when the app goes to the background. Turn it off with `init({ analytics: false })`. Node: off unless `analytics: true` (a server is not an app user).

## 0.2.0

### Added
- **Problem reports from your users**, with or without an API key. `init({ activityTrail: true })` keeps an on-device timeline of screens, taps, API calls, app pauses, outages and crashes across launches. Off by default.
  - Browser: `ApiStudio.reportProblem()` asks what went wrong, then shares or downloads one HTML report. Pages, clicks and outages are recorded automatically.
  - React Native: `ApiStudio.shareSupportReport({ note, shareFile })`. Pass `netInfo` to record outages.
  - All: `buildSupportReport()`, `clearActivityTrail()`, `trackScreen(name)` and `trackTap(label)`.

### Improved
- Logs are sent together every 10 s (50 at once, 2 s after a failed call) instead of every few seconds. Errors go at once, with the calls that led to them, and everything queued is sent when the app goes to the background.
