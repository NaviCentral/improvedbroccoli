/**
 * The keys, as main manages them (docs/desktop.md, "Keys"). Everything that touches Electron is injected, so the logic is tested
 * without it.
 *
 * One service per run, for that run's environment (production): it is told the environment and checks it against the
 * `http` it is given (it throws if they differ), the keys it stores and sets up are that environment's (one environment per run;
 * keys are held per environment), and every confirmation it asks for names it.
 *
 * - Keeps NO key in memory: the read key is decrypted for the moment it is sent to the core (at start, after a core restart,
 *   after a change) and dropped. The trading key is too: decrypted for the moment it is sent to the core (KaDesk's decision 21
 *   point 1), and dropped (in production the orders are live, decision 41: no switch).
 *   `orderGroupCall` decrypts the trading key for each
 *   order-group trigger or reset call main makes, and drops it when the call ends (KaDesk's decision 30 point 5); it
 *   is the only use main makes of it (the IDs of the old keys, for a replace, come from their own small file).
 * - The status the page sees (`KeyStatus`) has a capability, 4-character fingerprints, the attestation date and a fixed
 *   phrase about any problem: nothing that can sign, and no Kalshi text.
 * - Bootstrap and removal are the only ways keys change, and only one of them (or the perps subaccount's one-off action, decision 50) runs at a time. The core is named the subaccount the HELD trading
 *   key is restricted to (its metadata); absent, it trades in the primary account. The retired subaccount steps (KaDesk's decision 59) were left behind at the import.
 * - The core's key monitor, which sends `attestation` reports, is not copied yet, so no report arrives and the status has no
 *   attestation date for now (`onAttestation` handles reports when they do come).
 */
import {
  attestationLevel,
  bootstrapKeys,
  canMove as scopesCanMove,
  canTrade,
  BootstrapError,
  capabilityOf,
  fingerprintOf,
  KeyApiError,
  KeyStoreError,
  makePerpsSubaccount as makePerpsSubaccountOnKalshi,
  PerpsSubaccountError,
  shouldNotify,
  signedCall,
  type AttestationLevel,
  type BootstrapStep,
  type KalshiHttp,
  type KeyKind,
  type KeyStore,
  type KeysMetadata,
  type PerpsSubaccountResult,
  type PerpsSubaccountStep,
  type StoredKey,
} from '@improvedbroccoli/kalshi-keys';
import { loadSigner, type Signer } from '@improvedbroccoli/kalshi-sign';
import {
  type AttestationReport,
  type Environment,
  type KeysOutcome,
  type KeyStatus,
  type MainToCore,
  type PerpsSubaccountOutcome,
} from '@improvedbroccoli/protocol';

/**
 * An order group's ID as main will put it in a route: 1 to 200 letters, digits, hyphens or underscores (Kalshi's IDs are UUID-like). This also
 * refuses `.` and `..`, which a URL parser would collapse, so the signed path could differ from the one sent.
 */
const ORDER_GROUP_ID = /^[A-Za-z0-9_-]{1,200}$/;
/** The 404 codes that mean Kalshi has no such group where the call named: an event group's (on its exchange index)... */
const EVENT_GROUP_NOT_FOUND: ReadonlySet<string> = new Set(['order_group_not_found']);
/** ...and the margin group's in the app's perps subaccount (decision 52's 142a; Kalshi answered `not_found` there at check 5f-2's start). */
const MARGIN_GROUP_NOT_FOUND: ReadonlySet<string> = new Set(['order_group_not_found', 'not_found']);

/** A key as it is handed to the core: its ID and PEM, for the moment of the send only. */
type HandedKey = { keyId: string; pem: string };

/** A problem with what the owner chose (not a private-key file, unreadable), with a fixed phrase that is safe to show. */
export class KeyInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KeyInputError';
  }
}

/** A native confirmation the service asks for; it names the environment so the owner never confirms for the wrong one. */
export type KeyConfirm =
  | { kind: 'remove'; environment: Environment }
  | { kind: 'delete-old'; count: number; environment: Environment }
  /** Before the perps subaccount is made (decision 50): `deletesSetupKey` is the action's own answer, so the box says what it then does with the one-off key. */
  | { kind: 'perps-subaccount'; deletesSetupKey: boolean; environment: Environment };

export interface KeyServiceDeps {
  store: KeyStore;
  http: KalshiHttp;
  /**
   * Wraps the fetch of the order-group calls (`orderGroupCall`) alone, so main's raw recorder can write each trigger and reset after it has returned
   * (KaDesk's decision 65 point 2). It must hand back the answer the fetch would have given, and never delay or throw into the call; a wrapper that throws
   * when it is made is ignored (the call goes on with the plain fetch). Without it nothing is recorded.
   */
  wrapGroupFetch?: (inner: KalshiHttp['fetch']) => KalshiHttp['fetch'];
  /** The run's environment (KaDesk's decision 19). Must be the environment `http` is for: the service checks. */
  environment: Environment;
  sendToCore: (message: MainToCore) => void;
  /** Tells the page the status changed. */
  broadcast: (status: KeyStatus) => void;
  /** Short progress phrases for the page while a bootstrap runs. */
  progress: (phrase: string) => void;
  /**
   * A safety notice: always pops. Returns `false` (or throws) when it could not be shown; the service then does not count it as
   * shown, and the next report tries again.
   */
  notify: (title: string, body: string) => boolean | void;
  /** Native confirmations (the page cannot spoof them). The service fills in the environment. */
  confirm: (what: KeyConfirm) => Promise<boolean>;
  /** Asks for the full-access key's private-key file and returns its text, or null if the owner cancelled. May throw `KeyInputError`. */
  pickKeyFile: () => Promise<string | null>;
  /** Unix seconds. */
  now: () => number;
  log?: (line: string) => void;
  /** In synthetic mode, the throwaway key's ID, shown to the owner so they can type it. */
  syntheticKeyId?: string;
  /**
   * Whether a setup now may make the trading key (KaDesk's decisions 20 and 51 point 5; Kenning's decision 38): production yes. Asked at the start of
   * each setup (after the file is chosen and before Kalshi is called), so a change between two setups is honoured. When it says no,
   * the setup makes the read key alone and the capability is READ-ONLY.
   */
  mayMakeTradingKey: () => boolean;
  /**
   * Whether a setup deletes the full-access key it was given, on Kalshi, as its last step (decision 29): yes against Kalshi, no against the
   * simulated Kalshi (the wiring's `deletesSetupKey`). Asked once at the start of each setup. Left out, or anything but `true`, keeps the key.
   */
  deleteSetupKey?: () => boolean;
  /** Waits between verification attempts in a setup. Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** After the keys could not be READ (a lock held at start-up, say), improvedbroccoli reads them again after this long. Default 10 s. */
  retryAfterMs?: number;
}

