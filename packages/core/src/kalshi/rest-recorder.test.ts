import { describe, expect, it, vi } from 'vitest';
import { isOrderPathRead, isRecordedRead, recordingFetch, type RestLine } from './rest-recorder';

const BASE = 'https://external-api.kalshi.com/trade-api/v2';
const SECRET_SIG = 'SECRET-SIG-abc123';
const SECRET_KEY = 'KEY-ID-11111111-2222-3333-4444-555555555555';
const SECRET_TS = '1763640000000';
/** The signed headers a caller sends; none of their values may reach a line. */
const SIGNED = { 'KALSHI-ACCESS-KEY': SECRET_KEY, 'KALSHI-ACCESS-SIGNATURE': SECRET_SIG, 'KALSHI-ACCESS-TIMESTAMP': SECRET_TS, Accept: 'application/json' };

type AnyFetch = (url: string, init?: any) => Promise<any>;

/** `recordingFetch` over a fetch written without parameters, typed loosely so the tests can read whatever the answer has. */
function wrap(f: () => Promise<unknown>, o: Parameters<typeof recordingFetch>[1]): AnyFetch {
  return recordingFetch(f as AnyFetch, o);
}

function setup(answer: () => Promise<unknown>, include: (p: string, marked: boolean) => boolean = () => true, clock?: () => number) {
  const lines: RestLine[] = [];
  const inner = vi.fn(async (_url: string, _init?: unknown) => answer());
  const fetchFn: AnyFetch = recordingFetch(inner, { record: (l) => void lines.push(l), include, ...(clock ? { now: clock } : {}) });
  return { lines, inner, fetchFn };
}

/** A clock that gives each call the next of `ticks`. */
function ticks(...values: number[]): () => number {
  let i = 0;
  return () => values[Math.min(i++, values.length - 1)] as number;
}

describe('recordingFetch with a real Response', () => {
  it('records the status, the text and the path, and leaves status, headers and the body readable by text()', async () => {
    const { lines, fetchFn } = setup(async () => new Response('{"orders":[]}', { status: 200, headers: { Date: 'Thu, 19 Nov 2026 12:00:00 GMT', 'X-Test': 'yes' } }));
    const res = await fetchFn(`${BASE}/portfolio/orders?min_ts=1&limit=1000`, { method: 'GET', headers: SIGNED });
    expect(res.status).toBe(200);
    expect(res.ok).toBe(true);
    expect(res.headers.get('date')).toBe('Thu, 19 Nov 2026 12:00:00 GMT');
    expect(res.headers.get('x-test')).toBe('yes');
    expect(await res.text()).toBe('{"orders":[]}');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ method: 'GET', path: '/trade-api/v2/portfolio/orders?min_ts=1&limit=1000', status: 200, m: '{"orders":[]}' });
  });

  it('leaves json() readable by the caller', async () => {
    const { lines, fetchFn } = setup(async () => new Response('{"a":1}', { status: 200 }));
    const res = await fetchFn(`${BASE}/portfolio/balance`, { method: 'GET', headers: SIGNED });
    expect(await res.json()).toEqual({ a: 1 });
    expect(lines[0]?.m).toBe('{"a":1}');
  });

  it('records an error status with its body, and the caller reads both', async () => {
    const { lines, fetchFn } = setup(async () => new Response('{"error":"nope"}', { status: 409, statusText: 'Conflict' }));
    const res = await fetchFn(`${BASE}/portfolio/orders`, { method: 'POST', headers: SIGNED, body: '{"x":1}' });
    expect(res.ok).toBe(false);
    expect(res.status).toBe(409);
    expect(res.statusText).toBe('Conflict');
    expect(await res.text()).toBe('{"error":"nope"}');
    expect(lines[0]).toMatchObject({ status: 409, m: '{"error":"nope"}' });
  });

  it('records the status alone when the body can not be read, and the caller still sees that failure', async () => {
    const { lines, fetchFn } = setup(
      async () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.error(new Error('x'));
            },
          }),
          { status: 200 },
        ),
    );
    const res = await fetchFn(`${BASE}/portfolio/orders`, { method: 'GET', headers: SIGNED });
    expect(res.status).toBe(200);
    await expect(res.text()).rejects.toThrow('x');
    expect(lines).toHaveLength(1);
    expect(lines[0]?.status).toBe(200);
    expect(lines[0]).not.toHaveProperty('m');
    expect(lines[0]).not.toHaveProperty('err');
  });

  it('returns the very answer the fetch gave', async () => {
    const answer = new Response('x', { status: 200 });
    const { fetchFn } = setup(async () => answer);
    expect(await fetchFn(`${BASE}/portfolio/balance`, { method: 'GET', headers: SIGNED })).toBe(answer);
  });
});

