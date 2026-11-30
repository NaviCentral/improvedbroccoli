/** Tests of the replay harness's support files: the sequence loader, the fake socket, the in-thread ledger and the test keys. Synthetic data only. */
import { createPrivateKey } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { PrivateFill } from '../../live/private-messages';
import { useTempDir } from '../temp-dir';
import { until } from '../wait';
import { FakeControl, FakePort } from './fake-control';
import { FakeWs, fakeWsFactory } from './fake-ws';
import { makeLedgerService } from './ledger-in-thread';
import { testKeys } from './keys';
import { loadSequence, type Line, type Stream } from './sequence-format';

const tmp = useTempDir('improvedbroccoli-replay-support-');

function sequence(rows: string[]): string {
  const file = tmp.file('seq.jsonl');
  writeFileSync(file, rows.join('\n'));
  return file;
}

const GOOD = [
  '{"t":0,"k":"start","note":"x"}',
  '{"t":0,"k":"note","text":"a first note"}',
  '',
  '{"t":1,"k":"open","s":"public","c":1}',
  '{"t":2,"k":"in","s":"public","c":1,"m":"{\\"type\\":\\"subscribed\\",\\"msg\\":{\\"sid\\":{{sid:ticker}}}}"}',
  '{"t":3,"k":"out","s":"private","c":1,"m":"{}","optional":true}',
  '   ',
  '{"t":4,"k":"ping","s":"private","c":1}',
  '{"t":5,"k":"close","s":"public","c":1,"code":1006}',
  '{"t":6,"k":"gap","sid":1}',
  '{"t":7,"k":"rest","method":"POST","path":"/trade-api/v2/portfolio/orders","req":"{}","status":201,"ms":40,"m":"{}","exact":false,"repeat":true}',
  '{"t":8,"k":"rest","method":"GET","path":"/x","status":0,"ms":0,"err":"network"}',
  '{"t":9,"k":"act","do":"place","as":"a","intent":{"ticker":"KXTEST-26JAN01-A"},"orderKey":"KEY-A"}',
  '{"t":10,"k":"expect","what":"fill","tradeId":"T1","source":"rest","count":2,"match":{"state":"done"}}',
  '{"k":"note","text":"no time"}',
  '{"t":11,"k":"stop"}',
];

