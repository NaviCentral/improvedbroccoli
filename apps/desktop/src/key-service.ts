/**
 * The keys, as main manages them (docs/desktop.md, "Keys"): the read key alone. improvedbroccoli places no orders and holds no key that
 * can (decision 53). Everything that touches Electron is injected, so the logic is tested without it.
 *
 * One service per run, for that run's environment (production): it is told the environment and checks it against the `http` it is
 * given (it throws if they differ), the key it stores and sets up is that environment's (one environment per run; keys are held per
 * environment), and every confirmation it asks for names it.
 *
 * - Keeps NO key in memory: the read key is decrypted for the moment it is sent to the core (at start, after a core restart, after a
 *   change) and dropped.
 * - The setup (`bootstrap`) makes the read key from a one-off full-access key, and deletes that key on Kalshi as its last step
 *   (decision 29). It never asks the library for its 'trading' kind: `bootstrapKeys` runs with `tradingKey: false`, which also drops a
 *   trading key stored by a setup from before decision 53.
 * - The library's 'trading' kind is still named here for the files an older computer may hold: `init()` cleans up an unlisted trading
 *   key (best effort) and `remove()` deletes a listed one with the rest, and a replace offers to delete its ID on Kalshi with the old
 *   read key's. Such a key is never loaded, never sent to the core, and not shown in the status.
 * - The status the page sees (`KeyStatus`) has a capability (public, read-only or unavailable), the read key's 4-character fingerprint,
 *   the attestation date and a fixed phrase about any problem: nothing that can sign, and no Kalshi text.
 * - Bootstrap and removal are the only ways the key changes, and only one of them runs at a time.
 * - The core's key monitor, which sends `attestation` reports, is not copied yet, so no report arrives and the status has no
 *   attestation date for now (`onAttestation` handles reports when they do come).
 */
import {
  attestationLevel,
  bootstrapKeys,
  BootstrapError,
  KeyStoreError,
  shouldNotify,
  type AttestationLevel,
  type BootstrapStep,
  type KalshiHttp,
  type KeyStore,
  type KeysMetadata,
} from '@improvedbroccoli/kalshi-keys';
import { type AttestationReport, type Capability, type Environment, type KeysOutcome, type KeyStatus, type MainToCore } from '@improvedbroccoli/protocol';

/** The read key as it is handed to the core: its ID and PEM, for the moment of the send only. */
type HandedKey = { keyId: string; pem: string };

/** A problem with what the owner chose (not a private-key file, unreadable), with a fixed phrase that is safe to show. */
export class KeyInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KeyInputError';
  }
}

/** A native confirmation the service asks for; it names the environment so the owner never confirms for the wrong one. */
export type KeyConfirm = { kind: 'remove'; environment: Environment } | { kind: 'delete-old'; count: number; environment: Environment };

export interface KeyServiceDeps {
  store: KeyStore;
  http: KalshiHttp;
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
   * Whether a setup deletes the full-access key it was given, on Kalshi, as its last step (decision 29): yes against Kalshi, no against the
   * simulated Kalshi (the wiring's `deletesSetupKey`). Asked once at the start of each setup. Left out, or anything but `true`, keeps the key.
   */
  deleteSetupKey?: () => boolean;
  /** Waits between verification attempts in a setup. Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** After the key could not be READ (a lock held at start-up, say), improvedbroccoli reads it again after this long. Default 10 s. */
  retryAfterMs?: number;
}

/** How many times improvedbroccoli reads the key again by itself after a read trouble. */
const READ_RETRIES = 3;

/** The page's phrase for each step of the setup. `creating-trading-key` has none: this setup never asks for that key (the library loses the step in a later slice). */
const STEP_PHRASES: Partial<Record<BootstrapStep, string>> = {
  checking: 'Checking the key…',
  'creating-read-key': 'Creating the read key…',
  verifying: 'Checking the new key with Kalshi…',
  storing: 'Storing the key…',
  'removing-old-keys': 'Removing the old keys on Kalshi…',
  'removing-setup-key': 'Deleting the full-access key on Kalshi…',
  done: 'Done.',
};

const BUSY = 'a key change is already running';
const CLOSING = 'improvedbroccoli is closing';
const NOT_READABLE = 'the saved keys could not be read';
const NO_SECURE_STORAGE = 'secure storage is not available';
const FILE_MISSING = 'a saved key file is missing';
/** The phrase `bootstrapKeys` gives for an error it did not expect. */
const SETUP_UNEXPECTED = 'the key setup failed unexpectedly';
const NOTHING_REMOVED = 'Nothing was removed.';
/** A removal whose confirmation could not be shown (the window was destroyed, say). */
const NOTHING_REMOVED_NO_DIALOG = 'Nothing was removed: the confirmation could not be shown.';

/** The one-off action the quit gate asks about (`runningAction`): the key setup. */
export type KeyAction = 'key-setup';

export class KeyService {
  private metadata: KeysMetadata = { version: 1 };
  /** Set when the key can't be read (encryption unavailable, a file damaged): the page is told, in a fixed phrase. */
  private readProblem: string | null = null;
  /** Set when the information file lists the read key but its file is gone. */
  private fileMissing = false;
  private report: AttestationReport | null = null;
  /**
   * When the last safety notice popped, and at what level. Kept in memory only, so a notice repeats at each launch while the
   * date is within 3 days: safety notices always pop, and a repeat is the safe side of that.
   */
  private lastNotify: { at: number; level: AttestationLevel } | null = null;
  private busy = false;
  /** True from the moment a setup starts creating the key on Kalshi until it has stored it (or failed and cleaned up). Not true while the owner is asked about deleting the old keys. */
  private creatingKeys = false;
  /** Whether a core is up and waiting for its key. */
  private coreReady = false;
  private readRetries = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  /** Bumped for each hand-over to the core, so a slow read cannot deliver an older key after a newer one. */
  private sendSeq = 0;
  /** Bumped by a removal, so an `init()` that began before it cannot put back what it read (a key now gone). */
  private generation = 0;
  /**
   * True once the first `init()` has finished, whatever it found (a key, none, or a read trouble), or a removal has settled what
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
   * setup that has not yet started creating the key stops before it does (it is re-checked at that moment). A setup already
   * creating the key is not interrupted (the quit gate asks the owner about it); a removal is not affected.
   */
  beginClosing(): void {
    this.closing = true;
  }