/** How many times improvedbroccoli reads the keys again by itself after a read trouble. */
const READ_RETRIES = 3;

const STEP_PHRASES: Record<BootstrapStep, string> = {
  checking: 'Checking the key…',
  'creating-read-key': 'Creating the read key…',
  'creating-trading-key': 'Creating the trading key…',
  verifying: 'Checking the new keys with Kalshi…',
  storing: 'Storing the keys…',
  'removing-old-keys': 'Removing the old keys on Kalshi…',
  'removing-setup-key': 'Deleting the full-access key on Kalshi…',
  done: 'Done.',
};

const BUSY = 'a key change is already running';
const CLOSING = 'improvedbroccoli is closing';
const NOT_READABLE = 'the saved keys could not be read';
const TRADING_NOT_READABLE = 'the trading key could not be read';
/** Shown when the loaded trading key is not the one its saved details list (the key goes for cancels only). */
const TRADING_MISMATCH = 'the trading key does not match its saved details';
const NO_SECURE_STORAGE = 'secure storage is not available';
const FILE_MISSING = 'a saved key file is missing';
/** The phrase `bootstrapKeys` gives for an error it did not expect. */
const SETUP_UNEXPECTED = 'the key setup failed unexpectedly';
const NOTHING_REMOVED = 'Nothing was removed.';
/** A removal whose confirmation could not be shown (the window was destroyed, say). */
const NOTHING_REMOVED_NO_DIALOG = 'Nothing was removed: the confirmation could not be shown.';

/**
 * The perps subaccount's one-off action (decision 50): its steps as the page shows them. The number is saved (`onMade`, which says
 * `PERPS_SAVING`) after `making-subaccount` and before `removing-setup-key`; the library's `done` comes after both.
 */
const SUBACCOUNT_STEP_PHRASES: Record<PerpsSubaccountStep, string> = {
  checking: 'Checking the key…',
  'making-subaccount': 'Making the perps subaccount…',
  'removing-setup-key': 'Deleting the full-access key on Kalshi…',
  done: 'Done.',
};
const PERPS_SAVING = "Saving the perps subaccount's number…";
export const PERPS_SUBACCOUNT_MADE = "improvedbroccoli's perps subaccount is already made";
export const PERPS_NO_READ_KEY = 'set up the keys first: the perps subaccount needs the read key';
export const PERPS_READ_KEY_UNUSABLE = 'the read key could not be read, so nothing was sent';
/** `perps.json` (decision 50, 125a) could not be read: whether one is recorded is not known, so nothing is asked for or sent. */
export const PERPS_RECORD_UNREADABLE = 'the saved perps subaccount number could not be read, so nothing was sent';
/** Every failure of the action leaves the one-off full-access key on Kalshi (the library's `setupKeyLeft`), and so does a Cancel. */
export const PERPS_SETUP_KEY_LEFT = "The full-access key is still on Kalshi: delete it on Kalshi's API keys page, or keep it to try again.";
export const PERPS_NOTHING_SENT = `Nothing was sent: no perps subaccount was made. ${PERPS_SETUP_KEY_LEFT}`;
export const PERPS_NOTHING_SENT_NO_DIALOG = 'Nothing was sent: the confirmation could not be shown.';
/** The phrase for an error `makePerpsSubaccount` did not give itself: nothing says whether Kalshi made one, and one made holds no cash. */
export const PERPS_UNEXPECTED = 'making the perps subaccount failed unexpectedly; one may have been made on Kalshi, holding no cash: trying again is safe';

/** The library's phrase with `PERPS_SETUP_KEY_LEFT` after it, as its own sentence. */
function withSetupKeyLeft(phrase: string): string {
  return `${phrase}${/[.!?]$/.test(phrase) ? '' : '.'} ${PERPS_SETUP_KEY_LEFT}`;
}

/** The one-off actions the quit gate asks about (`runningAction`): the key setup, and the perps subaccount's (decision 50). */
export type KeyAction = 'key-setup' | 'perps-subaccount';

export class KeyService {
  private metadata: KeysMetadata = { version: 1 };
  /** Set when the keys can't be read (encryption unavailable, a file damaged): the page is told, in a fixed phrase. */
  private readProblem: string | null = null;
  /** Set when the information file lists a key whose file is gone. */
  private fileMissing = false;
  /**
   * Set when the metadata lists a trading key (one that may be loaded) and loading it threw at a hand-over: shown to the page in a fixed phrase, retried like a read
   * trouble, and cleared by a later hand-over that loads it (or when no trading key is listed any more). It does not change the capability.
   */
  private tradingProblem: string | null = null;
  private report: AttestationReport | null = null;
  /**
   * When the last safety notice popped, and at what level. Kept in memory only, so a notice repeats at each launch while the
   * date is within 3 days: safety notices always pop, and a repeat is the safe side of that.
   */
  private lastNotify: { at: number; level: AttestationLevel } | null = null;
  private busy = false;
  /** True from the moment a setup starts creating keys on Kalshi until it has stored them (or failed and cleaned up). Not true while the owner is asked about deleting the old keys. */
  private creatingKeys = false;
  /** Which one-off action holds `busy` (a removal is neither): what `runningAction` names while `creatingKeys` is true. */
  private action: KeyAction | null = null;
  /** The app's perps subaccount (decision 50), as `KeyStore.perpsSubaccount()` last read it; null when none is recorded or it can't be read. */
  private perpsNumber: number | null = null;
  /**
   * The last perps subaccount a read gave in this run (decision 52's 142a): the number can't change within a run (a second creation is
   * refused, and a removal keeps `perps.json`), so a later read that fails doesn't take the margin group out of a press. The core's
   * hand-over still goes by `perpsNumber`, failing closed.
   */
  private lastPerpsNumber: number | null = null;
  /** Whether a core is up and waiting for its key. */
  private coreReady = false;
  private readRetries = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  /** Bumped for each hand-over to the core, so a slow read cannot deliver an older key after a newer one. */
  private sendSeq = 0;
  /** Bumped by a removal, so an `init()` that began before it cannot put back what it read (a key now gone). */
  private generation = 0;
  /**
   * True once the first `init()` has finished, whatever it found (keys, none, or a read trouble), or a removal has settled what
   * is stored. Until then `status()` is only the empty default, not what is on the disk, so the page must not be told it
   * (docs/desktop.md, "Keys"): the IPC handler answers "unknown" until this is true.
   */
  private firstReadDone = false;
  /** Set by `beginClosing()` when a quit begins: no new key setup starts after it (docs/desktop.md, "Keys"). */
  private closing = false;

