<!--
ayepi-core-client.md — reference for `@ayepi/core`, written for coding agents.

Copy this file into any project that depends on `@ayepi/core` (e.g. into your repo's
`docs/` or `.claude/` directory) and reference it from your agents and slash commands.
It documents the public API, the patterns the package expects, and how it works under the
hood, with copy-pasteable examples. Keep it in sync with the installed package version.
-->

# `@ayepi/core` — client

The typed client exposes `call` / `url` / `on` whose argument and return types are derived
per endpoint from the spec **type** (used type-only). It speaks both HTTP and the ws frame
protocol, splitting the single `data` payload back into kinds via the manifest key tables.

## The zod-free entry — `@ayepi/core/client`

Import the client from **`@ayepi/core/client`** in browser/frontend code. That entry
contains **zero zod runtime code** (verified in CI). The client module imports zod
**type-only** — it never references `z` as a value — so nothing in the request/response path
pulls zod into your bundle.

```ts
import { client, wsTransport } from '@ayepi/core/client'  // zod-free
import type { api } from './api'                          // type-only — erased at build
```

**Why the type-only spec import matters:** `client<typeof api>(...)` uses the spec purely for
inference. Because `import type` is erased at build, your bundle gets the exact typed surface
(`sdk.call('getUser', { id })` is fully checked) **without** shipping the schemas. The
runtime routing comes from the `Manifest`, which is plain data.

## `client()`

```ts
function client<S extends AnySpec>(opts: ClientOptions): ApiClient<S>

interface ClientOptions {
  readonly baseUrl: string                                     // HTTP base (trailing slash optional)
  readonly manifest: Manifest | AnySpec                        // routing table — Manifest OR the spec
  readonly headers?: Record<string,string> | (() => Record<string,string>)  // static or computed per request
  readonly fetchImpl?: (req: Request) => Promise<Response>     // override fetch (tests / in-memory)
  readonly ws?: ClientWs                                       // ws transport — required for ws calls + events
  readonly serve?: Serves                                      // serve a spec back over the ws (two-way calls) — see ayepi-core-peers.md
  readonly prefer?: 'http' | 'ws'                              // preferred transport for dual endpoints (default 'http')
  readonly validate?: AnySpec                                  // opt-in: parse responses/items with their schemas
  readonly cache?: ClientCacheOptions                          // defaults for sdk.caller(...) caches (max/ttl/store) — see Callers
}
```

### `manifest`: a `Manifest` OR the spec

`client()` accepts **either**:

- a zod-free **`Manifest`** — keeps the frontend bundle schema-free. This is the recommended
  path. The slim path stays zod-free purely by tree-shaking: a manifest value carries no
  derivation code.
- the **spec itself** — convenient when bundle size isn't a concern; the client derives the
  manifest from it. Because the spec holds zod, **this pulls zod into the bundle**. (The
  spec is read for its stamped manifest-builder under `Symbol.for('ayepi.manifest')`, not by
  importing the deriver.)

### Acquiring the manifest

Get the manifest one of three ways:

```ts
// 1. from the running server
const manifest = app.manifest()

// 2. from the spec (importing manifestFromSpec pulls zod into the bundle)
import { manifestFromSpec } from '@ayepi/core'
const manifest = manifestFromSpec(api)

// 3. hand the spec straight to the client (ships zod)
const sdk = client<typeof api>({ baseUrl, manifest: api })
```

The recommended frontend pattern: build the manifest once (it's plain JSON), commit it (or
write it to a file the frontend imports), and pass that value:

```ts
import manifest from './manifest.gen'    // prebuilt zod-free manifest (plain data)
const sdk = client<typeof api>({ baseUrl: 'https://api.example.dev', manifest })
```

### Headers (static / computed)

`headers` may be a static record or a **function** called per request (e.g. to inject a
fresh auth token). Per-call `opts.headers` merge on top and also deliver typed request
headers/cookies.

```ts
const sdk = client<typeof api>({ baseUrl, manifest, headers: () => ({ authorization: `Bearer ${getToken()}` }) })
```