describe('recordingFetch with a { status, text() } answer', () => {
  it('records the text and hands the caller a status and a text() that gives it, as often as it asks', async () => {
    const text = vi.fn(async () => '{"order":{"id":"o1"}}');
    const { lines, fetchFn } = setup(async () => ({ status: 201, text }));
    const res = await fetchFn(`${BASE}/portfolio/orders`, { method: 'POST', headers: SIGNED, body: '{"ticker":"T"}' });
    expect(res.status).toBe(201);
    expect(await res.text()).toBe('{"order":{"id":"o1"}}');
    expect(await res.text()).toBe('{"order":{"id":"o1"}}');
    expect(text).toHaveBeenCalledTimes(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ status: 201, m: '{"order":{"id":"o1"}}' });
  });

  it('gives json() from the same text when the answer has one', async () => {
    const { fetchFn } = setup(async () => ({ status: 200, text: async () => '{"k":2}', json: async () => ({ k: 2 }) }));
    const res = await fetchFn(`${BASE}/portfolio/balance`, { method: 'GET' });
    expect(await res.json()).toEqual({ k: 2 });
  });

  it('does not invent a json() the answer did not have', async () => {
    const { fetchFn } = setup(async () => ({ status: 200, text: async () => '{}' }));
    const res = await fetchFn(`${BASE}/portfolio/balance`, { method: 'GET' });
    expect(res.json).toBeUndefined();
  });

  it('records the status alone when the text can not be read, and the caller still sees that failure', async () => {
    const boom = new Error('reset by peer');
    const { lines, fetchFn } = setup(async () => ({
      status: 200,
      text: () => Promise.reject(boom),
    }));
    const res = await fetchFn(`${BASE}/portfolio/orders`, { method: 'GET' });
    await expect(res.text()).rejects.toBe(boom);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.status).toBe(200);
    expect(lines[0]).not.toHaveProperty('m');
    expect(lines[0]).not.toHaveProperty('err');
  });

  it('records the status alone when text() throws synchronously, and the caller sees that failure', async () => {
    const boom = new Error('sync');
    const { lines, fetchFn } = setup(async () => ({
      status: 200,
      text: () => {
        throw boom;
      },
    }));
    const res = await fetchFn(`${BASE}/portfolio/orders`, { method: 'GET' });
    expect(res.status).toBe(200);
    await expect(res.text()).rejects.toBe(boom);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.status).toBe(200);
    expect(lines[0]).not.toHaveProperty('m');
  });

  it('records the status alone when the text getter throws, and hands the answer back', async () => {
    const answer = {
      status: 200,
      get text(): never {
        throw new Error('getter');
      },
    };
    const { lines, fetchFn } = setup(async () => answer);
    const res = await fetchFn(`${BASE}/portfolio/orders`, { method: 'GET' });
    expect(res).toBe(answer);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ status: 200 });
    expect(lines[0]).not.toHaveProperty('m');
  });

  it('still records the text, and hands back a working answer, when the json getter throws', async () => {
    const text = vi.fn(async () => '{"a":1}');
    const answer = {
      status: 200,
      text,
      get json(): never {
        throw new Error('getter');
      },
    };
    const { lines, fetchFn } = setup(async () => answer);
    const res = await fetchFn(`${BASE}/portfolio/orders`, { method: 'GET' });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ status: 200, m: '{"a":1}' });
    expect(await res.text()).toBe('{"a":1}');
    expect(text).toHaveBeenCalledTimes(1);
  });

  it('works for a frozen { status, text } answer (the stand-in breaks no proxy rule)', async () => {
    const text = vi.fn(async () => '{"k":1}');
    const answer = Object.freeze({ status: 202, text, note: () => 'n' });
    const { lines, fetchFn } = setup(async () => answer);
    const res = await fetchFn(`${BASE}/portfolio/orders`, { method: 'POST', body: '{}' });
    expect(res.status).toBe(202);
    expect(await res.text()).toBe('{"k":1}');
    expect(res.note()).toBe('n');
    expect('status' in res).toBe(true);
    expect('nothing' in res).toBe(false);
    expect(Object.keys(res).sort()).toEqual(['note', 'status', 'text']);
    expect(lines[0]).toMatchObject({ status: 202, m: '{"k":1}' });
  });

  it('passes other properties of the answer on (headers, ok)', async () => {
    const headers = new Headers({ Date: 'Thu, 19 Nov 2026 12:00:00 GMT' });
    const { fetchFn } = setup(async () => ({ status: 200, ok: true, headers, text: async () => '' }));
    const res = await fetchFn(`${BASE}/portfolio/balance`, { method: 'GET' });
    expect(res.ok).toBe(true);
    expect(res.headers.get('date')).toBe('Thu, 19 Nov 2026 12:00:00 GMT');
  });
});

