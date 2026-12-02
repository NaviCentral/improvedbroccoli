import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { beforeEach, describe, expect, it } from 'vitest';
import { ACCOUNT_READ_KEY_PROBLEM_TEXT, createAccountKeys, SUBACCOUNT_PROBLEM_TEXT, TRADING_KEY_PROBLEM_TEXT } from './trading-keys';

// Throwaway keys, made here for each run; no real key is ever read.
function edPem(): string {
  return generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}
const READ_PEM = edPem();
const TRADING_PEM = edPem();
const OTHER_PEM = edPem();
const READ_ID = 'a1b2c3d4-0000-4000-8000-readkeyid-0001';
const TRADING_ID = 'a1b2c3d4-0000-4000-8000-tradingkeyid-002';
const read = { keyId: READ_ID, pem: READ_PEM };
const trading = { keyId: TRADING_ID, pem: TRADING_PEM };

let logs: string[];
beforeEach(() => {
  logs = [];
});
const make = (environment: 'production' = 'production') => createAccountKeys({ environment, log: (l) => logs.push(l) });

describe('holding the keys', () => {
  it('holds nothing before the first message', () => {
    const keys = make();
    expect(keys.read()).toBeUndefined();
    expect(keys.trading()).toBeUndefined();
  });

  it('holds both keys, each with its own ID and a working signer', () => {
    const keys = make();
    keys.set({ read, trading });
    expect(keys.read()?.keyId).toBe(READ_ID);
    expect(keys.trading()?.keyId).toBe(TRADING_ID);
    expect(keys.read()?.signer.kind).toBe('ed25519');
    expect(logs).toEqual([]);
    // the signer is the key's own: its signature verifies with the trading key's public half, and not with the read key's
    const text = '1700000000000POST/trade-api/v2/portfolio/orders';
    const signature = Buffer.from(keys.trading()!.signer.sign(text), 'base64');
    const pub = (pem: string) => createPublicKey(pem);
    expect(verify(null, Buffer.from(text), pub(TRADING_PEM), signature)).toBe(true);
    expect(verify(null, Buffer.from(text), pub(READ_PEM), signature)).toBe(false);
  });

  it('trims the key ID, as the read key does', () => {
    const keys = make();
    keys.set({ read: { keyId: `  ${READ_ID}\n`, pem: READ_PEM }, trading });
    expect(keys.read()?.keyId).toBe(READ_ID);
  });

  it('holds the trading key without a read key, and the read key without a trading key', () => {
    const keys = make();
    keys.set({ read: null, trading });
    expect(keys.read()).toBeUndefined();
    expect(keys.trading()?.keyId).toBe(TRADING_ID);
    keys.set({ read, trading: null });
    expect(keys.read()?.keyId).toBe(READ_ID);
    expect(keys.trading()).toBeUndefined();
    expect(logs).toEqual([]);
  });

  it('counts a missing trading field as null', () => {
    const keys = make();
    keys.set({ read, trading });
    keys.set({ read } as { read: unknown; trading: unknown });
    expect(keys.read()?.keyId).toBe(READ_ID);
    expect(keys.trading()).toBeUndefined();
    expect(logs).toEqual([]);
  });

  it('replaces both keys at each message, and null clears one', () => {
    const keys = make();
    keys.set({ read, trading });
    const first = keys.trading();
    keys.set({ read: { keyId: 'zzzzzzzz-1111', pem: OTHER_PEM }, trading: { keyId: 'yyyyyyyy-2222', pem: OTHER_PEM } });
    expect(keys.read()?.keyId).toBe('zzzzzzzz-1111');
    expect(keys.trading()?.keyId).toBe('yyyyyyyy-2222');
    expect(keys.trading()).not.toBe(first);
    keys.set({ read: null, trading: null });
    expect(keys.read()).toBeUndefined();
    expect(keys.trading()).toBeUndefined();
  });

  it('keeps no reference to the message: changing it afterwards changes nothing', () => {
    const keys = make();
    const msg = { read: { keyId: READ_ID, pem: READ_PEM }, trading: { keyId: TRADING_ID, pem: TRADING_PEM } };
    keys.set(msg);
    msg.trading.keyId = 'changed-id-0000';
    msg.read = null as never;
    expect(keys.trading()?.keyId).toBe(TRADING_ID);
    expect(keys.read()?.keyId).toBe(READ_ID);
  });
});