describe('loadSequence', () => {
  it('reads a good file, skipping blank lines and keeping each line as written', () => {
    const lines = loadSequence(sequence(GOOD));
    expect(lines).toHaveLength(14);
    expect(lines.map((l) => l.k)).toEqual(['start', 'note', 'open', 'in', 'out', 'ping', 'close', 'gap', 'rest', 'rest', 'act', 'expect', 'note', 'stop']);
    expect(lines[0]).toEqual({ t: 0, k: 'start', note: 'x' });
    expect(lines[4]).toEqual({ t: 3, k: 'out', s: 'private', c: 1, m: '{}', optional: true });
    expect(lines[10]).toEqual({ t: 9, k: 'act', do: 'place', as: 'a', intent: { ticker: 'KXTEST-26JAN01-A' }, orderKey: 'KEY-A' });
    expect(lines[12]).toEqual({ k: 'note', text: 'no time' });
  });

  it('reads a file with Windows line endings and a missing last newline', () => {
    const file = tmp.file('crlf.jsonl');
    writeFileSync(file, '{"t":0,"k":"start"}\r\n\r\n{"t":1,"k":"stop"}');
    expect(loadSequence(file)).toEqual([
      { t: 0, k: 'start' },
      { t: 1, k: 'stop' },
    ]);
  });

  it('an empty file is an empty sequence', () => {
    expect(loadSequence(sequence(['', '  ']))).toEqual([]);
  });

  const bad: Array<[string, string, RegExp]> = [
    ['text that is not JSON', 'not json', /line 3: not valid JSON/],
    ['JSON that is not an object', '[1,2]', /line 3: not an object/],
    ['a line with no kind', '{"t":1}', /line 3: no kind/],
    ['an unknown kind', '{"t":1,"k":"teleport"}', /line 3: unknown kind "teleport"/],
    ['a kind that names an inherited property', '{"t":1,"k":"constructor"}', /line 3: unknown kind "constructor"/],
    ['a missing t', '{"k":"open","s":"public","c":1}', /line 3: "t" is missing/],
    ['a t that is a string', '{"t":"1","k":"open","s":"public","c":1}', /line 3: "t" must be a number/],
    ['an unknown stream', '{"t":1,"k":"open","s":"both","c":1}', /line 3: "s" must be one of public, private/],
    ['a connection that is not whole', '{"t":1,"k":"open","s":"public","c":1.5}', /line 3: "c" must be a whole number/],
    ['a missing frame', '{"t":1,"k":"in","s":"public","c":1}', /line 3: "m" is missing/],
    ['an optional flag that is not a boolean', '{"t":1,"k":"out","s":"public","c":1,"m":"{}","optional":"yes"}', /line 3: "optional" must be true or false/],
    ['a close code that is a string', '{"t":1,"k":"close","s":"public","c":1,"code":"1000"}', /line 3: "code" must be a whole number/],
    ['a method that is not one of the four', '{"t":1,"k":"rest","method":"PATCH","path":"/x","status":200,"ms":1}', /line 3: "method" must be one of GET, POST, PUT, DELETE/],
    ['a status that is a string', '{"t":1,"k":"rest","method":"GET","path":"/x","status":"200","ms":1}', /line 3: "status" must be a whole number/],
    ['an err that is not known', '{"t":1,"k":"rest","method":"GET","path":"/x","status":0,"ms":1,"err":"slow"}', /line 3: "err" must be one of network, aborted/],
    ['an act that does nothing known', '{"t":1,"k":"act","do":"explode"}', /line 3: "do" must be one of/],
    ['an intent that is an array', '{"t":1,"k":"act","do":"place","intent":[]}', /line 3: "intent" must be an object/],
    ['an intent that is null', '{"t":1,"k":"act","do":"place","intent":null}', /line 3: "intent" must be an object/],
    ['an expect with an unknown what', '{"t":1,"k":"expect","what":"mood"}', /line 3: "what" must be one of/],
    ['an expect source that is unknown', '{"t":1,"k":"expect","what":"fill","source":"carrier-pigeon"}', /line 3: "source" must be one of feed, rest/],
    ['an expect count that is not a number', '{"t":1,"k":"expect","what":"requested","count":"two"}', /line 3: "count" must be a whole number/],
    ['a note with no text', '{"k":"note"}', /line 3: "text" is missing/],
    ['a note with a t that is not a number', '{"t":"x","k":"note","text":"a"}', /line 3: "t" must be a number/],
    ['an act with a misspelt field', '{"t":1,"k":"act","do":"place","oderKey":"K"}', /line 3: unknown field "oderKey" on "act" lines/],
    ['an expect with a misspelt field', '{"t":1,"k":"expect","what":"said","txt":"a"}', /line 3: unknown field "txt" on "expect" lines/],
    ['a rest with a misspelt flag', '{"t":1,"k":"rest","method":"GET","path":"/x","status":200,"ms":1,"optinal":true}', /line 3: unknown field "optinal" on "rest" lines/],
    ['an in with an extra field', '{"t":1,"k":"in","s":"public","c":1,"m":"x","sid":3}', /line 3: unknown field "sid" on "in" lines/],
    ['an out with an extra field', '{"t":1,"k":"out","s":"public","c":1,"m":"x","optionall":true}', /line 3: unknown field "optionall" on "out" lines/],
    ['a ping with an extra field', '{"t":1,"k":"ping","s":"public","c":1,"id":1}', /line 3: unknown field "id" on "ping" lines/],
    ['a close with an extra field', '{"t":1,"k":"close","s":"public","c":1,"reason":"x"}', /line 3: unknown field "reason" on "close" lines/],
    ['a note with an extra field', '{"t":1,"k":"note","text":"a","by":"me"}', /line 3: unknown field "by" on "note" lines/],
  ];
  it.each(bad)('throws naming the line for %s', (_what, row, pattern) => {
    expect(() => loadSequence(sequence(['{"t":0,"k":"start"}', '', row, '{"t":9,"k":"stop"}']))).toThrow(pattern);
  });

  it('still lets start, stop, gap and open lines carry fields of their own (a recording has them), and knows the not-named expectation', () => {
    const lines = loadSequence(
      sequence([
        '{"t":0,"k":"start","env":"production","version":3}',
        '{"t":1,"k":"gap","sid":1,"from":4,"to":9}',
        '{"t":2,"k":"open","s":"public","c":1,"url":"x"}',
        '{"t":3,"k":"expect","what":"not-named","method":"POST","text":"d1d1d1d1"}',
        '{"t":4,"k":"stop","why":"end"}',
      ]),
    );
    expect(lines.map((l) => l.k)).toEqual(['start', 'gap', 'open', 'expect', 'stop']);
  });

  it('names the file and counts blank lines in the line number', () => {
    expect(() => loadSequence(sequence(['', '', '', '{"t":1,"k":"nope"}']))).toThrow('seq.jsonl line 4: unknown kind "nope"');
  });

  it('the type of a good line is accepted as a Line', () => {
    const line: Line = loadSequence(sequence(['{"t":1,"k":"in","s":"public","c":2,"m":"x"}']))[0]!;
    expect(line.k).toBe('in');
  });
});

