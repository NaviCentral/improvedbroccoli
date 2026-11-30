import { describe, expect, it } from 'vitest';
import { RestartPolicy } from './restart-policy';

function policy(opts: ConstructorParameters<typeof RestartPolicy>[0] = {}) {
  let now = 0;
  const p = new RestartPolicy({ ...opts, now: () => now });
  return { p, at: (ms: number) => void (now = ms) };
}

describe('RestartPolicy', () => {
  it('waits 1 s, 2 s, then 4 s, and then gives up on the fourth crash in a minute', () => {
    const { p } = policy();
    expect(p.next()).toEqual({ action: 'restart', delayMs: 1000 });
    expect(p.next()).toEqual({ action: 'restart', delayMs: 2000 });
    expect(p.next()).toEqual({ action: 'restart', delayMs: 4000 });
    expect(p.next()).toEqual({ action: 'give-up' });
    expect(p.next()).toEqual({ action: 'give-up' });
  });

  it('forgets crashes older than the window', () => {
    const { p, at } = policy();
    p.next();
    p.next();
    p.next();
    at(61_000);
    expect(p.next()).toEqual({ action: 'restart', delayMs: 1000 });
  });

  it('a crash exactly 60 s after the first no longer counts it, but one 1 ms sooner does', () => {
    // The window is open at its far end: a crash older than 60000 ms is forgotten, one exactly 60000 ms old is too.
    const edge = policy();
    edge.p.next(); // t = 0
    edge.at(30_000);
    edge.p.next();
    edge.p.next();
    edge.at(60_000);
    expect(edge.p.next()).toEqual({ action: 'restart', delayMs: 4000 }); // only the two at 30 s still count

    const inside = policy();
    inside.p.next(); // t = 0
    inside.at(30_000);
    inside.p.next();
    inside.p.next();
    inside.at(59_999);
    expect(inside.p.next()).toEqual({ action: 'give-up' }); // all three still count
  });

  it('keeps counting crashes that are inside the window', () => {
    const { p, at } = policy();
    p.next(); // t = 0
    at(30_000);
    p.next();
    at(59_000);
    p.next();
    at(59_500);
    expect(p.next()).toEqual({ action: 'give-up' });
  });

  it('repeats the last delay, and honours its own limits', () => {
    const { p } = policy({ backoffMs: [10, 20], maxRestarts: 4 });
    expect([p.next(), p.next(), p.next(), p.next()].map((d) => (d as { delayMs?: number }).delayMs)).toEqual([10, 20, 20, 20]);
    expect(p.next()).toEqual({ action: 'give-up' });
  });

  it('an explicit undefined does not switch a limit off', () => {
    const { p } = policy({ maxRestarts: undefined, windowMs: undefined, backoffMs: undefined });
    p.next();
    p.next();
    p.next();
    expect(p.next()).toEqual({ action: 'give-up' });
  });
});