describe('a key that cannot be taken', () => {
  const bad: [string, unknown, 'malformed' | 'unusable'][] = [
    ['a string', 'not a key', 'malformed'],
    ['a number', 42, 'malformed'],
    ['an array', [], 'malformed'],
    ['a missing pem', { keyId: TRADING_ID }, 'malformed'],
    ['a third field', { keyId: TRADING_ID, pem: TRADING_PEM, extra: 1 }, 'malformed'],
    ['a pem that is not a string', { keyId: TRADING_ID, pem: 42 }, 'malformed'],
    ['a key ID with a space', { keyId: 'bad id with spaces', pem: TRADING_PEM }, 'malformed'],
    ['a getter', Object.defineProperties({}, { keyId: { get: () => TRADING_ID, enumerable: true }, pem: { value: TRADING_PEM, enumerable: true } }), 'malformed'],
    ['a pem that is not a key', { keyId: TRADING_ID, pem: 'ZZSECRETPEMBODY' }, 'unusable'],
  ];

  it.each(bad)('drops a trading key that is %s, with its fixed phrase, and keeps the read key', (_name, value, problem) => {
    const keys = make();
    keys.set({ read, trading: value });
    expect(keys.trading()).toBeUndefined();
    expect(keys.read()?.keyId).toBe(READ_ID);
    expect(logs).toEqual([TRADING_KEY_PROBLEM_TEXT[problem]]);
  });

  it.each(bad)('drops a read key that is %s, with its fixed phrase, and keeps the trading key', (_name, value, problem) => {
    const keys = make();
    keys.set({ read: value, trading });
    expect(keys.read()).toBeUndefined();
    expect(keys.trading()?.keyId).toBe(TRADING_ID);
    expect(logs).toEqual([ACCOUNT_READ_KEY_PROBLEM_TEXT[problem]]);
  });

  it('refuses a public key where a private one is needed', () => {
    const publicOnly = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const keys = make();
    keys.set({ read: null, trading: { keyId: TRADING_ID, pem: publicOnly } });
    expect(keys.trading()).toBeUndefined();
    expect(logs).toEqual([TRADING_KEY_PROBLEM_TEXT.unusable]);
  });

  it('a bad message drops the old key too: a failed replacement never leaves an older key in use', () => {
    const keys = make();
    keys.set({ read, trading });
    keys.set({ read: 'bad', trading: 'bad' });
    expect(keys.read()).toBeUndefined();
    expect(keys.trading()).toBeUndefined();
  });

  it('never throws on a message that throws when read, and holds no keys afterwards', () => {
    const keys = make();
    keys.set({ read, trading });
    const hostile = new Proxy({}, { get: () => { throw new Error('ZZSECRET trap'); } }) as { read: unknown; trading: unknown };
    expect(() => keys.set(hostile)).not.toThrow();
    expect(keys.read()).toBeUndefined();
    expect(keys.trading()).toBeUndefined();
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toContain('ZZSECRET');
  });

  it('a plain object from another realm is accepted', () => {
    const keys = make();
    const foreign = runInNewContext('({ keyId: id, pem: pem })', { id: TRADING_ID, pem: TRADING_PEM }) as unknown;
    keys.set({ read: null, trading: foreign });
    expect(keys.trading()?.keyId).toBe(TRADING_ID);
  });

  it('never logs a key, an ID or an error text, whatever fails', () => {
    const keys = make();
    keys.set({ read: { keyId: READ_ID, pem: 'ZZSECRETPEMBODY' }, trading: { keyId: TRADING_ID, pem: 'ZZSECRETPEMBODY' } });
    keys.set({ read: { keyId: 'bad id', pem: READ_PEM }, trading: { keyId: 'bad id', pem: TRADING_PEM } });
    keys.set({ read, trading });
    keys.set({ read: null, trading: null });
    const all = JSON.stringify(logs);
    expect(logs.length).toBe(4);
    for (const secret of ['ZZSECRET', 'PRIVATE KEY', READ_ID, TRADING_ID, 'bad id']) expect(all).not.toContain(secret);
  });

  it('a logger that throws does not stop the keys being taken or dropped', () => {
    const keys = createAccountKeys({
      environment: 'production',
      log: () => {
        throw new Error('log failed');
      },
    });
    expect(() => keys.set({ read, trading: 'bad' })).not.toThrow();
    expect(keys.read()?.keyId).toBe(READ_ID);
    expect(keys.trading()).toBeUndefined();
  });
});

