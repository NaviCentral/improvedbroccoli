/**
 * The IPC handlers behind `window.improvedbroccoli.productionOrders` (KaDesk's decision 51 point 3; Kenning's decision 55), with Electron's parts passed in, so they are tested
 * in Node (`main.ts` wires the real ones). The page reads the state and, after its own confirmation, asks to turn production orders on or off; main acts
 * on the request (the tray works too). Each handler checks its sender first; an untrusted sender, a holder that isn't built yet, or an unexpected throw
 * answers the fixed "not accepted" value (`null`), and a throw logs one fixed phrase, never the error's text. Turning on is refused ('not-allowed')
 * while the app is quitting; turning off is the safe direction and is never refused. Arguments from the page are ignored.
 */
import type { ProductionOrdersState } from '@improvedbroccoli/protocol';
import type { ProductionOrdersHolder } from './production-orders-holder';

export const PRODUCTION_ORDERS_STATE_CHANNEL = 'improvedbroccoli:production-orders:state';
export const PRODUCTION_ORDERS_TURN_ON_CHANNEL = 'improvedbroccoli:production-orders:turn-on';
export const PRODUCTION_ORDERS_TURN_OFF_CHANNEL = 'improvedbroccoli:production-orders:turn-off';
/** Main sends the state to the main window on this channel at every change. */
export const PRODUCTION_ORDERS_BROADCAST_CHANNEL = 'improvedbroccoli:production-orders-state';

export interface ProductionOrdersHandlerDeps<E> {
  /** `ipcMain.handle`. */
  handle: (channel: string, listener: (event: E, ...args: unknown[]) => unknown) => void;
  /** The sender check (see `isTrustedMainEvent` in `url-guard.ts`). */
  isTrusted: (event: E) => boolean;
  /** The setting's holder, or undefined until it is built. */
  holder: () => ProductionOrdersHolder | undefined;
  /** One fixed line per unexpected failure (never the error's text). */
  log?: (line: string) => void;
  /** True once a quit has begun: turning on is refused then. */
  quitting: () => boolean;
}

/** Registers the handlers behind `window.improvedbroccoli.productionOrders`: the state, turn on and turn off. */
export function registerProductionOrdersHandlers<E>({ handle, isTrusted, holder, log, quitting }: ProductionOrdersHandlerDeps<E>): void {
  const logFixed = (channel: string): void => {
    try {
      log?.(`${channel} failed unexpectedly`);
    } catch {
      // a logger that throws must not change the answer
    }
  };

  handle(PRODUCTION_ORDERS_STATE_CHANNEL, (e): ProductionOrdersState | null => {
    try {
      if (!isTrusted(e)) return null;
      const h = holder();
      if (!h) return null;
      return h.state();
    } catch {
      logFixed(PRODUCTION_ORDERS_STATE_CHANNEL);
      return null;
    }
  });

  handle(PRODUCTION_ORDERS_TURN_ON_CHANNEL, async (e): Promise<'on' | 'not-allowed' | 'not-saved' | 'busy' | null> => {
    try {
      if (!isTrusted(e)) return null;
      const h = holder();
      if (!h) return null;
      if (quitting()) return 'not-allowed';
      const answer = await h.turnOn();
      // 'cancelled' and 'not-asked' (the holder's own confirmation, which the page's replaces) are never an 'on': not allowed
      return answer === 'on' || answer === 'not-saved' || answer === 'busy' ? answer : 'not-allowed';
    } catch {
      logFixed(PRODUCTION_ORDERS_TURN_ON_CHANNEL);
      return null;
    }
  });

  handle(PRODUCTION_ORDERS_TURN_OFF_CHANNEL, async (e): Promise<'off' | 'not-saved' | null> => {
    try {
      if (!isTrusted(e)) return null;
      const h = holder();
      if (!h) return null;
      return await h.turnOff();
    } catch {
      logFixed(PRODUCTION_ORDERS_TURN_OFF_CHANNEL);
      return null;
    }
  });
}