  constructor(private readonly d: KeyServiceDeps) {
    // One environment per run (KaDesk's decision 19; docs/desktop.md, "Keys"): the confirmations name it, so it must be the one the Kalshi calls use.
    if (d.environment !== 'production' || d.http.environment !== d.environment) {
      throw new Error('the key service and its Kalshi calls must be for the same environment');
    }
  }

  /** Whether the keys have been read at least once: before that, `status()` is the empty default and says nothing about the disk. */
  get loaded(): boolean {
    return this.firstReadDone;
  }

  /**
   * A quit has begun: from now on `bootstrap` answers "improvedbroccoli is closing" without asking for a file or calling Kalshi, and a
   * setup that has not yet started creating keys stops before it does (it is re-checked at that moment). A setup already
   * creating keys is not interrupted (the quit gate asks the owner about it); a removal is not affected.
   */
  beginClosing(): void {
    this.closing = true;
  }

  /** Whether quitting now could leave unused keys on Kalshi (between the first key made and the keys stored). */
  get setupInProgress(): boolean {
    return this.creatingKeys;
  }

  /**
   * Which action `setupInProgress` is about, so the quit box names it (quit-gate.ts): the key setup, or the perps subaccount's (decision 50);
   * null when `setupInProgress` is false.
   */
  get runningAction(): KeyAction | null {
    return this.creatingKeys ? (this.action ?? 'key-setup') : null;
  }

  /**
   * The subaccount the core is told it trades in: the held trading key's own metadata `subaccount` (a whole number from 1 to 63) when it has one, else
   * null. The key's metadata decides.
   */
  private get heldSubaccount(): number | null {
    return subaccountOf(this.metadata);
  }

  /** The app's perps subaccount (decision 50) as the store recorded it (its read checks the number), else null. */
  private get perpsSubaccount(): number | null {
    return this.perpsNumber;
  }

  /**
   * The store's perps subaccount number (`perps.json`, decision 50, 125a), or null. One that can't be read is null too, with a fixed line:
   * the status leaves it out and the core gets none, so the reads refuse every perps entry (fail closed).
   */
  private async readPerpsNumber(): Promise<number | null> {
    try {
      return await this.d.store.perpsSubaccount();
    } catch (err) {
      this.note(`the perps subaccount number could not be read (${err instanceof KeyStoreError ? err.kind : 'error'}); the core gets none`);
      return null;
    }
  }