  /** Whether quitting now could leave an unused key on Kalshi (between the key made and the key stored, or during the one-off key's delete). */
  get setupInProgress(): boolean {
    return this.creatingKeys;
  }

  /** Which action `setupInProgress` is about, so the quit box names it (quit-gate.ts): the key setup; null when `setupInProgress` is false. */
  get runningAction(): KeyAction | null {
    return this.creatingKeys ? 'key-setup' : null;
  }

  /**
   * After a read trouble (not a missing file: that does not heal), reads the key again, up to three times. A lock held by a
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

  /** Hands the core its read key (or none). A core that is gone must not make the work around it fail. */
  private toCore(read: HandedKey | null): void {
    try {
      this.d.sendToCore({ type: 'keys', read });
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

  /** Why the key can't be used, if it can't (a fixed phrase). */
  private get unavailable(): string | null {
    return this.readProblem ?? (this.fileMissing ? FILE_MISSING : null);
  }

  /** What the key on hand allows: READ-ONLY with a read key that has the `read` scope, PUBLIC DATA ONLY without, KEYS UNAVAILABLE when it can't be read. */
  private get capability(): Capability {
    if (this.unavailable !== null) return 'unavailable';
    return this.metadata.read?.scopes.includes('read') ? 'read-only' : 'public';
  }

  /** The status for the page. The attestation level is computed now, so it moves on as time passes. */
  status(): KeyStatus {
    const now = this.d.now();
    const expiresAt = this.report?.expiresAt ?? null;
    let problem: string | null = this.unavailable;
    if (!problem && this.report) problem = this.report.problem ?? (this.report.ok ? null : 'the key check failed');
    return {
      environment: this.d.environment,
      capability: this.capability,
      readFingerprint: this.metadata.read?.fingerprint ?? null,
      attestation: {
        level: attestationLevel(expiresAt, now),
        expiresAt,
        checkedAt: this.report?.checkedAt ?? null,
      },
      problem,
      synthetic: this.d.syntheticKeyId !== undefined,
      syntheticKeyId: this.d.syntheticKeyId ?? null,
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
      // The metadata was read: a trading key never listed (a setup cut short, before decision 53) is removed now (best effort).
      try {
        await this.d.store.removeUnlistedTradingKey();
      } catch {
        this.d.log?.('could not clean up an unlisted trading key');
      }
      if (metadata.trading) this.d.log?.('the saved keys list a trading key from before decision 53; it is not used, and a setup or a removal deletes it');
      // A read key the information file lists but whose file is gone is not a key we have: fail closed, in plain words.
      if (metadata.read && !(await this.d.store.has('read'))) fileMissing = true;
    } catch {
      metadata = { version: 1 };
      fileMissing = false;
      readProblem = NOT_READABLE;
    }
    if (generation !== this.generation) return; // the keys were removed while this read ran: what it read is out of date
    this.metadata = metadata;
    this.fileMissing = fileMissing;
    this.readProblem = readProblem;
    this.firstReadDone = true; // set before the broadcast below, so a status asked in answer to it is a real one
    if (!metadata.read) this.report = null; // no read key, so no attestation to show (a removal that failed part-way can leave this)
    this.tell();
    if (this.coreReady) await this.sendKeysToCore(); // also tells the core "no key" if the key can't be read
    if (this.readProblem !== null) this.scheduleRetry();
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

  /** Decrypts the read key for the moment it takes to send it, and drops it. Never throws. */
  private async sendKeysToCore(): Promise<void> {
    const seq = ++this.sendSeq;
    const send = (read: HandedKey | null) => {
      if (seq !== this.sendSeq || !this.coreReady) return; // superseded by a newer hand-over, or the core is gone
      this.toCore(read);
    };
    if (!this.metadata.read) {
      send(null);
      return;
    }
    try {
      const key = await this.d.store.loadKey('read'); // retries while the keystore may not be ready
      if (seq !== this.sendSeq) return;
      if (key === null) {
        this.fileMissing = true;
        send(null);
      } else {
        this.readProblem = null;
        send(key);
      }
    } catch (err) {
      if (seq !== this.sendSeq) return;
      this.readProblem = err instanceof KeyStoreError && err.kind === 'unavailable' ? NO_SECURE_STORAGE : NOT_READABLE;
      this.d.log?.(`keys unavailable (${err instanceof KeyStoreError ? err.kind : 'error'})`);
      send(null);
      this.scheduleRetry();
    }
    this.tell();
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
            ? 'Your key can no longer read Sports, Elections or Entertainment markets. Verify your location on Kalshi.'
            : 'Verify your location on Kalshi to keep reading Sports, Elections and Entertainment markets.',
        );
        // A notice that could not be shown does not count as shown: the next report tries again.
        if (shown !== false) this.lastNotify = { at: now, level };
      } catch {
        this.d.log?.('could not show the safety notice');
      }
    }
    this.tell();
  }

