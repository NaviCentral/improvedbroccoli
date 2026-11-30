/**
 * What the ledger's worker thread does at start and while serving, run without a thread: a fake port and a fake store.
 * Every text sent back is a fixed phrase: nothing of the store's own text goes over.
 */
import { describe, expect, it } from 'vitest';
import type { LedgerApi, LedgerMethod, LedgerReply } from './types';
import { startLedgerWorker, type LedgerPortLike } from './worker-start';

type Listener = (m: unknown) => void;

/** A port that takes a listener only for the `message` event, as a real one does. `close` can be made to throw or be left out. */
function fakePort(how: { close?: 'throws' | 'missing' } = {}): { port: LedgerPortLike; posts: LedgerReply[]; send: Listener; closed: () => number } {
  const posts: LedgerReply[] = [];
  let listener: Listener | undefined;
  let closes = 0;
  const port: LedgerPortLike = {
    postMessage: (m) => void posts.push(m),
    on: (event: string, l: Listener) => void (event === 'message' && (listener = l)),
    close: () => {
      closes++;
      if (how.close === 'throws') throw new Error('already closed');
    },
  };
  if (how.close === 'missing') delete port.close;
  return { posts, send: (m) => listener?.(m), closed: () => closes, port };
}

type FakeStore = Pick<LedgerApi, LedgerMethod> & { close(): void; calls: string[]; closes: number };

function fakeStore(overrides: Record<string, (...args: unknown[]) => unknown> = {}): FakeStore {
  const store = {
    calls: [] as string[],
    closes: 0,
    addFill: () => (store.calls.push('addFill'), 'added' as const),
    fillCount: () => (store.calls.push('fillCount'), 7),
    conflictCount: () => (store.calls.push('conflictCount'), 0),
    getFill: (id: string) => (store.calls.push(`getFill:${id}`), undefined),
    fillSubaccounts: () => (store.calls.push('fillSubaccounts'), [0]),
    fillsSince: () => (store.calls.push('fillsSince'), []),
    marketFills: () => (store.calls.push('marketFills'), []),
    exportSource: () => (store.calls.push('exportSource'), { fills: [], records: [] }),
    backfillTickers: () => (store.calls.push('backfillTickers'), { held: [] as string[], settled: [] as string[] }),
    earliestHeldMs: () => (store.calls.push('earliestHeldMs'), undefined),
    fillMarkMs: () => (store.calls.push('fillMarkMs'), undefined),
    setFillMarkMs: () => void store.calls.push('setFillMarkMs'),
    addRecord: () => (store.calls.push('addRecord'), 'added' as const),
    recordCount: () => (store.calls.push('recordCount'), 0),
    getRecordVersions: () => (store.calls.push('getRecordVersions'), []),
    latestRecordTimeMs: () => (store.calls.push('latestRecordTimeMs'), undefined),
    backUpDaily: () => (store.calls.push('backUpDaily'), 'not-due' as const),
    commitOrder: () => (store.calls.push('commitOrder'), 'committed' as const),
    addOrderStep: () => (store.calls.push('addOrderStep'), 'added' as const),
    dayCost: () => (store.calls.push('dayCost'), 0),
    latestLocalDate: () => (store.calls.push('latestLocalDate'), undefined),
    openOrders: () => (store.calls.push('openOrders'), []),
    endedOrdersSince: () => (store.calls.push('endedOrdersSince'), []),
    getOrder: () => (store.calls.push('getOrder'), undefined),
    orderSteps: () => (store.calls.push('orderSteps'), []),
    orderKeyFor: () => (store.calls.push('orderKeyFor'), undefined),
    addAudit: () => (store.calls.push('addAudit'), 'added' as const),
    auditRows: () => (store.calls.push('auditRows'), []),
    auditCount: () => (store.calls.push('auditCount'), 0),
    schemaVersion: () => 3,
    quickCheck: () => true,
    close: () => void store.closes++,
    ...overrides,
  };
  return store as FakeStore;
}

const DATA = { file: 'ledger.db', environment: 'production' };

