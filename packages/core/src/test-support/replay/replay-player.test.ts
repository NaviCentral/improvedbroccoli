import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeWs } from './fake-ws';
import { ReplayPlayer, type ActLine, type ExpectLine } from './replay-player';
import type { Line } from './sequence-format';

const T0 = Date.UTC(2026, 10, 19, 18, 21, 0);
const ADDRESS = 'ws://127.0.0.1:1/trade-api/ws/v2';
const OPTIONS = { headers: {}, handshakeTimeout: 15_000, perMessageDeflate: false, maxPayload: 1024 };
const BASE = 'https://kalshi.invalid/trade-api/v2';

type RestOver = Partial<Extract<Line, { k: 'rest' }>>;
function rest(dt: number, over: RestOver = {}): Line {
  return { t: T0 + dt, k: 'rest', method: 'GET', path: '/trade-api/v2/a', status: 200, ms: 5, ...over } as Line;
}

/** A promise's outcome so far, without waiting for it. */
function track<T>(p: Promise<T>): { done: boolean; value: T | undefined; error: unknown } {
  const s: { done: boolean; value: T | undefined; error: unknown } = { done: false, value: undefined, error: undefined };
  p.then(
    (v) => {
      s.done = true;
      s.value = v;
    },
    (e: unknown) => {
      s.done = true;
      s.error = e;
    },
  );
  return s;
}

async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

function socketOf(player: ReplayPlayer): { ws: FakeWs; got: string[] } {
  const ws = player.socketFactory(ADDRESS, OPTIONS) as unknown as FakeWs;
  const got: string[] = [];
  ws.on('message', (data: Buffer) => got.push(data.toString('utf8')));
  return { ws, got };
}