describe('production', () => {
  it('says nothing when a production message has no trading key (null or missing)', () => {
    const keys = make('production');
    keys.set({ read, trading: null });
    keys.set({ read } as { read: unknown; trading: unknown });
    expect(logs).toEqual([]);
    expect(keys.read()?.keyId).toBe(READ_ID);
  });

  it('a production read key is held', () => {
    const keys = make('production');
    keys.set({ read, trading: null });
    expect(keys.read()?.keyId).toBe(READ_ID);
  });

  it('takes a production trading key', () => {
    const keys = make('production');
    keys.set({ read, trading });
    expect(keys.trading()?.keyId).toBe(TRADING_ID);
    expect(logs).toEqual([]);
  });

});

describe('the trading account (KaDesk\'s decisions 54, 56, 57)', () => {
  it('has no account before the first message', () => {
    expect(make('production').account()).toBeUndefined();
  });

  it('is the primary account (0) with a trading key too when main names no subaccount: absent or null', () => {
    const keys = make('production');
    keys.set({ read, trading });
    expect(keys.account()).toBe(0);
    keys.set({ read, trading, subaccount: null });
    expect(keys.account()).toBe(0);
    expect(keys.trading()?.keyId).toBe(TRADING_ID);
    expect(logs).toEqual([]);
  });

  it('is the primary account (0) in production too when main names no subaccount: absent or null (KaDesk\'s decision 59 point 1)', () => {
    const keys = make('production');
    keys.set({ read, trading: null });
    expect(keys.account()).toBe(0);
    keys.set({ read, trading: null, subaccount: null });
    expect(keys.account()).toBe(0);
    expect(logs).toEqual([]);
  });

  it.each([1, 2, 17, 63])('is subaccount %i when main names it', (n) => {
    const keys = make('production');
    keys.set({ read, trading: null, subaccount: n });
    expect(keys.account()).toBe(n);
    expect(logs).toEqual([]);
  });

  it('takes a production trading key with a valid subaccount, and the account is the subaccount', () => {
    const keys = make('production');
    keys.set({ read, trading, subaccount: 5 });
    expect(keys.account()).toBe(5);
    expect(keys.trading()?.keyId).toBe(TRADING_ID);
    expect(logs).toEqual([]);
  });

  const invalid: [string, unknown][] = [
    ['0 (the primary account)', 0],
    ['64', 64],
    ['-1', -1],
    ['1.5', 1.5],
    ['the string "1"', '1'],
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['true', true],
    ['an object', { n: 1 }],
    ['an array', [1]],
    ['a bigint', 1n],
    ['the empty string', ''],
  ];

  it.each(invalid)('a subaccount of %s: no account, both keys kept (so cancels still work), the phrase logged', (_name, value) => {
    const keys = make('production');
    keys.set({ read, trading, subaccount: value });
    expect(keys.account()).toBeUndefined();
    expect(keys.trading()?.keyId).toBe(TRADING_ID);
    expect(keys.read()?.keyId).toBe(READ_ID);
    expect(logs).toEqual([SUBACCOUNT_PROBLEM_TEXT]);
  });

  it('production, a trading key and no subaccount: the key is held, the account is the primary (0)', () => {
    const keys = make('production');
    keys.set({ read, trading });
    expect(keys.trading()?.keyId).toBe(TRADING_ID);
    expect(keys.account()).toBe(0);
    keys.set({ read, trading, subaccount: null });
    expect(keys.trading()?.keyId).toBe(TRADING_ID);
    expect(keys.account()).toBe(0);
    expect(logs).toEqual([]);
  });

  it('logs the subaccount phrase even when the message has no trading key, and never the value', () => {
    const keys = make('production');
    keys.set({ read, trading: null, subaccount: 'ZZSECRETSUB' });
    expect(logs).toEqual([SUBACCOUNT_PROBLEM_TEXT]);
    expect(JSON.stringify(logs)).not.toContain('ZZSECRET');
    expect(keys.account()).toBeUndefined();
    expect(keys.read()?.keyId).toBe(READ_ID);
  });

  it('the phrase is fixed', () => {
    expect(SUBACCOUNT_PROBLEM_TEXT).toBe('the subaccount from main is not a number from 1 to 63; no order or order group is made until main sends a good one');
  });

  it('an invalid subaccount does not excuse a bad trading key: a malformed one is still dropped, with its own phrase after the subaccount one', () => {
    const keys = make('production');
    keys.set({ read, trading: 'garbage', subaccount: 64 });
    expect(keys.trading()).toBeUndefined();
    expect(keys.read()?.keyId).toBe(READ_ID);
    expect(logs).toEqual([SUBACCOUNT_PROBLEM_TEXT, TRADING_KEY_PROBLEM_TEXT.malformed]);
  });

  it('null is "none named", not invalid; absent is the same as null', () => {
    const keys = make('production');
    keys.set({ read, trading, subaccount: null });
    expect(keys.account()).toBe(0);
    keys.set({ read, trading, subaccount: undefined });
    expect(keys.account()).toBe(0);
    expect(logs).toEqual([]);
  });

  it('a later message replaces the account: a valid one, then none, then an invalid one, then a valid one', () => {
    const keys = make('production');
    keys.set({ read, trading, subaccount: 3 });
    expect(keys.account()).toBe(3);
    keys.set({ read, trading });
    expect(keys.account()).toBe(0);
    keys.set({ read, trading, subaccount: 64 });
    expect(keys.account()).toBeUndefined();
    expect(keys.trading()?.keyId).toBe(TRADING_ID);
    keys.set({ read, trading, subaccount: 4 });
    expect(keys.account()).toBe(4);
    expect(keys.trading()?.keyId).toBe(TRADING_ID);
  });

  it('a message with a subaccount whose getter throws drops both keys and the account, and never throws', () => {
    const keys = make('production');
    keys.set({ read, trading, subaccount: 3 });
    const hostile = {
      read,
      trading,
      get subaccount(): unknown {
        throw new Error('ZZSECRET getter');
      },
    };
    expect(() => keys.set(hostile)).not.toThrow();
    expect(keys.read()).toBeUndefined();
    expect(keys.trading()).toBeUndefined();
    expect(keys.account()).toBeUndefined();
    expect(logs).toEqual(['the keys message could not be read; the core holds no keys']);
  });

  it('a message that throws on any field leaves no account, where none named would be 0', () => {
    const keys = make('production');
    keys.set({ read, trading });
    expect(keys.account()).toBe(0);
    const hostile = new Proxy({}, { get: () => { throw new Error('ZZSECRET trap'); } }) as { read: unknown; trading: unknown };
    expect(() => keys.set(hostile)).not.toThrow();
    expect(keys.account()).toBeUndefined();
  });

  it('a bad read key does not change the account', () => {
    const keys = make('production');
    keys.set({ read: 'bad', trading, subaccount: 6 });
    expect(keys.account()).toBe(6);
    expect(keys.trading()?.keyId).toBe(TRADING_ID);
  });

  it('keeps no reference to the message: the account is a number, set once', () => {
    const keys = make('production');
    const msg = { read, trading, subaccount: 7 as unknown };
    keys.set(msg);
    msg.subaccount = 9;
    expect(keys.account()).toBe(7);
  });

  it('a logger that throws does not stop an invalid subaccount from giving no account (the keys are kept)', () => {
    const keys = createAccountKeys({
      environment: 'production',
      log: () => {
        throw new Error('log failed');
      },
    });
    expect(() => keys.set({ read, trading, subaccount: 0 })).not.toThrow();
    expect(keys.account()).toBeUndefined();
    expect(keys.trading()?.keyId).toBe(TRADING_ID);
    expect(keys.read()?.keyId).toBe(READ_ID);
  });
});