describe('FakeWs', () => {
  const make = (): FakeWs => new FakeWs('wss://example.test/ws');

  it('has the constants of ws, static and on the instance, and starts connecting', () => {
    const ws = make();
    expect([FakeWs.CONNECTING, FakeWs.OPEN, FakeWs.CLOSING, FakeWs.CLOSED]).toEqual([0, 1, 2, 3]);
    expect([ws.CONNECTING, ws.OPEN, ws.CLOSING, ws.CLOSED]).toEqual([0, 1, 2, 3]);
    expect(ws.readyState).toBe(0);
  });

  it('opens: readyState is OPEN and the open listener runs once', () => {
    const ws = make();
    let opened = 0;
    ws.on('open', () => (opened += 1));
    ws.open();
    ws.open();
    expect(ws.readyState).toBe(FakeWs.OPEN);
    expect(opened).toBe(1);
  });

  it('opens after the listeners are attached with openSoon', async () => {
    const ws = make();
    let opened = 0;
    ws.openSoon();
    ws.on('open', () => (opened += 1));
    expect(opened).toBe(0);
    await Promise.resolve();
    expect(opened).toBe(1);
  });

  it('delivers a text frame as a Buffer that is not binary, only while open', () => {
    const ws = make();
    const got: Array<[string, boolean]> = [];
    ws.on('message', (data: Buffer, isBinary: boolean) => got.push([data.toString('utf8'), isBinary]));
    ws.receive('too early');
    ws.open();
    ws.receive('{"a":1}');
    expect(got).toEqual([['{"a":1}', false]]);
  });

  it('delivers a ping', () => {
    const ws = make();
    let pings = 0;
    ws.on('ping', () => (pings += 1));
    ws.ping();
    ws.open();
    ws.ping();
    expect(pings).toBe(1);
  });

  it('keeps what the feed sends, in order, tells onSend, and throws while connecting', () => {
    const ws = make();
    const told: string[] = [];
    ws.onSend = (t) => told.push(t);
    expect(() => ws.send('{"id":1}')).toThrow(/not open/);
    ws.open();
    ws.send('{"id":1,"cmd":"subscribe"}');
    ws.send('{"id":2,"cmd":"unsubscribe"}');
    expect(ws.sent).toEqual(['{"id":1,"cmd":"subscribe"}', '{"id":2,"cmd":"unsubscribe"}']);
    expect(told).toEqual(ws.sent);
    expect(ws.sentJson().map((j) => j.id)).toEqual([1, 2]);
  });

  it('does nothing when sent to after it closed', () => {
    const ws = make();
    ws.open();
    ws.serverClose(1001);
    ws.send('late');
    expect(ws.sent).toEqual([]);
  });

  it('terminate: the close event follows a moment later with code 1006, once, and nothing more is sent or delivered', async () => {
    const ws = make();
    const closes: number[] = [];
    const messages: string[] = [];
    ws.on('close', (code: number) => closes.push(code));
    ws.on('message', (d: Buffer) => messages.push(d.toString()));
    ws.open();
    ws.terminate();
    ws.terminate();
    expect(ws.readyState).toBe(FakeWs.CLOSING);
    expect(closes).toEqual([]);
    await Promise.resolve();
    expect(closes).toEqual([1006]);
    expect(ws.readyState).toBe(FakeWs.CLOSED);
    expect(ws.terminations).toBe(2);
    ws.receive('x');
    ws.send('y');
    expect(messages).toEqual([]);
    expect(ws.sent).toEqual([]);
  });

  it('close(code): the close event follows with the code asked for, or 1005', async () => {
    const a = make();
    const b = make();
    const closes: Array<[string, number]> = [];
    a.on('close', (code: number) => closes.push(['a', code]));
    b.on('close', (code: number) => closes.push(['b', code]));
    a.open();
    b.open();
    a.close(1000);
    b.close();
    await Promise.resolve();
    expect(closes).toEqual([
      ['a', 1000],
      ['b', 1005],
    ]);
  });

  it('Kalshi closing it: the close event at once with the code, and a terminate after it adds no second event', async () => {
    const ws = make();
    const closes: number[] = [];
    ws.on('close', (code: number) => closes.push(code));
    ws.open();
    ws.serverClose(1011);
    ws.terminate();
    await Promise.resolve();
    expect(closes).toEqual([1011]);
  });

  it('a refused handshake: unexpected-response with the status, and the socket is closed', () => {
    const ws = make();
    const seen: Array<number | undefined> = [];
    ws.on('unexpected-response', (_req: unknown, res: { statusCode?: number }) => seen.push(res.statusCode));
    ws.refuse(401);
    expect(seen).toEqual([401]);
    expect(ws.readyState).toBe(FakeWs.CLOSED);
  });

  it('the factory makes a socket for each call, with the address and options, and tells onOpen its stream', () => {
    const made: Array<[FakeWs, Stream]> = [];
    const factory = fakeWsFactory(
      (ws, stream) => made.push([ws, stream]),
      (address) => (address.endsWith('/private') ? 'private' : 'public'),
    );
    const options = { headers: { h: 'v' }, handshakeTimeout: 1, perMessageDeflate: false, maxPayload: 2 };
    const one = factory('wss://example.test/public', options) as unknown as FakeWs;
    const two = factory('wss://example.test/private', options) as unknown as FakeWs;
    expect(one).toBeInstanceOf(FakeWs);
    expect(made.map(([ws, s]) => [ws === one || ws === two, s])).toEqual([
      [true, 'public'],
      [true, 'private'],
    ]);
    expect(one.address).toBe('wss://example.test/public');
    expect(one.options).toBe(options);
    expect(one).not.toBe(two);
  });
});