  /**
   * After a read trouble (not a missing file: that does not heal), reads the keys again, up to three times. A lock held by a
   * scan at start-up usually lets go within seconds; without this the strip would stay at KEYS UNAVAILABLE until a restart.
   */
  private scheduleRetry(): void {
    if (this.retryTimer !== undefined || this.readRetries >= READ_RETRIES) return;
    this.readRetries += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.init();
    }, this.d.retryAfterMs ?? 10_000);
    this.retryTimer.unref?.();
  }

  /** Hands the core its keys (or none). A core that is gone must not make the work around it fail. */
  private toCore(read: HandedKey | null, trading: HandedKey | null, subaccount: number | null = null, canMove = false, cancelsOnly = false, perpsSubaccount: number | null = null): void {
    try {
      // `subaccount` goes only when the held trading key's metadata names one; absent, the message names none (the primary account).
      // `canMove: true` goes only with a trading key that can move cash (the money key, Kenning's decision 42); absent means it can't (the core's rule too).
      // `cancelsOnly: true` goes only with a trading key that may be used for cancels only (never with `canMove`); absent means it may place orders.
      // `perpsSubaccount` (decision 50) goes only when one is recorded; absent means none is made.
      this.d.sendToCore({ type: 'keys', read, trading, ...(subaccount === null ? {} : { subaccount }), ...(canMove && trading !== null ? { canMove: true } : {}), ...(cancelsOnly && trading !== null && !canMove ? { cancelsOnly: true as const } : {}), ...(perpsSubaccount === null ? {} : { perpsSubaccount }) });
    } catch {
      this.d.log?.('could not send the keys to the core');
    }
  }

  /** Tells the page the status changed. A page that is gone (a disposed window) must not make the work fail afterwards. */
  private tell(): void {
    try {
      this.d.broadcast(this.status());
    } catch {
      this.d.log?.('could not tell the page');
    }
  }

  /** Whether this setup deletes the full-access key it was given (decision 29). Anything but `true`, or a throw, keeps the key: the owner deletes it. */
  private deletesSetupKey(): boolean {
    try {
      return this.d.deleteSetupKey?.() === true;
    } catch {
      return false;
    }
  }

  /** The rule's answer now (KaDesk's decision 20). Fails closed: anything but `true`, or a rule that throws, counts as no trading key. */
  private mayMakeTradingKey(): boolean {
    try {
      return this.d.mayMakeTradingKey() === true;
    } catch {
      this.note('could not tell whether to make the trading key; making none');
      return false;
    }
  }

  /** Why the keys can't be used, if they can't (a fixed phrase). */
  private get unavailable(): string | null {
    return this.readProblem ?? (this.fileMissing ? FILE_MISSING : null);
  }

  /** The status for the page. The attestation level is computed now, so it moves on as time passes. */
  status(): KeyStatus {
    const now = this.d.now();
    const expiresAt = this.report?.expiresAt ?? null;
    let problem: string | null = this.unavailable ?? this.tradingProblem;
    if (!problem && this.report) problem = this.report.problem ?? (this.report.ok ? null : 'the key check failed');
    return {
      environment: this.d.environment,
      // A trading key that doesn't match its saved details goes to the core for cancels only (the owner's decision, Kenning's D44): the marker says
      // READ-ONLY then too, so what it shows is what improvedbroccoli does.
      capability: this.tradingProblem === TRADING_MISMATCH && this.unavailable === null && capabilityOf(this.metadata, false) === 'trading' ? 'read-only' : capabilityOf(this.metadata, this.unavailable !== null),
      readFingerprint: this.metadata.read?.fingerprint ?? null,
      tradingFingerprint: this.metadata.trading?.fingerprint ?? null,
      attestation: {
        level: attestationLevel(expiresAt, now),
        expiresAt,
        checkedAt: this.report?.checkedAt ?? null,
      },
      problem,
      makesTradingKey: this.mayMakeTradingKey(),
      synthetic: this.d.syntheticKeyId !== undefined,
      syntheticKeyId: this.d.syntheticKeyId ?? null,
      ...(this.perpsSubaccount === null ? {} : { perpsSubaccount: this.perpsSubaccount }),
    };
  }

  /** Reads what is stored (and, if a core is up, hands it the read key). Safe to call again; never throws. */
  async init(): Promise<void> {
    const generation = this.generation;
    let metadata: KeysMetadata = { version: 1 };
    let fileMissing = false;
    let readProblem: string | null = null;
    try {
      metadata = await this.d.store.metadata();
      // The metadata was read: a trading key made by a setup that was cut short, and never listed, is removed now (best effort).
      try {
        await this.d.store.removeUnlistedTradingKey();
      } catch {
        this.d.log?.('could not clean up an unlisted trading key');
      }
      // A key the information file lists but whose file is gone is not a key we have: fail closed, in plain words.
      for (const kind of ['read', 'trading'] as const satisfies readonly KeyKind[]) {
        if (metadata[kind] && !(await this.d.store.has(kind))) fileMissing = true;
      }
    } catch {
      metadata = { version: 1 };
      fileMissing = false;
      readProblem = NOT_READABLE;
    }
    const perpsNumber = await this.readPerpsNumber(); // its own file, read whatever became of the keys' read
    if (generation !== this.generation) return; // the keys were removed while this read ran: what it read is out of date
    this.metadata = metadata;
    this.perpsNumber = perpsNumber;
    if (perpsNumber !== null) this.lastPerpsNumber = perpsNumber;
    this.fileMissing = fileMissing;
    this.readProblem = readProblem;
    this.firstReadDone = true; // set before the broadcast below, so a status asked in answer to it is a real one
    if (!metadata.trading) this.tradingProblem = null; // no trading key listed, so none that can fail to load
    if (!metadata.read) this.report = null; // no read key, so no attestation to show (a removal that failed part-way can leave this)
    this.tell();
    if (this.coreReady) await this.sendKeysToCore(); // also tells the core "no key" if the keys can't be read
    if (this.readProblem !== null || this.tradingProblem !== null) this.scheduleRetry();
    else if (this.retryTimer === undefined) this.readRetries = 0;
  }

  /** The core (re)started and is ready for its settings: it knows no key yet. */
  async onCoreReady(): Promise<void> {
    this.coreReady = true;
    await this.sendKeysToCore();
  }

  /** The core exited: nothing can be sent until it is ready again. */
  onCoreGone(): void {
    this.coreReady = false;
    this.sendSeq += 1; // whatever was being read for it is no longer wanted
  }

  /**
   * Decrypts the keys for the moment it takes to send them, and drops them: the read key, and the trading key if the metadata lists one in
   * production (KaDesk's decision 21 point 1). A trading key that can't be loaded goes as `null` and the read key
   * still goes. Never throws.
   */
  private async sendKeysToCore(): Promise<void> {
    const seq = ++this.sendSeq;
    const send = (read: HandedKey | null, trading: HandedKey | null, subaccount: number | null = this.heldSubaccount, canMove = false, cancelsOnly = false) => {
      if (seq !== this.sendSeq || !this.coreReady) return; // superseded by a newer hand-over, or the core is gone
      // The core is told the subaccount the HELD trading key is restricted to, if any (its metadata; absent means the primary account); with no read key there is nothing to tell.
      // A key that was just loaded names the subaccount read from the store's metadata right before it (`loadTradingKey`), never `this.metadata`,
      // which an `init()` may not have refreshed yet: the core's account always matches the key it is given.
      this.toCore(read, trading, read !== null ? subaccount : null, read !== null && canMove, read !== null && cancelsOnly, read !== null ? this.perpsSubaccount : null);
    };
    if (!this.metadata.read) {
      this.tradingProblem = null;
      send(null, null);
      return;
    }
    try {
      const key = await this.d.store.loadKey('read'); // retries while the keystore may not be ready
      if (seq !== this.sendSeq) return;
      if (key === null) {
        this.fileMissing = true;
        send(null, null);
      } else {
        this.readProblem = null;
        const trading = await this.loadTradingKey(seq); // overtaken while the trading key is read: dropped by `send`
        send(key, trading.key, trading.subaccount, trading.canMove, trading.cancelsOnly);
      }
    } catch (err) {
      if (seq !== this.sendSeq) return;
      this.readProblem = err instanceof KeyStoreError && err.kind === 'unavailable' ? NO_SECURE_STORAGE : NOT_READABLE;
      this.d.log?.(`keys unavailable (${err instanceof KeyStoreError ? err.kind : 'error'})`);
      send(null, null);
      this.scheduleRetry();
    }
    this.tell();
  }

  /**
   * The trading key for the core, for the hand-over numbered `seq`: only in production; only when the metadata lists one; and `null` for anything else, a failure
   * included (it is logged as a fixed phrase, never the error's text). Never throws.
   * A key whose stored scopes aren't the trading list (`canTrade`: a broad `write`, an unknown scope, transfer alone, none), or whose stored fingerprint isn't the loaded key's,
   * is handed over for cancels only (`cancelsOnly`, never `canMove`; the owner's decision of 2026-11-23): the gateway refuses every new order with it, and the marker says
   * READ-ONLY for the scopes. A fingerprint mismatch also shows as a problem and is retried; the scopes case is deliberate and shows none.
   * The subaccount that goes with a key that was loaded is read from the store's metadata right before the key is, so the two are of the same moment
   * (a key stored since `this.metadata` was last refreshed must not go out naming the old key's subaccount);
   * with no key loaded it is the one `this.metadata` names.
   */
  private async loadTradingKey(seq: number): Promise<{ key: HandedKey | null; subaccount: number | null; canMove: boolean; cancelsOnly: boolean }> {
    const none = { key: null, subaccount: this.heldSubaccount, canMove: false, cancelsOnly: false };
    const mayLoad = this.d.environment === 'production';
    if (!mayLoad || !this.metadata.trading) {
      this.tradingProblem = null;
      return none;
    }
    try {
      const listed = await this.d.store.metadata();
      const key = listed.trading ? await this.d.store.loadKey('trading') : null;
      if (seq === this.sendSeq) this.tradingProblem = null; // only the newest hand-over says what is wrong
      if (key === null || !listed.trading) return none;
      const subaccount = subaccountOf(listed);
      // The flag and `canMove` come from the same metadata read as the key (never `this.metadata`, which may be older). The key and the metadata are separate
      // store reads, so a loaded key that is not the one that metadata lists is never paired with that metadata's scopes: it goes for cancels only.
      if (listed.trading.fingerprint !== fingerprintOf(key.keyId)) {
        this.note('the trading key is handed to the core for cancels only (it does not match its saved details)');
        if (seq === this.sendSeq) {
          this.tradingProblem = TRADING_MISMATCH;
          this.scheduleRetry();
        }
        return { key, subaccount, canMove: false, cancelsOnly: true };
      }
      if (!canTrade(listed.trading.scopes)) {
        this.note('the trading key is handed to the core for cancels only (its saved access is not the trading list)');
        return { key, subaccount, canMove: false, cancelsOnly: true };
      }
      return { key, subaccount, canMove: scopesCanMove(listed.trading.scopes), cancelsOnly: false };
    } catch {
      this.note('could not load the trading key; the core gets none');
      if (seq === this.sendSeq) {
        this.tradingProblem = TRADING_NOT_READABLE;
        this.scheduleRetry();
      }
      return none;
    }
  }

  /**
   * What the core found out about the read key and the attestation date. Pops a safety notice when it is due. A report is
   * ignored when no read key is held (after a removal, or before any setup): it can only be about an old key, and must not
   * refill the status or pop a notice (docs/desktop.md, "Keys").
   */
  onAttestation(report: AttestationReport): void {
    if (!this.metadata.read) return;
    this.report = report;
    const now = this.d.now();
    const level = attestationLevel(report.expiresAt, now);
    if (shouldNotify({ level, lastAt: this.lastNotify?.at ?? null, lastLevel: this.lastNotify?.level ?? null, now })) {
      try {
        const shown = this.d.notify(
          level === 'expired' ? 'Location verification expired' : 'Location verification expires soon',
          level === 'expired'
            ? 'Your keys can no longer trade Sports, Elections or Entertainment markets. Verify your location on Kalshi.'
            : 'Verify your location on Kalshi to keep trading Sports, Elections and Entertainment markets.',
        );
        // A notice that could not be shown does not count as shown: the next report tries again.
        if (shown !== false) this.lastNotify = { at: now, level };
      } catch {
        this.d.log?.('could not show the safety notice');
      }
    }
    this.tell();
  }

  async bootstrap(keyId: string): Promise<KeysOutcome> {
    if (this.closing) return { ok: false, message: CLOSING };
    if (this.busy) return { ok: false, message: BUSY };
    this.busy = true;
    this.action = 'key-setup';
    try {
      let pem: string | null;
      try {
        pem = await this.d.pickKeyFile();
      } catch (err) {
        return { ok: false, message: err instanceof KeyInputError ? err.message : 'that file could not be read' };
      }
      if (pem === null) return { ok: false, message: 'No key file was chosen.' };
      // A quit may have begun while the owner chose the file: the quit gate does not count a setup as running until it creates keys.
      if (this.closing) return { ok: false, message: CLOSING };
      const previousKeyIds = await this.previousKeyIds();
      if (this.closing) return { ok: false, message: CLOSING };
      const tradingKey = this.mayMakeTradingKey(); // asked once, here: this setup's answer does not change part-way
      const deleteSetupKey = this.deletesSetupKey();
      let outcome: KeysOutcome;
      try {
        const result = await bootstrapKeys(
          {
            http: this.d.http,
            store: this.d.store,
            now: this.d.now,
            sleep: this.d.sleep,
            progress: (step) => {
              if (step === 'creating-read-key') {
                // The last moment a quit can stop a setup: the quit gate counts one as running only from here, so a quit begun
                // earlier (while the file dialog, the preflight or the first Kalshi check was pending) was not asked about. The
                // throw stops `bootstrapKeys` before its first POST (nothing was made, so nothing is deleted), and the check and
                // the flag are in the same tick, so no quit can fall between them.
                if (this.closing) throw new BootstrapError(CLOSING, step);
                this.creatingKeys = true;
              }
              // Decision 29: a quit while the full-access key is being deleted could leave it on Kalshi with nothing said, so the quit gate
              // asks again for that step; `done` (and the `finally` below) let it go.
              if (step === 'removing-setup-key') this.creatingKeys = true;
              if (step === 'done') this.creatingKeys = false;
              try {
                this.d.progress(STEP_PHRASES[step]);
              } catch {
                /* the page is gone: the setup goes on */
              }
            },
            onStored: async () => {
              this.creatingKeys = false; // the keys are saved: a quit can no longer leave keys nobody holds
              // Hand the core the new keys now, before the owner is asked about deleting the old ones (`init` is not held back by `busy`).
              await this.init();
            },
            confirmDeleteOld: (count) => this.d.confirm({ kind: 'delete-old', count, environment: this.d.environment }),
          },
          {
            keyId: keyId.trim(),
            pem,
            previousKeyIds,
            tradingKey,
            deleteSetupKey,
          },
        );
        this.report = null; // the new key has not been checked by the core yet
        const setupKeyLeft = result.setupKeyDeleted === false;
        if (setupKeyLeft) this.d.log?.('key setup: the full-access key may still be on Kalshi; the owner deletes it there');
        outcome = { ok: true, status: this.status(), oldKeysLeft: result.oldKeysLeft, ...(setupKeyLeft ? { setupKeyLeft: true } : {}) };
      } catch (err) {
        this.d.log?.(`key setup failed (${err instanceof BootstrapError ? err.step : 'error'})`);
        outcome = { ok: false, message: setupMessage(err) };
      } finally {
        this.creatingKeys = false;
      }
      // Whatever happened, what is stored may have changed: read it again, and tell the page and the core.
      await this.init();
      return outcome.ok ? { ...outcome, status: this.status() } : outcome;
    } finally {
      this.action = null;
      this.busy = false;
    }
  }

  async remove(): Promise<KeysOutcome> {
    if (this.busy) return { ok: false, message: BUSY };
    this.busy = true; // held while the confirmation is open: a setup cannot slip in between the question and the answer
    try {
      let confirmed: boolean;
      try {
        confirmed = await this.d.confirm({ kind: 'remove', environment: this.d.environment });
      } catch {
        this.d.log?.('could not ask for the removal confirmation');
        return { ok: false, message: NOTHING_REMOVED_NO_DIALOG }; // `busy` is released below
      }
      if (!confirmed) return { ok: false, message: NOTHING_REMOVED };
      // An `init()` already running read the files before this removal: what it read is out of date whether the removal works or
      // not (a removal that fails part-way may have deleted some files), so it is discarded; the re-read below, after a failure, counts.
      this.generation += 1;
      try {
        await this.d.store.remove();
      } catch {
        await this.init(); // some files may be gone: show what is really there
        return { ok: false, message: 'the keys could not be removed' };
      }
      // The store keeps the recorded perps subaccount through a removal (the account's, not a key's: `perps.json`), so the status does too.
      // It is read again: a removal moves a number still in `keys.json` into `perps.json`.
      this.metadata = { version: 1 };
      this.perpsNumber = await this.readPerpsNumber();
      if (this.perpsNumber !== null) this.lastPerpsNumber = this.perpsNumber;
      this.readProblem = null;
      this.tradingProblem = null;
      this.fileMissing = false;
      this.firstReadDone = true; // the removal settled what is stored (nothing), even if it overtook the first read
      this.report = null;
      this.sendSeq += 1; // calls off a key read in flight: an older read cannot deliver a key, or change the state, after a removal
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
      this.readRetries = 0;
      if (this.coreReady) this.toCore(null, null);
      this.tell();
      return { ok: true, status: this.status() };
    } finally {
      this.busy = false;
    }
  }

  /**
   * The Account tab's one-off action that makes the app's perps subaccount (decision 50, 117a), made as the key setup is. The owner has typed a
   * one-off full-access key's ID (checked at the IPC handler, decision 48): this asks for its file and a native confirm, makes ONE perps
   * subaccount with it (`makePerpsSubaccount`), which saves its number through `onMade` (`KeyStore.setPerpsSubaccount`, 125a) before it deletes
   * the one-off key when the wiring says so (decision 29), and tells the page and the core (`init`). Refused before any dialog while closing or
   * busy, when a subaccount is recorded already or the record can't be read, or with no read key (it signs the listing that decides whether
   * the one-off key is gone). The quit gate counts it as running (`runningAction`: `perps-subaccount`) from the moment it may call Kalshi
   * until the library's `done`, after the number is saved and the one-off key's delete. Logs are fixed phrases: never a key ID or the number.
   */
  async makePerpsSubaccount(keyId: string): Promise<PerpsSubaccountOutcome> {
    if (this.closing) return { ok: false, message: CLOSING };
    if (this.busy) return { ok: false, message: BUSY };
    this.busy = true;
    this.action = 'perps-subaccount';
    try {
      // What is stored now, not what was last read: a number recorded since must refuse, and a store that can't be read refuses too.
      let listed: KeysMetadata;
      try {
        listed = await this.d.store.metadata();
      } catch {
        return { ok: false, message: NOT_READABLE };
      }
      let recorded: number | null;
      try {
        recorded = await this.d.store.perpsSubaccount(); // `perps.json`: damaged, it throws, and is never taken for "none"
      } catch (err) {
        this.note(`perps subaccount: the saved number could not be read (${err instanceof KeyStoreError ? err.kind : 'error'}); nothing was sent`);
        return { ok: false, message: PERPS_RECORD_UNREADABLE };
      }
      if (recorded !== null) return { ok: false, message: PERPS_SUBACCOUNT_MADE };
      if (!listed.read) return { ok: false, message: PERPS_NO_READ_KEY };
      let pem: string | null;
      try {
        pem = await this.d.pickKeyFile();
      } catch (err) {
        return { ok: false, message: err instanceof KeyInputError ? err.message : 'that file could not be read' };
      }
      if (pem === null) return { ok: false, message: 'No key file was chosen.' };
      if (this.closing) return { ok: false, message: CLOSING };
      const deleteSetupKey = this.deletesSetupKey(); // asked once: the box says what the action then does
      let confirmed: boolean;
      try {
        confirmed = await this.d.confirm({ kind: 'perps-subaccount', deletesSetupKey: deleteSetupKey, environment: this.d.environment });
      } catch {
        this.note('could not ask for the perps subaccount confirmation');
        return { ok: false, message: PERPS_NOTHING_SENT_NO_DIALOG };
      }
      if (confirmed !== true) return { ok: false, message: PERPS_NOTHING_SENT };
      if (this.closing) return { ok: false, message: CLOSING };
      let readKey: StoredKey | null;
      try {
        readKey = await this.d.store.loadKey('read'); // decrypted for this action alone, and dropped with it
      } catch {
        readKey = null;
      }
      if (readKey === null) return { ok: false, message: PERPS_READ_KEY_UNUSABLE };
      // The last moment a quit can stop it: the check and the flag are in the same tick, so the quit gate asks about everything after.
      if (this.closing) return { ok: false, message: CLOSING };
      this.creatingKeys = true;
      try {
        let made: PerpsSubaccountResult;
        let saveFailure: string | null = null; // the store's error kind, kept for the log line (the library passes on none of the caller's error)
        try {
          made = await makePerpsSubaccountOnKalshi(
            {
              http: this.d.http,
              progress: (step) => {
                // `done` comes after the number is saved and the one-off key's delete: a quit can no longer leave either behind.
                if (step === 'done') this.creatingKeys = false;
                this.say(SUBACCOUNT_STEP_PHRASES[step]);
              },
              // Saved before the one-off key is deleted (125a): a failure stops the action with `madeButNotSaved`, and the key stays.
              onMade: async (n) => {
                this.say(PERPS_SAVING);
                try {
                  await this.d.store.setPerpsSubaccount(n);
                } catch (err) {
                  saveFailure = err instanceof KeyStoreError ? err.kind : 'error';
                  throw err;
                }
              },
            },
            { keyId: keyId.trim(), pem, readKey, deleteSetupKey },
          );
        } catch (err) {
          this.creatingKeys = false;
          if (!(err instanceof PerpsSubaccountError)) {
            this.note('perps subaccount: failed (error)');
            await this.init(); // shows what is really stored
            return { ok: false, message: PERPS_UNEXPECTED };
          }
          if (err.madeButNotSaved) {
            this.note(`perps subaccount: made on Kalshi, but its number could not be saved (${saveFailure ?? 'error'})`);
            await this.init(); // shows what is really stored
          } else {
            this.note(`perps subaccount: failed (${err.step})${err.mayHaveBeenMade ? '; one may have been made' : ''}`);
          }
          // The library's own fixed phrase (with `mayHaveBeenMade`, that one may have been made, holding no cash), and the one-off key left.
          return { ok: false, message: err.setupKeyLeft ? withSetupKeyLeft(err.phrase) : err.phrase };
        }
        this.creatingKeys = false; // the number is saved: a quit can no longer lose it
        const setupKeyLeft = made.setupKeyDeleted === false;
        if (setupKeyLeft) this.note('perps subaccount: the full-access key may still be on Kalshi; the owner deletes it there');
        this.note('perps subaccount: made and recorded');
        await this.init(); // reads it back, tells the page (`perpsSubaccount` in the status) and hands the core its keys with the number
        return { ok: true, status: this.status(), ...(setupKeyLeft ? { setupKeyLeft: true as const } : {}) };
      } finally {
        this.creatingKeys = false;
      }
    } finally {
      this.action = null;
      this.busy = false;
    }
  }

  /** A progress phrase for the page, which must never make the work fail. */
  private say(phrase: string): void {
    try {
      this.d.progress(phrase);
    } catch {
      /* the page is gone: the work goes on */
    }
  }

  /**
   * One order-group call signed with the trading key, for main's kill switch: a press's triggers and resets, and the start-up reset (KaDesk's decision 30 point 5; docs/stopping.md, "The kill switch"):
   * `PUT /portfolio/order_groups/{id}/trigger` or `/reset`. The trading key is decrypted for this call alone, and
   * dropped when the call ends; it is never kept, and this is the only use main makes of it. Never rejects.
   *
   * It does not wait for `coreReady`, `busy` or `closing`: the kill switch must work during a key change and at quit. A removal running at
   * the same time may make the load fail, which is `'no-key'`. It does not depend on the cached metadata either: it always tries to load the trading
   * key, and a missing or unreadable one is `'no-key'`. Only a 404 with Kalshi's code `order_group_not_found` is `'not-found'` (main counts that as
   * a confirmed trigger); any other 404 (no code, `not_found` for another subaccount, a route that does not exist) is `'failed'`.
   * `exchangeIndex` (a safe integer from 0 to 1000, else `'failed'` with nothing sent) goes in the query as `exchange_index` (Kenning's decision 39).
   * Logs are fixed phrases: never the group, a key, or Kalshi's text.
   */
  async orderGroupCall(action: 'trigger' | 'reset', orderGroupId: string, exchangeIndex: number, signal?: AbortSignal): Promise<'done' | 'not-found' | 'no-key' | 'failed'> {
    try {
      return await this.runOrderGroupCall(action, orderGroupId, exchangeIndex, signal);
    } catch {
      this.note('order group call: failed unexpectedly');
      return 'failed';
    }
  }

  /**
   * The app's perps subaccount for the kill switch (decision 50; `perps.json`): the one read now, else the last one a read gave in this run
   * (a later read that fails keeps it), else null when none was ever read. Main lists the margin group at a press and at the start reset
   * while this is a number, or while the first read hasn't finished (`loaded`: decision 52's 142a). With none, the core gets none and
   * refuses every perps entry, so no order of the app's carries the group.
   */
  perpsSubaccountNow(): number | null {
    return this.perpsSubaccount ?? this.lastPerpsNumber;
  }

  /**
   * The app's margin order group's trigger or reset, for main's kill switch as `orderGroupCall` is for the event groups (decision 52's 142a):
   * `PUT /margin/order_groups/{id}/trigger` or `/reset`, naming the app's perps subaccount (`subaccount`, where the group is made: decision
   * 50's 122a), signed with the trading key, never kept. It answers as `orderGroupCall` does, and never rejects. With no perps subaccount
   * recorded it is `'failed'` with nothing sent. A 404 with Kalshi's code `not_found` or `order_group_not_found` is `'not-found'` (Kalshi
   * answered `not_found` for a margin group it doesn't have in the subaccount named: check 5f-2's start); any other 404 is `'failed'`.
   * Logs are fixed phrases: never the group, the subaccount, a key, or Kalshi's text.
   */
  async marginGroupCall(action: 'trigger' | 'reset', orderGroupId: string, signal?: AbortSignal): Promise<'done' | 'not-found' | 'no-key' | 'failed'> {
    try {
      if (action !== 'trigger' && action !== 'reset') {
        this.note('margin group call: not a known action');
        return 'failed';
      }
      if (typeof orderGroupId !== 'string' || !ORDER_GROUP_ID.test(orderGroupId)) {
        this.note(`margin group ${action}: not a usable order group ID`);
        return 'failed';
      }
      const subaccount = this.perpsSubaccountNow();
      if (subaccount === null || !Number.isInteger(subaccount) || subaccount < 1 || subaccount > 63) {
        this.note(`margin group ${action}: no perps subaccount is recorded`);
        return 'failed';
      }
      return await this.signedGroupPut(
        `margin group ${action}`,
        `/margin/order_groups/${encodeURIComponent(orderGroupId)}/${action}`,
        { subaccount: String(subaccount) },
        MARGIN_GROUP_NOT_FOUND,
        signal,
      );
    } catch {
      this.note('margin group call: failed unexpectedly');
      return 'failed';
    }
  }

  /** The HTTP settings for an order-group call: the plain ones, or with the fetch wrapped for the raw recorder (a wrapper that fails to build is ignored). */
  private groupHttp(): KalshiHttp {
    const wrap = this.d.wrapGroupFetch;
    if (wrap === undefined) return this.d.http;
    try {
      const http = this.d.http;
      return { ...http, fetch: wrap(http.fetch) };
    } catch {
      return this.d.http;
    }
  }

  /** The log, which must never make a call fail. */
  private note(line: string): void {
    try {
      this.d.log?.(line);
    } catch {
      /* a log that fails is not worth a failed call */
    }
  }

  private async runOrderGroupCall(action: 'trigger' | 'reset', orderGroupId: string, exchangeIndex: number, signal?: AbortSignal): Promise<'done' | 'not-found' | 'no-key' | 'failed'> {
    if (action !== 'trigger' && action !== 'reset') {
      this.note('order group call: not a known action');
      return 'failed';
    }
    if (typeof orderGroupId !== 'string' || !ORDER_GROUP_ID.test(orderGroupId)) {
      this.note(`order group ${action}: not a usable order group ID`);
      return 'failed';
    }
    if (typeof exchangeIndex !== 'number' || !Number.isSafeInteger(exchangeIndex) || exchangeIndex < 0 || exchangeIndex > 1000) {
      this.note(`order group ${action}: not a usable exchange index`);
      return 'failed';
    }
    return this.signedGroupPut(
      `order group ${action}`,
      `/portfolio/order_groups/${encodeURIComponent(orderGroupId)}/${action}`,
      { exchange_index: String(exchangeIndex) },
      EVENT_GROUP_NOT_FOUND,
      signal,
    );
  }

  /**
   * One group call's signed `PUT` with the trading key (an event group's or the margin group's): the key loaded for this call alone, an empty
   * JSON body, and Kalshi's answer as the kill switch's words. A 404 whose code is in `notFound` is `'not-found'`; any other 404, a refusal or
   * a call that didn't go through is `'failed'`; a key missing or unusable is `'no-key'`. `label` starts every line.
   */
  private async signedGroupPut(
    label: string,
    path: string,
    query: Record<string, string>,
    notFound: ReadonlySet<string>,
    signal: AbortSignal | undefined,
  ): Promise<'done' | 'not-found' | 'no-key' | 'failed'> {
    if (signal?.aborted) {
      this.note(`${label}: abandoned before it began`);
      return 'failed';
    }
    // Not gated on the cached metadata: if keys.json could not be read, the metadata is empty, and the kill switch must still work.
    let key: HandedKey | null;
    try {
      key = await this.d.store.loadKey('trading');
    } catch {
      this.note(`${label}: the trading key could not be read`);
      return 'no-key';
    }
    if (key === null) {
      this.note(`${label}: no trading key`);
      return 'no-key';
    }
    let signer: Signer;
    try {
      signer = loadSigner(key.pem);
    } catch {
      this.note(`${label}: the trading key could not be used`);
      return 'no-key';
    }
    if (signal?.aborted) {
      this.note(`${label}: abandoned before it was sent`);
      return 'failed';
    }
    try {
      // An empty JSON body, so the request carries `Content-Type: application/json`: Kalshi refused a trigger and a reset sent with no body
      // (400 `invalid_content_type`, seen on 2026-11-18), though its docs mark the body optional.
      await signedCall(this.groupHttp(), { signer, keyId: key.keyId, method: 'PUT', path, query, body: {}, signal });
    } catch (err) {
      if (err instanceof KeyApiError && err.status === 404 && typeof err.code === 'string' && notFound.has(err.code)) {
        this.note(`${label}: Kalshi does not know the group (404)`);
        return 'not-found';
      }
      if (err instanceof KeyApiError && err.status === 404) {
        this.note(`${label}: Kalshi answered 404 (${err.code ?? 'no code'})`);
        return 'failed';
      }
      if (err instanceof KeyApiError && err.status > 0) {
        this.note(`${label}: Kalshi refused it (${err.status}${err.code ? `, ${err.code}` : ''})`);
      } else {
        this.note(`${label}: the call did not go through`);
      }
      return 'failed';
    }
    this.note(`${label}: done`);
    return 'done';
  }

  /** The IDs of the keys improvedbroccoli stored last time, so a replace can offer to delete them. Reads the IDs file, never a private key. */
  private async previousKeyIds(): Promise<string[]> {
    try {
      const ids = await this.d.store.loadKeyIds();
      return [ids.read, ids.trading].filter((id): id is string => typeof id === 'string');
    } catch {
      return []; // unreadable: the setup still finds improvedbroccoli-named keys on Kalshi by name
    }
  }
}

/** The subaccount the trading key listed in `meta` is restricted to (a whole number from 1 to 63), else null. */
function subaccountOf(meta: KeysMetadata): number | null {
  const sub: unknown = meta.trading?.subaccount;
  return typeof sub === 'number' && Number.isInteger(sub) && sub >= 1 && sub <= 63 ? sub : null;
}

/**
 * What the owner sees for a setup that failed: the setup's own fixed phrase (a failure to save the key files has its own,
 * `KEYS_NOT_SAVED`, given by `bootstrapKeys`), or the unexpected phrase for anything that isn't a `BootstrapError`; never an error's text.
 */
function setupMessage(err: unknown): string {
  return err instanceof BootstrapError ? err.phrase : SETUP_UNEXPECTED;
}