describe('recordingFetch when the fetch throws', () => {
  it('records status 0 and `network`, and throws the very same error again', async () => {
    const boom = new TypeError('fetch failed: ECONNRESET to host');
    const { lines, fetchFn } = setup(async () => {
      throw boom;
    });
    await expect(fetchFn(`${BASE}/portfolio/orders`, { method: 'GET', headers: SIGNED })).rejects.toBe(boom);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ status: 0, err: 'network' });
    expect(lines[0]).not.toHaveProperty('m');
    expect(JSON.stringify(lines[0])).not.toContain('ECONNRESET');
  });

  it('records an abort or a timeout as `aborted`', async () => {
    for (const name of ['AbortError', 'TimeoutError']) {
      const { lines, fetchFn } = setup(async () => {
        throw new DOMException('The operation was aborted due to timeout', name);
      });
      await expect(fetchFn(`${BASE}/portfolio/orders`, { method: 'GET' })).rejects.toMatchObject({ name });
      expect(lines[0]).toMatchObject({ status: 0, err: 'aborted' });
      expect(JSON.stringify(lines[0])).not.toContain('timeout');
    }
  });

  it('records an abort that is the cause of the error as `aborted`', async () => {
    const { lines, fetchFn } = setup(async () => {
      throw new TypeError('fetch failed', { cause: new DOMException('x', 'AbortError') });
    });
    await expect(fetchFn(`${BASE}/portfolio/orders`, { method: 'GET' })).rejects.toThrow('fetch failed');
    expect(lines[0]?.err).toBe('aborted');
  });

  it('throws a non-Error value unchanged', async () => {
    const { lines, fetchFn } = setup(async () => {
      throw 'plain string';
    });
    await expect(fetchFn(`${BASE}/portfolio/orders`, { method: 'GET' })).rejects.toBe('plain string');
    expect(lines[0]).toMatchObject({ status: 0, err: 'network' });
  });
});

describe('recordingFetch and `include`', () => {
  it('records nothing and gives the answer untouched when include says no', async () => {
    const answer = new Response('{}', { status: 200 });
    const { lines, inner, fetchFn } = setup(async () => answer, () => false);
    const init = { method: 'GET', headers: SIGNED };
    const res = await fetchFn(`${BASE}/markets`, init);
    expect(res).toBe(answer);
    expect(lines).toEqual([]);
    expect(inner).toHaveBeenCalledWith(`${BASE}/markets`, init);
  });

  it('is asked with the path and query, without the origin', async () => {
    const include = vi.fn(() => false);
    const { fetchFn } = setup(async () => new Response('{}'), include);
    await fetchFn(`${BASE}/portfolio/positions?limit=1000&cursor=abc`, { method: 'GET' });
    expect(include).toHaveBeenCalledWith('/trade-api/v2/portfolio/positions?limit=1000&cursor=abc', false);
  });

  it('records nothing for a failure either when include says no, and throws it unchanged', async () => {
    const boom = new Error('x');
    const { lines, fetchFn } = setup(async () => {
      throw boom;
    }, () => false);
    await expect(fetchFn(`${BASE}/markets`, { method: 'GET' })).rejects.toBe(boom);
    expect(lines).toEqual([]);
  });

  it('leaves the caller its answer when include throws (and records nothing)', async () => {
    const answer = new Response('{"a":1}', { status: 200 });
    const { lines, fetchFn } = setup(async () => answer, () => {
      throw new Error('include broke');
    });
    const res = await fetchFn(`${BASE}/portfolio/orders`, { method: 'GET' });
    expect(res).toBe(answer);
    expect(await res.text()).toBe('{"a":1}');
    expect(lines).toEqual([]);
  });
});

