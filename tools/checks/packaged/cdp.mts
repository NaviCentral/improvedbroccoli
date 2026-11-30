// A minimal Chrome DevTools Protocol client for the packaged-app checks. Usage: import { targets, connect, sleep } from './cdp.mts'
//
// A dead or stalled app must fail the step, not hang the run: when the socket closes or errors, every call still waiting is rejected
// (with `error.code === 'CDP_CLOSED'`), later calls reject at once, and every call has a time limit (30 s by default,
// `error.code === 'CDP_TIMEOUT'`) after which it rejects. The listing of targets and the opening handshake have limits too (10 s and
// 15 s), so an app that accepts the connection and never answers fails the step instead of hanging it.

/** The time limit of one call to the app, in ms (override per call, or per connection with `connect(target, { timeoutMs })`). */
export const CALL_TIMEOUT_MS = 30000;

/** The time limit of the listing of targets, and of the WebSocket handshake, in ms. */
export const TARGETS_TIMEOUT_MS = 10000;
export const HANDSHAKE_TIMEOUT_MS = 15000;

/** One entry of the app's `/json` list. */
export interface Target {
  id?: string;
  type?: string;
  title?: string;
  url?: string;
  webSocketDebuggerUrl: string;
}

export interface Cdp {
  /** One protocol call; resolves with its result, rejects with the protocol's error, `CDP_TIMEOUT` or `CDP_CLOSED`. */
  send(method: string, params?: object, limitMs?: number): Promise<any>;
  /** Calls `fn` with the params of every event of this method that arrives from now on. */
  on(method: string, fn: (params: any) => void): void;
  close(): void;
  isClosed(): boolean;
}

const coded = (message: string, code: string): Error => Object.assign(new Error(message), { code });

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The debugging targets (pages, workers, ...) the app lists on `port`. */
export async function targets(port: number, { timeoutMs = TARGETS_TIMEOUT_MS } = {}): Promise<Target[]> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json`, { signal: AbortSignal.timeout(timeoutMs) });
    return (await res.json()) as Target[];
  } catch (e) {
    const name = (e as { name?: string } | null)?.name;
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw coded(`no answer from the app's target list on port ${port} within ${timeoutMs / 1000} s`, 'CDP_TIMEOUT');
    }
    throw e;
  }
}

/** Connects to one target's debugging socket. */
export async function connect(
  target: Pick<Target, 'webSocketDebuggerUrl'>,
  { timeoutMs = CALL_TIMEOUT_MS, handshakeMs = HANDSHAKE_TIMEOUT_MS } = {},
): Promise<Cdp> {
  const url = target.webSocketDebuggerUrl;
  const ws = new WebSocket(url);
  await new Promise<void>((res, rej) => {
    const timer = setTimeout(() => {
      rej(coded(`the debugging connection to ${url} did not open within ${handshakeMs / 1000} s`, 'CDP_TIMEOUT'));
      try {
        ws.close();
      } catch {
        // already closed
      }
    }, handshakeMs);
    ws.onopen = () => {
      clearTimeout(timer);
      res();
    };
    ws.onerror = () => {
      clearTimeout(timer);
      rej(coded(`could not connect to ${url}`, 'CDP_CLOSED'));
    };
    ws.onclose = () => {
      clearTimeout(timer);
      rej(coded(`${url} closed before it opened`, 'CDP_CLOSED'));
    };
  });
  let id = 0;
  let closedWhy: string | null = null;
  const pending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  const handlers = new Map<string, ((params: any) => void)[]>();
  /** Rejects every call still waiting, and every later one. */
  const closeAll = (why: string): void => {
    if (closedWhy) return;
    closedWhy = why;
    for (const { rej, timer } of pending.values()) {
      clearTimeout(timer);
      rej(coded(why, 'CDP_CLOSED'));
    }
    pending.clear();
  };
  ws.onmessage = (m) => {
    let msg: any;
    try {
      msg = JSON.parse(String(m.data));
    } catch {
      return; // a frame that is not JSON is ignored: it must not throw inside the socket's handler
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      if (!p) return;
      clearTimeout(p.timer);
      pending.delete(msg.id);
      if (msg.error) p.rej(new Error(JSON.stringify(msg.error)));
      else p.res(msg.result);
    } else if (msg.method) {
      for (const fn of handlers.get(msg.method) ?? []) {
        try {
          fn(msg.params);
        } catch {
          // a handler's error must not end the connection
        }
      }
    }
  };
  ws.onclose = () => closeAll('the app closed its debugging connection');
  ws.onerror = () => closeAll('the debugging connection failed');
  const send = (method: string, params: object = {}, limitMs: number = timeoutMs): Promise<any> =>
    new Promise((res, rej) => {
      if (closedWhy) {
        rej(coded(`${closedWhy} (${method})`, 'CDP_CLOSED'));
        return;
      }
      const i = ++id;
      const timer = setTimeout(() => {
        pending.delete(i);
        rej(coded(`no answer from the app within ${limitMs / 1000} s (${method})`, 'CDP_TIMEOUT'));
      }, limitMs);
      pending.set(i, { res, rej, timer });
      try {
        ws.send(JSON.stringify({ id: i, method, params }));
      } catch (e) {
        clearTimeout(timer);
        pending.delete(i);
        rej(coded(`could not send ${method}: ${(e as Error).message}`, 'CDP_CLOSED'));
      }
    });
  const on = (method: string, fn: (params: any) => void): void => {
    const list = handlers.get(method) ?? [];
    list.push(fn);
    handlers.set(method, list);
  };
  return { send, on, close: () => ws.close(), isClosed: () => closedWhy !== null };
}
