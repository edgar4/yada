---
layout: doc
title: "Browser client and widget"
description: "Embed Yada’s browser SDK and accessible chat widget with authenticated streaming, reconnect cursors, explicit approvals and isolated themes."
---

# Browser client and widget

Import the browser entrypoints through your application's module bundler. They do not import provider adapters, storage, Node APIs, or secrets. Serve the API over HTTPS and provide host authentication through cookies or a header callback. Keep provider keys on the server.

```ts
import { BrowserClient } from "@edgaralochi/yada/client";
import { defineYadaWidget, type YadaWidget } from "@edgaralochi/yada/widget";

const client = new BrowserClient({
  baseUrl: location.origin,
  credentials: "same-origin",
  headers: async () => ({ authorization: `Bearer ${await getSessionToken()}` }),
});
defineYadaWidget();
const widget = document.querySelector<YadaWidget>("yada-chat");
widget?.configure({
  client,
  conversationId: "support-chat",
  profileId: "support",
});
```

Place `<yada-chat></yada-chat>` in the host markup. `defineYadaWidget()` explicitly registers the component, accepts an optional custom element name, and does nothing during server rendering. Configure the element after registration. Registration is idempotent. Rendering creates no global styles or UI outside the element's Shadow DOM.

## Without a bundler

`dist/yada-widget.js` (also `@edgaralochi/yada/widget.js`) is a single minified script with the client and widget; it exposes a `Yada` global. Serve it from your own origin:

```html
<yada-chat></yada-chat>
<script src="/assets/yada-widget.js"></script>
<script>
  Yada.defineYadaWidget();
  document.querySelector("yada-chat").configure({
    client: new Yada.BrowserClient({ baseUrl: location.origin }),
    conversationId: "support-chat",
    profileId: "support",
  });
</script>
```

## Content Security Policy

The widget adopts its styles as a constructed stylesheet (`adoptedStyleSheets`), which a `style-src` policy without `'unsafe-inline'` allows. Browsers without it fall back to an inline `<style>` element, which a strict `style-src` blocks; allow it with a nonce or `'unsafe-inline'` if you must support them. The widget needs no inline scripts, `eval` or external resources; `connect-src` must allow the API origin.

The host owns authentication, conversation identity, profile selection, and API deployment. `baseUrl` is an absolute HTTP(S) URL prefix; the client appends `/v1/conversations/...`. Credentials, queries and fragments in that URL are rejected. API redirects fail rather than forwarding requests to another endpoint. `credentials` defaults to `same-origin`. The optional `headers` callback runs for every request and retry so refreshed authentication can be used. Cross-origin deployments require the server to allow the host origin and relevant credentials/headers. The client does not persist credentials.

## Framework-independent runs

```ts
const input = client.createInput("support", "Check order 42");
const job = await client.createRun("support-chat", input);
const controller = new AbortController();
let cursor = 0;
for await (const event of client.events("support-chat", job.id, {
  after: cursor,
  signal: controller.signal,
  onReconnect: () => showConnectionStatus("Reconnecting"),
})) {
  cursor = event.sequence;
  renderText(event.text ?? event.type);
}
```

Persist the input ID before submission if the host must recover across page reloads. Retrying `createRun` with the same `JobInput` preserves the server's idempotency boundary. `createInput` accepts an explicit third-argument ID for host persistence. `getRun` retrieves the durable snapshot.

- For a widget, call `await widget.resume(savedRunId)` after configuration to load its saved history and replay the run without submitting new input. The host owns persistence of that run ID.
- If the run no longer exists, for example after retention deleted it, the widget clears to an empty chat without showing an error and `resume` rejects with `ClientError` status `404`, so the host can forget the saved ID. Any other failure shows the load error and rejects with the same type: `error.status` tells them apart, and it is `undefined` for network failures.
- Before submission, the widget emits a bubbling, composed `yada-run` CustomEvent with `{ conversationId, runId }` (`WidgetRunDetail`); persist that detail to reconnect after reload.
- When a run reaches a terminal state, including a resumed run, it emits a bubbling, composed `yada-run-end` CustomEvent with `{ conversationId, runId, status }` (`WidgetRunEndDetail`), where `status` is `completed`, `failed` or `cancelled`.
- Creation retries keep the same ID.
- Persist the last processed event sequence and pass it as `after` to resume. Events are version-validated, contiguous and deduplicated; terminal events close iteration. Persist application effects together with the cursor if exactly-once display or downstream processing is required.

Each request has a deadline of `timeoutMs` (default 15000, maximum 300000, `0` turns it off). A request that misses it rejects with `ClientError` status `408`. `createRun` and `steer` retry it, as below; other calls don't. A silent event stream is normal during a long tool call, so after `timeoutMs` without an event the client checks the run with a `GET`, and only a failed check ends the stream. If only the worker is down, the API still answers that check, so the widget keeps waiting for it.

Network failures, HTTP 5xx, 408 and 429 responses retry in `createRun`, `steer` and event subscriptions, up to `maxRetries` (default 3, maximum 10), with exponential backoff starting at `reconnectDelayMs` (default 500, maximum 30000) and capped at 30 seconds. A `Retry-After` header raises the wait to at least its value, within the cap. Authentication failures, invalid event payloads and sequence gaps fail immediately. Each subscription has a bounded reconnect budget. When exhausted, explicitly subscribe again with the last cursor. Event lines are limited to 64 KiB and JSON response bodies to 2 MiB. Abort signals stop fetches, readers and retry waits; disconnecting does not cancel the server run.

