import { describe, expect, it } from 'vitest';
import { make, server, signer, sleep, until, useFeedServer } from './feed-test-support';

useFeedServer();

// LiveFeed.silentMs(): how long since Kalshi was last heard on the connection (a message or a ping), the order gateway's freshness check
// (step 9c-ii, KaDesk's decision 41 point 1). Everything here is synthetic.

describe('silentMs', () => {
  const START = 1_000_000_000_000;

  /** A feed on a clock the test moves by hand. The silence limit is out of reach, so moving the clock never ends the connection. */
  function onClock(extra: Parameters<typeof make>[0] = {}) {
    const clock = { ms: START };
    const ctx = make({ now: () => clock.ms, signNow: () => Date.now(), pingTimeoutMs: 1e12, ...extra });
    return { ...ctx, clock };
  }

  /** Live, with the fake's pings off and any ping already on its way delivered: the clock alone decides what silentMs says. */
  async function quiet() {
    const ctx = onClock();
    ctx.f.setKey(signer());
    await until(() => ctx.f.currentState === 'live', 'live');
    server.pinging = false;
    await sleep(100); // a ping sent before the switch has arrived by now (the clock has not moved, so it set the same time)
    return ctx;
  }

  it('is undefined before any key, and does not read the clock', () => {
    const { f } = onClock();
    expect(f.currentState).toBe('no-key');
    expect(f.silentMs()).toBeUndefined();
  });

  it('is undefined while connecting, before the connection is open', () => {
    const { f } = onClock();
    f.setKey(signer());
    expect(f.currentState).not.toBe('live'); // the socket cannot be open in the same tick as the connect
    expect(f.silentMs()).toBeUndefined();
  });

  it('is 0 when the feed has just gone live, and grows with the clock while nothing is heard', async () => {
    const { f, clock } = await quiet();
    expect(f.silentMs()).toBe(0);
    clock.ms += 250;
    expect(f.silentMs()).toBe(250);
    clock.ms += 750;
    expect(f.silentMs()).toBe(1000);
    clock.ms += 60_000;
    expect(f.silentMs()).toBe(61_000);
    expect(f.currentState).toBe('live'); // the number does not end the connection by itself
  });

  it('goes back to 0 when a message arrives', async () => {
    const { f, clock } = await quiet();
    clock.ms += 5_000;
    expect(f.silentMs()).toBe(5_000);
    server.pushRaw(JSON.stringify({ type: 'something_new', msg: {} })); // a kind the feed does not use: it still proves Kalshi is there
    await until(() => f.silentMs() === 0, 'the silence to reset on a message');
    clock.ms += 300;
    expect(f.silentMs()).toBe(300); // and counts again from there
  });

  it('goes back to 0 when a ping arrives, with no message at all', async () => {
    const { f, clock, data } = await quiet();
    clock.ms += 5_000;
    expect(f.silentMs()).toBe(5_000);
    server.pinging = true; // the fake pings every 40 ms
    await until(() => f.silentMs() === 0, 'the silence to reset on a ping');
    server.pinging = false;
    expect(data).toEqual([]); // nothing but pings was sent
    await sleep(100);
    clock.ms += 400;
    expect(f.silentMs()).toBe(400);
  });

  it('is undefined while reconnecting after the socket closed', async () => {
    const { f, clock } = onClock({ backoffBaseMs: 5_000, backoffMaxMs: 5_000 });
    f.setKey(signer());
    await until(() => f.currentState === 'live', 'live');
    server.pinging = false;
    await sleep(100);
    clock.ms += 1_000;
    expect(f.silentMs()).toBe(1_000);
    server.disconnectAll();
    await until(() => f.currentState === 'reconnecting', 'the loss to be noticed');
    expect(f.silentMs()).toBeUndefined();
    await sleep(100);
    expect(f.currentState).toBe('reconnecting'); // still waiting out the backoff
    expect(f.silentMs()).toBeUndefined();
  });

  it('starts from 0 again in a new session after a reconnect, not from the old session\'s last sign of life', async () => {
    const { f, clock } = onClock({ backoffBaseMs: 100, backoffMaxMs: 100 });
    f.setKey(signer());
    await until(() => f.currentState === 'live', 'live');
    server.pinging = false;
    await sleep(100);
    clock.ms += 10_000;
    expect(f.silentMs()).toBe(10_000);
    server.disconnectAll();
    await until(() => f.currentState === 'reconnecting', 'the loss to be noticed');
    expect(f.silentMs()).toBeUndefined();
    await until(() => f.currentState === 'live', 'live in the new session');
    expect(f.silentMs()).toBe(0);
  });

  it('is undefined once the feed is stopped, and stays so', async () => {
    const { f, clock } = await quiet();
    expect(f.silentMs()).toBe(0);
    f.stop();
    expect(f.silentMs()).toBeUndefined();
    clock.ms += 1_000;
    expect(f.silentMs()).toBeUndefined();
    server.pinging = true;
    await sleep(100);
    expect(f.silentMs()).toBeUndefined();
  });

  it('is undefined once the key is taken away', async () => {
    const { f } = await quiet();
    expect(f.silentMs()).toBe(0);
    f.setKey(null);
    expect(f.currentState).toBe('no-key');
    expect(f.silentMs()).toBeUndefined();
  });
});