describe('the money key (Kenning\'s decision 42 point 1): a trading key that can move cash', () => {
  it('holds no money key before the first message', () => {
    const keys = make();
    expect(keys.moneyKey()).toBeUndefined();
    expect(keys.canMove()).toBe(false);
  });

  it('is the trading key, with its working signer, when main says canMove is exactly true and the account is the primary', () => {
    const keys = make();
    keys.set({ read, trading, canMove: true });
    expect(keys.canMove()).toBe(true);
    expect(keys.moneyKey()?.keyId).toBe(TRADING_ID);
    expect(keys.moneyKey()?.signer.kind).toBe('ed25519');
    expect(keys.moneyKey()).toBe(keys.trading()); // the same key, no copy
    const text = '1700000000000POST/trade-api/v2/portfolio/intra_exchange_instance_transfer';
    expect(verify(null, Buffer.from(text), createPublicKey(TRADING_PEM), Buffer.from(keys.moneyKey()!.signer.sign(text), 'base64'))).toBe(true);
    expect(logs).toEqual([]);
  });

  it('a trade-only key (canMove false or absent) still signs orders, but there is no money key: funding is off', () => {
    const keys = make();
    keys.set({ read, trading, canMove: false });
    expect(keys.trading()?.keyId).toBe(TRADING_ID);
    expect(keys.moneyKey()).toBeUndefined();
    expect(keys.canMove()).toBe(false);
    keys.set({ read, trading });
    expect(keys.trading()?.keyId).toBe(TRADING_ID);
    expect(keys.moneyKey()).toBeUndefined();
    expect(keys.canMove()).toBe(false);
    keys.set({ read, trading, canMove: undefined });
    expect(keys.moneyKey()).toBeUndefined();
  });

  it.each([
    ['the string "true"', 'true'],
    ['1', 1],
    ['an object', {}],
    ['an array', [true]],
    ['null', null],
    ['a function', () => true],
  ])('canMove of %s is not true: no money key, and the trading key is still held', (_name, value) => {
    const keys = make();
    keys.set({ read, trading, canMove: value });
    expect(keys.moneyKey()).toBeUndefined();
    expect(keys.canMove()).toBe(false);
    expect(keys.trading()?.keyId).toBe(TRADING_ID);
  });

  it('a subaccount account is never a money account, even with canMove true; the trading key is kept for cancels', () => {
    const keys = make();
    keys.set({ read, trading, subaccount: 5, canMove: true });
    expect(keys.account()).toBe(5);
    expect(keys.moneyKey()).toBeUndefined();
    expect(keys.canMove()).toBe(false);
    expect(keys.trading()?.keyId).toBe(TRADING_ID);
    keys.set({ read, trading, subaccount: 64, canMove: true }); // an invalid subaccount: no account at all
    expect(keys.account()).toBeUndefined();
    expect(keys.moneyKey()).toBeUndefined();
    keys.set({ read, trading, subaccount: null, canMove: true });
    expect(keys.moneyKey()?.keyId).toBe(TRADING_ID);
  });

  it('canMove true without a trading key (none, or one that was dropped) gives no money key', () => {
    const keys = make();
    keys.set({ read, trading: null, canMove: true });
    expect(keys.moneyKey()).toBeUndefined();
    expect(keys.canMove()).toBe(false);
    keys.set({ read, trading: 'garbage', canMove: true });
    expect(keys.trading()).toBeUndefined();
    expect(keys.moneyKey()).toBeUndefined();
    expect(keys.canMove()).toBe(false);
    keys.set({ read, trading: { keyId: TRADING_ID, pem: 'ZZSECRETPEMBODY' }, canMove: true });
    expect(keys.moneyKey()).toBeUndefined();
    expect(JSON.stringify(logs)).not.toContain('ZZSECRET');
  });

  it('each message replaces the flag with the keys: a rotation to a trade-only key, or a removal, ends the money key at once', () => {
    const keys = make();
    keys.set({ read, trading, canMove: true });
    expect(keys.moneyKey()?.keyId).toBe(TRADING_ID);
    keys.set({ read, trading: { keyId: 'a1b2c3d4-0000-4000-8000-tradingkeyid-003', pem: OTHER_PEM } }); // a new key, and no flag
    expect(keys.trading()?.keyId).toBe('a1b2c3d4-0000-4000-8000-tradingkeyid-003');
    expect(keys.moneyKey()).toBeUndefined();
    keys.set({ read, trading, canMove: true });
    expect(keys.canMove()).toBe(true);
    keys.set({ read, trading: null });
    expect(keys.moneyKey()).toBeUndefined();
    expect(keys.canMove()).toBe(false);
  });

  it('a message that cannot be read (a throwing getter or trap) leaves no money key, and never throws', () => {
    const keys = make();
    keys.set({ read, trading, canMove: true });
    const hostile = {
      read,
      trading,
      get canMove(): unknown {
        throw new Error('ZZSECRET getter');
      },
    };
    expect(() => keys.set(hostile)).not.toThrow();
    expect(keys.moneyKey()).toBeUndefined();
    expect(keys.canMove()).toBe(false);
    expect(keys.trading()).toBeUndefined(); // the whole message is dropped, as for any unreadable message
    keys.set({ read, trading, canMove: true });
    const trap = new Proxy({}, { get: () => { throw new Error('ZZSECRET trap'); } }) as { read: unknown; trading: unknown };
    expect(() => keys.set(trap)).not.toThrow();
    expect(keys.moneyKey()).toBeUndefined();
    expect(JSON.stringify(logs)).not.toContain('ZZSECRET');
  });

  it('keeps no reference to the message: changing it afterwards does not give or take away the money key', () => {
    const keys = make();
    const msg = { read, trading, canMove: false as unknown };
    keys.set(msg);
    msg.canMove = true;
    expect(keys.moneyKey()).toBeUndefined();
    const msg2 = { read, trading, canMove: true as unknown };
    keys.set(msg2);
    msg2.canMove = false;
    expect(keys.moneyKey()?.keyId).toBe(TRADING_ID);
  });
});

