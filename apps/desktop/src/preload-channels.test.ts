import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ALERT_CHANNEL } from './alert';
import { CAPS_LIFT_BROADCAST_CHANNEL, CAPS_LIFT_LIFT_CHANNEL, CAPS_LIFT_RESTORE_CHANNEL, CAPS_LIFT_STATE_CHANNEL } from './caps-lift-ipc';
import { PAUSE_BROADCAST_CHANNEL, PAUSE_STATE_CHANNEL } from './pause-state';
import { PRODUCTION_ORDERS_BROADCAST_CHANNEL, PRODUCTION_ORDERS_STATE_CHANNEL, PRODUCTION_ORDERS_TURN_OFF_CHANNEL, PRODUCTION_ORDERS_TURN_ON_CHANNEL } from './production-orders-ipc';
import { TRADING_LOCK_BROADCAST_CHANNEL, TRADING_LOCK_LOCK_CHANNEL, TRADING_LOCK_STATE_CHANNEL, TRADING_LOCK_UNLOCK_CHANNEL } from './trading-lock-ipc';

// The preload runs sandboxed and can't import main's modules, so it types its channel strings literally. Nothing in the type
// system ties them to main's constants, so this test reads preload.ts's source text and checks that each channel string the
// pause, trading-lock, production-orders and caps-lift bridges use equals main's constant: a renamed constant can't leave the page on a dead channel.
const preload = readFileSync(new URL('./preload.ts', import.meta.url), 'utf8');

/** The text of `const <name>: ... = { ... };` in the preload: from the declaration to the first closing `};` at the bridge's indent. */
function bridgeBlock(name: string): string {
  const start = preload.indexOf(`const ${name}:`);
  expect(start, `preload.ts declares ${name}`).toBeGreaterThanOrEqual(0);
  expect(preload.indexOf(`const ${name}:`, start + 1), `preload.ts declares ${name} once`).toBe(-1);
  const end = preload.indexOf('\n  };', start);
  expect(end, `${name}'s block ends`).toBeGreaterThan(start);
  return preload.slice(start, end);
}

function channelsIn(block: string): string[] {
  return [...block.matchAll(/'(improvedbroccoli:[^']*)'/g)].map((m) => m[1] as string);
}

describe('the preload keeps the same channel strings as main', () => {
  it.each([
    ['tradingLock', TRADING_LOCK_STATE_CHANNEL, TRADING_LOCK_BROADCAST_CHANNEL, [TRADING_LOCK_LOCK_CHANNEL, TRADING_LOCK_UNLOCK_CHANNEL]],
    ['pause', PAUSE_STATE_CHANNEL, PAUSE_BROADCAST_CHANNEL, []],
    ['productionOrders', PRODUCTION_ORDERS_STATE_CHANNEL, PRODUCTION_ORDERS_BROADCAST_CHANNEL, [PRODUCTION_ORDERS_TURN_ON_CHANNEL, PRODUCTION_ORDERS_TURN_OFF_CHANNEL]],
    ['capsLift', CAPS_LIFT_STATE_CHANNEL, CAPS_LIFT_BROADCAST_CHANNEL, [CAPS_LIFT_LIFT_CHANNEL, CAPS_LIFT_RESTORE_CHANNEL]],
  ])("the %s bridge asks on main's state channel, listens on its broadcast channel and invokes main's action channels", (name, stateChannel, broadcastChannel, actionChannels) => {
    const block = bridgeBlock(name);
    expect(block).toContain(`ipcRenderer.invoke('${stateChannel}')`);
    expect(block).toContain(`subscribe<`);
    expect(block).toMatch(new RegExp(`subscribe<[^>]+>\\('${broadcastChannel}'`));
    for (const channel of actionChannels) expect(block).toContain(`ipcRenderer.invoke('${channel}')`);
    // Nothing else: a further channel string in the bridge would be one this test doesn't tie to main.
    expect(channelsIn(block).sort()).toEqual([stateChannel, broadcastChannel, ...actionChannels].sort());
  });

  it('every keys channel the preload uses is one main registers', () => {
    const block = bridgeBlock('keys');
    const ipc = readFileSync(new URL('./key-ipc.ts', import.meta.url), 'utf8');
    for (const channel of channelsIn(block).filter((c) => c.startsWith('improvedbroccoli:keys:'))) expect(ipc, channel).toContain(`'${channel}'`);
  });

  it('the page-driven bridges only invoke (no fire-and-forget send), and are exposed on the bridge', () => {
    for (const name of ['tradingLock', 'productionOrders', 'capsLift']) {
      expect(bridgeBlock(name), name).not.toMatch(/ipcRenderer\.send/);
      expect(preload, name).toMatch(new RegExp(`const bridge: ImprovedbroccoliBridge = \\{[^}]*\\b${name}\\b[^}]*\\};`));
    }
  });
});

describe("the preload's alert call", () => {
  it("sends on main's alert channel, only 'interrupt' or 'quiet', and is exposed beside the bridge exactly once", () => {
    expect(preload).toContain(`ipcRenderer.send('${ALERT_CHANNEL}', kind === 'interrupt' ? 'interrupt' : 'quiet')`);
    expect(preload.split(`ipcRenderer.send('${ALERT_CHANNEL}'`)).toHaveLength(2);
    expect(preload.split("exposeInMainWorld('improvedbroccoli', { ...bridge, alert, zoom })")).toHaveLength(2);
    expect(preload.split('exposeInMainWorld(')).toHaveLength(2);
  });
});
