/**
 * # ayepi
 *
 * zod-first, painfully-typed HTTP + WebSocket API library. Define endpoints and
 * events once with zod schemas as the single source of truth, and get a typed
 * server, a typed client, OpenAPI 3.1 + AsyncAPI 3.0 docs, and a zod-free runtime
 * manifest.
 *
 * ```ts
 * const api = spec({ endpoints: { … }, events: { … } })
 * const app = server(api, [handlers], { broker, cors }) // app.fetch(Request) => Response
 * const sdk = client<typeof api>({ baseUrl, manifest, ws })
 * const user = await sdk.call('getUser', { id: 'u1' })   // fully typed
 * ```
 *
 * This is the full surface (server + client). For a **zod-free** client-only
 * entry point, import from `ayepi/client`.
 *
 * @module
 */

/* --- type utilities --- */
export type { Simplify, MaybePromise, Json, EmptyObject } from './types';

/* --- retry --- */
export { retry, backoff, RetryAbort, DEFAULT_RETRY_OPTIONS, setDefaultRetryOptions, getDefaultRetryOptions } from './retry';
export type { RetryOptions, RetryState } from './retry';

/* --- stats / metrics --- */
export { createMetrics, formatPrometheus, DEFAULT_BUCKETS } from './stats';
export type { Metrics, MetricsOptions, Counter, Gauge, Summary, StatKind, StatMeta, StatValue, StatSummary, StatBucket, Labels } from './stats';

/* --- load shedding --- */
export { createLoadShedder, createLoopDelaySampler } from './shed';
export type { LoadShedOptions, LoadShedder, ShedInfo, LoopDelayMonitor, LoopDelaySamplerOptions } from './shed';

/* --- path templates --- */
export type { AnyPathTemplate, PathTemplate, PathPart } from './path';
export { splitPattern, joinPattern, matchParts, buildParts, path } from './path';

/* --- middleware --- */
export type {
  MiddlewareResult,
  MiddlewareIO,
  MiddlewareFn,
  LoaderFn,
  AnyMiddleware,
  Middleware,
  MiddlewareDef,
  Stack,
  StackCtx,
  StackLP,
  MiddlewareFactory,
  MiddlewareDoc,
  Provide,
  MiddlewareImplFor,
  LoaderImplFor,
  ImplFor,
  BoundMiddleware,
  ProvideMiddleware,
  Transport,
  RouteInfo,
  WsFrameInfo,
} from './middleware';
export { middleware, ctx, use, provide } from './middleware';

/* --- endpoints + spec --- */
export type {
  EndpointDoc,
  EventDoc,
  SpecDoc,
  CookieOptions,
  EndpointConfig,
  AnyEndpoint,
  Endpoint,
  CheckCfg,
  EventConfig,
  SpecShape,
  AnySpec,
  EventsOf,
} from './endpoint';
export { endpoint, spec, manifestFromSpec } from './endpoint';
export type { DisjointSpecs, MergedSpec } from './merge';
export { mergeSpecs } from './merge';

/* --- payload type machinery --- */
export type {
  FailFn,
  ClientData,
  StreamBody,
  IsHttpOnly,
  CallOptsBase,
  CallOpts,
  UploadProgress,
  CallReturn,
  CallArgs,
  PeerCallOpts,
  PeerCallArgs,
  EmitArgs,
  EmitFn,
  HandlerPayload,
  HandlerReturn,
  HandlerFor,
} from './payload';

/* --- manifest --- */
export type { HttpMethod, ManifestEndpoint, ManifestEvent, Manifest } from './manifest';

/* --- errors --- */
export { ApiError, reject } from './errors';

/* --- broker --- */
export type { Broker } from './broker';
export { localBroker } from './broker';
export type { LocalBrokerOptions } from './broker';

/* --- server --- */
export type { Implementor, ServerOptions, Server, WsConn, CorsOptions, LocalClient, LocalCallOptions, MountHandle } from './server';
export { implement, server, localClient } from './server';

/* --- peers (two-way calls on one socket) --- */
export { peers, Peers, peerHost } from './peer';
export type { Peer, PeerKeys, PeersOptions, PeerHost, PeerSource, PeerListener } from './peer';
export type { Serves } from './served';
export { DISCONNECTED_STATUS, FORBIDDEN_CLOSE_CODE, REVERSE_ID, UNAUTHORIZED_CLOSE_CODE } from './ws-calls';

/* --- docs UI --- */
export type { DocsOptions } from './docs-ui';
export { swaggerHtml, redocHtml, asyncapiHtml } from './docs-ui';

/* --- client --- */
export type { ClientWs, ClientOptions, ApiClient, GetUrlKeys } from './client';
export { client } from './client';

/* --- caller (client-side call policy) --- */
export { createClientCache, createCallerContext, stableStringify, CallerRateLimited } from './caller';
export type {
  Caller,
  CallerOptions,
  CallerCacheConfig,
  CallerDebounceConfig,
  CallerRateLimitConfig,
  CallerRetryConfig,
  CallerReplayConfig,
  Tagger,
  ClientCache,
  ClientCacheOptions,
  CallerContext,
  CacheStoreSpec,
  CacheHit,
  KVStore,
} from './caller';

/* --- connectivity (online/offline tracking) --- */
export { createConnectivity } from './connectivity';
export type { Connectivity, ConnStatus, ConnectivityOptions, WhenOnlineOptions } from './connectivity';

/* --- JSON Schema --- */
export { jsonSchema, withJsonSchema, schemaMembers, collectSchemaDefs } from './jsonschema';
export type { JsonSchemaObject, JsonSchemaSource } from './jsonschema';

/* --- websocket transport --- */
export type {
  WsTransport,
  WsTransportOptions,
  WsState,
  BackoffOptions,
  HeartbeatOptions,
  WebSocketLike,
  WebSocketCtor,
  WsMessageEvent,
} from './ws-transport';
export { wsTransport } from './ws-transport';