  /** Makes the read key with the one-off full-access key whose ID the owner typed (its file is asked for here), stores it, and deletes the one-off key (decision 29). */
  async bootstrap(keyId: string): Promise<KeysOutcome> {
    if (this.closing) return { ok: false, message: CLOSING };
    if (this.busy) return { ok: false, message: BUSY };
    this.busy = true;
    try {
      let pem: string | null;
      try {
        pem = await this.d.pickKeyFile();
      } catch (err) {
        return { ok: false, message: err instanceof KeyInputError ? err.message : 'that file could not be read' };
      }
      if (pem === null) return { ok: false, message: 'No key file was chosen.' };
      // A quit may have begun while the owner chose the file: the quit gate does not count a setup as running until it creates the key.
      if (this.closing) return { ok: false, message: CLOSING };
      const previousKeyIds = await this.previousKeyIds();
      if (this.closing) return { ok: false, message: CLOSING };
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
              const phrase = STEP_PHRASES[step];
              if (phrase === undefined) return;
              try {
                this.d.progress(phrase);
              } catch {
                /* the page is gone: the setup goes on */
              }
            },
            onStored: async () => {
              this.creatingKeys = false; // the key is saved: a quit can no longer leave a key nobody holds
              // Hand the core the new key now, before the owner is asked about deleting the old ones (`init` is not held back by `busy`).
              await this.init();
            },
            confirmDeleteOld: (count) => this.d.confirm({ kind: 'delete-old', count, environment: this.d.environment }),
          },
          {
            keyId: keyId.trim(),
            pem,
            previousKeyIds,
            tradingKey: false, // decision 53: the read key alone, and a trading key stored before is dropped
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
      this.busy = false;
    }
  }

  /** Deletes the saved key files here (every kind the store knows, a trading key from before decision 53 included), after a native confirmation. Kalshi is not touched. */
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
      this.metadata = { version: 1 };
      this.readProblem = null;
      this.fileMissing = false;
      this.firstReadDone = true; // the removal settled what is stored (nothing), even if it overtook the first read
      this.report = null;
      this.sendSeq += 1; // calls off a key read in flight: an older read cannot deliver a key, or change the state, after a removal
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
      this.readRetries = 0;
      if (this.coreReady) this.toCore(null);
      this.tell();
      return { ok: true, status: this.status() };
    } finally {
      this.busy = false;
    }
  }

  /**
   * The IDs of the keys improvedbroccoli stored last time, so a replace can offer to delete them on Kalshi: the read key's, and a trading
   * key's from before decision 53 if one is recorded. Reads the IDs file, never a private key.
   */
  private async previousKeyIds(): Promise<string[]> {
    try {
      const ids = await this.d.store.loadKeyIds();
      return [ids.read, ids.trading].filter((id): id is string => typeof id === 'string');
    } catch {
      return []; // unreadable: the setup still finds improvedbroccoli-named keys on Kalshi by name
    }
  }
}

/**
 * What the owner sees for a setup that failed: the setup's own fixed phrase (a failure to save the key files has its own,
 * `KEYS_NOT_SAVED`, given by `bootstrapKeys`), or the unexpected phrase for anything that isn't a `BootstrapError`; never an error's text.
 */
function setupMessage(err: unknown): string {
  return err instanceof BootstrapError ? err.phrase : SETUP_UNEXPECTED;
}
