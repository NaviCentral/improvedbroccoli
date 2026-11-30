// Main's wiring of the owner's production-orders setting (step 11b, KaDesk's decision 51 point 3; Kenning's decision 55: the page's widget turns it on and off, after its own confirmation, and
// main acts on the request). The holder, the store, the IPC handlers and the audit rows each have their own tests; these read main.ts's source (it needs Electron), comments left out,
// to pin what no unit test reaches: that main builds the holder once for the run's environment and loads it before the core starts, tells the core after `init` and at every change
// (and only a plain true as on), gives the holder a confirmation that answers yes (the page has asked already), registers the handlers with the quit check, never turns it on or off
// itself, and stops and flushes it at quit. A dropped call would leave every unit test green.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** Source text without its comments (the scanner of kill-switch-ipc.test.ts: it knows '...', "..." and `...` strings, block and line comments). */
function stripComments(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    const next = src[i + 1];
    if (c === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 2;
    } else if (c === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i++;
    } else if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === '\\' ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out.replace(/[ \t]+$/gm, '');
}

const MAIN = stripComments(readFileSync(new URL('./main.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n'));

/** The text from `start` to the first `end` after it. */
function between(start: string, end: string): string {
  const from = MAIN.indexOf(start);
  expect(from, `"${start}" is in main.ts`).toBeGreaterThanOrEqual(0);
  expect(MAIN.indexOf(start, from + 1), `"${start}" is in main.ts once`).toBe(-1);
  const to = MAIN.indexOf(end, from + start.length);
  expect(to, `"${end}" follows "${start}"`).toBeGreaterThan(from);
  return MAIN.slice(from, to);
}

const count = (re: RegExp): number => MAIN.match(re)?.length ?? 0;

describe("main's production-orders holder", () => {
  // Ends at the listener, not at the assignment below: a changed assignment must fail a test, not make this slice fail while the file is collected.
  const build = between('const ordersHolder = createProductionOrdersHolder({', 'ordersHolder.onChange((state) => {');

  it('is built once, for the run\'s environment and simulated state, with the store of its own file beside the other saved settings', () => {
    expect(count(/createProductionOrdersHolder\(/g)).toBe(1);
    expect(count(/createProductionOrdersStore\(/g)).toBe(1);
    expect(build).toMatch(/\n {6}environment,\n {6}synthetic,\n/);
    expect(build).toContain("store: createProductionOrdersStore({ io: createNodeLatchFileIo(), dir: app.getPath('userData'), synthetic }),");
  });

  it('is given a confirmation that answers yes (the page asks its own first, Kenning\'s decision 55) and the audit log', () => {
    expect(build).toContain('confirm: () => Promise.resolve(true),');
    expect(MAIN).not.toContain('confirmProductionOrdersOn');
    expect(build).toContain('audit: createProductionOrdersAudit((r) => auditOutbox.add(r)),');
  });

  it('is built after the trading lock\'s load and loaded before the kill switch, the keys, the window and the core start', () => {
    const load = MAIN.indexOf('await ordersHolder.load();');
    expect(load).toBeGreaterThan(MAIN.indexOf('await lockHolder.loadAtStart();'));
    expect(MAIN.indexOf('createProductionOrdersHolder({')).toBeLessThan(load);
    expect(load).toBeLessThan(MAIN.indexOf('createKillSwitch({'));
    expect(load).toBeLessThan(MAIN.indexOf('startDesktopKeys({'));
    expect(load).toBeLessThan(MAIN.indexOf('createWindow();'));
    expect(load).toBeLessThan(MAIN.indexOf('supervisor.start();'));
    expect(count(/ordersHolder\.load\(\)/g)).toBe(1);
  });

  it('a latch at start still holds orders back when a saved on starts it on (fluffyfiesta\'s decision 15, cut 6): the latch is loaded first, the core starts latched until told, and hears the latch first', () => {
    // The latch is loaded before the production-orders holder is built or loaded, and the core starts only after both.
    const latchLoad = MAIN.indexOf('await holder.loadAtStart();');
    expect(latchLoad).toBeGreaterThanOrEqual(0);
    expect(latchLoad).toBeLessThan(MAIN.indexOf('createProductionOrdersHolder({'));
    expect(MAIN.indexOf('await ordersHolder.load();')).toBeLessThan(MAIN.indexOf('supervisor.start();'));
    // The core's init carries the latch, latched while main has none built.
    expect(between("type: 'init',", '}')).toContain('latched: latchHolder?.isLatched() ?? true,');
    // At the core's ready the latch goes first, latched while main has none built, then the trading lock, then the setting.
    const ready = between("case 'ready':", "case 'storage':");
    expect(ready).toContain("supervisor.send({ type: 'latch', latched: latchHolder?.isLatched() ?? true });");
    expect(ready.indexOf("type: 'latch'")).toBeLessThan(ready.indexOf("type: 'production-orders'"));
  });

  it('starts nothing when a quit began during its load', () => {
    expect(between('await ordersHolder.load();', 'const groupCalls')).toMatch(
      /if \(quitBegun\(\)\) \{\s*console\.log\('\[main\] a quit began during the production orders load; starting nothing'\);\s*return;\s*\}/,
    );
  });

  it('is kept in one place that the page\'s handler reads at each request (null until built)', () => {
    expect(MAIN).toMatch(/let productionOrdersHolder: ProductionOrdersHolder \| undefined;/);
    // the page, the core and the tray read the one holder main built: it is assigned once, and to that holder
    expect(count(/\bproductionOrdersHolder = /g)).toBe(1);
    expect(build).toContain('\n    productionOrdersHolder = ordersHolder;\n');
    expect(count(/registerProductionOrdersHandlers\(/g)).toBe(1);
    const reg = between('registerProductionOrdersHandlers({', '});');
    expect(reg).toContain('handle: (channel, listener) => ipcMain.handle(channel, listener),');
    expect(reg).toContain('isTrusted: trusted,');
    expect(reg).toContain('holder: () => productionOrdersHolder,');
  });
});

describe('what main tells the core and the page', () => {
  it('sends the setting after init, at the core\'s ready, as on only for a plain true (off while main has none built)', () => {
    const ready = between("case 'ready':", "case 'storage':");
    expect(ready).toContain("supervisor.send({ type: 'production-orders', on: productionOrdersHolder?.state().on === true });");
    // after the latch and the trading lock, before the audit rows
    expect(ready.indexOf("type: 'trading-lock'")).toBeLessThan(ready.indexOf("type: 'production-orders'"));
    expect(ready.indexOf("type: 'production-orders'")).toBeLessThan(ready.indexOf('auditOutbox.coreReady()'));
  });

  it('sends it at a change, once per change of `on` (a change of `saving` alone tells the core nothing), as on only for a plain true', () => {
    const change = between('ordersHolder.onChange((state) => {', 'await ordersHolder.load();');
    expect(change).toMatch(/if \(state\.on !== ordersToldCore\) \{\s*ordersToldCore = state\.on;\s*try \{\s*supervisor\.send\(\{ type: 'production-orders', on: state\.on === true \}\);/);
    expect(count(/type: 'production-orders'/g)).toBe(2); // the ready and the change: nowhere else
  });

  it('sends the state to the page on the broadcast channel, guarded, and gives the tray nothing (Kenning\'s decision 55)', () => {
    const change = between('ordersHolder.onChange((state) => {', 'await ordersHolder.load();');
    expect(change).toMatch(/try \{\s*liveWindow\(\)\?\.webContents\.send\(PRODUCTION_ORDERS_BROADCAST_CHANNEL, state\);\s*\} catch \{/);
    expect(MAIN).not.toContain('updateProductionOrders');
  });
});

describe('the page, not main, turns the setting on and off', () => {
  it('the tray has no production-orders items, and main has no confirmation flow, box or call of its own to turn it on or off', () => {
    const made = between('tray = createKillSwitchTray({', "console.log('[main] the tray could not be set up;");
    expect(made).not.toMatch(/turnOnProductionOrders|turnOffProductionOrders/);
    expect(MAIN).not.toMatch(/turnOnProductionOrdersAfterConfirm|productionOrdersBox|createProductionOrdersBox|abortProductionOrdersDialog|production-orders-box/);
    expect(count(/\.turnOn\(\)/g)).toBe(0);
    expect(count(/\.turnOff\(\)/g)).toBe(0);
  });

  it('the handlers are registered with the quit check, so no request is acted on once a quit has begun', () => {
    expect(between('registerProductionOrdersHandlers({', '});')).toContain('quitting: () => quitBegun(),');
  });

  it('no quit path has a production orders box to close', () => {
    expect(between('function beginShutdown(reason: ShutdownReason): void {', 'void coordinator.request(reason);')).not.toMatch(/abortProductionOrdersDialog/);
    expect(between('function startUserQuit(): boolean {', 'void waitForFlush(')).not.toMatch(/abortProductionOrdersDialog/);
  });
});

describe('the quit', () => {
  it('stops the holder and writes an unsaved off at quit, guarded, before the latch\'s last save', () => {
    const release = between('function releaseWhatIsHeld(): void {', 'const coordinator = new ShutdownCoordinator({');
    expect(release).toMatch(
      /try \{\s*productionOrdersHolder\?\.stop\(\);\s*productionOrdersHolder\?\.flushOnQuit\(\);\s*\} catch \{\s*console\.log\('\[main\] could not stop or save the production orders setting'\);\s*\}/,
    );
    expect(release.indexOf('productionOrdersHolder?.flushOnQuit()')).toBeLessThan(release.indexOf('latchHolder?.flushOnQuit()'));
    expect(release.indexOf('productionOrdersHolder?.stop()')).toBeLessThan(release.indexOf('productionOrdersHolder?.flushOnQuit()'));
  });
});