### Expired credentials (`unauthorized`)

`unauthorized: () => Promise<boolean>` lets the app sign in again when the server refuses a call for its credentials,
so callers never see that refusal:

- It runs on a **401** to a call made **with credentials**: the `headers` it was sent with (computed when it was
  sent, also for ws calls) carried `authorization`. Calls made signed out never run it.
- Calls refused while it is pending **share one run** (one refresh, not one per call).
- On `true`, each refused call is sent **once more** over its own transport with fresh headers; a second 401 goes to
  the caller. On `false` (or a throw) the original refusal goes to the caller.
- A call that **streams up** (typed items or a raw body) is never retried; an item stream is retried only if the
  refusal came before any item.
- Over ws, the socket still carries the old token, so the hook should `reconnect()` the transport (below) before it
  resolves `true`; the retry then queues for the new socket (use `whileDisconnected: 'queue'`).
- A **socket** refused for its credentials (close code `4401`, see [Refused sockets](#refused-sockets-4401--4403))
  runs the same hook, sharing the run with HTTP and ws 401s; a socket that connected before a recovery that has
  since succeeded skips the hook and just reconnects.

```ts
const socket = wsTransport(() => `wss://api.example.dev/ws?access_token=${token.value}`, { whileDisconnected: 'queue' })
const sdk = client<typeof api>({
  baseUrl, manifest, ws: socket, prefer: 'ws',
  headers: () => (token.value ? { authorization: `Bearer ${token.value}` } : {}),
  unauthorized: async () => {
    const ok = await refreshTokens()   // the app's own refresh call
    if (ok) socket.reconnect()
    return ok
  },
})
```

## `sdk.call` / `sdk.url` / `sdk.on`

```ts
interface ApiClient<S extends AnySpec> {
  call<K>(name: K, ...args: CallArgs<S['endpoints'][K]>): CallReturn<S['endpoints'][K]>
  url<K extends GetUrlKeys<S>>(name: K, ...args: …): string   // GET endpoints only
  on<K>(name: K, ...args: …): () => void                       // subscribe; returns unsubscribe
}
```

### `call(name, data?, opts?)`

Arguments are computed per endpoint (see `ayepi-core-types.md` for `CallArgs`):

```ts
await sdk.call('health')                                      // no data → opts-only
await sdk.call('getUser', { id: 'u1' })                       // merged data
await sdk.call('searchDocs', { q: 'x', filters: ['a'] })      // query + body in one data
await sdk.call('echoText', 'hello')                           // non-object body IS the data (required positional)
await sdk.call('createThing', { name })                       // → { status, data } discriminated union
await sdk.call('ingestData', { tag: 't' }, { stream })        // streamIn → opts.stream required
```

Per-call `opts` (`CallOpts`):

```ts
interface CallOptsBase {
  readonly signal?: AbortSignal            // cancels the in-flight request (and, over ws, the call)
  readonly headers?: Record<string,string> // extra headers; also delivers typed headers/cookies
  readonly onUploadProgress?: (p: { loaded: number; total: number }) => void  // request-upload progress
}
// plus, per endpoint:
//   transport?: 'http' | 'ws'  (narrowed to 'http' for httpOnly endpoints)
//   stream:     required for streamIn endpoints (StreamBody for raw, AsyncIterable for typed items)
```

**Upload progress.** Pass `onUploadProgress` to watch bytes sent for a file/multipart or body
upload — the natural fit for a progress bar:

```ts
await sdk.call('upload', { doc: file, title }, {
  onUploadProgress: ({ loaded, total }) => setPct(Math.round((loaded / total) * 100)),
})
```

`fetch` exposes no upload-progress events, so when this is set the request goes via
`XMLHttpRequest` instead (the only transport that reports them). Consequences: it **bypasses a
custom `fetchImpl`**, applies only to **non-streaming** requests/responses (ignored for
`streamIn`/`streamOut` endpoints), and is a **browser** feature — where `XMLHttpRequest` is absent
(e.g. server-side) the call still completes via `fetch`, just without progress. The response and
errors are identical to the `fetch` path (`ApiError`, `AbortError` on `signal`).

### `url(name, data?)` — GET-only

Builds a plain GET URL (typed against the endpoint's data). Hand it to the browser
(`location`, `<a href>`, `window.open`, `EventSource`) for native streamed downloads / SSE.
Only `GET` endpoints are accepted (`GetUrlKeys<S>`); calling it on a non-GET endpoint is a
type error and throws at runtime.

```ts
const zipUrl = sdk.url('downloadZip', { name: 'report' })   // 'https://…/downloadZip?name=report'
window.open(zipUrl)                                          // browser streams the download (Content-Disposition)

const es = new EventSource(sdk.url('ticker', { n: 100 }))   // SSE endpoint
es.onmessage = (e) => console.log(JSON.parse(e.data))
```

### `on(name, params?, cb)` — event subscriptions

Subscribe to a server-pushed event; returns an unsubscribe function. Parameterized channels
**require** the params object (and it keys delivery); broadcast channels omit it.

```ts
const off = sdk.on('jobProgress', { jobId: 'job-7' }, (d) => console.log(d.pct))  // typed, param-keyed
sdk.on('systemNotice', (d) => console.log(d.msg))                                  // broadcast, no params
off()  // unsubscribe (sends an unsub frame when the last listener for a key leaves)
```

`on()` requires a configured `ws` transport (throws otherwise).

## Callers — client-side call policy

`sdk.caller(name, options)` returns a **typed `Caller`** whose `call(...args)` is the same as
`sdk.call(name, ...args)` but wrapped with stateful policy. Each feature is its own wrapper
function layered around the base call (so their state never tangles), composed in a fixed order:

```
hooks → cache(read/write + SWR) → dedupe → lastOnly → debounce → rateLimit → retry → call
```

```ts
interface Caller<E> {
  call(...args): Promise<…>   // same arguments/return as sdk.call
  cancel(): void              // abort in-flight calls + drop pending debounced calls
  invalidate(): void          // clear this caller's own cached entries
  readonly pending: number    // calls currently in flight
}
```

A read with caching + dedupe, and a search box that debounces and only keeps the latest:

```ts
const getUser = sdk.caller('getUser', { cache: { ttl: 30_000, tags: ['user'] }, dedupe: true })
await getUser.call({ id: 'u1' })   // network; cached 30s, shared with concurrent identical calls

const search = sdk.caller('search', { debounce: 250, lastOnly: true })
search.call({ q })                 // coalesces keystrokes; supersedes older requests (they reject AbortError)
```

A mutation that **invalidates** other callers' caches by tag (shared across the client's callers):

```ts
const createUser = sdk.caller('createUser', { invalidates: ['user'], retry: { attempts: 3 } })
await createUser.call({ name })    // on success, clears every cached entry tagged 'user' (e.g. getUser above)
```

`CallerOptions` (each is independent; omit to skip that layer):

| Option | Shape | Effect |
|---|---|---|
| `cache` | `true` \| `{ ttl?, staleWhileRevalidate?, key?, tags?, store? }` | Cache by the call's data. `key` defaults to stable JSON; `store` is `'memory'` (default) / `'session'` / `'local'` / a custom `KVStore`. `staleWhileRevalidate` serves a stale value while refetching. |
| `debounce` | `number` \| `{ wait, maxWait?, leading?, accumulate?, spread? }` | Trailing debounce. `accumulate(dataList)` merges queued calls into one; `spread(result, dataList)` fans the result back. |
| `rateLimit` | `{ limit, window, onLimit? }` | Token bucket. `onLimit`: `'wait'` (default) / `'drop'` / `'throw'` (rejects `CallerRateLimited`). |
| `retry` | `{ attempts?, base?, factor?, max?, jitter? }` | Exponential-backoff retry on failure. |
| `lastOnly` | `boolean` | Only the most recent call resolves; older in-flight calls are aborted (reject `AbortError`). |
| `dedupe` | `boolean` | Concurrent identical calls share one request. |
| `invalidates` | `string[]` \| `(data, result) => string[]` | Tags to clear (in **all** the client's caches) when this caller runs. `invalidateOn`: `'success'` (default) / `'start'` / `'both'`. |
| `onStart`/`onSuccess`/`onError`/`onSettled` | callbacks | Lifecycle hooks; pair with `caller.pending`. |

Caches are **shared across a client's callers** (one cache per distinct `store`), so a mutating
caller's tag invalidation reaches the cached reads of other callers. Set `client({ cache: { max,
ttl, store } })` for cache defaults. **Streaming** endpoints (item/raw streams) bypass every layer
— policies apply to unary request/response calls. The cache primitive is also exported standalone
as `createClientCache(...)`.

## HTTP vs ws transport selection

- Default transport is `'http'`, unless `prefer: 'ws'` is set (and the endpoint is
  ws-eligible and a `ws` transport is configured).
- Per call, `opts.transport: 'http' | 'ws'` overrides. For **httpOnly** endpoints
  (files / raw streams), `transport` is narrowed to `'http'` at the type level; passing
  `'ws'` is a compile error and rejects/throws at runtime.
- Typed item streams travel over **either** transport (NDJSON/SSE over HTTP, chunk frames
  over ws). Raw byte streams and file uploads are HTTP-only.

```ts
await sdk.call('getUser', { id: 'u1' }, { transport: 'ws' })             // dual endpoint over ws
for await (const r of sdk.call('streamRows', { n: 3 }, { transport: 'ws' })) … // item stream over ws
```

## Typed item streams

`call()` on a `streamOut`-schema endpoint returns an `AsyncIterable` — `for await` it:

```ts
for await (const row of sdk.call('streamRows', { n: 4 })) console.log(row.i)  // typed items
```

- **Over HTTP**, items decode lazily from NDJSON (`application/x-ndjson`) or SSE
  (`text/event-stream`); the request fires on first pull.
- **Over ws**, items arrive as chunk frames until an `end` frame.
- **Streaming IN** (`streamIn` schema): pass `opts.stream` as an `AsyncIterable` (or a
  generator function). Over HTTP it's sent as an NDJSON request body (`duplex: 'half'`); over
  ws it's pumped as chunk frames. Duplex endpoints stream items both directions.

```ts
for await (const r of sdk.call('enrich', { factor: 10 }, {
  stream: async function* () { yield { id: 1, v: 1 }; yield { id: 2, v: 2 } },
})) console.log(r.scaled)
```

Raw `streamOut` (string content-type) resolves a `Promise<ReadableStream<Uint8Array>>`
instead.

## Opt-in response validation (`validate`)

By default the client does **not** validate responses (types assert shapes statically; no zod
at runtime). Pass `validate: spec` to parse responses/items with their zod schemas as they
arrive — this only pulls zod in because *you* supplied the schema-bearing spec:

```ts
const sdk = client<typeof api>({ baseUrl, manifest, validate: api })
const u = await sdk.call('getUser', { id: 'u1' })            // response .parse()'d
for await (const r of sdk.call('streamRows', { n: 2 })) …    // each item .parse()'d
```

## Errors — `ApiError`

Failed calls reject with an `ApiError`, reconstructed identically from an HTTP error
envelope or a ws error frame:

```ts
class ApiError extends Error {
  readonly status: number    // HTTP (or ws-mapped) status
  readonly code: string      // stable machine code, e.g. 'UNAUTHORIZED'
  readonly data?: unknown     // declared-error body, or the raw envelope
}
```

```ts
try {
  await sdk.call('login', { user: 'blocked' })
} catch (err) {
  if (err instanceof ApiError && err.status === 403) {
    const { reason } = err.data as { reason: string }   // declared typed error body
  }
}
```

`reject(status, code, message?)` constructs an `ApiError` for throwing from
handlers/middleware (see `ayepi-core-middleware.md`).

### The ws wire protocol (errors + status)

Every ws **call response** carries a reserved `$status` (the `$`-prefix avoids colliding
with your payload, which lives under `data`). The client throws whenever `$status` is **not
2xx**, mirroring HTTP:

```jsonc
// success:  { "id": "c1", "$status": 200, "data": <result> }     // multi-status: data = { status, data }
// error:    { "id": "c1", "$status": 404, "$error": "Not Found", "$code": "NOT_FOUND", "data": <typed body?> }
```

- `$status` — the status code (always present on a call response).
- `$error` — a human-readable message. If omitted, the client derives one from `$status`
  (a known status text, else `Request failed with status <n>`).
- `$code` — the machine code → `ApiError.code` (defaults to `'ERROR'` when omitted, e.g. for
  declared errors, matching HTTP).
- `data` — the typed error body for **declared** errors (`errors: { 404: … }`); read it via
  `err.data` exactly as over HTTP.

A non-2xx `$status` becomes `new ApiError($status, $code, $error, data)`. The transport also
synthesizes `$status: 0` `DISCONNECTED` frames so awaited ws calls reject instead of hanging
when the socket drops. The generated **AsyncAPI** document models both the success and error
reply frames per endpoint (see `app.asyncapi()`).

## Cancellation

Every `call()` accepts `opts.signal`. Over HTTP it aborts the `fetch`; **over ws it sends an
`{ id, abort: true }` frame** so the server aborts the per-call signal and stops streaming,
and the client rejects the pending / fails the item stream.

```ts
const ac = new AbortController()
const rows = sdk.call('streamRows', { n: 1_000_000 }, { transport: 'ws', signal: ac.signal })
setTimeout(() => ac.abort(), 100)  // stops the server mid-stream
```

## `wsTransport()` — resilient browser WebSocket

`client`'s `ws` option accepts any `ClientWs` (`{ send, onMessage }`). `wsTransport` is a
production-ready one with lazy connect, reconnect (exponential backoff + jitter, capped),
**resubscribe** of live channels after reconnect, in-flight call failure on drop, and an
optional heartbeat. It speaks only `WebSocket` + JSON, so it stays zod-free and ships in the
`@ayepi/core/client` entry.

```ts
function wsTransport(url: string | (() => string), opts?: WsTransportOptions): WsTransport
```

> **Option names have no `Ms` suffix.** Durations are plain numbers in **milliseconds**
> (`interval`, `timeout`, `initial`, `max`) — there is no `intervalMs` etc.

### Authenticating the connection

Browsers **can't set headers** on a WebSocket handshake, so a bearer token can't ride an
`Authorization` header the way HTTP requests do (where `client({ headers })` handles it).
Instead, pass `url` (or `protocols`) as a **function** — it's re-resolved at each (re)connect,
so you can carry a token that isn't known until after login (as a query param or subprotocol):

```ts
const token = ref('')                        // set after a REST login call
const sdk = client<typeof api>({
  baseUrl: location.origin,
  manifest,
  headers: () => (token.value ? { authorization: `Bearer ${token.value}` } : {}),   // HTTP auth
  ws: wsTransport(() => `wss://api.example.dev/ws?access_token=${token.value}`),     // ws auth
})
```

The transport connects **lazily** (on the first `sdk.on(...)` / ws call), so if you only
subscribe after login the token is always present. On the server, `@ayepi/auth`'s `bearerAuth`
reads that `?access_token=` query param over ws by default (it's on the upgrade request) — see
`ayepi-auth.md`. Never sign tokens on the client; mint them server-side at login and pass the
result.

### Refused sockets (4401 / 4403)

A browser can't read the status of a refused upgrade: a `401` looks the same as an unreachable server. So a server
that checks a socket's credentials takes the upgrade and **closes** it at once with an application close code,
before reading any frame (`@ayepi/node`'s `authorize` and `closeAt` do this — see `ayepi-node.md`):

| Close code | Constant | The transport |
| --- | --- | --- |
| `4401` | `UNAUTHORIZED_CLOSE_CODE` | signs in again, reconnects, sends the refused frames again |
| `4403` | `FORBIDDEN_CLOSE_CODE` | fails the waiting calls with `403 FORBIDDEN` |

On a **4401**:

1. The frames sent on that socket (calls, their stream chunks) go back to the front of the queue: the server never
   read them. Subscriptions replay from the subscription map as on any reconnect. (When the socket had already
   received a frame, the server was answering on it: its in-flight calls fail `DISCONNECTED`, outcome unknown.)
2. The transport awaits the client's `unauthorized` hook (through `ClientWs.unauthorized`), **one run** shared
   with every HTTP or ws call refused with 401 meanwhile. Calls sent during it queue, whatever `whileDisconnected`
   says.
3. Signed in (`true`): it reconnects with the URL read again (at once; nothing to do when the hook already called
   `reconnect()`) and sends the queue. The callers never see the refusal.
4. Not signed in (`false`, a throw, or no hook): every queued call fails with an `ApiError` **401
   `UNAUTHORIZED`** (message: the close reason, or `'unauthorized'`), the state goes `'closed'`, and the
   transport waits: the next call, `connect()` or `reconnect()` tries again.
5. A second 4401 right after a recovery that said `true` (before the next socket received any frame) is final: the
   calls fail 401 without running the hook again.

On a **4403** the queued calls fail with an `ApiError` **403 `FORBIDDEN`** (message: the close reason, or
`'forbidden'`), nothing is retried, and the transport waits as after a failed sign-in.

Any other close (or a failed connection attempt) is a drop: backoff, reconnect, queued calls keep waiting.

### Queued calls and `queueTimeout`

Calls sent before the first connection opens are queued; under `whileDisconnected: 'queue'` so are calls sent
while the socket is down. A queued call waits across failed connection attempts and goes out when a socket opens;
it fails with status `0` `DISCONNECTED` ("not connected") once it has waited `queueTimeout` ms (default
`30_000`; `Infinity` waits as long as the transport tries), when `maxRetries` is reached, or on `close()`.
Under `whileDisconnected: 'fail'` the calls queued before the first connection fail as soon as an attempt fails,
and calls sent while down after that fail at once. Aborting a queued call takes it out of the queue: it never goes
out.

```ts
interface WsTransportOptions {
  readonly protocols?: string | string[] | (() => string | string[] | undefined)  // value, or resolved per (re)connect
  readonly WebSocket?: WebSocketCtor              // ctor override (defaults to global; pass `ws` in Node)
  readonly whileDisconnected?: 'queue' | 'fail'   // non-sub frames while down (default 'fail' = reject immediately)
  readonly queueTimeout?: number                  // ms a queued call waits for a socket before it fails 0 DISCONNECTED (default 30_000)
  readonly backoff?: BackoffOptions               // reconnect backoff tuning
  readonly heartbeat?: HeartbeatOptions | false   // heartbeat tuning, or false to disable (default enabled)
  readonly maxRetries?: number                    // give up after N consecutive failed reconnects (default Infinity)
  readonly onStateChange?: (state: WsState) => void  // 'closed' | 'connecting' | 'open'
  readonly onError?: (error: unknown) => void
}

interface BackoffOptions {
  readonly initial?: number   // first retry delay, ms (default 500)
  readonly max?: number       // max retry delay, ms (default 30_000)
  readonly factor?: number    // growth factor per attempt (default 2)
  readonly jitter?: boolean   // random jitter in [delay/2, delay] (default true)
}

interface HeartbeatOptions {
  readonly interval?: number  // ms between { ping: true } (default 30_000)
  readonly timeout?: number   // ms to await { pong: true } before force-reconnect (default 10_000)
  readonly slack?: number     // a pong deadline this late (ms) means a held event loop (default 1_000)
  readonly grace?: number     // ms a late deadline waits more before force-reconnect (default 2_000)
}
```

**Heartbeat and a held event loop.** Timers run before queued socket reads, so after the event loop was held (a GC
pause, a long synchronous task, a busy machine or a backgrounded tab) the pong deadline can fire while the pong that
arrived during the hold is still unread. A deadline that fires more than `slack` ms late is therefore not trusted:
it waits `grace` ms more, the queued reads run, and the socket is dropped only if no pong has been read by then (a
deadline that is late again waits again). A deadline on time, or late by no more than `slack`, drops a silent socket
at once.

`WebSocketCtor` is `new (url, protocols?) => WebSocketLike`; `WebSocketLike.addEventListener` has one overload per
event (`open`, `message`, `close`, `error`), so the browser `WebSocket` and the `ws` package's class both fit it
without a cast. A socket ends once: on its `close`, or on an `error` before it opened (Node's built-in
`WebSocket` reports a failed connection attempt with an `error` only); either way the transport schedules a
reconnect. An `error` on an open socket is only reported to `onError`. A `close` event's `code` and `reason`
(`WsMessageEvent.code` / `.reason`) are read for the refused-socket codes above.

`WsTransport` extends `ClientWs` with explicit lifecycle control:

```ts
interface WsTransport extends ClientWs {
  connect(): void              // open now (otherwise lazy on first send)
  close(): void                // close permanently, stop reconnecting
  reconnect(): void            // drop the socket and reopen now (URL/protocols read again); no-op after close()
  readonly state: WsState      // 'closed' | 'connecting' | 'open'
}

interface ClientWs {
  send(frame: string): void
  onMessage(cb: (frame: string) => void): void
  onState?(cb: (state: WsState) => void): () => void
  // the client hands over its sign-in recovery; recover(since) resolves true at once when a recovery succeeded
  // after `since` (ms since the epoch: when the refused socket read its URL)
  unauthorized?(recover: (since: number) => Promise<boolean>): void
}
```

```ts
const sdk = client<typeof api>({
  baseUrl: 'https://api.example.dev',
  manifest,
  ws: wsTransport('wss://api.example.dev/ws', {
    heartbeat: { interval: 30_000, timeout: 10_000 },
    backoff: { initial: 500, max: 30_000 },
    whileDisconnected: 'queue',
  }),
})
```

## Serving calls from the server (`serve`)

Give the client `serve: server(otherSpec, [impl])` and the server can call `otherSpec` back over the
same `ws` connection (`peers(otherSpec)` on the server side). Frames of those calls carry `rid` instead
of `id`; the client runs them through the served server on one virtual connection that closes when the
transport leaves `'open'`. Without `serve`, the server's calls are answered `501 NOT_SERVED`. The whole
model, with the reconnect rules, is in `ayepi-core-peers.md`.

`wsTransport` drops `rid` frames sent while disconnected (they belong to the connection that dropped)
rather than queueing them or kicking a reconnect.

## Exported client symbols

`client`, `wsTransport`, the close codes `UNAUTHORIZED_CLOSE_CODE` (4401) / `FORBIDDEN_CLOSE_CODE` (4403) and
`DISCONNECTED_STATUS` (0), and the types `ApiClient`, `ClientOptions`, `ClientWs`, `Serves`,
`GetUrlKeys`, `WsTransport`, `WsTransportOptions`, `WsState`, `BackoffOptions`,
`HeartbeatOptions`, `WebSocketLike`, `WebSocketCtor`, `WsMessageEvent`. Plus `ApiError` /
`reject` from errors, and the payload types in `ayepi-core-types.md` (incl. `UploadProgress`,
the `onUploadProgress` shape).

**Callers** (this doc's [Callers](#callers--client-side-call-policy) section): `createClientCache`,
`createCallerContext`, `stableStringify`, `CallerRateLimited`, and the types `Caller`,
`CallerOptions`, `CallerCacheConfig`, `CallerDebounceConfig`, `CallerRateLimitConfig`,
`CallerRetryConfig`, `Tagger`, `ClientCache`, `ClientCacheOptions`, `CallerContext`,
`CacheStoreSpec`, `CacheHit`, `KVStore`.