describe('recordingFetch when `record` throws', () => {
  it('leaves a Response as it was', async () => {
    const fetchFn = wrap(async () => new Response('{"a":1}', { status: 200 }), {
      record: () => {
        throw new Error('disk full');
      },
      include: () => true,
    });
    const res = await fetchFn(`${BASE}/portfolio/orders`, { method: 'GET' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"a":1}');
  });

  it('leaves a { status, text() } answer as it was', async () => {
    const fetchFn = wrap(async () => ({ status: 200, text: async () => 'body' }), {
      record: () => {
        throw new Error('disk full');
      },
      include: () => true,
    });
    const res = await fetchFn(`${BASE}/portfolio/orders`, { method: 'GET' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('body');
  });

  it('still throws the fetch error unchanged', async () => {
    const boom = new Error('net');
    const fetchFn = wrap(
      async () => {
        throw boom;
      },
      {
        record: () => {
          throw new Error('disk full');
        },
        include: () => true,
      },
    );
    await expect(fetchFn(`${BASE}/portfolio/orders`, { method: 'GET' })).rejects.toBe(boom);
  });

  it('does not leave an unhandled rejection when record returns a rejected promise', async () => {
    const seen: unknown[] = [];
    const onUnhandled = (e: unknown): void => void seen.push(e);
    process.on('unhandledRejection', onUnhandled);
    const fetchFn = wrap(async () => new Response('x'), {
      record: (() => Promise.reject(new Error('async fail'))) as unknown as (l: RestLine) => void,
      include: () => true,
    });
    await fetchFn(`${BASE}/portfolio/orders`, { method: 'GET' });
    await new Promise((r) => setTimeout(r, 10));
    process.off('unhandledRejection', onUnhandled);
    expect(seen).toEqual([]);
  });
});

describe('what a line holds of the request', () => {
  it('records the body as sent for a POST, a PUT and a DELETE', async () => {
    for (const [method, body] of [
      ['POST', '{"ticker":"T","count":1}'],
      ['PUT', '{"limit":5}'],
      ['DELETE', '{"reduce_by":2}'],
    ] as const) {
      const { lines, fetchFn } = setup(async () => new Response('{}'));
      await fetchFn(`${BASE}/portfolio/orders/o1`, { method, headers: SIGNED, body });
      expect(lines[0]).toMatchObject({ method, req: body });
    }
  });

  it('records a GET with no body and no `req` field', async () => {
    const { lines, fetchFn } = setup(async () => new Response('{}'));
    await fetchFn(`${BASE}/portfolio/orders`, { method: 'GET', headers: SIGNED });
    expect(lines[0]).not.toHaveProperty('req');
    expect(lines[0]?.method).toBe('GET');
  });

  it('takes a missing method as GET', async () => {
    const { lines, fetchFn } = setup(async () => new Response('{}'));
    await fetchFn(`${BASE}/portfolio/balance`);
    expect(lines[0]?.method).toBe('GET');
  });

  it('leaves out a body that is not a string', async () => {
    const { lines, fetchFn } = setup(async () => new Response('{}'));
    await fetchFn(`${BASE}/portfolio/orders`, { method: 'POST', body: new Uint8Array([1, 2]) });
    expect(lines[0]).not.toHaveProperty('req');
  });

  it('records the path and query without the scheme, host or port', async () => {
    const { lines, fetchFn } = setup(async () => new Response('{}'));
    await fetchFn('http://127.0.0.1:9/trade-api/v2/portfolio/orders?a=1&b=2', { method: 'GET' });
    expect(lines[0]?.path).toBe('/trade-api/v2/portfolio/orders?a=1&b=2');
    await fetchFn(`${BASE}/portfolio/balance`, { method: 'GET' });
    expect(lines[1]?.path).toBe('/trade-api/v2/portfolio/balance');
  });

  it('records a method given in lower case as its upper-case form', async () => {
    const { lines, fetchFn } = setup(async () => new Response('{}'));
    await fetchFn(`${BASE}/portfolio/orders`, { method: 'post', body: '{"a":1}' });
    await fetchFn(`${BASE}/portfolio/orders/o1`, { method: 'delete' });
    expect(lines.map((l) => l.method)).toEqual(['POST', 'DELETE']);
    expect(lines[0]?.req).toBe('{"a":1}');
  });

  it('records a path with no origin as it is (without a fragment), and nothing for a URL that is neither a URL nor a path', async () => {
    const { lines, inner, fetchFn } = setup(async () => new Response('{}'));
    await fetchFn('/trade-api/v2/portfolio/balance?a=1#frag', { method: 'GET' });
    expect(lines[0]?.path).toBe('/trade-api/v2/portfolio/balance?a=1');
    await fetchFn('not a url', { method: 'GET' });
    expect(lines).toHaveLength(1);
    expect(inner).toHaveBeenCalledTimes(2);
    expect(inner.mock.calls[1]?.[0]).toBe('not a url');
  });

  it('does not record a method other than the four', async () => {
    const { lines, inner, fetchFn } = setup(async () => new Response('{}'));
    await fetchFn(`${BASE}/portfolio/orders`, { method: 'PATCH' });
    expect(lines).toEqual([]);
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it('passes the request to the fetch exactly as given', async () => {
    const { inner, fetchFn } = setup(async () => new Response('{}'));
    const init = { method: 'POST', headers: SIGNED, body: '{}', redirect: 'error' as const };
    await fetchFn(`${BASE}/portfolio/orders`, init);
    expect(inner.mock.calls[0]?.[0]).toBe(`${BASE}/portfolio/orders`);
    expect(inner.mock.calls[0]?.[1]).toBe(init);
  });
});

describe('ms and atMs come from the clock', () => {
  it('atMs is the clock when the request was sent and ms the time to the answer`s text', async () => {
    const { lines, fetchFn } = setup(async () => new Response('{}'), () => true, ticks(1000, 1250));
    await fetchFn(`${BASE}/portfolio/orders`, { method: 'GET' });
    expect(lines[0]).toMatchObject({ atMs: 1000, ms: 250 });
  });

  it('gives a failure its ms too', async () => {
    const { lines, fetchFn } = setup(
      async () => {
        throw new Error('x');
      },
      () => true,
      ticks(5000, 5030),
    );
    await expect(fetchFn(`${BASE}/portfolio/orders`, { method: 'GET' })).rejects.toThrow();
    expect(lines[0]).toMatchObject({ atMs: 5000, ms: 30, status: 0 });
  });

  it('never gives a negative ms when the clock steps back', async () => {
    const { lines, fetchFn } = setup(async () => new Response('{}'), () => true, ticks(1000, 900));
    await fetchFn(`${BASE}/portfolio/orders`, { method: 'GET' });
    expect(lines[0]?.ms).toBe(0);
  });

  it('records ms 0 and changes nothing for the caller when the clock throws once the answer has come', async () => {
    const clockFault = new Error('clock unreadable');
    let calls = 0;
    const clock = (): number => {
      if (++calls > 1) throw clockFault;
      return 1000;
    };
    const { lines, fetchFn } = setup(async () => ({ status: 200, text: async () => '{"ok":1}' }), () => true, clock);
    const res = await fetchFn(`${BASE}/portfolio/orders`, { method: 'GET' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"ok":1}');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ atMs: 1000, ms: 0, status: 200, m: '{"ok":1}' });
  });

  it('records ms 0 and still throws the fetch error itself when the clock throws once the failure has come', async () => {
    const boom = new TypeError('fetch failed');
    let calls = 0;
    const clock = (): number => {
      if (++calls > 1) throw new Error('clock unreadable');
      return 1000;
    };
    const { lines, fetchFn } = setup(
      async () => {
        throw boom;
      },
      () => true,
      clock,
    );
    await expect(fetchFn(`${BASE}/portfolio/orders`, { method: 'GET' })).rejects.toBe(boom);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ atMs: 1000, ms: 0, status: 0, err: 'network' });
  });
});

describe('each attempt is recorded once', () => {
  it('records three attempts of a retried call as three lines, in order', async () => {
    const answers = [new Response('{"e":"busy"}', { status: 429 }), new Response('{"e":"down"}', { status: 503 }), new Response('{"ok":1}', { status: 200 })];
    let i = 0;
    const { lines, fetchFn } = setup(async () => answers[i++] as Response);
    for (let n = 0; n < 3; n++) {
      const res = await fetchFn(`${BASE}/portfolio/orders/o1`, { method: 'DELETE', headers: SIGNED });
      await res.text();
    }
    expect(lines.map((l) => l.status)).toEqual([429, 503, 200]);
    expect(lines.map((l) => l.m)).toEqual(['{"e":"busy"}', '{"e":"down"}', '{"ok":1}']);
  });

  it('records a call once even when the caller reads the text twice or never', async () => {
    const { lines, fetchFn } = setup(async () => ({ status: 200, text: async () => 'b' }));
    const res = await fetchFn(`${BASE}/portfolio/orders`, { method: 'GET' });
    await res.text();
    await res.text();
    await fetchFn(`${BASE}/portfolio/orders`, { method: 'GET' });
    expect(lines).toHaveLength(2);
  });
});

describe('no request header ever reaches a line', () => {
  const everything = (lines: RestLine[]): string => JSON.stringify(lines);

  it('keeps every signed header value out of a line, for an answer, a stand-in and a failure', async () => {
    const lines: RestLine[] = [];
    const record = (l: RestLine): void => void lines.push(l);
    const real = wrap(async () => new Response('{"ok":true}', { status: 200 }), { record, include: () => true });
    const standIn = wrap(async () => ({ status: 200, text: async () => '{"ok":true}' }), { record, include: () => true });
    const failing = wrap(
      async () => {
        throw new Error('network down');
      },
      { record, include: () => true },
    );
    const init = { method: 'POST' as const, headers: { ...SIGNED, Authorization: `Bearer ${SECRET_SIG}`, 'X-Other': SECRET_SIG }, body: '{"ticker":"T"}', redirect: 'error' as const };
    await real(`${BASE}/portfolio/orders`, init);
    await standIn(`${BASE}/portfolio/orders`, init);
    await expect(failing(`${BASE}/portfolio/orders`, init)).rejects.toThrow();
    expect(lines).toHaveLength(3);
    const text = everything(lines);
    for (const secret of [SECRET_SIG, SECRET_KEY, SECRET_TS, 'KALSHI-ACCESS', 'Bearer']) expect(text).not.toContain(secret);
  });

  it('never reads init.headers at all', async () => {
    const reads: string[] = [];
    const init = {
      method: 'GET',
      get headers(): Record<string, string> {
        reads.push('headers');
        return SIGNED;
      },
    };
    const { lines, fetchFn } = setup(async () => new Response('{}'));
    await fetchFn(`${BASE}/portfolio/balance`, init);
    expect(reads).toEqual([]);
    expect(everything(lines)).not.toContain(SECRET_SIG);
  });

  it('a line has only the documented fields', async () => {
    const { lines, fetchFn } = setup(async () => new Response('{}', { status: 200, headers: { 'Set-Cookie': 'k=SECRET-SIG' } }));
    await fetchFn(`${BASE}/portfolio/orders`, { method: 'POST', headers: SIGNED, body: '{}' });
    expect(Object.keys(lines[0] as object).sort()).toEqual(['atMs', 'method', 'ms', 'm', 'path', 'req', 'status'].sort());
    expect(everything(lines)).not.toContain('SECRET-SIG');
  });
});

describe('isOrderPathRead', () => {
  it('accepts positions, balance, the portfolio timestamp, the exchange status and the netting setting, with and without a query', () => {
    for (const p of [
      '/trade-api/v2/portfolio/positions',
      '/trade-api/v2/portfolio/positions?limit=1000&subaccount=0&count_filter=position',
      '/trade-api/v2/portfolio/balance',
      '/trade-api/v2/portfolio/balance?x=1',
      '/trade-api/v2/exchange/user_data_timestamp',
      '/trade-api/v2/exchange/user_data_timestamp?a=b',
      // KaDesk's decision 49 point 1: two of the gateway's checks read these before every order
      '/trade-api/v2/exchange/status',
      '/trade-api/v2/exchange/status?x=1',
      '/trade-api/v2/portfolio/subaccounts/netting',
    ]) {
      expect(isOrderPathRead(p), p).toBe(true);
    }
  });

  it('refuses near misses and every other route', () => {
    for (const p of [
      '/trade-api/v2/portfolio/positionsX',
      '/trade-api/v2/portfolio/positions/',
      '/trade-api/v2/portfolio/positions/extra',
      '/trade-api/v2/portfolio/balanceX',
      '/trade-api/v2/portfolio/orders',
      '/trade-api/v2/portfolio/orders?x=/portfolio/positions',
      '/trade-api/v2/portfolio/settlements',
      '/trade-api/v2/portfolio/fills',
      '/trade-api/v2/markets/KXFOO',
      '/trade-api/v2/markets',
      '/trade-api/v2/exchange/statusX',
      '/trade-api/v2/exchange/schedule',
      '/trade-api/v2/portfolio/subaccounts',
      '/trade-api/v2/portfolio/subaccounts/balances',
      '/trade-api/v2/portfolio/subaccounts/nettingX',
      '/trade-api/v2/series/KXFOO',
      '/trade-api/v2/exchange/user_data_timestampX',
      '/portfolio/positions',
      '/trade-api/v3/portfolio/positions',
      '/x/trade-api/v2/portfolio/positions',
      'https://external-api.kalshi.com/trade-api/v2/portfolio/positions',
      '',
    ]) {
      expect(isOrderPathRead(p), p).toBe(false);
    }
  });

  it('is case sensitive and not fooled by a fragment', () => {
    expect(isOrderPathRead('/trade-api/v2/Portfolio/positions')).toBe(false);
    expect(isOrderPathRead('/trade-api/v2/portfolio/positions#x')).toBe(true);
    expect(isOrderPathRead('/trade-api/v2/portfolio/orders#/portfolio/positions')).toBe(false);
  });

  it('works through recordingFetch as the REST client uses it', async () => {
    const { lines, fetchFn } = setup(async () => new Response('{}'), isOrderPathRead);
    await fetchFn(`${BASE}/portfolio/positions?limit=1000`, { method: 'GET', headers: SIGNED });
    await fetchFn(`${BASE}/markets?limit=1`, { method: 'GET', headers: SIGNED });
    await fetchFn(`${BASE}/exchange/user_data_timestamp`, { method: 'GET', headers: SIGNED });
    expect(lines.map((l) => l.path)).toEqual(['/trade-api/v2/portfolio/positions?limit=1000', '/trade-api/v2/exchange/user_data_timestamp']);
  });
});

// KaDesk's decision 65 point 2: the gateway's reads of the shared routes are recorded by their caller's mark; the others of those routes are not.
describe('isRecordedRead and the caller\'s mark', () => {
  const marked = { method: 'GET', headers: SIGNED, recordMark: true };
  const unmarked = { method: 'GET', headers: SIGNED };

  it('records a marked read of the market, series and event routes, with and without a query', () => {
    for (const p of [
      '/trade-api/v2/markets/KXFOO-1',
      '/trade-api/v2/markets/KXFOO-1?x=1',
      '/trade-api/v2/series/KXFOO',
      '/trade-api/v2/series/fee_changes?series_ticker=KXFOO&show_historical=true',
      '/trade-api/v2/events/KXFOO-1?with_nested_markets=true',
      '/trade-api/v2/events/fee_changes?event_ticker=KXFOO-1&limit=1000',
    ]) {
      expect(isRecordedRead(p, true), p).toBe(true);
      expect(isRecordedRead(p, false), p).toBe(false);
    }
  });

  it('records no candle, order book or list read for a mark: exactly one segment after the root, never the bare root or a deeper path', () => {
    for (const p of [
      '/trade-api/v2/series/S/markets/M/candlesticks',
      '/trade-api/v2/series/S/markets/M/candlesticks?period_interval=1',
      '/trade-api/v2/series/S/events/E/candlesticks',
      '/trade-api/v2/markets/M/candlesticks',
      '/trade-api/v2/markets/M/orderbook',
      '/trade-api/v2/markets/M/orderbook?depth=5',
      '/trade-api/v2/events/E/metadata',
      '/trade-api/v2/markets',
      '/trade-api/v2/markets?limit=1',
      '/trade-api/v2/markets/',
      '/trade-api/v2/markets/?limit=1',
      '/trade-api/v2/series',
      '/trade-api/v2/series?category=x',
      '/trade-api/v2/events',
      '/trade-api/v2/events?status=open&limit=200',
      '/trade-api/v2/events/',
    ]) {
      expect(isRecordedRead(p, true), p).toBe(false);
      expect(isRecordedRead(p, false), p).toBe(false);
    }
  });

  it('records nothing else for a mark: other routes, near misses, other bases', () => {
    for (const p of [
      '/trade-api/v2/marketsX/KXFOO',
      // a route whose name only starts with a shared route's, with no slash after the shared part: one segment past `markets`
      '/trade-api/v2/marketsXKXFOO',
      '/trade-api/v2/eventsXKXFOO-E',
      '/trade-api/v2/seriesX',
      '/trade-api/v2/historical/markets/KXFOO',
      '/trade-api/v2/portfolio/orders',
      '/trade-api/v2/portfolio/settlements',
      '/trade-api/v2/exchange/schedule',
      '/trade-api/v2/portfolio/orders?x=/markets/KXFOO',
      '/markets/KXFOO',
      '/x/trade-api/v2/markets/KXFOO',
      '',
    ]) {
      expect(isRecordedRead(p, true), p).toBe(false);
    }
  });

  it('keeps the five order-path routes recorded, marked or not', () => {
    for (const p of ['/trade-api/v2/portfolio/positions', '/trade-api/v2/portfolio/balance', '/trade-api/v2/exchange/user_data_timestamp', '/trade-api/v2/exchange/status', '/trade-api/v2/portfolio/subaccounts/netting']) {
      expect(isRecordedRead(p, true), p).toBe(true);
      expect(isRecordedRead(p, false), p).toBe(true);
    }
  });

  it('records a marked read of a shared route as an ordinary line (method, path, status, m, ms), and an unmarked one not', async () => {
    const { lines, fetchFn } = setup(async () => new Response('{"market":{}}', { status: 200 }), isRecordedRead, ticks(1_000, 1_042));
    await fetchFn(`${BASE}/markets/KXFOO-1`, marked);
    expect(lines).toEqual([{ atMs: 1_000, method: 'GET', path: '/trade-api/v2/markets/KXFOO-1', status: 200, m: '{"market":{}}', ms: 42 }]);
    await fetchFn(`${BASE}/markets/KXFOO-2`, unmarked);
    await fetchFn(`${BASE}/series/KXFOO`, unmarked);
    expect(lines).toHaveLength(1);
  });

  it('records a marked series read, and the existing order-path routes are recorded as before', async () => {
    const { lines, fetchFn } = setup(async () => new Response('{}'), isRecordedRead);
    await fetchFn(`${BASE}/series/KXFOO`, marked);
    await fetchFn(`${BASE}/series/KXFOO`, unmarked);
    await fetchFn(`${BASE}/portfolio/positions?limit=1`, unmarked);
    await fetchFn(`${BASE}/exchange/status`, marked);
    await fetchFn(`${BASE}/portfolio/orders`, marked); // not a shared route: a mark does not record it
    expect(lines.map((l) => l.path)).toEqual(['/trade-api/v2/series/KXFOO', '/trade-api/v2/portfolio/positions?limit=1', '/trade-api/v2/exchange/status']);
  });

  it('asks include with the mark: true only for `recordMark: true`', async () => {
    const asked: [string, boolean][] = [];
    const { fetchFn } = setup(async () => new Response('{}'), (p, m) => (asked.push([p, m]), false));
    await fetchFn(`${BASE}/markets/A`, marked);
    await fetchFn(`${BASE}/markets/A`, unmarked);
    await fetchFn(`${BASE}/markets/A`, { ...unmarked, recordMark: 'yes' });
    await fetchFn(`${BASE}/markets/A`);
    expect(asked.map(([, m]) => m)).toEqual([true, false, false, false]);
  });

  it('sends a call that is not recorded without the mark too', async () => {
    const { inner, lines, fetchFn } = setup(async () => new Response('{}'), () => false);
    const signal = new AbortController().signal;
    await fetchFn(`${BASE}/markets/A`, { ...marked, signal });
    expect(lines).toEqual([]);
    const sent = inner.mock.calls[0]![1] as Record<string, unknown>;
    expect('recordMark' in sent).toBe(false);
    expect(sent).toEqual({ method: 'GET', headers: SIGNED, signal });
  });

  it('takes the mark off the request before the fetch, and passes everything else as it was', async () => {
    const { inner, fetchFn } = setup(async () => new Response('{}'), isRecordedRead);
    const signal = new AbortController().signal;
    await fetchFn(`${BASE}/markets/A`, { ...marked, signal, redirect: 'error' });
    const sent = inner.mock.calls[0]![1] as Record<string, unknown>;
    expect('recordMark' in sent).toBe(false);
    expect(sent).toEqual({ method: 'GET', headers: SIGNED, signal, redirect: 'error' });
    expect(sent.headers).toBe(SIGNED);
    // an unmarked request is passed on as the very object given
    await fetchFn(`${BASE}/markets/A`, unmarked);
    expect(inner.mock.calls[1]![1]).toBe(unmarked);
  });

  it('never reads init.headers for a marked call', async () => {
    const reads: string[] = [];
    const init = {
      method: 'GET',
      recordMark: true,
      get headers(): Record<string, string> {
        reads.push('headers');
        return SIGNED;
      },
    };
    const { inner, lines, fetchFn } = setup(async () => new Response('{}'), isRecordedRead);
    await fetchFn(`${BASE}/markets/A`, init);
    expect(reads).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(inner).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(lines)).not.toContain(SECRET_SIG);
  });

  it('records a throw of a marked read (status 0, a fixed word) and throws it again unchanged', async () => {
    const boom = new Error('network down: secret detail');
    const { lines, fetchFn } = setup(async () => {
      throw boom;
    }, isRecordedRead);
    await expect(fetchFn(`${BASE}/markets/A`, marked)).rejects.toBe(boom);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ method: 'GET', path: '/trade-api/v2/markets/A', status: 0, err: 'network' });
    expect(JSON.stringify(lines)).not.toContain('secret detail');
    await expect(fetchFn(`${BASE}/markets/A`, unmarked)).rejects.toBe(boom);
    expect(lines).toHaveLength(1);
  });

  it('hands the caller the same answer for a marked read', async () => {
    const { fetchFn } = setup(async () => new Response('{"a":1}', { status: 200 }), isRecordedRead);
    const res = await fetchFn(`${BASE}/markets/A`, marked);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ a: 1 });
  });
});