describe('FakeControl and FakePort', () => {
  it('FakeControl keeps what the core posts, counts by type and delivers to the core\'s handler', () => {
    const c = new FakeControl();
    const got: unknown[] = [];
    c.on('message', (e) => got.push(e.data));
    c.postMessage({ type: 'ready', pid: 1 });
    c.postMessage({ type: 'pong', id: 3 });
    c.postMessage({ type: 'pong', id: 4 });
    expect(c.count('pong')).toBe(2);
    expect(c.posted).toHaveLength(3);
    c.deliver({ type: 'ping', id: 9 });
    expect(got).toEqual([{ type: 'ping', id: 9 }]);
  });

  it('FakePort keeps what the core posts, passes the page\'s messages in, and finds a reply by id', async () => {
    const p = new FakePort();
    const got: unknown[] = [];
    let closed = 0;
    p.on('message', (e) => got.push(e.data));
    p.on('close', () => (closed += 1));
    p.start();
    p.send({ id: 1 });
    p.closed();
    p.close();
    expect(p.started).toBe(true);
    expect(got).toEqual([{ id: 1 }]);
    expect(closed).toBe(1);
    expect(p.closeCalls).toBe(1);
    const reply = { id: 7, type: 'result' } as never;
    p.postMessage(reply);
    await expect(p.reply(7)).resolves.toBe(reply);
  });
});

