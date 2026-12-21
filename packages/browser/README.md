# @api-studio-core/browser

API logs, crash reporting, and breadcrumbs for web apps, sent to
[API Studio](https://apistudio.cloud). Works with React, Next.js (client side),
Vue, Angular, Svelte, and plain JavaScript.

```bash
npm install @api-studio-core/browser
```

```ts
import { ApiStudio } from '@api-studio-core/browser';

ApiStudio.init({
  apiKey: 'YOUR_API_KEY',
  app: { name: 'Shop web', version: '2.4.0' },
});
ApiStudio.setUser({ id: 'tester-7' });
```

The SDK records:

* every `fetch` and XHR request (axios included), with secrets redacted in the browser
* uncaught errors and unhandled promise rejections
* route changes (`history.pushState`, back/forward) as breadcrumbs
* app analytics for the portal's Analytics page: sessions, a screen view for every page path,
  and your own events with `ApiStudio.trackEvent('purchase', { plan: 'pro' })`.
  Users are counted by a random id kept in `localStorage`; a new session starts after 30 minutes
  in a hidden tab. Turn it off with `analytics: false`.

The queue is kept in `localStorage`, so logs from a closed tab are sent on the
next visit. Options are the same as [`@api-studio-core/react-native`](../react-native),
plus `captureNavigation` (default `true`).

Your API must allow the browser to read response bodies (CORS). Opaque
`no-cors` responses are logged without a body.

## Problem reports from your users

```ts
ApiStudio.init({ activityTrail: true, app: { version: '2.4.0' } }); // an API key is optional here

reportButton.onclick = () => ApiStudio.reportProblem(); // asks what went wrong, then shares or downloads the report
```

The trail records pages, clicks, API calls, outages, crashes and when the tab was hidden. The report is
one HTML file, which can be printed to PDF. Use `shareSupportReport({ note })` with your own form,
`buildSupportReport()` for your own upload, and `clearActivityTrail()` on sign-out. Two tabs of the
same site share one stored trail, and the tab that saves last wins.

Off by default. While it is on, the trail and the last 50 API calls (redacted, bodies cut at 8,000
characters) are stored on the device for up to 7 days. Nothing is sent until the user shares a report.
Tell your users what a report contains. What the user types is never recorded, but the visible text of
a tapped control is, unless you set `recordTapText` to `false`.
