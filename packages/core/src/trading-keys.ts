/**
 * The keys the core holds for orders (docs/order-entry.md; docs/stopping.md, "Keys are production's"; KaDesk's decision 21 point 1).
 *
 * Main sends `{ type: 'keys', read, trading, subaccount?, canMove?, cancelsOnly? }` when the core is ready and again whenever a key or the subaccount changes or is removed.
 * The live feed takes the read key on its own path (`live.setReadKey`); this holder takes both keys for the order client: the read key to sign
 * order reads, the trading key to sign order writes. Each `set` replaces both keys and the subaccount together, and `null` (or a missing
 * `trading` field) clears a key.
 *
 * It also holds the TRADING ACCOUNT, the one account the core trades in (KaDesk's decisions 54 point 2, 56 point 2, 57, 59 point 1): `account()`. It is the
 * message's `subaccount` when that is an integer from 1 to 63 (the subaccount the trading key is restricted to, from the key's metadata).
 * When the message names none (absent or null) it is 0, the primary account: a key's metadata names a subaccount
 * only for a restricted key, and improvedbroccoli makes none (its subaccount steps were left behind at the import; KaDesk's decision 59). A consumer treats undefined as "no account": it refuses to place, and a
 * stop still works without one. A subaccount that is anything else (a string, 0, 64, 1.5, NaN, ...)
 * is a fault in main: it gives undefined and logs a fixed phrase, and BOTH keys are kept (the trading key still follows its own rules below).
 * An undefined account already refuses every order and every order group, so dropping the trading key too would add no safety, and it would
 * stop the core's own cancels (the sweep's batch cancel, the never-flip guard's and the ticket's), which need the key and not the account:
 * resting orders in a subaccount must stay cancellable when main's subaccount is garbled. Before the first message, and after one that
 * could not be read, there is no account either. The account is set in the same `set` as the keys, so a reader never sees a new key with an
 * old account.
 *
 * Memory only: the keys live in two closures' worth of state here, are never logged, never written and never handed on except as signers
 * (`Signer` keeps the private key inside its own closure and offers only `kind` and `sign`). The message is not kept either. A key that is
 * malformed or cannot be loaded is dropped, and a fixed phrase says so: never the key, its ID or the error's text. The shape check and
 * the signing probe are `loadReadKey`'s (`read-signer.ts`), so both keys are held to the same rules.
 *
 * THE MONEY KEY (Kenning's decision 42 point 1). The trading key is the money key when main says so: the message's `canMove` is exactly `true`, which main
 * computes from the key's own stored scopes (`write::trade` and `write::transfer`; `canMove` in `@improvedbroccoli/kalshi-keys`). `moneyKey()` gives the
 * trading key to the code that moves cash only when ALL of these hold: a trading key is held, `canMove` was exactly `true` in the same message, and
 * the account is the primary one (0), not a subaccount. Anything else (false, absent, `"true"`, 1, a message that can't be read, a key that was
 * dropped, a subaccount, no message yet) is no money key, and funding is off. `trading()` is unchanged: a trade-only key still signs orders.
 * `canMove` is replaced with the keys in each `set`, so it can never describe an older key.
 *
 * CANCELS ONLY (the owner's decision, 2026-11-23). Main sends a trading key whose stored access isn't what improvedbroccoli set up (scopes beyond the trading
 * list, or a fingerprint that doesn't match) with `cancelsOnly: true`: the core keeps it for cancels, the sweep, the never-flip guard and the order
 * groups, and places no new order with it. `ordersAllowed()` is true only when a trading key is held and the message's `cancelsOnly` was absent
 * (`undefined`) or exactly `false`: anything else (true, "true", 1, null, an object) is cancels only (fail closed). It is replaced with the keys in each `set`, and
 * `moneyKey()` also requires it. `trading()` is unchanged: cancels still sign with the key.
 *
 * A production trading key is held (Kenning's decision 38). In production, orders go with no switch (decision 41); the gateway refuses
 * only a simulated run or another environment, and this holder doesn't check either.
 */