describe('cancels only: a trading key that places no order', () => {
  it('allows no order before any message, and none without a trading key', () => {
    const keys = make();
    expect(keys.ordersAllowed()).toBe(false);
    keys.set({ read, trading: null });
    expect(keys.ordersAllowed()).toBe(false);
    keys.set({ read, trading: 'garbage' }); // a key that was dropped allows nothing, whatever the flag
    expect(keys.ordersAllowed()).toBe(false);
    keys.set({ read, trading: null, cancelsOnly: false });
    expect(keys.ordersAllowed()).toBe(false);
  });

  it('allows orders with a trading key and the flag absent, undefined or exactly false', () => {
    const keys = make();
    keys.set({ read, trading });
    expect(keys.ordersAllowed()).toBe(true);
    keys.set({ read, trading, cancelsOnly: undefined });
    expect(keys.ordersAllowed()).toBe(true);
    keys.set({ read, trading, cancelsOnly: false });
    expect(keys.ordersAllowed()).toBe(true);
  });

  it.each([
    ['true', true],
    ['the string "true"', 'true'],
    ['1', 1],
    ['0', 0],
    ['null', null],
    ['an object', {}],
    ['an array', [false]],
  ])('allows no order when cancelsOnly is %s, and the key still signs cancels', (_name, value) => {
    const keys = make();
    keys.set({ read, trading, cancelsOnly: value });
    expect(keys.ordersAllowed()).toBe(false);
    expect(keys.trading()?.keyId).toBe(TRADING_ID);
    const text = '1700000000000DELETE/trade-api/v2/portfolio/orders/x';
    expect(verify(null, Buffer.from(text), createPublicKey(TRADING_PEM), Buffer.from(keys.trading()!.signer.sign(text), 'base64'))).toBe(true);
  });

  it('is never a money key, even when canMove is true', () => {
    const keys = make();
    keys.set({ read, trading, canMove: true, cancelsOnly: true });
    expect(keys.moneyKey()).toBeUndefined();
    expect(keys.canMove()).toBe(false);
    expect(keys.trading()?.keyId).toBe(TRADING_ID);
    keys.set({ read, trading, canMove: true, cancelsOnly: 'yes' });
    expect(keys.moneyKey()).toBeUndefined();
    keys.set({ read, trading, canMove: true, cancelsOnly: false });
    expect(keys.moneyKey()?.keyId).toBe(TRADING_ID);
  });

  it('each message replaces the flag with the keys, both ways', () => {
    const keys = make();
    keys.set({ read, trading, cancelsOnly: true });
    expect(keys.ordersAllowed()).toBe(false);
    keys.set({ read, trading });
    expect(keys.ordersAllowed()).toBe(true);
    keys.set({ read, trading, cancelsOnly: true });
    expect(keys.ordersAllowed()).toBe(false);
    keys.set({ read, trading, cancelsOnly: false });
    expect(keys.ordersAllowed()).toBe(true);
    keys.set({ read, trading: null });
    expect(keys.ordersAllowed()).toBe(false);
  });

  it('a message that cannot be read allows no order, and never throws', () => {
    const keys = make();
    keys.set({ read, trading });
    const bad = new Proxy({}, { get: () => { throw new Error('trap'); } });
    expect(() => keys.set(bad as never)).not.toThrow();
    expect(keys.ordersAllowed()).toBe(false);
  });
});

