/**
 * Recording the order path's REST answers (KaDesk's decision 8 point 8, and KaDesk's decision 48 point 6).
 *
 * What is recorded, one `RestLine` per HTTP attempt: when it was sent, the method, the path and query (no scheme or host), the request body
 * as sent (a string body only), Kalshi's status, the answer's text exactly as received, how long it took, and, when no answer came, a fixed
 * word for why (`network` or `aborted`, never the error's text). The lines go to the private raw file (KaDesk's decision 17), local only, so a session
 * can be replayed exactly: the account's data in the answers never goes to a log.
 *
 * Times: `atMs` is when the request was sent. The raw recorder writes the line's own `t` as the answer's time (`atMs + ms`), so the order
 * of the lines in the file and their `t` agree.
 *
 * A refused redirect (the order client sends `redirect: 'error'`) arrives here as a thrown error like any other and is recorded as
 * `err: 'network'`: the order client tells its own `redirect` outcome apart, but the line's word for it is `network`.
 *
 * What is NEVER recorded: a request header. The signed headers (the key ID, the signature, the timestamp) are made by the callers and handed
 * to `fetch` in `init.headers`; this module never reads `init.headers`, and a `RestLine` has no field that could hold one. The only parts of
 * `init` it reads are `method`, `body` (when a string) and the caller's `recordMark` (a flag, not a header) and nothing else; nothing of
 * an error but its name reaches a line.
 *
 * The caller gets the answer it would have had without the recording: see `recordingFetch`.
 */

/** One HTTP exchange of the order path, as recorded. */
export interface RestLine {
  /** When the request was sent (the PC's clock, Unix ms); the raw recorder's `t` for the line is `atMs + ms`. */
  atMs: number;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  /** The URL's path and query, without the scheme and host (for example `/trade-api/v2/portfolio/orders?min_ts=1&limit=1000`). */
  path: string;
  /** The request body as sent, for a request that has one (a string body; anything else is left out). */
  req?: string;
  /** Kalshi's HTTP status; 0 when no answer came. */
  status: number;
  /** The response's text exactly as received; left out when no answer came or it couldn't be read. */
  m?: string;
  /** Why no answer came, when none did: a fixed word (`network`, `aborted`), never the error's text. */
  err?: 'network' | 'aborted';
  /** From sending to the answer's text (or the failure), ms. */
  ms: number;
}

const METHODS: ReadonlySet<string> = new Set(['GET', 'POST', 'PUT', 'DELETE']);

/** What of an answer this module touches: its status, its text, and (to hand back) its JSON and `clone`. */
interface AnswerLike {
  status?: unknown;
  text?: unknown;
  json?: unknown;
  clone?: unknown;
}

