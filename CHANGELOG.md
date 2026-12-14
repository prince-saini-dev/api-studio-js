# Changelog

All packages share one version.

## 0.2.0

### Added
- **Problem reports from your users**, with or without an API key. `init({ activityTrail: true })` keeps an on-device timeline of screens, taps, API calls, app pauses, outages and crashes across launches. Off by default.
  - Browser: `ApiStudio.reportProblem()` asks what went wrong, then shares or downloads one HTML report. Pages, clicks and outages are recorded automatically.
  - React Native: `ApiStudio.shareSupportReport({ note, shareFile })`. Pass `netInfo` to record outages.
  - All: `buildSupportReport()`, `clearActivityTrail()`, `trackScreen(name)` and `trackTap(label)`.

### Improved
- Logs are sent together every 10 s (50 at once, 2 s after a failed call) instead of every few seconds. Errors go at once, with the calls that led to them, and everything queued is sent when the app goes to the background.