import type { Environment } from '@improvedbroccoli/protocol';
import { loadReadKey, type ReadKey } from './read-signer';

/** A key as the order client signs with it: the same shape as the read key's (`ReadKey`). */
export interface TradingKey {
  signer: ReadKey['signer'];
  keyId: string;
}

/** Fixed phrases for the core's log, one per problem with the trading key. They never contain the key, its ID or the error's text. */
export const TRADING_KEY_PROBLEM_TEXT: { malformed: string; unusable: string } = {
  malformed: 'the trading key from main has the wrong shape; orders have no trading key',
  unusable: 'the trading key from main cannot be loaded; orders have no trading key',
};

/** Fixed phrases for a read key this holder could not take. (The live feed logs its own, `READ_KEY_PROBLEM_TEXT`, for the same key.) */
export const ACCOUNT_READ_KEY_PROBLEM_TEXT: { malformed: string; unusable: string } = {
  malformed: 'the read key from main has the wrong shape; order reads have no read key',
  unusable: 'the read key from main cannot be loaded; order reads have no read key',
};

/** The fixed phrase for a subaccount from main that is not an integer from 1 to 63 (the account is undefined; the keys are kept). It never contains the value. */
export const SUBACCOUNT_PROBLEM_TEXT = 'the subaccount from main is not a number from 1 to 63; no order or order group is made until main sends a good one';

export interface AccountKeys {
  /**
   * The `keys` message's two keys and its subaccount, all at once. Never throws; a key that is malformed or unusable is dropped (and the other
   * kept), with a fixed phrase logged. A subaccount that is not an integer from 1 to 63 (null and absent apart) gives no account and logs a
   * fixed phrase; it does not touch either key.
   */
  set(msg: { read: unknown; trading: unknown; subaccount?: unknown; canMove?: unknown; cancelsOnly?: unknown; perpsSubaccount?: unknown }): void;
  /** For REST reads (orders): the read key as a signer, or undefined. */
  read(): TradingKey | undefined;
  /** For order writes: the trading key, or undefined. Held whatever the account is. */
  trading(): TradingKey | undefined;
  /**
   * The money key: the trading key, only when main said it can move cash (`canMove` exactly `true`) and the account is the primary (0); else
   * undefined (funding off). Never throws. The mover is the only caller that may use it to move cash.
   */
  moneyKey(): TradingKey | undefined;
  /** Whether the trading key may place new orders: a trading key is held and `cancelsOnly` was absent or exactly false. Never throws. The gateway and the order client ask it. */
  ordersAllowed(): boolean;
  /** Whether `moneyKey()` is held: the same test, for a status line. */
  canMove(): boolean;
  /**
   * The trading account: the subaccount from main (an integer 1 to 63); 0 (the primary), when main names none
   * (KaDesk's decision 59 point 1); undefined when the subaccount is invalid, before the first message and after one that could not be read. An
   * undefined account refuses orders and order groups; it does not take the trading key away, so cancels still work.
   */
  account(): number | undefined;
  /**
   * The app's perps subaccount (decision 50, step 5f-1): the message's `perpsSubaccount` when it is an integer from 1 to 63, else undefined (none: no
   * perps entry and no perps cash move). Set in the same `set` as the keys; it doesn't touch the event side's `account()`. Never throws.
   */
  perpsAccount(): number | undefined;
  /**
   * Whether the trading key may move perps cash (decision 50): exactly true only when a trading key is held, `canMove` was exactly `true` in the same
   * message (the key holds `write::transfer`), and it isn't cancels only. Unlike `canMove()`, it doesn't need the event side's account to be the
   * primary: the perps move is between the perps primary and the app's own perps subaccount. Never throws.
   */
  perpsTransferAllowed(): boolean;
}

/** A subaccount main may name: an integer from 1 to 63 (0 is the primary account, which a key's subaccount never is). */
function isSubaccount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 63;
}