/** The URL's path and query without the scheme and host; a URL that doesn't parse is taken as it is when it is already a path. */
function pathOf(url: string): string | undefined {
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}`;
  } catch {
    return typeof url === 'string' && url.startsWith('/') ? url.split('#')[0] : undefined;
  }
}

/** A fixed word for a failure: an abort or a timeout is `aborted`, anything else `network`. Nothing of the error's text is kept. */
function whyFailed(err: unknown): 'network' | 'aborted' {
  const nameOf = (e: unknown): unknown => (e && typeof e === 'object' ? (e as { name?: unknown }).name : undefined);
  const isAbort = (e: unknown): boolean => nameOf(e) === 'AbortError' || nameOf(e) === 'TimeoutError';
  let cause: unknown;
  try {
    cause = err && typeof err === 'object' ? (err as { cause?: unknown }).cause : undefined;
  } catch {
    cause = undefined;
  }
  try {
    return isAbort(err) || isAbort(cause) ? 'aborted' : 'network';
  } catch {
    return 'network';
  }
}

/** The request without its `recordMark`, made by copying the property descriptors (no getter, `headers` included, is called). */
function withoutMark(init: object): object {
  const descriptors = Object.getOwnPropertyDescriptors(init) as Record<string, PropertyDescriptor>;
  delete descriptors.recordMark;
  return Object.defineProperties({}, descriptors);
}

/**
 * Wraps a fetch so each exchange whose path `include` accepts is told to `record`, once per attempt, after its text is read. `include` is
 * asked with the path and whether the caller marked the call (`init.recordMark === true`, set by the REST client for a read of the order
 * path's own tier: a per-call option, never a header); the mark is taken off the request before it goes on to the fetch. The
 * caller gets the same answer it would have had: the text is read from a clone where the answer can be cloned (a real `Response`), else
 * once and handed back through a stand-in whose `text()` gives it (the order client's `{ status, text() }`); `json()` likewise. A throw
 * from the fetch is recorded (status 0, `err`) and thrown again unchanged. A `record` or `include` that throws never changes what the
 * caller gets. `init.headers` is never read.
 */
export function recordingFetch<F extends (url: string, init?: any) => Promise<any>>(
  fetchFn: F,
  o: { record: (line: RestLine) => void; include: (path: string, marked: boolean) => boolean; now?: () => number },
): F {
  const now = o.now ?? Date.now;

  const give = (line: RestLine): void => {
    try {
      const r = o.record(line) as unknown;
      // A recorder that returns a promise which rejects must not become an unhandled rejection.
      if (r && typeof (r as { then?: unknown }).then === 'function') (r as Promise<unknown>).then(undefined, () => undefined);
    } catch {
      // a recorder that throws changes nothing for the caller
    }
  };

  const wrapped = async (url: string, init?: { method?: unknown; body?: unknown; recordMark?: unknown }): Promise<unknown> => {
    // What is recorded is decided before sending; nothing here reads `init.headers`.
    let line: Pick<RestLine, 'method' | 'path'> & { req?: string } | undefined;
    let atMs = 0;
    // What goes to the fetch: the request as given, without the caller's mark (the mark is for this wrapper only; it is not a header).
    let sendInit: unknown = init;
    try {
      const path = pathOf(url);
      const rawMethod = typeof init?.method === 'string' ? init.method.toUpperCase() : 'GET';
      const marked = init?.recordMark === true;
      if (init !== undefined && init !== null && 'recordMark' in init) sendInit = withoutMark(init);
      if (path !== undefined && METHODS.has(rawMethod) && o.include(path, marked)) {
        line = { method: rawMethod as RestLine['method'], path };
        if (typeof init?.body === 'string') line.req = init.body;
      }
      atMs = now();
    } catch {
      line = undefined;
    }
    if (line === undefined) return fetchFn(url, sendInit);

    const base = line;
    const finish = (status: number, extra: { m?: string; err?: 'network' | 'aborted' }): void => {
      let ms = 0;
      try {
        ms = Math.max(0, now() - atMs);
      } catch {
        ms = 0;
      }
      const out: RestLine = { atMs, method: base.method, path: base.path, status, ms };
      if (base.req !== undefined) out.req = base.req;
      if (extra.m !== undefined) out.m = extra.m;
      if (extra.err !== undefined) out.err = extra.err;
      give(out);
    };

    let res: AnswerLike | null | undefined;
    try {
      res = (await fetchFn(url, sendInit)) as AnswerLike | null | undefined;
    } catch (err) {
      finish(0, { err: whyFailed(err) });
      throw err;
    }

    try {
      if (res === null || res === undefined || typeof res !== 'object' && typeof res !== 'function') return res;
      const answer = res;
      // Each property is read once, up front and guarded: a getter that throws leaves that property out of the line, never the line unwritten.
      const peek = (k: keyof AnswerLike): unknown => {
        try {
          return answer[k];
        } catch {
          return undefined;
        }
      };
      const rawStatus = peek('status');
      const status = typeof rawStatus === 'number' && Number.isFinite(rawStatus) ? rawStatus : 0;
      const textFn = peek('text');
      const cloneFn = peek('clone');
      const hasJson = typeof peek('json') === 'function';
      if (typeof textFn !== 'function') {
        finish(status, {});
        return res;
      }
      if (typeof cloneFn === 'function') {
        // A real Response: the text is read from a clone, and the caller's answer is left as it was.
        let text: string | undefined;
        try {
          const copy = (cloneFn as () => { text(): Promise<unknown> }).call(answer);
          const t = await copy.text();
          if (typeof t === 'string') text = t;
        } catch {
          text = undefined; // the text couldn't be read: the status alone is recorded
        }
        finish(status, text === undefined ? {} : { m: text });
        return res;
      }
      // An answer that can't be cloned: its text is read once and handed back through a stand-in.
      let text: string | undefined;
      let failure: unknown;
      let failed = false;
      try {
        const t = await (textFn as () => Promise<unknown>).call(answer); // a synchronous throw is caught here too
        if (typeof t === 'string') text = t;
      } catch (e) {
        failed = true;
        failure = e;
      }
      finish(status, text === undefined ? {} : { m: text });
      // The stand-in's target is an empty object, so a frozen answer (whose properties a proxy must report unchanged) is no trouble;
      // everything the callers need is forwarded to the answer itself.
      const ownDescriptor = (prop: string | symbol): PropertyDescriptor | undefined => {
        const d = Reflect.getOwnPropertyDescriptor(answer, prop);
        return d === undefined ? undefined : { ...d, configurable: true };
      };
      return new Proxy({} as object, {
        get(_t, prop) {
          if (prop === 'text') {
            return () => (failed ? Promise.reject(failure) : Promise.resolve(text as string));
          }
          if (prop === 'json' && hasJson) {
            return () => {
              if (failed) return Promise.reject(failure);
              try {
                return Promise.resolve(JSON.parse(text as string) as unknown);
              } catch (e) {
                return Promise.reject(e);
              }
            };
          }
          const v = Reflect.get(answer, prop, answer) as unknown;
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(answer) : v;
        },
        has: (_t, prop) => Reflect.has(answer, prop),
        ownKeys: () => Reflect.ownKeys(answer),
        getOwnPropertyDescriptor: (_t, prop) => ownDescriptor(prop),
        getPrototypeOf: () => Reflect.getPrototypeOf(answer),
      });
    } catch (e) {
      // Nothing in the recording may change the answer: a failure here (a getter that throws, say) hands back the answer as it came.
      if (res !== undefined && res !== null) return res;
      throw e;
    }
  };
  return wrapped as unknown as F;
}

/** The REST client's base path, the same for production and the synthetic Kalshi. */
const BASE_PATH = '/trade-api/v2';

const ORDER_PATH_READS: ReadonlySet<string> = new Set([
  `${BASE_PATH}/portfolio/positions`,
  `${BASE_PATH}/portfolio/balance`,
  `${BASE_PATH}/exchange/user_data_timestamp`,
  `${BASE_PATH}/exchange/status`,
  `${BASE_PATH}/portfolio/subaccounts/netting`,
]);

/**
 * The REST client's paths on the order path (KaDesk's decision 8 point 8): positions, balance, and Kalshi's portfolio timestamp; and from
 * KaDesk's decision 49 point 1 the exchange's status and the netting setting, which two of the gateway's checks read before every order. A path
 * is the client's base (`/trade-api/v2`) and one of those five routes exactly, with or without a query; anything else is not recorded
 * by route (the market and fee reads share routes with the catalog and the event views: they are recorded by their caller's mark,
 * `isRecordedRead`, KaDesk's decision 65 point 2).
 */
export function isOrderPathRead(path: string): boolean {
  if (typeof path !== 'string') return false;
  return ORDER_PATH_READS.has(routeOf(path));
}

/** The path without its query and fragment. */
function routeOf(path: string): string {
  const q = path.indexOf('?');
  const h = path.indexOf('#');
  return path.slice(0, Math.min(q < 0 ? path.length : q, h < 0 ? path.length : h));
}

/**
 * The routes the gateway's market and fee reads use (KaDesk's decision 65 point 2), shared with the catalog's and the views' reads: a market
 * (`/markets/{ticker}`), a series and the series' fee changes (`/series/{ticker}`, `/series/fee_changes`), and the event and the event's
 * fee changes (`/events/{ticker}`, `/events/fee_changes`, which the fee read needs too). A path is the base, one of these three roots and
 * exactly one more segment (a query allowed): never a root alone (the lists), never a deeper path (the candles, the order book).
 */
const MARKED_ROUTE_ROOTS: readonly string[] = [`${BASE_PATH}/markets/`, `${BASE_PATH}/series/`, `${BASE_PATH}/events/`];

function isMarkedRoute(path: string): boolean {
  const route = routeOf(path);
  return MARKED_ROUTE_ROOTS.some((root) => {
    if (!route.startsWith(root)) return false;
    const rest = route.slice(root.length);
    return rest !== '' && !rest.includes('/');
  });
}

/**
 * What the REST client's recording wrapper records (KaDesk's decision 8 point 8, KaDesk's decisions 49 and 65): the order path's routes whoever reads them
 * (`isOrderPathRead`), and a read of the shared market, series or event routes only when its caller marked it (`marked`: the REST client
 * marks each call it makes at the order path's tier, `Priority.Orders`: the gateway's market and fee reads, and the Close's market read).
 * An unmarked read of those routes, the catalog's, the event views', the ticket's and the ladder's, is never recorded.
 */
export function isRecordedRead(path: string, marked: boolean): boolean {
  if (typeof path !== 'string') return false;
  return isOrderPathRead(path) || (marked && isMarkedRoute(path));
}