describe('the perps subaccount (decision 50, step 5f-1)', () => {
  it('is the message\'s perpsSubaccount when it is an integer from 1 to 63, set with the keys, and none before the first message', () => {
    const keys = make();
    expect(keys.perpsAccount()).toBeUndefined();
    keys.set({ read, trading, perpsSubaccount: 1 });
    expect(keys.perpsAccount()).toBe(1);
    keys.set({ read, trading, perpsSubaccount: 63 });
    expect(keys.perpsAccount()).toBe(63);
    keys.set({ read: null, trading: null, perpsSubaccount: 12 });
    expect(keys.perpsAccount()).toBe(12); // it doesn't need a key
  });

  it('is none for anything else, logs nothing, and leaves the keys and the event side\'s account alone', () => {
    const keys = make();
    for (const bad of [undefined, null, 0, 64, -1, 1.5, Number.NaN, '5', true, {}, [5]]) {
      keys.set({ read, trading, perpsSubaccount: 7 });
      keys.set({ read, trading, subaccount: 3, perpsSubaccount: bad });
      expect(keys.perpsAccount()).toBeUndefined();
      expect(keys.trading()?.keyId).toBe(TRADING_ID);
      expect(keys.read()?.keyId).toBe(READ_ID);
      expect(keys.account()).toBe(3);
    }
    expect(logs).toStrictEqual([]);
  });

  it("doesn't touch the event side's account, nor it the perps subaccount", () => {
    const keys = make();
    keys.set({ read, trading, perpsSubaccount: 9 });
    expect(keys.account()).toBe(0);
    keys.set({ read, trading, subaccount: 9 });
    expect(keys.account()).toBe(9);
    expect(keys.perpsAccount()).toBeUndefined();
  });

  it('is none after a message that cannot be read', () => {
    const keys = make();
    keys.set({ read, trading, perpsSubaccount: 7 });
    const throwing = new Proxy({}, { get: () => { throw new Error('trap'); } }) as { read: unknown; trading: unknown };
    keys.set(throwing);
    expect(keys.perpsAccount()).toBeUndefined();
  });
});