describe('makeLedgerService', () => {
  function fill(over: Partial<PrivateFill> = {}): PrivateFill {
    return { tradeId: 'trade-1', orderId: 'order-1', ticker: 'KXTEST-26JAN01-A', isTaker: true, outcomeSide: 'yes', yesPrice: 4_200, count: 150, fee: 12_345, tsMs: 1_800_000_000_250, ...over };
  }

  it('records a fill through the real store on a temporary file and reads it back, then stops', async () => {
    const logs: string[] = [];
    const service = makeLedgerService({ file: tmp.file('production', 'ledger.db'), environment: 'production', log: (l) => logs.push(l) });
    service.begin();
    await until(() => service.isReady(), 'the ledger to be ready');
    expect(logs).toContain('ledger: ready');
    service.record({ source: 'feed', receivedAtMs: 1_800_000_000_900, fill: fill(), raw: '{"type":"fill"}' });
    await until(() => service.stats().added === 1, 'the fill to be written');
    expect(await service.getFill('trade-1')).toEqual({ environment: 'production', source: 'feed', receivedAtMs: 1_800_000_000_900, fill: fill(), raw: '{"type":"fill"}' });
    expect(await service.getFill('nobody')).toBeUndefined();
    await service.stop();
    expect(service.isReady()).toBe(false);
  });

  it('keeps the file for a second service on it (the fill is still there, and a repeat is not added twice)', async () => {
    const file = tmp.file('production', 'ledger.db');
    const first = makeLedgerService({ file, environment: 'production', log: () => undefined });
    first.begin();
    await until(() => first.isReady(), 'the first ledger');
    first.record({ source: 'feed', receivedAtMs: 1, fill: fill(), raw: 'a' });
    await until(() => first.stats().added === 1, 'the first fill');
    await first.stop();
    const second = makeLedgerService({ file, environment: 'production', log: () => undefined });
    second.begin();
    await until(() => second.isReady(), 'the second ledger');
    second.record({ source: 'feed', receivedAtMs: 1, fill: fill(), raw: 'a' });
    await until(() => second.stats().repeats === 1, 'the repeat');
    expect(second.stats().added).toBe(0);
    await second.stop();
  });
});

describe('makeLedgerService.untilIdle', () => {
  it('gives up after its limit of REAL time even with fake timers on, naming what is left (a call never answered)', async () => {
    const service = makeLedgerService({ file: tmp.file('production', 'idle.db'), environment: 'production', log: () => undefined, idleLimitMs: 100 });
    // A fill queued on a ledger that was never begun is never written: the service stays busy for ever.
    service.record({ source: 'feed', receivedAtMs: 1, fill: { tradeId: 't', orderId: 'o', ticker: 'KXTEST-26JAN01-A', isTaker: true, outcomeSide: 'yes', yesPrice: 4_200, count: 100, fee: 1, tsMs: 1 }, raw: 'a' });
    expect(service.pending()).toBe(1);
    const began = Date.now();
    vi.useFakeTimers(); // Vitest's fake timers fake process.hrtime, performance and setImmediate too: the limit must not read them
    let error: unknown;
    try {
      await service.untilIdle();
    } catch (e) {
      error = e;
    } finally {
      vi.useRealTimers();
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/not idle after 100 ms of real time: 0 call\(s\) on the channel, 1 fill\(s\) queued/);
    expect(Date.now() - began).toBeLessThan(5_000);
    await service.stop(50);
  });

  it('returns once nothing is on the channel and nothing is queued', async () => {
    const service = makeLedgerService({ file: tmp.file('production', 'idle2.db'), environment: 'production', log: () => undefined, idleLimitMs: 5_000 });
    service.begin();
    await until(() => service.isReady(), 'the ledger to be ready');
    await service.untilIdle();
    expect(service.requestsInFlight()).toBe(0);
    await service.stop();
  });
});

describe('testKeys', () => {
  it('gives a read key and a trading key in the shape of the keys message: an ID and an Ed25519 PEM', () => {
    const keys = testKeys();
    expect(Object.keys(keys).sort()).toEqual(['read', 'trading']);
    for (const key of [keys.read, keys.trading]) {
      expect(Object.keys(key).sort()).toEqual(['keyId', 'pem']);
      expect(key.keyId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(key.pem).toMatch(/^-----BEGIN PRIVATE KEY-----\n/);
      expect(createPrivateKey(key.pem).asymmetricKeyType).toBe('ed25519');
    }
    expect(keys.read.keyId).not.toBe(keys.trading.keyId);
  });

  it('makes new keys at every call', () => {
    expect(testKeys().read.pem).not.toBe(testKeys().read.pem);
  });
});