Call `cancel(conversationId, runId)` to request server cancellation. Cancellation is asynchronous; consume the terminal event to learn the final result. For `awaiting_approval`, fetch `getApproval(conversationId, runId, approvalId)`, show its preview as text, and submit an explicit `decide(..., approved)` choice. The server enforces ownership, expiry and decision validity. A decision request can fail if the action expires or its state changes; fetch the current approval before offering another decision. `getScreen(conversationId, runId)` returns the run's latest [computer screenshot](computer.md#service-and-widget) as a `Blob`, or `undefined`.

## Widget behavior and themes

The widget shows the conversation as chat bubbles: the user's messages on the right in the accent color, assistant replies on the left. Enter sends a message and Shift+Enter adds a new line. It includes a labeled message field, keyboard-operable controls, a polite conversation log, status announcements, alerts and visible focus indicators. Approval controls show the server preview as text and require an explicit approve or decline. Expired or nonpending approval snapshots disable decision buttons. Server events and previews use text nodes, never HTML.

While a run is active the message field stays enabled: sending a message steers the running run (`BrowserClient.steer`) and appears in the conversation. If the run ends first, the widget starts a new run with the text after a completed run, including a message the run accepted but never read, and leaves the text in the field after a failed or cancelled one, so nothing is lost or sent twice. Approvals include a "Remember this approval for this run" checkbox, off by default; when checked, approving sends `remember: "run"` so identical later actions in the run are approved automatically. The checkbox is hidden unless the service enables run grants ([`rememberApprovals`](actions.md#remembered-approvals)). Failed and cancelled runs show a message in the alert region; the codes `limit`, `dependency_failed`, `refused`, `timeout`, `retry_exhausted`, `corrupt_record` and `cancelled` have specific texts, any other failure a generic one.

Pass `labels` to `configure` to translate or reword any UI string; omitted keys keep their English defaults:

```ts
widget.configure({
  client,
  conversationId,
  profileId,
  labels: {
    title: "Assistent",
    send: "Senden",
    placeholder: "Nachricht",
    errorTimeout: "Zeitüberschreitung.",
  },
});
```

Keys (`WidgetLabels`): `title`, `empty`, `conversation`, `message`, `placeholder`, `send`, `cancel`, `reconnect`, `you`, `ready`, `loading`, `connecting`, `reconnecting`, `disconnected`, `toolRunning` and `toolFinished` (with `{tool}`), `tool`, `queued`, `running`, `progress`, `reconciling`, `steeringReceived`, `awaitingApproval`, `completed`, `failed`, `cancelled`, `cancelRequested`, `approved`, `declined`, `approvalGroup`, `approvalTitle`, `approvalScreen`, `approve`, `decline`, `remember`, `loadFailed`, `connectionFailed`, `cancelFailed`, `decisionFailed`, `steerFailed`, `messageInvalid`, `sources`, `errorFailed`, `errorCancelled`, `errorLimit`, `errorDependencyFailed`, `errorRefused`, `errorTimeout`, `errorRetryExhausted` and `errorCorruptRecord`. `{name}` works in all of them; see [Widget theming](theming.md#naming). Assistant replies and server-provided text are shown as received. Markdown links to `http(s)` URLs open in a new tab and show their host on hover, and up to 20 cited web sources are listed under the reply (parts `sources` and `source`).

Reconnect preserves the submitted input ID and event cursor. Removing an element aborts its browser requests; reattaching the same element resumes its active run. `configure` aborts the prior subscription and resets local display state. Explicit **Cancel run** requests server cancellation. Approval and cancellation failures appear in the alert region. Hosts should call `configure` when account or conversation identity changes.

[Widget theming](theming.md) lists every option, part, variable, slot, hook and event. For simple changes, set CSS custom properties on the host element:

```css
yada-chat {
  --yada-background: #fffdf8;
  --yada-color: #244534;
  --yada-accent: #286345;
  --yada-button-color: #ffffff;
  --yada-border: #b2c3af;
  --yada-input-background: #ffffff;
  --yada-focus: #286345;
  --yada-error: #b91c1c;
  --yada-radius: 20px;
  --yada-font: 17px/1.6 Georgia, serif;
  --yada-spacing: 24px;
  --yada-log-height: 320px;
  --yada-bubble-background: #eef3ec;
}
```

`--yada-log-height` sets the conversation's height, unless the element is set to [fill its container](theming.md#layout), and `--yada-bubble-background` colors assistant replies. Choose colors with sufficient contrast. Ordinary host selectors cannot reach internal controls; use theme variables, or `::part()` with the documented part names. The source examples in `examples/browser/retail.html`, `examples/browser/operations.html` and `examples/browser/moss.html` show unrelated host styles with the same component and shared setup. Serve them through a TypeScript-aware host bundler, proxy `/v1` to the service on the same origin, and provision the named conversation/profile IDs for the authenticated host identity.

## Verification

`tests/client.test.ts` covers authenticated retries, stable IDs, replay, malformed and oversized responses, terminal closure and aborts. `tests/widget-theming.browser.test.ts` covers every theming option, part, hook and event in real Chromium. `tests/widget.browser.test.ts` starts a local HTTP fixture and runs real Chromium with axe accessibility audits, keyboard interaction, malicious content, independent themes, approvals, transport interruptions, cancellation and element lifecycle checks. Install Chromium using `npx playwright install chromium` before running the tests. Widget execution occurs in Chromium and is checked by this mandatory browser suite; Vitest's Node V8 coverage applies separately to the SDK and other server modules.