const noOwner = async (): Promise<unknown> => undefined;
const noInspect = async (): Promise<string | undefined> => undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('ReplayPlayer: REST', () => {
  it('answers from the right line, in order per method and path, at the line t, with a Date header from it', async () => {
    const player = new ReplayPlayer({
      lines: [
        rest(100, { m: 'one', status: 201 }),
        rest(50, { path: '/trade-api/v2/b', m: 'bee' }),
        rest(200, { m: 'two' }),
        rest(10, { method: 'POST', path: '/trade-api/v2/a', m: 'posted' }),
      ],
    });
    const a1 = track(player.fetch(`${BASE}/a`));
    const a2 = track(player.fetch(`${BASE}/a`));
    const b = track(player.fetch(`${BASE}/b`));
    const post = track(player.fetch(`${BASE}/a`, { method: 'POST', body: '{}' }));
    await vi.advanceTimersByTimeAsync(9);
    expect(post.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(post.done).toBe(true);
    expect(await post.value!.text()).toBe('posted');
    await vi.advanceTimersByTimeAsync(39);
    expect(b.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await b.value!.text()).toBe('bee');
    await vi.advanceTimersByTimeAsync(49);
    expect(a1.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(a1.value!.status).toBe(201);
    expect(await a1.value!.text()).toBe('one');
    expect(a1.value!.headers.get('date')).toBe(new Date(T0 + 100).toUTCString());
    expect(a1.value!.headers.get('date')).toMatch(/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/);
    await vi.advanceTimersByTimeAsync(99);
    expect(a2.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await a2.value!.text()).toBe('two');
    expect(player.failures).toEqual([]);
    player.assertClean();
    expect(player.requests.map((r) => `${r.method} ${r.path} ${r.matched}`)).toEqual([
      'GET /trade-api/v2/a true',
      'GET /trade-api/v2/a true',
      'GET /trade-api/v2/b true',
      'POST /trade-api/v2/a true',
    ]);
  });

  it('answers at once when the line t is already past', async () => {
    const player = new ReplayPlayer({ lines: [rest(-1000, { m: 'old' })] });
    const res = await player.fetch(`${BASE}/a`);
    expect(await res.text()).toBe('old');
  });

  it('ignores the query unless the line is exact', async () => {
    const player = new ReplayPlayer({
      lines: [rest(0, { m: 'loose' }), rest(0, { path: '/trade-api/v2/q?a=1', exact: true, m: 'exact' })],
    });
    expect(await (await player.fetch(`${BASE}/a?cursor=9&limit=5`)).text()).toBe('loose');
    await expect(player.fetch(`${BASE}/q?a=2`)).rejects.toThrow(/no scripted answer for GET \/trade-api\/v2\/q\?a=2/);
    expect(await (await player.fetch(`${BASE}/q?a=1`)).text()).toBe('exact');
    expect(player.failures).toHaveLength(1);
  });

  it('rejects with a TypeError for network and an AbortError for aborted, at the line t', async () => {
    const player = new ReplayPlayer({
      lines: [rest(10, { err: 'network', status: 0 }), rest(20, { err: 'aborted', status: 0 })],
    });
    const net = track(player.fetch(`${BASE}/a`));
    const abort = track(player.fetch(`${BASE}/a`));
    await vi.advanceTimersByTimeAsync(9);
    expect(net.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(net.error).toBeInstanceOf(TypeError);
    await vi.advanceTimersByTimeAsync(10);
    expect((abort.error as Error).name).toBe('AbortError');
    expect(player.failures).toEqual([]);
  });

  it("is aborted by the request's own signal while it waits", async () => {
    const player = new ReplayPlayer({ lines: [rest(1000, { m: 'late' })] });
    const controller = new AbortController();
    const p = track(player.fetch(`${BASE}/a`, { signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    await flush();
    expect((p.error as Error).name).toBe('AbortError');
  });

  it('treats a request with no scripted answer as a failure and a rejection, never a 200', async () => {
    const player = new ReplayPlayer({ lines: [rest(0, { path: '/trade-api/v2/later', m: 'x' }), rest(5, { path: '/trade-api/v2/a', m: 'y', method: 'POST' })] });
    await expect(player.fetch(`${BASE}/nothing`, { method: 'POST', body: '{"n":1}' })).rejects.toThrow(/no scripted answer for POST \/trade-api\/v2\/nothing/);
    expect(player.failures).toHaveLength(1);
    expect(player.failures[0]).toContain('{"n":1}');
    expect(player.failures[0]).toContain('GET /trade-api/v2/later');
    expect(player.failures[0]).toContain('POST /trade-api/v2/a');
    expect(player.requests[0]!.matched).toBe(false);
    expect(() => player.assertClean()).toThrow(/no scripted answer/);
  });

  it('does not answer a second request from a consumed line', async () => {
    const player = new ReplayPlayer({ lines: [rest(0, { m: 'once' })] });
    await player.fetch(`${BASE}/a`);
    await expect(player.fetch(`${BASE}/a`)).rejects.toThrow(/no scripted answer/);
  });

  it('fails a request whose body differs from req, keeps the line, and takes the same JSON in another key order', async () => {
    const player = new ReplayPlayer({
      lines: [
        { t: T0, k: 'act', do: 'place', as: 'p1', orderKey: 'KEY-A' } as Line,
        rest(0, { method: 'POST', path: '/trade-api/v2/orders', req: '{"client_order_id":"{{key:p1}}","count":2}', status: 201, m: 'ok' }),
      ],
    });
    const post = (body: string): Promise<Response> => player.fetch(`${BASE}/orders`, { method: 'POST', body });
    await expect(post('{"client_order_id":"KEY-B","count":2}')).rejects.toThrow(/differs from the scripted one/);
    expect(player.failures).toHaveLength(1);
    expect(() => player.assertClean()).toThrow(/not consumed: rest POST \/trade-api\/v2\/orders/);
    const res = await post('{"count":2,"client_order_id":"KEY-A"}');
    expect(res.status).toBe(201);
    // A request with no body at all differs from a scripted req too.
    await expect(player.fetch(`${BASE}/orders`, { method: 'POST' })).rejects.toThrow();
  });

  it('takes the order key from an act result, a string or an object with orderKey', async () => {
    const player = new ReplayPlayer({
      lines: [
        rest(0, { method: 'POST', path: '/trade-api/v2/o', req: '{"k":"{{key:x}}"}', m: '1' }),
        rest(0, { method: 'POST', path: '/trade-api/v2/o', req: '{"k":"{{key:y}}"}', m: '2' }),
        rest(0, { method: 'POST', path: '/trade-api/v2/o', req: '{"k":"{{key:nobody}}"}', m: '3' }),
      ],
    });
    player.results.set('x', 'KEY-X');
    player.results.set('y', { orderKey: 'KEY-Y' });
    expect(await (await player.fetch(`${BASE}/o`, { method: 'POST', body: '{"k":"KEY-X"}' })).text()).toBe('1');
    expect(await (await player.fetch(`${BASE}/o`, { method: 'POST', body: '{"k":"KEY-Y"}' })).text()).toBe('2');
    await expect(player.fetch(`${BASE}/o`, { method: 'POST', body: '{"k":"KEY-Z"}' })).rejects.toThrow();
    expect(player.failures.some((f) => f.includes('{{key:nobody}}'))).toBe(true);
  });

  it('answers every further matching request from a repeat line', async () => {
    const player = new ReplayPlayer({ lines: [rest(0, { m: 'again', repeat: true }), rest(0, { path: '/trade-api/v2/z', m: 'z' })] });
    for (let i = 0; i < 4; i++) expect(await (await player.fetch(`${BASE}/a`)).text()).toBe('again');
    expect(await (await player.fetch(`${BASE}/z`)).text()).toBe('z');
    expect(player.failures).toEqual([]);
    player.assertClean();
  });

  it('still checks req on every request of a repeat line', async () => {
    const player = new ReplayPlayer({ lines: [rest(0, { method: 'POST', req: '{"a":1}', m: 'r', repeat: true })] });
    await player.fetch(`${BASE}/a`, { method: 'POST', body: '{"a":1}' });
    await expect(player.fetch(`${BASE}/a`, { method: 'POST', body: '{"a":2}' })).rejects.toThrow(/differs/);
  });

  it('assertClean names every unconsumed rest line that is not optional, and only those', async () => {
    const player = new ReplayPlayer({
      lines: [rest(0, { m: 'used' }), rest(0, { path: '/trade-api/v2/never', m: 'x' }), rest(0, { path: '/trade-api/v2/maybe', optional: true })],
    });
    await player.fetch(`${BASE}/a`);
    let message = '';
    try {
      player.assertClean();
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('not consumed: rest GET /trade-api/v2/never');
    expect(message).not.toContain('/trade-api/v2/maybe');
    expect(message).not.toContain('/trade-api/v2/a ');
  });

  it('gives startsAt as the first t', () => {
    expect(new ReplayPlayer({ lines: [rest(30), { t: T0 + 5, k: 'note', text: 'n' }, { k: 'note', text: 'no t' }] }).startsAt).toBe(T0 + 5);
    expect(new ReplayPlayer({ lines: [] }).startsAt).toBe(0);
  });
});

describe('ReplayPlayer: sockets', () => {
  it('opens a socket at once with autoSubscribe and answers subscribe with a sid per channel, kept for a re-subscribe', async () => {
    const player = new ReplayPlayer({ lines: [] });
    const { ws, got } = socketOf(player);
    expect(ws.readyState).toBe(FakeWs.CONNECTING);
    await flush();
    expect(ws.readyState).toBe(FakeWs.OPEN);
    ws.send(JSON.stringify({ id: 1, cmd: 'subscribe', params: { channels: ['ticker'], market_tickers: ['KXTEST-A'] } }));
    ws.send(JSON.stringify({ id: 2, cmd: 'subscribe', params: { channels: ['trade'] } }));
    await flush();
    expect(got.map((g) => JSON.parse(g))).toEqual([
      { id: 1, type: 'subscribed', msg: { channel: 'ticker', sid: 1 } },
      { id: 2, type: 'subscribed', msg: { channel: 'trade', sid: 2 } },
    ]);
    ws.send(JSON.stringify({ id: 3, cmd: 'update_subscription', params: { sids: [2], market_tickers: ['KXTEST-A'], action: 'add_markets' } }));
    ws.send(JSON.stringify({ id: 4, cmd: 'update_subscription', params: { sids: [2], market_tickers: ['KXTEST-A'], action: 'get_snapshot' } }));
    ws.send(JSON.stringify({ id: 5, cmd: 'unsubscribe', params: { sids: [1] } }));
    ws.send(JSON.stringify({ id: 6, cmd: 'subscribe', params: { channels: ['ticker'] } }));
    await flush();
    expect(got.slice(2).map((g) => JSON.parse(g))).toEqual([
      { id: 3, sid: 2, type: 'ok', msg: {} },
      { id: 5, sid: 1, type: 'unsubscribed' },
      { id: 6, type: 'subscribed', msg: { channel: 'ticker', sid: 1 } },
    ]);
    expect(player.failures).toEqual([]);
  });

  it('reads the stream from the first command and numbers connections per stream', async () => {
    const lines: Line[] = [
      { t: T0 + 10, k: 'in', s: 'public', c: 1, m: '{"type":"ticker","sid":{{sid:ticker}}}' },
      { t: T0 + 20, k: 'in', s: 'private', c: 1, m: '{"type":"fill","sid":{{sid:fill}}}' },
      { t: T0 + 30, k: 'in', s: 'private', c: 2, m: '{"type":"fill","sid":{{sid:fill}}}' },
    ];
    const player = new ReplayPlayer({ lines });
    const pub = socketOf(player);
    const priv = socketOf(player);
    const priv2 = socketOf(player);
    await flush();
    pub.ws.send(JSON.stringify({ id: 1, cmd: 'subscribe', params: { channels: ['ticker'], market_tickers: [] } }));
    priv.ws.send(JSON.stringify({ id: 1, cmd: 'subscribe', params: { channels: ['fill'] } }));
    priv2.ws.send(JSON.stringify({ id: 1, cmd: 'subscribe', params: { channels: ['order_group_updates'] } }));
    priv2.ws.send(JSON.stringify({ id: 2, cmd: 'subscribe', params: { channels: ['fill'] } }));
    await flush();
    await player.run({ owner: noOwner, inspect: noInspect });
    expect(pub.got.at(-1)).toBe('{"type":"ticker","sid":1}');
    // Kalshi assigns sids per connection, from 1, in the order each channel was first subscribed on it.
    expect(priv.got.at(-1)).toBe('{"type":"fill","sid":1}');
    expect(priv2.got.at(-1)).toBe('{"type":"fill","sid":2}');
    expect(player.failures).toEqual([]);
  });

  it('keeps the sids of each connection apart: a sid taken on one socket is no sid on another', async () => {
    const player = new ReplayPlayer({
      lines: [
        { t: T0 + 5, k: 'in', s: 'public', c: 2, m: '{"sid":{{sid:ticker}}}' },
        { t: T0 + 6, k: 'in', s: 'public', c: 1, m: '{"sid":{{sid:ticker}}}' },
      ],
    });
    const one = socketOf(player);
    const two = socketOf(player);
    await flush();
    one.ws.send(JSON.stringify({ id: 1, cmd: 'subscribe', params: { channels: ['ticker'] } }));
    two.ws.send(JSON.stringify({ id: 1, cmd: 'subscribe', params: { channels: ['trade'] } }));
    await flush();
    one.got.length = 0;
    two.got.length = 0;
    // c=2 has the sid of `trade` only: `ticker` is c=1's, which gets its frame.
    await player.run({ owner: noOwner, inspect: noInspect });
    expect(one.got).toEqual(['{"sid":1}']);
    expect(two.got).toEqual([]);
    expect(player.failures).toHaveLength(1);
    expect(player.failures[0]).toContain('{{sid:ticker}}');
  });

  it('knows the stream at creation when streamOf says, and without autoSubscribe an open line opens the socket at its t', async () => {
    const player = new ReplayPlayer({
      autoSubscribe: false,
      streamOf: (address) => (address.includes('/private') ? 'private' : 'public'),
      lines: [
        { t: T0 + 100, k: 'open', s: 'private', c: 1 },
        { t: T0 + 150, k: 'ping', s: 'private', c: 1 },
        { t: T0 + 160, k: 'in', s: 'private', c: 1, m: 'hello' },
        { t: T0 + 200, k: 'close', s: 'private', c: 1, code: 1001 },
        { t: T0 + 210, k: 'in', s: 'private', c: 1, m: 'too late' },
        { t: T0 + 220, k: 'in', s: 'public', c: 7, m: 'nobody' },
      ],
    });
    const ws = player.socketFactory(`${ADDRESS}/private`, OPTIONS) as unknown as FakeWs;
    const events: string[] = [];
    ws.on('open', () => events.push(`open@${Date.now() - T0}`));
    ws.on('ping', () => events.push(`ping@${Date.now() - T0}`));
    ws.on('message', (d: Buffer) => events.push(`message:${d.toString()}@${Date.now() - T0}`));
    ws.on('close', (code: number) => events.push(`close:${code}@${Date.now() - T0}`));
    await flush();
    expect(ws.readyState).toBe(FakeWs.CONNECTING);
    await player.run({ owner: noOwner, inspect: noInspect });
    expect(events).toEqual(['open@100', 'ping@150', 'message:hello@160', 'close:1001@200']);
    expect(player.failures).toHaveLength(2);
    expect(player.failures[0]).toContain('the socket is not open');
    expect(player.failures[1]).toContain('no public socket with connection number 7');
  });

  it('fails an in line whose {{sid:...}} has no sid yet, and delivers nothing', async () => {
    const player = new ReplayPlayer({ lines: [{ t: T0 + 5, k: 'in', s: 'public', c: 1, m: '{"sid":{{sid:ticker}}}' }] });
    const { ws, got } = socketOf(player);
    await flush();
    ws.send(JSON.stringify({ id: 1, cmd: 'subscribe', params: { channels: ['trade'] } }));
    await flush();
    got.length = 0;
    await player.run({ owner: noOwner, inspect: noInspect });
    expect(got).toEqual([]);
    expect(player.failures[0]).toContain('{{sid:ticker}}');
  });

  it('checks the feed against out lines as JSON with the id ignored, and skips an optional one', async () => {
    const player = new ReplayPlayer({
      lines: [
        { t: T0, k: 'out', s: 'public', c: 1, m: '{"cmd":"subscribe","id":99,"params":{"channels":["ticker"]}}' },
        { t: T0, k: 'out', s: 'public', c: 1, m: '{"id":1,"cmd":"subscribe","params":{"channels":["trade"]}}', optional: true },
        { t: T0, k: 'out', s: 'public', c: 1, m: '{"id":1,"cmd":"update_subscription","params":{"sids":[{{sid:ticker}}]}}' },
      ],
    });
    const { ws } = socketOf(player);
    await flush();
    ws.send(JSON.stringify({ id: 1, cmd: 'subscribe', params: { channels: ['ticker'] } }));
    await flush();
    ws.send(JSON.stringify({ id: 2, cmd: 'update_subscription', params: { sids: [1] } }));
    await flush();
    expect(player.failures).toEqual([]);
    player.assertClean();
    // The scripted lines for the socket are used up: more commands are not checked.
    ws.send(JSON.stringify({ id: 3, cmd: 'whatever' }));
    expect(player.failures).toEqual([]);
  });

  it('fails a command that is not the next out line, and assertClean names the out lines never sent', async () => {
    const player = new ReplayPlayer({
      lines: [
        { t: T0, k: 'out', s: 'public', c: 1, m: '{"id":1,"cmd":"subscribe","params":{"channels":["ticker"]}}' },
        { t: T0, k: 'out', s: 'public', c: 1, m: '{"id":2,"cmd":"unsubscribe","params":{"sids":[1]}}' },
      ],
    });
    const { ws } = socketOf(player);
    await flush();
    ws.send(JSON.stringify({ id: 1, cmd: 'subscribe', params: { channels: ['trade'] } }));
    await flush();
    expect(player.failures).toHaveLength(1);
    expect(player.failures[0]).toContain('"trade"');
    expect(player.failures[0]).toContain('out public c=1');
    let message = '';
    try {
      player.assertClean();
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('not consumed: out public c=1');
    expect(message.match(/not consumed: out/g)).toHaveLength(2);
  });

  it('does not take a sid for the private stream on the public socket (streams keep their own out lines)', async () => {
    const player = new ReplayPlayer({
      lines: [{ t: T0, k: 'out', s: 'private', c: 1, m: '{"id":1,"cmd":"subscribe","params":{"channels":["fill"]}}' }],
    });
    const pub = socketOf(player);
    await flush();
    pub.ws.send(JSON.stringify({ id: 1, cmd: 'subscribe', params: { channels: ['ticker'] } }));
    await flush();
    expect(player.failures).toEqual([]);
    expect(() => player.assertClean()).toThrow(/not consumed: out private c=1/);
  });
});

describe('ReplayPlayer: run', () => {
  it('hands act and expect lines to owner and inspect at their t, in t order, with the results', async () => {
    const player = new ReplayPlayer({
      lines: [
        { t: T0 + 300, k: 'expect', what: 'result', of: 'p1' },
        { t: T0 + 100, k: 'act', do: 'place', as: 'p1', intent: { n: 1 } },
        { t: T0 + 200, k: 'act', do: 'cancel', orderKey: 'KEY-A' },
        { t: T0 + 100, k: 'expect', what: 'said', text: 'early' },
      ],
    });
    const calls: string[] = [];
    await player.run({
      owner: async (act: ActLine) => {
        calls.push(`act ${act.do}@${Date.now() - T0}`);
        // The answer needs the clock to move on: the player must not wait for it before it carries on.
        await new Promise<void>((resolve) => setTimeout(resolve, 150));
        return `done-${act.do}`;
      },
      inspect: async (e: ExpectLine, results) => {
        calls.push(`expect ${e.what}@${Date.now() - T0} p1=${String(results.get('p1'))}`);
        return undefined;
      },
    });
    expect(calls).toEqual(['act place@100', 'expect said@100 p1=undefined', 'act cancel@200', 'expect result@300 p1=done-place']);
    expect(player.failures).toEqual([]);
    expect(player.results.get('p1')).toBe('done-place');
  });

  it('records an inspect message as a failure, and an inspect or owner that throws', async () => {
    const player = new ReplayPlayer({
      lines: [
        { t: T0 + 1, k: 'act', do: 'place', as: 'bad' },
        { t: T0 + 2, k: 'expect', what: 'order', key: 'KEY-A' },
        { t: T0 + 3, k: 'expect', what: 'fill', tradeId: 'T-1' },
        { t: T0 + 4, k: 'expect', what: 'said', text: 'ok' },
      ],
    });
    await player.run({
      owner: async () => {
        throw new Error('owner broke');
      },
      inspect: async (e) => {
        if (e.what === 'order') return 'the order is missing';
        if (e.what === 'fill') throw new Error('inspect broke');
        return undefined;
      },
    });
    expect(player.failures).toHaveLength(3);
    expect(player.failures[0]).toContain('act place as bad (t=');
    expect(player.failures[0]).toContain('owner broke');
    expect(player.failures[1]).toContain('expect order');
    expect(player.failures[1]).toContain('the order is missing');
    expect(player.failures[2]).toContain('inspect broke');
    expect(() => player.assertClean()).toThrow(/the order is missing/);
  });

  it('fails an act that has not finished when the sequence ends', async () => {
    const player = new ReplayPlayer({ lines: [{ t: T0 + 1, k: 'act', do: 'place', as: 'stuck' }] });
    await player.run({ owner: () => new Promise<unknown>(() => undefined), inspect: noInspect });
    expect(player.failures).toHaveLength(1);
    expect(player.failures[0]).toContain('had not finished');
  });

  it('answers a request made by an act at the rest line t, so the clock decides', async () => {
    const player = new ReplayPlayer({
      lines: [
        { t: T0 + 100, k: 'act', do: 'place', as: 'p1' },
        rest(180, { method: 'POST', path: '/trade-api/v2/orders', status: 201, m: '{"ok":true}' }),
        { t: T0 + 170, k: 'expect', what: 'result', of: 'p1' },
        { t: T0 + 190, k: 'expect', what: 'result', of: 'p1' },
      ],
    });
    const seen: Array<unknown> = [];
    await player.run({
      owner: async () => (await player.fetch(`${BASE}/orders`, { method: 'POST', body: '{}' })).status,
      inspect: async (_e, results) => {
        seen.push(results.get('p1'));
        return undefined;
      },
    });
    expect(seen).toEqual([undefined, 201]);
    expect(player.failures).toEqual([]);
    player.assertClean();
  });

  it('refuses to jump a clock that was never set to startsAt', async () => {
    vi.setSystemTime(0);
    const player = new ReplayPlayer({ lines: [{ t: T0, k: 'expect', what: 'said' }] });
    await expect(player.run({ owner: noOwner, inspect: noInspect })).rejects.toThrow(/setSystemTime\(player.startsAt\)/);
    expect(player.failures).toHaveLength(1);
  });

  it('runs the clock on to the last stop line and settles there before it returns', async () => {
    const player = new ReplayPlayer({
      lines: [
        { t: T0 + 100, k: 'expect', what: 'said' },
        { t: T0 + 1_000, k: 'stop' },
      ],
    });
    // A timer that fires between the last line and the stop line is part of the sequence.
    let fired = 0;
    setTimeout(() => (fired = Date.now() - T0), 700);
    await player.run({ owner: noOwner, inspect: noInspect });
    expect(fired).toBe(700);
    expect(Date.now() - T0).toBe(1_000);
  });

  it('waits for the real side to go quiet at each step of the drain after the last line', async () => {
    const quietAt: number[] = [];
    const player = new ReplayPlayer({
      lines: [{ t: T0 + 1, k: 'act', do: 'place', as: 'slow' }],
      quiesce: async () => void quietAt.push(Date.now() - T0),
    });
    await player.run({
      owner: () => new Promise<unknown>((resolve) => setTimeout(() => resolve('done'), 450)),
      inspect: noInspect,
    });
    // The act ends 450 ms after it began (at 451): the drain steps 100 ms at a time from 1, and the real side is let go quiet after each step.
    expect(quietAt).toEqual(expect.arrayContaining([101, 201, 301, 401, 501]));
    expect(player.results.get('slow')).toBe('done');
    expect(player.failures).toEqual([]);
  });

  it('does not play start, gap, note, rest or stop lines (a stop only says where the run ends)', async () => {
    const player = new ReplayPlayer({
      lines: [
        { t: T0, k: 'start', env: 'production' },
        { t: T0 + 1, k: 'gap', reason: 'seq' },
        { k: 'note', text: 'hello' },
        { t: T0 + 2, k: 'note', text: 'hello' },
        rest(3, { optional: true }),
        { t: T0 + 4, k: 'stop' },
      ],
    });
    const owner = vi.fn(noOwner);
    const inspect = vi.fn(noInspect);
    await player.run({ owner, inspect });
    expect(owner).not.toHaveBeenCalled();
    expect(inspect).not.toHaveBeenCalled();
    expect(player.failures).toEqual([]);
    player.assertClean();
  });
});