describe('startLedgerWorker', () => {
  it('opens the file it was given and says ready with the schema version', () => {
    const { port, posts } = fakePort();
    const opened: unknown[] = [];
    startLedgerWorker(port, DATA, (file, environment) => (opened.push([file, environment]), fakeStore()));
    expect(opened).toEqual([['ledger.db', 'production']]);
    expect(posts).toEqual([{ type: 'ready', schemaVersion: 3 }]);
  });

  it('serves calls only through a listener on the message event', () => {
    const { port, posts, send } = fakePort();
    startLedgerWorker(port, DATA, () => fakeStore());
    send({ type: 'call', id: 1, method: 'fillCount', args: [] });
    expect(posts.slice(1)).toEqual([{ type: 'result', id: 1, ok: true, value: 7 }]);
  });

  it.each([
    ['the ledger file belongs to the other environment, they say'],
    ['error: the ledger file is newer than this improvedbroccoli (C:\\Users\\someone\\ledger.db)'],
  ])('does not keep an open error that only contains a known message: "%s"', (text) => {
    const { port, posts } = fakePort();
    startLedgerWorker(port, DATA, () => {
      throw new Error(text);
    });
    expect(posts).toEqual([{ type: 'failed', reason: 'the ledger file could not be opened' }]);
  });

  it.each(['the ledger file belongs to the other environment', 'the ledger file is newer than this improvedbroccoli'])(
    'does not read a thrown string "%s" as an error message',
    (text) => {
      const { port, posts } = fakePort();
      startLedgerWorker(port, DATA, () => {
        throw text;
      });
      expect(posts).toEqual([{ type: 'failed', reason: 'the ledger file could not be opened' }]);
    },
  );

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['a string', 'ledger.db'],
    ['no file', { environment: 'production' }],
    ['an empty file', { file: '', environment: 'production' }],
    ['a file that is not text', { file: 4, environment: 'production' }],
    ['no environment', { file: 'a.db' }],
    ['an unknown environment', { file: 'a.db', environment: 'sandbox' }],
    ['a demo environment', { file: 'a.db', environment: 'demo' }],
  ])('fails, without opening anything, when given %s', (_name, data) => {
    const { port, posts, closed } = fakePort();
    let opens = 0;
    startLedgerWorker(port, data, () => (opens++, fakeStore()));
    expect(opens).toBe(0);
    expect(posts).toEqual([{ type: 'failed', reason: 'the ledger was given no file or environment' }]);
    expect(closed()).toBe(1);
  });

  it.each(['the ledger file belongs to the other environment', 'the ledger file is newer than this improvedbroccoli'])(
    'passes the known message "%s" through as it is',
    (message) => {
      const { port, posts, closed } = fakePort();
      startLedgerWorker(port, DATA, () => {
        throw new Error(message);
      });
      expect(posts).toEqual([{ type: 'failed', reason: message }]);
      expect(closed()).toBe(1);
    },
  );

  it('reports any other open error as a fixed phrase, never its own text', () => {
    for (const err of [new Error('SQLITE_CANTOPEN: unable to open C:\\Users\\someone\\ledger.db'), 'a thrown string', undefined]) {
      const { port, posts, closed } = fakePort();
      startLedgerWorker(port, DATA, () => {
        throw err;
      });
      expect(posts).toEqual([{ type: 'failed', reason: 'the ledger file could not be opened' }]);
      expect(JSON.stringify(posts)).not.toMatch(/someone|SQLITE/);
      expect(closed()).toBe(1);
    }
  });

  it('answers calls one at a time, in the order they arrive', () => {
    const { port, posts, send } = fakePort();
    const store = fakeStore();
    startLedgerWorker(port, DATA, () => store);
    send({ type: 'call', id: 5, method: 'fillCount', args: [] });
    send({ type: 'call', id: 2, method: 'getFill', args: ['t1'] });
    send({ type: 'call', id: 9, method: 'addFill', args: [{}] });
    expect(store.calls).toEqual(['fillCount', 'getFill:t1', 'addFill']);
    expect(posts.slice(1)).toEqual([
      { type: 'result', id: 5, ok: true, value: 7 },
      { type: 'result', id: 2, ok: true, value: undefined },
      { type: 'result', id: 9, ok: true, value: 'added' },
    ]);
  });

  it('refuses a method it does not have, and arguments that are not a list', () => {
    const { port, posts, send } = fakePort();
    const store = fakeStore({ close: () => undefined });
    startLedgerWorker(port, DATA, () => store);
    send({ type: 'call', id: 1, method: 'close', args: [] });
    send({ type: 'call', id: 2, method: 'constructor', args: [] });
    send({ type: 'call', id: 3, method: 42, args: [] });
    send({ type: 'call', id: 4, method: 'fillCount', args: 'no' });
    const refused = { ok: false, error: 'the ledger was asked something it does not do', type: 'result' };
    expect(posts.slice(1)).toEqual([1, 2, 3, 4].map((id) => ({ ...refused, id })));
    expect(store.calls).toEqual([]);
  });

  it('maps a store throw to a fixed phrase: the bad-fill message as it is, any other failure as a passing one', () => {
    const { port, posts, send } = fakePort();
    const store = fakeStore({
      fillCount: () => {
        throw new Error('SQLITE_IOERR: disk I/O error on C:\\data\\ledger.db');
      },
      getFill: () => {
        throw new Error('a fill could not be read');
      },
      conflictCount: () => {
        throw 'a thrown string';
      },
    });
    startLedgerWorker(port, DATA, () => store);
    send({ type: 'call', id: 1, method: 'fillCount', args: [] });
    send({ type: 'call', id: 2, method: 'getFill', args: ['t'] });
    send({ type: 'call', id: 3, method: 'conflictCount', args: [] });
    send({ type: 'call', id: 4, method: 'quickCheck', args: [] });
    expect(posts.slice(1)).toEqual([
      { type: 'result', id: 1, ok: false, error: 'the ledger could not write' },
      { type: 'result', id: 2, ok: false, error: 'a fill could not be read' },
      { type: 'result', id: 3, ok: false, error: 'the ledger could not write' },
      { type: 'result', id: 4, ok: true, value: true },
    ]);
  });

  it('keeps the bad-fill phrase only for that exact message, and survives a thrown null or undefined', () => {
    const { port, posts, send } = fakePort();
    const store = fakeStore({
      fillCount: () => {
        throw new Error('a fill could not be read: row 4 of C:\\data\\ledger.db');
      },
      getFill: () => {
        throw null;
      },
      conflictCount: () => {
        throw undefined;
      },
    });
    startLedgerWorker(port, DATA, () => store);
    send({ type: 'call', id: 1, method: 'fillCount', args: [] });
    send({ type: 'call', id: 2, method: 'getFill', args: ['t'] });
    send({ type: 'call', id: 3, method: 'conflictCount', args: [] });
    expect(posts.slice(1)).toEqual([
      { type: 'result', id: 1, ok: false, error: 'the ledger could not write' },
      { type: 'result', id: 2, ok: false, error: 'the ledger could not write' },
      { type: 'result', id: 3, ok: false, error: 'the ledger could not write' },
    ]);
    expect(JSON.stringify(posts)).not.toMatch(/row 4|C:/);
  });

  it.each(['a fill could not be read', 'a record could not be read', 'a request could not be read'])(
    'passes the store\'s permanent message %j through exactly, on any method',
    (message) => {
      const { port, posts, send } = fakePort();
      const throws = () => {
        throw new Error(message);
      };
      startLedgerWorker(port, DATA, () => fakeStore({ addRecord: throws, fillsSince: throws, getFill: throws }));
      send({ type: 'call', id: 1, method: 'addRecord', args: [{}] });
      send({ type: 'call', id: 2, method: 'fillsSince', args: ['x'] });
      send({ type: 'call', id: 3, method: 'getFill', args: ['t'] });
      expect(posts.slice(1)).toEqual([1, 2, 3].map((id) => ({ type: 'result', id, ok: false, error: message })));
    },
  );

  it('serves backUpDaily: the store gets the time given, and its answer comes back ok', () => {
    const { port, posts, send } = fakePort();
    const seen: unknown[][] = [];
    const store = fakeStore({
      backUpDaily: (...args: unknown[]) => (seen.push(args), 'made'),
    });
    startLedgerWorker(port, DATA, () => store);
    send({ type: 'call', id: 1, method: 'backUpDaily', args: [1_700_000_000_000] });
    expect(seen).toEqual([[1_700_000_000_000]]);
    expect(posts.slice(1)).toEqual([{ type: 'result', id: 1, ok: true, value: 'made' }]);
  });

  it('serves earliestHeldMs (step 10a) like fillsSince: the store is called with itself as this and no arguments, and its answer comes back ok', () => {
    const { port, posts, send } = fakePort();
    const seen: Array<{ self: unknown; args: unknown[] }> = [];
    const store = fakeStore();
    (store as unknown as Record<string, unknown>)['earliestHeldMs'] = function (this: unknown, ...a: unknown[]) {
      seen.push({ self: this, args: a });
      return 1_700_000_000_000;
    };
    startLedgerWorker(port, DATA, () => store);
    send({ type: 'call', id: 8, method: 'earliestHeldMs', args: [] });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.self).toBe(store);
    expect(seen[0]!.args).toEqual([]);
    expect(posts.slice(1)).toEqual([{ type: 'result', id: 8, ok: true, value: 1_700_000_000_000 }]);
  });

  it('answers earliestHeldMs "undefined" (nothing held) as an ok answer, and an unknown failure as "the ledger could not write"', () => {
    const { port, posts, send } = fakePort();
    startLedgerWorker(port, DATA, () => fakeStore({ earliestHeldMs: () => { throw new Error('SQLITE_IOERR: C:\\data\\ledger.db'); } }));
    const { port: port2, posts: posts2, send: send2 } = fakePort();
    startLedgerWorker(port2, DATA, () => fakeStore());
    send({ type: 'call', id: 1, method: 'earliestHeldMs', args: [] });
    send2({ type: 'call', id: 2, method: 'earliestHeldMs', args: [] });
    expect(posts.slice(1)).toEqual([{ type: 'result', id: 1, ok: false, error: 'the ledger could not write' }]);
    expect(posts2.slice(1)).toEqual([{ type: 'result', id: 2, ok: true, value: undefined }]);
    expect(JSON.stringify(posts)).not.toMatch(/C:|SQLITE/);
  });

  it('serves fillMarkMs and setFillMarkMs (step 10a) like fillsSince: the store is called with itself as this and the arguments as sent, and the answers come back ok', () => {
    const { port, posts, send } = fakePort();
    const seen: Array<{ method: string; self: unknown; args: unknown[] }> = [];
    const store = fakeStore();
    (store as unknown as Record<string, unknown>)['fillMarkMs'] = function (this: unknown, ...a: unknown[]) {
      seen.push({ method: 'fillMarkMs', self: this, args: a });
      return 1_700_000_000_000;
    };
    (store as unknown as Record<string, unknown>)['setFillMarkMs'] = function (this: unknown, ...a: unknown[]) {
      seen.push({ method: 'setFillMarkMs', self: this, args: a });
    };
    startLedgerWorker(port, DATA, () => store);
    send({ type: 'call', id: 1, method: 'fillMarkMs', args: [] });
    send({ type: 'call', id: 2, method: 'setFillMarkMs', args: [1_700_000_005_000] });
    expect(seen.map((s) => [s.method, s.args])).toEqual([['fillMarkMs', []], ['setFillMarkMs', [1_700_000_005_000]]]);
    expect(seen.every((s) => s.self === store)).toBe(true);
    expect(posts.slice(1)).toEqual([
      { type: 'result', id: 1, ok: true, value: 1_700_000_000_000 },
      { type: 'result', id: 2, ok: true, value: undefined },
    ]);
  });

  it('answers a refused mark with its fixed phrase as it is, and an unknown failure of either call as "the ledger could not write"', () => {
    const { port, posts, send } = fakePort();
    startLedgerWorker(port, DATA, () =>
      fakeStore({
        setFillMarkMs: () => {
          throw new Error('a request could not be read');
        },
        fillMarkMs: () => {
          throw new Error('SQLITE_IOERR: C:\\data\\ledger.db');
        },
      }),
    );
    send({ type: 'call', id: 1, method: 'setFillMarkMs', args: [-1] });
    send({ type: 'call', id: 2, method: 'fillMarkMs', args: [] });
    expect(posts.slice(1)).toEqual([
      { type: 'result', id: 1, ok: false, error: 'a request could not be read' },
      { type: 'result', id: 2, ok: false, error: 'the ledger could not write' },
    ]);
    expect(JSON.stringify(posts)).not.toMatch(/C:|SQLITE/);
  });

  it('answers backUpDaily "not-due" as an ok answer too', () => {
    const { port, posts, send } = fakePort();
    const store = fakeStore();
    startLedgerWorker(port, DATA, () => store);
    send({ type: 'call', id: 4, method: 'backUpDaily', args: [5] });
    expect(store.calls).toEqual(['backUpDaily']);
    expect(posts.slice(1)).toEqual([{ type: 'result', id: 4, ok: true, value: 'not-due' }]);
  });

  it('answers a failed backup with the passing phrase, never the store\'s own text, and a bad time\'s message as it is', () => {
    const { port, posts, send } = fakePort();
    let which = 0;
    const store = fakeStore({
      backUpDaily: () => {
        which++;
        if (which === 1) throw new Error('the ledger file could not be backed up');
        if (which === 2) throw new Error('a request could not be read');
        throw new Error('ENOSPC: no space left on C:\\data\\backups');
      },
    });
    startLedgerWorker(port, DATA, () => store);
    send({ type: 'call', id: 1, method: 'backUpDaily', args: [1] });
    send({ type: 'call', id: 2, method: 'backUpDaily', args: ['x'] });
    send({ type: 'call', id: 3, method: 'backUpDaily', args: [3] });
    expect(posts.slice(1)).toEqual([
      { type: 'result', id: 1, ok: false, error: 'the ledger could not write' },
      { type: 'result', id: 2, ok: false, error: 'a request could not be read' },
      { type: 'result', id: 3, ok: false, error: 'the ledger could not write' },
    ]);
    expect(JSON.stringify(posts)).not.toMatch(/ENOSPC|C:|backed up/);
  });

  const ORDER_CALLS: Array<[string, unknown[], unknown]> = [
    ['commitOrder', [{ orderKey: 'k1', count: 100 }], 'committed'],
    ['addOrderStep', [{ orderKey: 'k1', kind: 'accepted', orderId: 'o1' }], 'added'],
    ['dayCost', ['2026-11-18', 3], 1_280_000],
    ['latestLocalDate', [], '2026-11-18'],
    ['openOrders', [], [{ orderKey: 'k1', state: 'committed' }]],
    ['endedOrdersSince', [1_700_000_000_000, 100], [{ order: { orderKey: 'k1', state: 'canceled' }, cancelAsked: true }]],
    ['getOrder', ['k1'], { orderKey: 'k1', state: 'accepted' }],
    ['orderSteps', ['k1'], [{ kind: 'committed', atMs: 1 }]],
    ['orderKeyFor', ['o1'], 'k1'],
  ];

  it.each(ORDER_CALLS)('serves %s (step 7a): the store gets the arguments as given with the store as this, and its answer comes back ok', (method, args, answer) => {
    const { port, posts, send } = fakePort();
    const seen: Array<{ self: unknown; args: unknown[] }> = [];
    const store = fakeStore();
    (store as unknown as Record<string, unknown>)[method] = function (this: unknown, ...a: unknown[]) {
      seen.push({ self: this, args: a });
      return answer;
    };
    startLedgerWorker(port, DATA, () => store);
    send({ type: 'call', id: 11, method, args });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.self).toBe(store);
    expect(seen[0]!.args).toEqual(args);
    expect(posts.slice(1)).toEqual([{ type: 'result', id: 11, ok: true, value: answer }]);
  });

  it.each(ORDER_CALLS)('answers %s with an undefined result as ok too', (method, args) => {
    const { port, posts, send } = fakePort();
    startLedgerWorker(port, DATA, () => fakeStore({ [method]: () => undefined }));
    send({ type: 'call', id: 3, method, args });
    expect(posts.slice(1)).toEqual([{ type: 'result', id: 3, ok: true, value: undefined }]);
  });

  it.each([
    'an order could not be read',
    'the order key is taken by another order',
    'the order is not awaiting a resend',
    'the order is dated before the latest day committed',
  ])(
    'passes the store\'s order message %j through exactly, on every order call',
    (message) => {
      const { port, posts, send } = fakePort();
      const throws = () => {
        throw new Error(message);
      };
      const overrides = Object.fromEntries(ORDER_CALLS.map(([m]) => [m, throws]));
      startLedgerWorker(port, DATA, () => fakeStore(overrides));
      ORDER_CALLS.forEach(([method, args], i) => send({ type: 'call', id: i + 1, method, args }));
      expect(posts.slice(1)).toEqual(ORDER_CALLS.map((_c, i) => ({ type: 'result', id: i + 1, ok: false, error: message })));
    },
  );

  it('does not pass on an order message that merely contains one, or a thrown value that is not an Error, on the order calls', () => {
    const { port, posts, send } = fakePort();
    startLedgerWorker(port, DATA, () =>
      fakeStore({
        commitOrder: () => {
          throw new Error('the order key is taken by another order: 1111 of C:\\data\\ledger.db');
        },
        addOrderStep: () => {
          throw new Error('SQLITE: an order could not be read');
        },
        getOrder: () => {
          throw 'an order could not be read';
        },
        openOrders: () => {
          throw 'the order key is taken by another order';
        },
        orderSteps: () => {
          throw new Error('SQLITE_IOERR: disk I/O error on C:\\data\\ledger.db');
        },
        dayCost: () => {
          throw null;
        },
        latestLocalDate: () => {
          throw undefined;
        },
        orderKeyFor: () => {
          throw new Error('an order could not be read: o1 in C:\\data\\ledger.db');
        },
        endedOrdersSince: () => {
          throw new Error('a request could not be read: 1111 in C:\\data\\ledger.db');
        },
      }),
    );
    ORDER_CALLS.forEach(([method, args], i) => send({ type: 'call', id: i + 1, method, args }));
    expect(posts.slice(1)).toEqual(ORDER_CALLS.map((_c, i) => ({ type: 'result', id: i + 1, ok: false, error: 'the ledger could not write' })));
    expect(JSON.stringify(posts)).not.toMatch(/1111|C:|SQLITE/);
  });

  const AUDIT_CALLS: Array<[string, unknown[], unknown]> = [
    ['addAudit', [{ atMs: 1, source: 'core', kind: 'lock', outcome: 'locked' }], 'added'],
    ['auditRows', [5, 20], [{ id: 6, atMs: 1 }]],
    ['auditCount', [], 3],
  ];

  it.each(AUDIT_CALLS)('serves %s (step 9c-iii): the store gets the arguments as given with the store as this, and its answer comes back ok', (method, args, answer) => {
    const { port, posts, send } = fakePort();
    const seen: Array<{ self: unknown; args: unknown[] }> = [];
    const store = fakeStore();
    (store as unknown as Record<string, unknown>)[method] = function (this: unknown, ...a: unknown[]) {
      seen.push({ self: this, args: a });
      return answer;
    };
    startLedgerWorker(port, DATA, () => store);
    send({ type: 'call', id: 11, method, args });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.self).toBe(store);
    expect(seen[0]!.args).toEqual(args);
    expect(posts.slice(1)).toEqual([{ type: 'result', id: 11, ok: true, value: answer }]);
  });

  it('passes the audit message "an audit row could not be read" through exactly, and not one that carries more text or is not an Error', () => {
    const { port, posts, send } = fakePort();
    const throwing = (m: unknown) => () => {
      throw m;
    };
    startLedgerWorker(port, DATA, () =>
      fakeStore({
        addAudit: throwing(new Error('an audit row could not be read')),
        auditRows: throwing(new Error('an audit row could not be read: id 7 in C:\\data\\ledger.db')),
        auditCount: throwing('an audit row could not be read'),
      }),
    );
    AUDIT_CALLS.forEach(([method, args], i) => send({ type: 'call', id: i + 1, method, args }));
    expect(posts.slice(1)).toEqual([
      { type: 'result', id: 1, ok: false, error: 'an audit row could not be read' },
      { type: 'result', id: 2, ok: false, error: 'the ledger could not write' },
      { type: 'result', id: 3, ok: false, error: 'the ledger could not write' },
    ]);
    expect(JSON.stringify(posts)).not.toMatch(/id 7|C:/);
  });

  it('passes the bad-argument phrase of endedOrdersSince through as itself (step 14)', () => {
    const { port, posts, send } = fakePort();
    startLedgerWorker(port, DATA, () =>
      fakeStore({
        endedOrdersSince: () => {
          throw new Error('a request could not be read');
        },
      }),
    );
    send({ type: 'call', id: 1, method: 'endedOrdersSince', args: [-1, 10] });
    expect(posts.slice(1)).toEqual([{ type: 'result', id: 1, ok: false, error: 'a request could not be read' }]);
  });

  it('does not pass on the resend and day refusals when they carry more text, differ in case, or are not Errors', () => {
    const { port, posts, send } = fakePort();
    const throwing = (m: unknown) => () => {
      throw m;
    };
    startLedgerWorker(port, DATA, () =>
      fakeStore({
        commitOrder: throwing(new Error('the order is not awaiting a resend: k1 in C:\\data\\ledger.db')),
        addOrderStep: throwing(new Error('The order is dated before the latest day committed')),
        getOrder: throwing('the order is not awaiting a resend'),
        openOrders: throwing('the order is dated before the latest day committed'),
      }),
    );
    send({ type: 'call', id: 1, method: 'commitOrder', args: [{}] });
    send({ type: 'call', id: 2, method: 'addOrderStep', args: ['k', {}] });
    send({ type: 'call', id: 3, method: 'getOrder', args: ['k'] });
    send({ type: 'call', id: 4, method: 'openOrders', args: [] });
    expect(posts.slice(1)).toEqual([1, 2, 3, 4].map((id) => ({ type: 'result', id, ok: false, error: 'the ledger could not write' })));
    expect(JSON.stringify(posts)).not.toMatch(/k1|C:/);
  });

  it('keeps the earlier permanent messages as they were, next to the order ones', () => {
    const { port, posts, send } = fakePort();
    const throwing = (m: string) => () => {
      throw new Error(m);
    };
    startLedgerWorker(port, DATA, () =>
      fakeStore({ getFill: throwing('a fill could not be read'), commitOrder: throwing('a record could not be read'), getOrder: throwing('a request could not be read') }),
    );
    send({ type: 'call', id: 1, method: 'getFill', args: ['t'] });
    send({ type: 'call', id: 2, method: 'commitOrder', args: [{}] });
    send({ type: 'call', id: 3, method: 'getOrder', args: ['k'] });
    expect(posts.slice(1)).toEqual([
      { type: 'result', id: 1, ok: false, error: 'a fill could not be read' },
      { type: 'result', id: 2, ok: false, error: 'a record could not be read' },
      { type: 'result', id: 3, ok: false, error: 'a request could not be read' },
    ]);
  });

  it('does not pass on a message that merely contains a permanent one, or a thrown value that is not an Error', () => {
    const { port, posts, send } = fakePort();
    const store = fakeStore({
      addRecord: () => {
        throw new Error('a record could not be read: key 7 of C:\\data\\ledger.db');
      },
      fillsSince: () => {
        throw new Error('SQLITE: a request could not be read');
      },
      getFill: () => {
        throw 'a record could not be read';
      },
      fillCount: () => {
        throw new Error('SQLITE_IOERR: disk I/O error');
      },
    });
    startLedgerWorker(port, DATA, () => store);
    send({ type: 'call', id: 1, method: 'addRecord', args: [{}] });
    send({ type: 'call', id: 2, method: 'fillsSince', args: [0] });
    send({ type: 'call', id: 3, method: 'getFill', args: ['t'] });
    send({ type: 'call', id: 4, method: 'fillCount', args: [] });
    expect(posts.slice(1)).toEqual([1, 2, 3, 4].map((id) => ({ type: 'result', id, ok: false, error: 'the ledger could not write' })));
    expect(JSON.stringify(posts)).not.toMatch(/key 7|C:|SQLITE/);
  });

  it('calls each method with the store as this, and passes the arguments on', () => {
    const { port, posts, send } = fakePort();
    const store = fakeStore();
    const self = store as unknown as Record<string, unknown>;
    self.fillCount = function (this: unknown) {
      return this === store ? 'this is the store' : 'this is not the store';
    };
    self.getFill = function (this: unknown, id: string) {
      return this === store ? `got ${id}` : 'this is not the store';
    };
    startLedgerWorker(port, DATA, () => store);
    send({ type: 'call', id: 1, method: 'fillCount', args: [] });
    send({ type: 'call', id: 2, method: 'getFill', args: ['t9'] });
    expect(posts.slice(1)).toEqual([
      { type: 'result', id: 1, ok: true, value: 'this is the store' },
      { type: 'result', id: 2, ok: true, value: 'got t9' },
    ]);
  });

  it('never lets the store text out of a failed call', () => {
    const { port, posts, send } = fakePort();
    startLedgerWorker(port, DATA, () =>
      fakeStore({
        fillCount: () => {
          throw new Error('SQLITE_BUSY: database is locked: C:\\data\\ledger.db');
        },
      }),
    );
    send({ type: 'call', id: 1, method: 'fillCount', args: [] });
    expect(JSON.stringify(posts)).not.toMatch(/SQLITE|locked|C:/);
  });

  it('answers with a fixed phrase when a result cannot be posted, so the core does not wait forever', () => {
    const { port, posts, send } = fakePort();
    const rejecting = { ...port, postMessage: (m: LedgerReply) => (m.type === 'result' && m.ok ? (() => { throw new Error('DataCloneError: secret'); })() : port.postMessage(m)) };
    startLedgerWorker(rejecting, DATA, () => fakeStore());
    send({ type: 'call', id: 8, method: 'fillCount', args: [] });
    expect(posts.slice(1)).toEqual([{ type: 'result', id: 8, ok: false, error: 'the ledger could not post its answer' }]);
    expect(JSON.stringify(posts)).not.toMatch(/secret|DataClone/);
  });

  it('fails the start, closing the store and the port, when the schema version cannot be read', () => {
    const { port, posts, closed, send } = fakePort();
    const store = fakeStore({
      schemaVersion: () => {
        throw new Error('SQLITE_IOERR: C:\\secret\\ledger.db');
      },
    });
    expect(() => startLedgerWorker(port, DATA, () => store)).not.toThrow();
    expect(posts).toEqual([{ type: 'failed', reason: 'the ledger file could not be opened' }]);
    expect(store.closes).toBe(1);
    expect(closed()).toBe(1);
    send({ type: 'call', id: 1, method: 'fillCount', args: [] });
    expect(posts).toHaveLength(1);
  });

  it('fails the start, still closing the port, when closing the store throws after the version cannot be read', () => {
    const { port, posts, closed } = fakePort();
    const store = fakeStore({
      schemaVersion: () => {
        throw new Error('SQLITE_IOERR');
      },
      close: () => {
        throw new Error('already closed');
      },
    });
    expect(() => startLedgerWorker(port, DATA, () => store)).not.toThrow();
    expect(posts).toEqual([{ type: 'failed', reason: 'the ledger file could not be opened' }]);
    expect(closed()).toBe(1);
  });

  it('survives a port whose close throws, or that has no close', () => {
    for (const close of ['throws', 'missing'] as const) {
      const bad = fakePort({ close });
      expect(() => startLedgerWorker(bad.port, undefined, () => fakeStore())).not.toThrow();
      expect(bad.posts).toEqual([{ type: 'failed', reason: 'the ledger was given no file or environment' }]);

      const open = fakePort({ close });
      startLedgerWorker(open.port, DATA, () => fakeStore());
      expect(() => open.send({ type: 'close' })).not.toThrow();
      expect(open.posts.slice(1)).toEqual([{ type: 'closed' }]);
    }
  });

  it('does not serve a message of another type, even with an id, a method and arguments', () => {
    const { port, posts, send } = fakePort();
    const store = fakeStore();
    startLedgerWorker(port, DATA, () => store);
    send({ type: 'other', id: 1, method: 'fillCount', args: [] });
    send({ type: 'closed', id: 2, method: 'fillCount', args: [] });
    send({ id: 3, method: 'fillCount', args: [] });
    expect(posts).toEqual([{ type: 'ready', schemaVersion: 3 }]);
    expect(store.calls).toEqual([]);
  });

  it('ignores a malformed message', () => {
    const { port, posts, send } = fakePort();
    startLedgerWorker(port, DATA, () => fakeStore());
    for (const m of [undefined, null, 'call', 7, {}, { type: 'other' }, { type: 'call', method: 'fillCount', args: [] }, { type: 'call', id: '1', method: 'fillCount', args: [] }]) {
      send(m);
    }
    expect(posts).toEqual([{ type: 'ready', schemaVersion: 3 }]);
  });

  it('closes the store on close, says closed, closes the port, and serves nothing after', () => {
    const { port, posts, send, closed } = fakePort();
    const store = fakeStore();
    startLedgerWorker(port, DATA, () => store);
    send({ type: 'close' });
    expect(store.closes).toBe(1);
    expect(posts.slice(1)).toEqual([{ type: 'closed' }]);
    expect(closed()).toBe(1);
    send({ type: 'call', id: 1, method: 'fillCount', args: [] });
    send({ type: 'close' });
    expect(posts).toHaveLength(2);
    expect(store.calls).toEqual([]);
    expect(store.closes).toBe(1);
  });

  it('ignores a throw while closing the store', () => {
    const { port, posts, send, closed } = fakePort();
    startLedgerWorker(port, DATA, () =>
      fakeStore({
        close: () => {
          throw new Error('already closed');
        },
      }),
    );
    send({ type: 'close' });
    expect(posts.slice(1)).toEqual([{ type: 'closed' }]);
    expect(closed()).toBe(1);
  });
});