export function createAccountKeys(o: { environment: Environment; log: (line: string) => void }): AccountKeys {
  // A failing logger must not stop a key from being taken or dropped.
  const log = (line: string): void => {
    try {
      o.log(line);
    } catch {
      // the line is only a note
    }
  };
  let readKey: TradingKey | undefined;
  let tradingKey: TradingKey | undefined;
  let tradingAccount: number | undefined;
  let tradingCanMove = false;
  let tradingOrdersAllowed = false;
  let perpsSubaccount: number | undefined;

  /** One field of the message as a key, or undefined with the phrase logged. `null` is "no key" and logs nothing. */
  function take(value: unknown, phrases: { malformed: string; unusable: string }): TradingKey | undefined {
    const result = loadReadKey(value);
    if (!result.ok) {
      log(phrases[result.problem]);
      return undefined;
    }
    return result.key === null ? undefined : { signer: result.key.signer, keyId: result.key.keyId };
  }

  return {
    set(msg) {
      let nextRead: TradingKey | undefined;
      let nextTrading: TradingKey | undefined;
      let nextAccount: number | undefined;
      let nextCanMove = false;
      let nextOrdersAllowed = false;
      let nextPerps: number | undefined;
      try {
        // Read as plain fields once: a message that throws when read (a Proxy with a throwing trap) drops both keys and the account.
        const read: unknown = msg.read;
        const trading: unknown = msg.trading ?? null; // a missing `trading` field counts as null
        const subaccount: unknown = msg.subaccount ?? null; // a missing `subaccount` field counts as null
        nextRead = take(read, ACCOUNT_READ_KEY_PROBLEM_TEXT);
        if (subaccount === null) {
          nextAccount = 0; // none named: the primary account (KaDesk's decision 59 point 1)
        } else if (isSubaccount(subaccount)) {
          nextAccount = subaccount;
        } else {
          // A fault in main: no account (so no order and no group); the keys are untouched.
          nextAccount = undefined;
          log(SUBACCOUNT_PROBLEM_TEXT);
        }
        // The trading key follows its own rules, whatever the account is: an undefined account already refuses every order and order group,
        // and the key is what the core's own cancels sign with.
        if (trading === null) {
          nextTrading = undefined;
        } else {
          nextTrading = take(trading, TRADING_KEY_PROBLEM_TEXT);
        }
        // Only a plain `true`, with a trading key that was taken: a key that was dropped can't be a money key.
        // Cancels only: anything but absent or exactly false is fail-closed (a key that was dropped allows nothing either).
        const cancelsOnly: unknown = msg.cancelsOnly;
        nextOrdersAllowed = nextTrading !== undefined && (cancelsOnly === undefined || cancelsOnly === false);
        nextCanMove = nextTrading !== undefined && nextOrdersAllowed && msg.canMove === true;
        // The perps subaccount (decision 50): an integer from 1 to 63, else none. Nothing is logged: none is the normal state before it is made.
        const perps: unknown = msg.perpsSubaccount;
        nextPerps = isSubaccount(perps) ? perps : undefined;
      } catch {
        nextRead = undefined;
        nextTrading = undefined;
        nextAccount = undefined;
        nextCanMove = false;
        nextOrdersAllowed = false;
        nextPerps = undefined;
        log('the keys message could not be read; the core holds no keys');
      }
      readKey = nextRead;
      tradingKey = nextTrading;
      tradingAccount = nextAccount;
      tradingCanMove = nextCanMove;
      tradingOrdersAllowed = nextOrdersAllowed;
      perpsSubaccount = nextPerps;
    },
    read: () => readKey,
    trading: () => tradingKey,
    account: () => tradingAccount,
    ordersAllowed: () => tradingOrdersAllowed && tradingKey !== undefined,
    moneyKey: () => (tradingCanMove && tradingOrdersAllowed && tradingAccount === 0 ? tradingKey : undefined),
    canMove: () => tradingCanMove && tradingOrdersAllowed && tradingAccount === 0 && tradingKey !== undefined,
    perpsAccount: () => perpsSubaccount,
    perpsTransferAllowed: () => tradingCanMove && tradingOrdersAllowed && tradingKey !== undefined,
  };
}
