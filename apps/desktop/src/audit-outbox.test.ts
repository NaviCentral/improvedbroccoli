import type { MainToCore } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { AUDIT_OUTBOX_MAX, createAuditOutbox } from './audit-outbox';

type AuditMessage = Extract<MainToCore, { type: 'audit' }>;

const DROP_LINE = 'audit rows were dropped while no core was running';

function setup(answer: (m: AuditMessage) => boolean | void = () => undefined) {
  const sent: AuditMessage[] = [];
  const logs: string[] = [];
  let clock = 1000;
  const outbox = createAuditOutbox({
    send: (m) => {
      const r = answer(m);
      if (r !== false) sent.push(m);
      return r;
    },
    now: () => clock++,
    log: (l) => logs.push(l),
  });
  return { outbox, sent, logs };
}

describe('audit outbox', () => {
  it('starts as if no core is ready: rows are kept', () => {
    const { outbox, sent } = setup();
    outbox.add({ kind: 'lock', outcome: 'set' });
    expect(sent).toEqual([]);
    expect(outbox.pending()).toBe(1);
  });

  it('sends straight through while a core is ready', () => {
    const { outbox, sent } = setup();
    outbox.coreReady();
    outbox.add({ kind: 'lock', outcome: 'set' });
    outbox.add({ kind: 'unlock', outcome: 'cleared', code: 'x' });
    expect(sent).toEqual([
      { type: 'audit', atMs: 1000, kind: 'lock', outcome: 'set' },
      { type: 'audit', atMs: 1001, kind: 'unlock', outcome: 'cleared', code: 'x' },
    ]);
    expect(outbox.pending()).toBe(0);
  });

  it('omits code when none is given', () => {
    const { outbox, sent } = setup();
    outbox.coreReady();
    outbox.add({ kind: 'latch', outcome: 'tripped' });
    expect('code' in sent[0]!).toBe(false);
  });

  it('keeps rows while the core is gone and sends them oldest first, with their own times, at coreReady', () => {
    const { outbox, sent } = setup();
    outbox.add({ kind: 'lock', outcome: 'a' });
    outbox.add({ kind: 'latch', outcome: 'b' });
    expect(outbox.pending()).toBe(2);
    outbox.coreReady();
    expect(sent.map((m) => [m.outcome, m.atMs])).toEqual([
      ['a', 1000],
      ['b', 1001],
    ]);
    expect(outbox.pending()).toBe(0);
  });

  it('keeps rows again after coreGone, until the next coreReady', () => {
    const { outbox, sent } = setup();
    outbox.coreReady();
    outbox.add({ kind: 'lock', outcome: 'a' });
    outbox.coreGone();
    outbox.add({ kind: 'unlock', outcome: 'b' });
    outbox.add({ kind: 'rearm', outcome: 'c' });
    expect(sent.map((m) => m.outcome)).toEqual(['a']);
    expect(outbox.pending()).toBe(2);
    outbox.coreReady();
    expect(sent.map((m) => m.outcome)).toEqual(['a', 'b', 'c']);
    expect(outbox.pending()).toBe(0);
  });

  it('keeps a row whose send answers false, at the front, and stops until the next coreReady', () => {
    let fail = true;
    const { outbox, sent } = setup(() => (fail ? false : undefined));
    outbox.add({ kind: 'lock', outcome: 'a' });
    outbox.add({ kind: 'lock', outcome: 'b' });
    outbox.coreReady();
    expect(sent).toEqual([]);
    expect(outbox.pending()).toBe(2);
    outbox.add({ kind: 'lock', outcome: 'c' });
    expect(outbox.pending()).toBe(3);
    fail = false;
    expect(sent).toEqual([]);
    outbox.coreReady();
    expect(sent.map((m) => m.outcome)).toEqual(['a', 'b', 'c']);
    expect(outbox.pending()).toBe(0);
  });

  it('keeps a row whose send throws, never throws itself, and stops until the next coreReady', () => {
    let boom = true;
    const { outbox, sent } = setup(() => {
      if (boom) throw new Error('no core');
    });
    outbox.coreReady();
    expect(() => outbox.add({ kind: 'lock', outcome: 'a' })).not.toThrow();
    expect(() => outbox.add({ kind: 'lock', outcome: 'b' })).not.toThrow();
    expect(outbox.pending()).toBe(2);
    boom = false;
    expect(sent).toEqual([]);
    expect(() => outbox.coreReady()).not.toThrow();
    expect(sent.map((m) => m.outcome)).toEqual(['a', 'b']);
  });

  it('a send failing midway keeps the rest in order and the failed row first', () => {
    let calls = 0;
    const { outbox, sent } = setup(() => {
      calls++;
      if (calls === 2) throw new Error('gone');
    });
    outbox.add({ kind: 'lock', outcome: 'a' });
    outbox.add({ kind: 'lock', outcome: 'b' });
    outbox.add({ kind: 'lock', outcome: 'c' });
    outbox.coreReady();
    expect(sent.map((m) => m.outcome)).toEqual(['a']);
    expect(outbox.pending()).toBe(2);
    outbox.coreReady();
    expect(sent.map((m) => m.outcome)).toEqual(['a', 'b', 'c']);
  });

  it('drops the oldest past the cap, with the line once until the next coreReady', () => {
    const { outbox, sent, logs } = setup();
    for (let i = 0; i < AUDIT_OUTBOX_MAX; i++) outbox.add({ kind: 'lock', outcome: `r${i}` });
    expect(outbox.pending()).toBe(AUDIT_OUTBOX_MAX);
    expect(logs).toEqual([]);
    outbox.add({ kind: 'lock', outcome: 'x1' });
    outbox.add({ kind: 'lock', outcome: 'x2' });
    expect(outbox.pending()).toBe(AUDIT_OUTBOX_MAX);
    expect(logs).toEqual([DROP_LINE]);
    outbox.coreReady();
    expect(sent).toHaveLength(AUDIT_OUTBOX_MAX);
    expect(sent[0]!.outcome).toBe('r2');
    expect(sent[sent.length - 1]!.outcome).toBe('x2');

    outbox.coreGone();
    for (let i = 0; i < AUDIT_OUTBOX_MAX + 1; i++) outbox.add({ kind: 'lock', outcome: `s${i}` });
    expect(logs).toEqual([DROP_LINE, DROP_LINE]);
  });

  it('the cap is 100', () => {
    expect(AUDIT_OUTBOX_MAX).toBe(100);
  });

  it('takes each row time from now, falling back to the system clock if now throws', () => {
    const sent: AuditMessage[] = [];
    const times = [5, 9];
    const outbox = createAuditOutbox({ send: (m) => void sent.push(m), now: () => times.shift()! });
    outbox.coreReady();
    outbox.add({ kind: 'lock', outcome: 'a' });
    outbox.add({ kind: 'lock', outcome: 'b' });
    expect(sent.map((m) => m.atMs)).toEqual([5, 9]);

    const before = Date.now();
    const broken = createAuditOutbox({
      send: (m) => void sent.push(m),
      now: () => {
        throw new Error('clock');
      },
    });
    broken.coreReady();
    broken.add({ kind: 'lock', outcome: 'c' });
    expect(sent[2]!.atMs).toBeGreaterThanOrEqual(before);
  });

  it('takes the system clock for a now that answers something that is not a finite number', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, '123', undefined, null]) {
      const sent: AuditMessage[] = [];
      const outbox = createAuditOutbox({ send: (m) => void sent.push(m), now: () => bad as unknown as number });
      outbox.coreReady();
      const before = Date.now();
      outbox.add({ kind: 'lock', outcome: 'a' });
      const after = Date.now();
      expect(typeof sent[0]!.atMs).toBe('number');
      expect(sent[0]!.atMs).toBeGreaterThanOrEqual(before);
      expect(sent[0]!.atMs).toBeLessThanOrEqual(after);
    }
  });

  it('gives an empty code as it is, and a code that is not empty', () => {
    const { outbox, sent } = setup();
    outbox.coreReady();
    outbox.add({ kind: 'lock', outcome: 'a', code: '' });
    outbox.add({ kind: 'lock', outcome: 'b', code: 'x' });
    expect('code' in sent[0]!).toBe(true);
    expect(sent[0]!.code).toBe('');
    expect(sent[1]!.code).toBe('x');
  });

  it('a send that adds a row from inside the send does not send a row twice', () => {
    const sent: AuditMessage[] = [];
    let calls = 0;
    // eslint-disable-next-line prefer-const
    let outbox: ReturnType<typeof createAuditOutbox>;
    outbox = createAuditOutbox({
      send: (m) => {
        calls++;
        if (m.outcome === 'a' && calls === 1) outbox.add({ kind: 'lock', outcome: 'b' });
        sent.push(m);
      },
    });
    outbox.coreReady();
    outbox.add({ kind: 'lock', outcome: 'a' });
    expect(sent.map((m) => m.outcome)).toEqual(['a', 'b']);
    expect(calls).toBe(2);
    expect(outbox.pending()).toBe(0);
  });

  it('after a send that throws, later rows are kept (not sent) until the next coreReady', () => {
    let calls = 0;
    const sent: AuditMessage[] = [];
    const outbox = createAuditOutbox({
      send: (m) => {
        calls++;
        if (calls === 1) throw new Error('gone');
        sent.push(m);
      },
    });
    outbox.coreReady();
    outbox.add({ kind: 'lock', outcome: 'a' });
    outbox.add({ kind: 'lock', outcome: 'b' });
    expect(calls).toBe(1);
    expect(sent).toEqual([]);
    expect(outbox.pending()).toBe(2);
    outbox.coreReady();
    expect(sent.map((m) => m.outcome)).toEqual(['a', 'b']);
  });

  it('after a send that answers false, later rows are kept (not sent) until the next coreReady', () => {
    let calls = 0;
    const sent: AuditMessage[] = [];
    const outbox = createAuditOutbox({
      send: (m) => {
        calls++;
        if (calls === 1) return false;
        sent.push(m);
        return true;
      },
    });
    outbox.coreReady();
    outbox.add({ kind: 'lock', outcome: 'a' });
    outbox.add({ kind: 'lock', outcome: 'b' });
    expect(calls).toBe(1);
    expect(sent).toEqual([]);
    expect(outbox.pending()).toBe(2);
    outbox.coreReady();
    expect(sent.map((m) => m.outcome)).toEqual(['a', 'b']);
  });

  it('a throwing log does not stop the outbox', () => {
    const sent: AuditMessage[] = [];
    const outbox = createAuditOutbox({
      send: (m) => void sent.push(m),
      log: () => {
        throw new Error('log');
      },
    });
    for (let i = 0; i < AUDIT_OUTBOX_MAX + 1; i++) outbox.add({ kind: 'lock', outcome: `r${i}` });
    expect(() => outbox.coreReady()).not.toThrow();
    expect(sent).toHaveLength(AUDIT_OUTBOX_MAX);
  });
});
