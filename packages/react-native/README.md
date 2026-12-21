# @api-studio-core/react-native

API logs, crash reporting, and breadcrumbs for React Native and Expo, sent to
[API Studio](https://apistudio.cloud). Pure JavaScript: no native code and no
pod install, and it works in Expo Go.

## Install

```bash
npm install @api-studio-core/react-native @react-native-async-storage/async-storage
```

AsyncStorage is optional but recommended. With it, logs queued while offline,
and crashes that close the app, are kept and sent on the next launch.

## Set up

Initialise once, as early as possible, for example at the top of `index.js` or `App.tsx`:

```ts
import AsyncStorage from '@react-native-async-storage/async-storage';
import { ApiStudio } from '@api-studio-core/react-native';

ApiStudio.init({
  apiKey: 'YOUR_API_KEY', // Portal → Project → API Keys
  storage: AsyncStorage,
  app: { name: 'Shop', version: '2.4.0', build: '118' },
  enabled: __DEV__ || isInternalBuild, // keep production builds clean if you like
});
```

That's all. Every request made with `fetch`, axios, or any XHR-based client is
logged, and uncaught JS errors and unhandled promise rejections are reported.

## Testers

```ts
ApiStudio.setUser({ id: tester.id, email: tester.email, name: tester.name });
ApiStudio.setUser(null); // on sign-out
```

## App analytics

With an API key, the portal's **Analytics** page shows active users, sessions, screens and your own
events. Screens come from `trackNavigation` (below) or `ApiStudio.trackScreen(name)`.

```ts
ApiStudio.trackEvent('purchase', { plan: 'pro', amount: 499 });
```

`session_start` is sent on launch and when the app comes back after 30 minutes or more in the
background. Users are counted by a random install id kept in `storage`; do not put personal data in
parameters. Events go in batches every 30 s and when the app goes to the background. Turn it off with
`analytics: false`.

## Screens (React Navigation)

```tsx
import { NavigationContainer, useNavigationContainerRef } from '@react-navigation/native';
import { trackNavigation } from '@api-studio-core/react-native';

const navigationRef = useNavigationContainerRef();
const track = useMemo(() => trackNavigation(navigationRef), []);
<NavigationContainer ref={navigationRef} onReady={track} onStateChange={track}>
```

## Report errors yourself

```ts
try {
  await checkout();
} catch (error) {
  ApiStudio.captureException(error, { tags: { step: 'checkout' }, extra: { cartId } });
}
ApiStudio.captureMessage('Payment sheet closed without result');
ApiStudio.addBreadcrumb({ category: 'user', message: 'Tapped Pay' });
```

## Problem reports from your users

With `activityTrail` on, the SDK keeps a timeline of screens, taps, API calls, app pauses, outages and
crashes on the device, across launches. A user can send it to your support team as one report. This
works **without an API key**.

```ts
import NetInfo from '@react-native-community/netinfo'; // optional: shows when the internet was missing

ApiStudio.init({
  // apiKey can be left out: nothing is uploaded then
  storage: AsyncStorage,
  netInfo: NetInfo,
  app: { version: '2.4.0', build: '118' },
  activityTrail: {
    reportContext: async () => ({ last_sync: await lastSync(), pending_orders: await pendingOrders() }),
  },
});

ApiStudio.trackTap('Pay now'); // taps are not recorded by themselves in React Native

// Behind a "Report a problem" button, after asking what went wrong:
await ApiStudio.shareSupportReport({ note });
```

React Native cannot share files by itself, so the report is shared as plain text. To share a PDF, pass
`shareFile`, for example with Expo:

```ts
await ApiStudio.shareSupportReport({
  note,
  shareFile: async (report) => {
    const { uri } = await Print.printToFileAsync({ html: report.html });
    await Sharing.shareAsync(uri, { mimeType: 'application/pdf' });
  },
});
```

`ApiStudio.buildSupportReport()` returns `html`, `text`, `json` and `findings` for your own upload, and
`ApiStudio.clearActivityTrail()` deletes everything, e.g. on sign-out.

Off by default. While it is on, the trail and the last 50 API calls (redacted, bodies cut at 8,000
characters) are stored on the device for up to 7 days. Nothing is sent until the user shares a report.
Tell your users what a report contains. What the user types is never recorded.

## Options

| Option | Default | |
|---|---|---|
| `apiKey` | required | Key from the portal. Optional with `activityTrail` |
| `enabled` | `true` | Turn the SDK off without removing calls |
| `captureNetwork` / `captureErrors` | `true` | Automatic capture |
| `storage` | none | `AsyncStorage` for the offline and crash queue |
| `app` | none | `{name, version, build}`; the portal groups crashes by release |
| `redactHeaders` / `redactKeys` | | Added to the built-in list |
| `ignoreUrls` | `[]` | Substrings or RegExps never logged |
| `maxBodyChars` | `65536` | Longer bodies are cut and marked truncated |
| `beforeSendLog` / `beforeSendError` | | Change an item, or return `null` to drop it |
| `activityTrail` | off | On-device timeline for problem reports (`true` or settings) |
| `netInfo` | none | `NetInfo`, to note outages in the trail |
| `debug` | `false` | Print SDK diagnostics |

## Limits

* Release builds without source maps show minified function names in stack
  traces. Source map upload is planned.
* Native (Java/Kotlin/Swift) crashes are not captured yet. The native Android and
  iOS SDKs will add that.