describe('a perps cash move allowed (decision 50)', () => {
  it('is true only with a trading key held, canMove exactly true and not cancels only', () => {
    const keys = make();
    expect(keys.perpsTransferAllowed()).toBe(false);
    keys.set({ read, trading, canMove: true });
    expect(keys.perpsTransferAllowed()).toBe(true);
    keys.set({ read, trading, canMove: true, cancelsOnly: false });
    expect(keys.perpsTransferAllowed()).toBe(true);
    for (const canMove of [undefined, false, 'true', 1, null, {}]) {
      keys.set({ read, trading, canMove });
      expect(keys.perpsTransferAllowed()).toBe(false);
    }
    for (const cancelsOnly of [true, 'true', 1, null, {}]) {
      keys.set({ read, trading, canMove: true, cancelsOnly });
      expect(keys.perpsTransferAllowed()).toBe(false);
    }
    keys.set({ read, trading: null, canMove: true });
    expect(keys.perpsTransferAllowed()).toBe(false);
    keys.set({ read, trading: { keyId: TRADING_ID, pem: 'not a key' }, canMove: true });
    expect(keys.perpsTransferAllowed()).toBe(false);
  });

  it("unlike canMove, doesn't need the event side's account to be the primary", () => {
    const keys = make();
    keys.set({ read, trading, subaccount: 4, canMove: true, perpsSubaccount: 5 });
    expect(keys.canMove()).toBe(false);
    expect(keys.moneyKey()).toBeUndefined();
    expect(keys.perpsTransferAllowed()).toBe(true);
    keys.set({ read, trading, subaccount: 'bad', canMove: true });
    expect(keys.account()).toBeUndefined();
    expect(keys.perpsTransferAllowed()).toBe(true);
  });

  it('is false after a message that cannot be read', () => {
    const keys = make();
    keys.set({ read, trading, canMove: true });
    const throwing = new Proxy({}, { get: () => { throw new Error('trap'); } }) as { read: unknown; trading: unknown };
    keys.set(throwing);
    expect(keys.perpsTransferAllowed()).toBe(false);
  });
});
