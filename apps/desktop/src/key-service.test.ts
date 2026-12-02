import {
  KEYS_NOT_SAVED,
  KeyStore,
  KeyStoreError,
  SUBACCOUNT_NOT_SAVED,
  SUBACCOUNT_NUMBER_UNREADABLE,
  SUBACCOUNT_OUTCOME_UNKNOWN,
  SUBACCOUNT_REFUSED_UNCLEAR,
  SyntheticKeysApi,
} from '@improvedbroccoli/kalshi-keys';
import { FakeBox, MemFiles, newFullAccessKey, NOW, NOW_MS } from '@improvedbroccoli/kalshi-keys/testing';
import { authHeaders, KALSHI_BASE_URLS, loadSigner } from '@improvedbroccoli/kalshi-sign';
import type { Environment, KeyStatus, MainToCore } from '@improvedbroccoli/protocol';
import { describe, expect, it, vi } from 'vitest';
import { keyHttp, keyWiring } from './key-paths';
import {
  KeyInputError,
  KeyService,
  PERPS_NO_READ_KEY,
  PERPS_NOTHING_SENT,
  PERPS_NOTHING_SENT_NO_DIALOG,
  PERPS_READ_KEY_UNUSABLE,
  PERPS_RECORD_UNREADABLE,
  PERPS_SETUP_KEY_LEFT,
  PERPS_SUBACCOUNT_MADE,
  PERPS_UNEXPECTED,
  type KeyServiceDeps,
} from './key-service';

const BASE = 'https://external-api.kalshi.com/trade-api/v2';

/**
 * `tradingKey` is the answer `mayMakeTradingKey` gives. Its default is the rule's own (KaDesk's decision 20): yes in production.
 * The environment is production, and most tests are about a setup that makes both keys.
 */
function setup(opts: { pick?: 'file' | 'cancel' | 'bad-file' | 'broken'; fullScopes?: string[]; environment?: 'production'; tradingKey?: boolean; extra?: Partial<KeyServiceDeps> } = {}) {
  const environment = opts.environment ?? 'production';
  const api = new SyntheticKeysApi({ now: () => NOW_MS, attestationExpiresAt: NOW + 7 * 86_400 });
  const full = newFullAccessKey(api, opts.fullScopes);
  const box = new FakeBox();
  const files = new MemFiles();
  const store = new KeyStore({ box, files, sleep: async () => undefined });
  const sent: MainToCore[] = [];
  const logs: string[] = [];
  const broadcasts: KeyStatus[] = [];
  const progress: string[] = [];
  const inProgress: boolean[] = []; // `setupInProgress` as each progress phrase arrived
  const notes: { title: string; body: string }[] = [];
  const confirms: unknown[] = [];
  let answer = true;
  let clock = NOW;
  let confirmGate: Promise<void> | null = null;
  let confirmThrows = false;
  let confirmHook: (() => void) | null = null;
  let progressHook: ((phrase: string) => void) | null = null;
  let pickHook: (() => Promise<void>) | null = null;
  const picks = { count: 0 }; // how many times the file dialog was asked for
  let notifyMode: 'shown' | 'not-shown' | 'throws' | 'void' = 'shown';
  let mayTrade = opts.tradingKey ?? true;
  let pickMode = opts.pick;
  /** Every request the service's Kalshi calls made (the body as sent). */
  const requests: { method: string; url: string; body: string | undefined }[] = [];
  /**
   * Kalshi's perps subaccount create (decision 50), which the synthetic keys API lacks: answered with `margin` (by default
   * `201 { subaccount_number: 47 }`; `'lost'` throws, as an answer that never came). Each POST's signing key is recorded.
   */
  let margin: { status: number; text: string } | 'lost' = { status: 201, text: JSON.stringify({ subaccount_number: 47 }) };
  const marginPosts: string[] = [];
  const service = new KeyService({
    store,
    environment,
    http: {
      fetch: async (url, init) => {
        requests.push({ method: init.method, url, body: init.body === undefined ? undefined : String(init.body) });
        if (new URL(url).pathname === '/trade-api/v2/portfolio/margin/subaccounts' && init.method === 'POST') {
          marginPosts.push(init.headers['KALSHI-ACCESS-KEY'] ?? '');
          if (margin === 'lost') throw new Error('timed out');
          const m = margin;
          return { status: m.status, ok: m.status >= 200 && m.status < 300, text: async () => m.text };
        }
        return api.fetch(url, init);
      },
      environment,
      baseUrl: KALSHI_BASE_URLS[environment],
      now: () => NOW_MS,
    },
    mayMakeTradingKey: () => mayTrade,
    sendToCore: (m) => void sent.push(m),
    log: (line) => void logs.push(line),
    broadcast: (s) => void broadcasts.push(s),
    progress: (p) => (progress.push(p), void inProgress.push(service.setupInProgress), progressHook?.(p)),
    notify: (title, body) => {
      notes.push({ title, body }); // every attempt, shown or not
      if (notifyMode === 'throws') throw new Error('no notifications here');
      if (notifyMode === 'void') return;
      return notifyMode === 'shown';
    },
    confirm: async (what) => (confirms.push(what), confirmHook?.(), confirmGate ? (await confirmGate, answer) : confirmThrows ? Promise.reject(new Error('dialog failed')) : answer),
    pickKeyFile: async () => {
      picks.count += 1;
      await pickHook?.();
      if (pickMode === 'cancel') return null;
      if (pickMode === 'bad-file') throw new KeyInputError('that is not a private-key file');
      if (pickMode === 'broken') throw new Error('EACCES: permission denied, open C:\\Users\\secret-name\\key.pem');
      return full.pem;
    },
    now: () => clock,
    sleep: async () => undefined,
    ...opts.extra,
  });
  const start = async () => {
    await service.init();
    await service.onCoreReady(); // a core is up and waiting for its key
  };
  return {
    start, picks, requests, api, full, box, files, store, service, sent, logs, broadcasts, progress, inProgress, notes, confirms, marginPosts,
    /** How Kalshi answers the perps subaccount create from now on. */
    setMargin: (m: typeof margin) => (margin = m),
    setAnswer: (a: boolean) => (answer = a),
    setClock: (t: number) => (clock = t),
    setMayMakeTradingKey: (v: boolean) => (mayTrade = v),
    /** Changes what the file dialog does from now on. */
    setPick: (mode: typeof opts.pick) => (pickMode = mode),
    /** Makes the next confirmations wait until the returned function is called. */
    holdConfirmations: () => {
      let release!: () => void;
      confirmGate = new Promise<void>((resolve) => (release = resolve));
      return release;
    },
    makeConfirmationsFail: (fails = true) => (confirmThrows = fails),
    onConfirm: (f: () => void) => (confirmHook = f),
    /** Runs as each progress phrase arrives (after the service has set `setupInProgress` for that step). */
    onProgress: (f: (phrase: string) => void) => (progressHook = f),
    /** Runs while the file dialog is open, before it answers. */
    onPick: (f: () => Promise<void>) => (pickHook = f),
    setNotify: (mode: typeof notifyMode) => (notifyMode = mode),
  };
}

describe('the full-access key (decision 29)', () => {
  const DELETING = 'Deleting the full-access key on Kalshi…';
  const LEFT_LINE = 'key setup: the full-access key may still be on Kalshi; the owner deletes it there';

  it('a setup the rule tells to delete it deletes it on Kalshi, and the outcome says nothing more', async () => {
    const t = setup({ extra: { deleteSetupKey: () => true } });
    await t.start();
    const out = await t.service.bootstrap(t.full.keyId);
    expect(out.ok).toBe(true);
    expect('setupKeyLeft' in out).toBe(false);
    expect(t.api.keyIds).not.toContain(t.full.keyId);
    expect(t.progress).toContain(DELETING);
    expect(t.logs).not.toContain(LEFT_LINE);
  });

  it('holds the quit gate while the key is deleted, and lets it go when the setup is done', async () => {
    const t = setup({ extra: { deleteSetupKey: () => true } });
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    expect(t.progress).toEqual(['Checking the key…', 'Creating the read key…', 'Creating the trading key…', 'Checking the new keys with Kalshi…', 'Storing the keys…', DELETING, 'Done.']);
    expect(t.inProgress).toEqual([false, true, true, true, true, true, false]);
    expect(t.service.setupInProgress).toBe(false);
  });

  it('keeps it when the rule is left out, says anything but true, or throws', async () => {
    for (const extra of [{}, { deleteSetupKey: () => false }, { deleteSetupKey: () => 'yes' as unknown as boolean }, { deleteSetupKey: (): boolean => { throw new Error('boom'); } }]) {
      const t = setup({ extra });
      await t.start();
      expect((await t.service.bootstrap(t.full.keyId)).ok).toBe(true);
      expect(t.api.keyIds).toContain(t.full.keyId);
      expect(t.progress).not.toContain(DELETING);
    }
  });

  it('says the key is left, and logs one fixed line, when Kalshi does not delete it', async () => {
    const t = setup({ extra: { deleteSetupKey: () => true } });
    await t.start();
    t.onProgress((p) => p === DELETING && t.api.failNext(403, 'insufficient_scope', 2)); // the delete and the listing after it
    const out = await t.service.bootstrap(t.full.keyId);
    expect(out).toMatchObject({ ok: true, setupKeyLeft: true });
    expect(t.api.keyIds).toContain(t.full.keyId);
    expect(t.logs.filter((l) => l === LEFT_LINE)).toHaveLength(1);
    for (const l of t.logs) expect(l).not.toContain(t.full.keyId);
  });
});

/** A service with a core up and keys set up: what the attestation reports need (a report with no read key held is ignored). */
async function keyed() {
  const t = setup();
  await t.start();
  await t.service.bootstrap(t.full.keyId);
  return t;
}

const keysMessages = (sent: MainToCore[]) => sent.filter((m): m is Extract<MainToCore, { type: 'keys' }> => m.type === 'keys');

describe('before any keys exist', () => {
  it('is public data only, tells the core there is no key, and shows nothing about keys', async () => {
    const t = setup();
    await t.start();
    expect(t.service.status()).toMatchObject({ capability: 'public', readFingerprint: null, tradingFingerprint: null, problem: null, attestation: { level: 'unknown' } });
    expect(keysMessages(t.sent)).toEqual([{ type: 'keys', read: null, trading: null }]);
  });
});

describe('the first read of the saved keys', () => {
  it('is not loaded before the first init() has finished, and is after it', async () => {
    const t = setup();
    expect(t.service.loaded).toBe(false);
    const reading = t.service.init();
    expect(t.service.loaded).toBe(false); // still reading: status() is only the empty default
    await reading;
    expect(t.service.loaded).toBe(true);
  });

  it('is already loaded when the first broadcast is made, and a status asked from inside it is the real one', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    const seen: { loaded: boolean; capability: string }[] = [];
    const fresh: KeyService = new KeyService({
      store: t.store, environment: 'production', http: { fetch: t.api.fetch, environment: 'production' as const, baseUrl: BASE, now: () => NOW_MS }, mayMakeTradingKey: () => true,
      sendToCore: () => undefined, progress: () => undefined, notify: () => true, confirm: async () => true,
      broadcast: () => void seen.push({ loaded: fresh.loaded, capability: fresh.status().capability }),
      pickKeyFile: async () => null, now: () => NOW, sleep: async () => undefined,
    });
    expect(fresh.loaded).toBe(false);
    await fresh.init();
    expect(seen).toEqual([{ loaded: true, capability: 'trading' }]);
  });

  it('is loaded after a first read that found a trouble, not left unknown', async () => {
    const t = setup();
    t.files.files.set('keys.json', new TextEncoder().encode('{broken'));
    await t.service.init();
    expect(t.service.loaded).toBe(true);
    expect(t.service.status()).toMatchObject({ capability: 'unavailable' });
  });

  it('is loaded after a removal that overtook the first read (the removal settled what is stored)', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    const fresh = new KeyService({
      store: t.store, environment: 'production', http: { fetch: t.api.fetch, environment: 'production' as const, baseUrl: BASE, now: () => NOW_MS }, mayMakeTradingKey: () => true,
      sendToCore: () => undefined, broadcast: () => undefined, progress: () => undefined, notify: () => true, confirm: async () => true,
      pickKeyFile: async () => null, now: () => NOW, sleep: async () => undefined,
    });
    expect(fresh.loaded).toBe(false);
    const reading = fresh.init();
    const removal = fresh.remove();
    await Promise.all([reading, removal]);
    expect(fresh.loaded).toBe(true);
    expect(fresh.status().capability).toBe('public');
  });
});

describe('a quit that has begun', () => {
  it('refuses a new setup in a fixed phrase, without asking for a file or calling Kalshi', async () => {
    const t = setup();
    await t.start();
    t.service.beginClosing();
    expect(await t.service.bootstrap(t.full.keyId)).toEqual({ ok: false, message: 'improvedbroccoli is closing' });
    expect(t.picks.count).toBe(0); // the file dialog was never asked for
    expect(t.api.calls).toEqual([]);
    expect(t.progress).toEqual([]);
    expect(t.files.files.size).toBe(0);
    expect(t.service.setupInProgress).toBe(false);
  });

  it('does not interrupt a setup that is already creating keys', async () => {
    const t = setup();
    await t.start();
    let inProgressAtQuit: boolean | undefined;
    t.onProgress((phrase) => {
      if (phrase !== 'Creating the read key…') return;
      inProgressAtQuit = t.service.setupInProgress; // the service has marked the setup as creating keys before this runs
      t.service.beginClosing();
    });
    const running = t.service.bootstrap(t.full.keyId);
    expect((await running).ok).toBe(true);
    expect(inProgressAtQuit).toBe(true);
    expect(t.service.status().capability).toBe('trading');
    expect(t.api.keyIds).toHaveLength(3); // the full-access key and the two new ones
    expect(await t.service.bootstrap(t.full.keyId)).toEqual({ ok: false, message: 'improvedbroccoli is closing' }); // a second one is refused
  });

  it('stops a setup whose quit began while the file dialog was open, before it asks Kalshi anything', async () => {
    const t = setup();
    await t.start();
    t.onPick(async () => t.service.beginClosing());
    expect(await t.service.bootstrap(t.full.keyId)).toEqual({ ok: false, message: 'improvedbroccoli is closing' });
    expect(t.api.calls).toEqual([]);
    expect(t.progress).toEqual([]);
    expect(t.files.files.size).toBe(0);
    expect(t.service.setupInProgress).toBe(false);
    expect(await t.service.remove()).toMatchObject({ ok: true }); // and the service is not left busy
  });

  it('stops a setup whose quit began during its first check with Kalshi, before any key is created', async () => {
    const t = setup();
    await t.start();
    t.onProgress((phrase) => {
      if (phrase === 'Checking the key…') t.service.beginClosing(); // the quit gate sees no setup in progress here
    });
    expect(t.service.setupInProgress).toBe(false);
    const outcome = await t.service.bootstrap(t.full.keyId);
    expect(outcome).toEqual({ ok: false, message: 'improvedbroccoli is closing' });
    expect(t.api.keyIds).toEqual([t.full.keyId]); // nothing was created on Kalshi
    expect(t.api.calls.some((c) => c.method === 'POST')).toBe(false);
    expect(t.api.calls.some((c) => c.method === 'DELETE')).toBe(false);
    expect(t.progress).not.toContain('Creating the trading key…');
    expect(t.inProgress.every((v) => !v)).toBe(true); // never counted as a setup in progress
    expect(t.service.setupInProgress).toBe(false);
    expect(t.files.files.size).toBe(0);
    expect(t.service.status().capability).toBe('public');
  });

  it('answers that it is closing, not that it is busy, when both are true', async () => {
    const t = setup();
    await t.start();
    const first = t.service.bootstrap(t.full.keyId); // now busy
    t.service.beginClosing();
    expect(await t.service.bootstrap(t.full.keyId)).toEqual({ ok: false, message: 'improvedbroccoli is closing' });
    await first;
  });

  it('leaves the status and a removal as they were', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    t.service.beginClosing();
    expect(t.service.status().capability).toBe('trading');
    expect((await t.service.remove()).ok).toBe(true);
  });
});

describe('bootstrap', () => {
  it('creates and stores both keys, hands both to the core, and ends read-write capable', async () => {
    const t = setup();
    await t.start();
    const outcome = await t.service.bootstrap(t.full.keyId);
    expect(outcome.ok).toBe(true);
    const status = t.service.status();
    expect(status.capability).toBe('trading');
    expect(status.readFingerprint).toHaveLength(4);
    expect(status.tradingFingerprint).toHaveLength(4);
    const last = keysMessages(t.sent).at(-1)!;
    expect(last.read).not.toBeNull();
    expect(last.read!.pem).toContain('BEGIN PRIVATE KEY');
    expect(last.read!.keyId.endsWith(status.readFingerprint!)).toBe(true);
    expect(last.trading).not.toBeNull();
    expect(last.trading!.pem).toContain('BEGIN PRIVATE KEY');
    expect(last.trading!.keyId.endsWith(status.tradingFingerprint!)).toBe(true);
    expect(last.trading).toEqual(await t.store.loadKey('trading')); // the stored trading key itself, not the read key
    expect(last.trading!.pem).not.toBe(last.read!.pem);
  });

  it('asks Kalshi for a read key and a money trading key (trade and transfer), and ends read-write capable', async () => {
    const t = setup({ tradingKey: true });
    await t.start();
    expect((await t.service.bootstrap(t.full.keyId)).ok).toBe(true);
    expect(t.api.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/api_keys/generate'))).toHaveLength(2);
    const made = t.api.keyIds.filter((id) => id !== t.full.keyId).map((id) => t.api.scopesOf(id));
    expect(made).toEqual(expect.arrayContaining([['read'], ['write::trade', 'write::transfer']]));
    expect(made).toHaveLength(2);
    const status = t.service.status();
    expect(status.capability).toBe('trading');
    expect(status.readFingerprint).toHaveLength(4);
    expect(status.tradingFingerprint).toHaveLength(4);
    expect(t.progress).toContain('Creating the trading key…');
  });

  it('shows progress phrases, and never a secret, in anything the page receives', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    expect(t.progress).toEqual(['Checking the key…', 'Creating the read key…', 'Creating the trading key…', 'Checking the new keys with Kalshi…', 'Storing the keys…', 'Done.']);
    const read = (await t.store.loadKey('read'))!;
    const trading = (await t.store.loadKey('trading'))!;
    const toPage = JSON.stringify({ broadcasts: t.broadcasts, status: t.service.status(), progress: t.progress });
    for (const secret of [read.keyId, trading.keyId, t.full.keyId, read.pem.slice(30, 60), t.full.pem.slice(30, 60), 'BEGIN']) expect(toPage, secret).not.toContain(secret);
  });

  it('fails in a fixed phrase and changes nothing when the key cannot create keys', async () => {
    const t = setup({ fullScopes: ['read'] });
    await t.start();
    const outcome = await t.service.bootstrap(t.full.keyId);
    expect(outcome).toEqual({ ok: false, message: 'that key cannot create keys: it needs the full read and write access' });
    expect(t.service.status().capability).toBe('public');
    expect(keysMessages(t.sent).every((m) => m.read === null)).toBe(true); // the core still has no key
    expect(t.files.files.size).toBe(0);
  });

  it('says so when the owner cancels the file dialog, without calling Kalshi', async () => {
    const t = setup({ pick: 'cancel' });
    await t.start();
    expect(await t.service.bootstrap(t.full.keyId)).toEqual({ ok: false, message: 'No key file was chosen.' });
    expect(t.api.calls).toEqual([]);
  });

  it('refuses to run two setups at once', async () => {
    const t = setup();
    await t.start();
    const first = t.service.bootstrap(t.full.keyId);
    const second = await t.service.bootstrap(t.full.keyId);
    expect(second).toEqual({ ok: false, message: 'a key change is already running' });
    expect((await first).ok).toBe(true);
    expect((await t.service.bootstrap(t.full.keyId)).ok).toBe(true); // and afterwards a new one is fine
  });

  it('rotation asks for a native confirmation, and deletes the old keys on Kalshi when confirmed', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    const old = [(await t.store.loadKey('read'))!.keyId, (await t.store.loadKey('trading'))!.keyId];
    t.confirms.length = 0;
    await t.service.bootstrap(t.full.keyId);
    expect(t.confirms).toEqual([{ kind: 'delete-old', count: 2, environment: 'production' }]);
    for (const id of old) expect(t.api.keyIds).not.toContain(id);
    expect(t.api.keyIds).toHaveLength(3);
  });

  it('rotation hands the core the new keys (canMove) before the owner is asked about deleting the old ones, and the old keys still exist then', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    const old = (await t.store.loadKey('trading'))!.keyId;
    t.sent.length = 0;
    let atAsk: { trading: string | undefined; canMove: boolean; oldOnKalshi: boolean } | null = null;
    t.onConfirm(() => {
      const last = keysMessages(t.sent).at(-1);
      atAsk = { trading: last?.trading?.keyId, canMove: last?.canMove === true, oldOnKalshi: t.api.keyIds.includes(old) };
    });
    await t.service.bootstrap(t.full.keyId);
    const fresh = (await t.store.loadKey('trading'))!.keyId;
    expect(fresh).not.toBe(old);
    expect(atAsk).toEqual({ trading: fresh, canMove: true, oldOnKalshi: true });
    expect(t.api.keyIds).not.toContain(old); // deleted after the hand-over, once the owner agreed
  });

  it('keeps the old keys on Kalshi when the owner declines the deletion', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    t.setAnswer(false);
    await t.service.bootstrap(t.full.keyId);
    expect(t.api.keyIds).toHaveLength(5);
  });
});

describe('the core and its restarts', () => {
  it('hands the keys to a core that has restarted, decrypting each afresh every time rather than keeping it', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    const decrypts = t.box.decryptCalls;
    t.sent.length = 0;
    await t.service.onCoreReady();
    await t.service.onCoreReady();
    expect(keysMessages(t.sent)).toHaveLength(2);
    expect(keysMessages(t.sent).every((m) => m.read !== null && m.trading !== null)).toBe(true);
    expect(t.box.decryptCalls).toBe(decrypts + 4); // the read key and the trading key, at each of the two hand-overs
  });

  it('survives a restart of the whole app: the keys are found again from disk', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    const again = new KeyService({
      store: t.store,
      environment: 'production' as const,
      http: { fetch: t.api.fetch, environment: 'production' as const, baseUrl: BASE },
      mayMakeTradingKey: () => true,
      sendToCore: () => undefined,
      broadcast: () => undefined,
      progress: () => undefined,
      notify: () => undefined,
      confirm: async () => true,
      pickKeyFile: async () => null,
      now: () => NOW,
    });
    await again.init();
    await again.onCoreReady();
    expect(again.status()).toMatchObject({ capability: 'trading', readFingerprint: t.service.status().readFingerprint });
  });
});

describe('when the keys cannot be read', () => {
  it('shows KEYS UNAVAILABLE with a fixed phrase, tells the core there is no key, and recovers when storage comes back', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    t.box.isAvailable = false;
    t.sent.length = 0;
    await t.service.onCoreReady();
    expect(t.service.status()).toMatchObject({ capability: 'unavailable', problem: 'secure storage is not available' });
    expect(keysMessages(t.sent)).toEqual([{ type: 'keys', read: null, trading: null }]);
    t.box.isAvailable = true;
    await t.service.onCoreReady();
    expect(t.service.status()).toMatchObject({ capability: 'trading', problem: null });
  });

  it('treats a damaged information file as an error, not as "no keys"', async () => {
    const t = setup();
    t.files.files.set('keys.json', new TextEncoder().encode('{broken'));
    await t.start();
    expect(t.service.status()).toMatchObject({ capability: 'unavailable', problem: 'the saved keys could not be read' });
  });

  it('shows an undecryptable key file as unavailable too', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    t.box.decryptFailures = 99;
    await t.service.onCoreReady();
    expect(t.service.status()).toMatchObject({ capability: 'unavailable', problem: 'the saved keys could not be read' });
  });
});

describe('removing the keys', () => {
  it('does nothing unless the owner confirms natively', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    t.setAnswer(false);
    expect(await t.service.remove()).toEqual({ ok: false, message: 'Nothing was removed.' });
    expect(t.service.status().capability).toBe('trading');
    expect(t.confirms.at(-1)).toEqual({ kind: 'remove', environment: 'production' });
  });

  it('deletes the local files, tells the core to forget the key, and goes back to public data only', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    t.sent.length = 0;
    const outcome = await t.service.remove();
    expect(outcome.ok).toBe(true);
    expect(t.files.files.size).toBe(0);
    expect(keysMessages(t.sent)).toEqual([{ type: 'keys', read: null, trading: null }]);
    expect(t.service.status()).toMatchObject({ capability: 'public', readFingerprint: null, attestation: { level: 'unknown', expiresAt: null } });
    expect(t.api.keyIds).toHaveLength(3); // removing locally does not touch Kalshi
  });
});

describe('the attestation date and its notices', () => {
  const day = 86_400;
  const ok = (expiresAt: number | null, at = NOW) => ({ ok: true, expiresAt, checkedAt: at });

  it('reports the date and a level that moves on as time passes', async () => {
    const t = await keyed();
    t.service.onAttestation(ok(NOW + 5 * day));
    expect(t.service.status().attestation).toEqual({ level: 'ok', expiresAt: NOW + 5 * day, checkedAt: NOW });
    t.setClock(NOW + 3 * day);
    expect(t.service.status().attestation.level).toBe('warn');
    t.setClock(NOW + 6 * day);
    expect(t.service.status().attestation.level).toBe('expired');
  });

  it('pops one notice at the first warning, then at most every 12 hours', async () => {
    const t = await keyed();
    t.service.onAttestation(ok(NOW + 2 * day));
    expect(t.notes).toHaveLength(1);
    expect(t.notes[0]!.title).toBe('Location verification expires soon');
    t.setClock(NOW + 3600);
    t.service.onAttestation(ok(NOW + 2 * day, NOW + 3600));
    expect(t.notes).toHaveLength(1);
    t.setClock(NOW + 12 * 3600);
    t.service.onAttestation(ok(NOW + 2 * day, NOW + 12 * 3600));
    expect(t.notes).toHaveLength(2);
  });

  it('does not count a notice that could not be shown (it returned false): the next report tries again', async () => {
    const t = await keyed();
    t.setNotify('not-shown');
    t.service.onAttestation(ok(NOW + 2 * day));
    expect(t.notes).toHaveLength(1);
    t.setNotify('shown');
    t.service.onAttestation(ok(NOW + 2 * day, NOW + 60)); // a minute later: it would be held back for 12 hours had the first one popped
    expect(t.notes).toHaveLength(2);
    t.service.onAttestation(ok(NOW + 2 * day, NOW + 120)); // now it did pop, so this one waits
    expect(t.notes).toHaveLength(2);
  });

  it('does not count a notice whose call threw: the next report tries again, and the page still gets the status', async () => {
    const t = await keyed();
    t.setNotify('throws');
    const before = t.broadcasts.length;
    t.service.onAttestation(ok(NOW + 2 * day));
    expect(t.notes).toHaveLength(1);
    expect(t.broadcasts).toHaveLength(before + 1);
    t.setNotify('shown');
    t.service.onAttestation(ok(NOW + 2 * day, NOW + 60));
    expect(t.notes).toHaveLength(2);
  });

  it('counts a notice whose call returned nothing as shown (a notify that returns no value)', async () => {
    const t = await keyed();
    t.setNotify('void');
    t.service.onAttestation(ok(NOW + 2 * day));
    t.service.onAttestation(ok(NOW + 2 * day, NOW + 60));
    expect(t.notes).toHaveLength(1);
  });

  it('pops a notice at once when the date has passed, even soon after a warning', async () => {
    const t = await keyed();
    t.service.onAttestation(ok(NOW + 2 * day));
    t.setClock(NOW + 2 * day + 60);
    t.service.onAttestation(ok(NOW + 2 * day, NOW + 2 * day + 60));
    expect(t.notes.map((n) => n.title)).toEqual(['Location verification expires soon', 'Location verification expired']);
  });

  it('pops nothing while the date is far off or unknown', async () => {
    const t = await keyed();
    t.service.onAttestation(ok(NOW + 30 * day));
    t.service.onAttestation(ok(null));
    expect(t.notes).toEqual([]);
  });

  it('shows the core\'s fixed phrase when the key check fails, and nothing else', async () => {
    const t = await keyed();
    t.service.onAttestation({ ok: false, expiresAt: null, checkedAt: NOW, problem: 'Kalshi did not accept the read key' });
    expect(t.service.status().problem).toBe('Kalshi did not accept the read key');
  });

  it('broadcasts every change to the page', async () => {
    const t = await keyed();
    const before = t.broadcasts.length;
    t.service.onAttestation(ok(NOW + 5 * day));
    expect(t.broadcasts).toHaveLength(before + 1);
  });
});

describe('synthetic mode', () => {
  it('tells the page which throwaway key ID to type', async () => {
    const t = setup();
    const synthetic = new KeyService({ ...{
      store: t.store, environment: 'production' as const, http: { fetch: t.api.fetch, environment: 'production' as const, baseUrl: BASE }, mayMakeTradingKey: () => true, sendToCore: () => undefined, broadcast: () => undefined, progress: () => undefined,
      notify: () => undefined, confirm: async () => true, pickKeyFile: async () => null, now: () => NOW,
    }, syntheticKeyId: 'synthetic-full-access' });
    expect(synthetic.status()).toMatchObject({ synthetic: true, syntheticKeyId: 'synthetic-full-access' });
    expect(t.service.status()).toMatchObject({ synthetic: false, syntheticKeyId: null });
  });
});

describe('the order of things around the core', () => {
  it('sends nothing to a core that is not ready yet, and the key as soon as it is', async () => {
    const t = setup();
    await t.service.init(); // the app is up, no core yet
    await t.service.bootstrap(t.full.keyId);
    expect(t.sent).toEqual([]); // the keys are stored, but there is nobody to tell
    await t.service.onCoreReady();
    expect(keysMessages(t.sent)).toHaveLength(1);
    expect(keysMessages(t.sent)[0]!.read).not.toBeNull();
  });

  it('stops sending when the core is gone, and resumes when the next one is ready', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    t.service.onCoreGone();
    t.sent.length = 0;
    t.setAnswer(true);
    await t.service.remove();
    expect(t.sent).toEqual([]);
    await t.service.onCoreReady();
    expect(keysMessages(t.sent)).toEqual([{ type: 'keys', read: null, trading: null }]);
  });
});

describe('what a replace reports', () => {
  it('says how many old keys remain on Kalshi when the owner declines, and none when they were deleted', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    t.setAnswer(false);
    const declined = await t.service.bootstrap(t.full.keyId);
    expect(declined).toMatchObject({ ok: true, oldKeysLeft: 2 });
    t.setAnswer(true);
    const accepted = await t.service.bootstrap(t.full.keyId);
    // The two kept last time are found again by name, with the two stored ones: all four are deleted.
    expect(accepted).toMatchObject({ ok: true, oldKeysLeft: 0 });
    expect(t.confirms.at(-1)).toEqual({ kind: 'delete-old', count: 4, environment: 'production' });
    expect(t.api.keyIds).toHaveLength(3);
  });

  it('still reads the keys afresh and tells the core when only the clean-up question failed', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    t.makeConfirmationsFail();
    t.sent.length = 0;
    const outcome = await t.service.bootstrap(t.full.keyId);
    expect(outcome).toMatchObject({ ok: true, oldKeysLeft: 2 });
    expect(t.service.status().capability).toBe('trading');
    expect(keysMessages(t.sent).at(-1)!.read).not.toBeNull(); // the core got the NEW read key
  });

  it('never decrypts a private key just to learn the old IDs', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    const oldTrading = (await t.store.loadKey('trading'))!.pem.slice(30, 60);
    t.box.decryptCalls = 0;
    t.sent.length = 0;
    await t.service.bootstrap(t.full.keyId);
    // ids.enc once, and the new read key and the new trading key each handed to the core twice (right after they are stored, before the old keys are
    // offered for deletion, and again when the setup ends): the old keys stay encrypted.
    expect(t.box.decryptCalls).toBe(5);
    expect(JSON.stringify(t.sent)).not.toContain(oldTrading);
  });
});

describe('a setup in progress', () => {
  it('is known to be in progress from the first key made until the keys are stored', async () => {
    const t = setup();
    await t.start();
    expect(t.service.setupInProgress).toBe(false);
    await t.service.bootstrap(t.full.keyId);
    expect(t.progress).toEqual(['Checking the key…', 'Creating the read key…', 'Creating the trading key…', 'Checking the new keys with Kalshi…', 'Storing the keys…', 'Done.']);
    expect(t.inProgress).toEqual([false, true, true, true, true, false]);
    expect(t.service.setupInProgress).toBe(false);
  });

  it('is not in progress any more after a failure that comes after the keys were made', async () => {
    const t = setup();
    await t.start();
    t.files.failNextWrite = true; // saving fails, after Kalshi made both keys
    const outcome = await t.service.bootstrap(t.full.keyId);
    expect(outcome.ok).toBe(false);
    expect(t.inProgress).toContain(true); // it really was in progress
    expect(t.service.setupInProgress).toBe(false);
    expect(t.api.keyIds).toHaveLength(1); // and the keys were cleaned up
  });

  it('cannot start while a removal is waiting for its confirmation, and the other way round', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    const release = t.holdConfirmations();
    const removing = t.service.remove();
    await Promise.resolve();
    expect(await t.service.bootstrap(t.full.keyId)).toEqual({ ok: false, message: 'a key change is already running' });
    expect(await t.service.remove()).toEqual({ ok: false, message: 'a key change is already running' });
    release();
    expect((await removing).ok).toBe(true);
    expect(t.service.status().capability).toBe('public');
  });
});

describe('what the owner chose', () => {
  it('shows a specific message for a file that is not a private-key file', async () => {
    const t = setup({ pick: 'bad-file' });
    await t.start();
    expect(await t.service.bootstrap(t.full.keyId)).toEqual({ ok: false, message: 'that is not a private-key file' });
    expect(t.api.calls).toEqual([]);
  });

  it('shows a fixed message, not the system\'s text, when reading the file fails for another reason', async () => {
    const t = setup({ pick: 'broken' });
    await t.start();
    const outcome = await t.service.bootstrap(t.full.keyId);
    expect(outcome).toEqual({ ok: false, message: 'that file could not be read' });
    expect(JSON.stringify(outcome)).not.toContain('secret-name');
  });

  it('can start another setup right after one that failed on the file', async () => {
    const t = setup({ pick: 'bad-file' });
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    expect((await t.service.bootstrap(t.full.keyId)).ok).toBe(false);
  });
});

describe('a key whose file is missing', () => {
  it('fails closed: KEYS UNAVAILABLE and no key for the core, instead of claiming a capability it does not have', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    t.files.files.delete('trading.enc');
    t.sent.length = 0;
    await t.service.init();
    expect(t.service.status()).toMatchObject({ capability: 'unavailable', problem: 'a saved key file is missing' });
  });

  it('also when the read key file is missing: the core is told there is no key', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    t.files.files.delete('read.enc');
    t.sent.length = 0;
    await t.service.onCoreReady();
    expect(t.service.status()).toMatchObject({ capability: 'unavailable', problem: 'a saved key file is missing' });
    expect(keysMessages(t.sent)).toEqual([{ type: 'keys', read: null, trading: null }]);
  });
});

describe('a core that goes away while its key is being read', () => {
  it('is sent nothing, and an older read cannot overtake a newer one', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    t.sent.length = 0;
    const slow = t.service.onCoreReady();
    t.service.onCoreGone(); // the core exits while the key is being decrypted
    await slow;
    expect(t.sent).toEqual([]);
    t.sent.length = 0;
    const first = t.service.onCoreReady();
    const second = t.service.onCoreReady(); // a newer hand-over starts before the first finished
    await Promise.all([first, second]);
    expect(keysMessages(t.sent)).toHaveLength(1); // only the newest one delivered
  });
});

describe('notices and problems', () => {
  const day = 86_400;

  it('pops again after a restart of the app while the date is still within 3 days (the timer is kept in memory only)', async () => {
    const t = await keyed();
    t.service.onAttestation({ ok: true, expiresAt: NOW + 2 * day, checkedAt: NOW });
    expect(t.notes).toHaveLength(1);
    const again = await keyed();
    again.service.onAttestation({ ok: true, expiresAt: NOW + 2 * day, checkedAt: NOW });
    expect(again.notes).toHaveLength(1);
  });

  it('keeps showing the warning and the date when a later check fails but carries the last known date', async () => {
    const t = await keyed();
    t.service.onAttestation({ ok: true, expiresAt: NOW + 2 * day, checkedAt: NOW });
    t.service.onAttestation({ ok: false, expiresAt: NOW + 2 * day, checkedAt: NOW + 300, problem: 'could not reach Kalshi' });
    expect(t.service.status()).toMatchObject({ problem: 'could not reach Kalshi', attestation: { level: 'warn', expiresAt: NOW + 2 * day } });
  });

  it('shows a problem phrase even when the check itself succeeded (a date that could not be read)', async () => {
    const t = await keyed();
    t.service.onAttestation({ ok: true, expiresAt: null, checkedAt: NOW, problem: 'Kalshi sent a location-verification date improvedbroccoli could not read' });
    expect(t.service.status().problem).toBe('Kalshi sent a location-verification date improvedbroccoli could not read');
  });
});

describe('the question about the old keys', () => {
  it('is not a setup in progress: the new keys are already saved, so a quit loses nothing', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    let during: boolean | null = null;
    t.onConfirm(() => (during = t.service.setupInProgress));
    await t.service.bootstrap(t.full.keyId);
    expect(during).toBe(false);
  });
});

describe('a page that is gone', () => {
  it('does not make a setup or a removal fail after the work was done', async () => {
    const t = setup();
    const gone = () => {
      throw new Error('Object has been destroyed');
    };
    const service = new KeyService({
      store: t.store, environment: 'production' as const, http: { fetch: t.api.fetch, environment: 'production' as const, baseUrl: BASE, now: () => NOW_MS }, mayMakeTradingKey: () => true, sendToCore: () => undefined,
      broadcast: gone, progress: gone, notify: () => undefined, confirm: async () => true, pickKeyFile: async () => t.full.pem,
      now: () => NOW, sleep: async () => undefined,
    });
    await service.init();
    expect((await service.bootstrap(t.full.keyId)).ok).toBe(true);
    expect(service.status().capability).toBe('trading');
    expect((await service.remove()).ok).toBe(true);
    expect(service.status().capability).toBe('public');
  });
});

describe('a core or a notification that throws', () => {
  it('does not make a removal or a safety notice fail', async () => {
    const t = setup();
    const service = new KeyService({
      store: t.store, environment: 'production' as const, http: { fetch: t.api.fetch, environment: 'production' as const, baseUrl: BASE, now: () => NOW_MS }, mayMakeTradingKey: () => true,
      sendToCore: () => { throw new Error('channel closed'); },
      broadcast: () => undefined, progress: () => undefined,
      notify: () => { throw new Error('no notifications here'); },
      confirm: async () => true, pickKeyFile: async () => t.full.pem, now: () => NOW, sleep: async () => undefined,
    });
    await service.init();
    await service.onCoreReady();
    expect((await service.bootstrap(t.full.keyId)).ok).toBe(true);
    service.onAttestation({ ok: true, expiresAt: NOW + 2 * 86_400, checkedAt: NOW });
    expect((await service.remove()).ok).toBe(true);
    expect(service.status().capability).toBe('public');
  });
});

describe('a read trouble that goes away by itself', () => {
  it('reads the keys again after 10 seconds, up to three times, and recovers when the trouble ends', async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      await t.start();
      await t.service.bootstrap(t.full.keyId);
      t.files.readError = new Error('EBUSY: held by a scan');
      await t.service.init();
      expect(t.service.status()).toMatchObject({ capability: 'unavailable', problem: 'the saved keys could not be read' });
      t.files.readError = null; // the lock lets go
      await vi.advanceTimersByTimeAsync(9_000);
      expect(t.service.status().capability).toBe('unavailable'); // not yet
      await vi.advanceTimersByTimeAsync(2_000);
      expect(t.service.status()).toMatchObject({ capability: 'trading', problem: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up after three tries; the next restart or change reads again', async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      await t.start();
      await t.service.bootstrap(t.full.keyId);
      t.files.readError = new Error('EBUSY');
      const before = t.broadcasts.length;
      await t.service.init();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(t.broadcasts.length - before).toBe(4); // the first read and three retries, then no more
      t.files.readError = null;
      await t.service.init(); // a change (or a restart) reads again, and the count starts afresh
      expect(t.service.status().capability).toBe('trading');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not read again by itself for a missing file: waiting does not bring it back', async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      await t.start();
      await t.service.bootstrap(t.full.keyId);
      t.files.files.delete('trading.enc');
      await t.service.init();
      const after = t.broadcasts.length;
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(t.broadcasts.length).toBe(after);
      expect(t.service.status()).toMatchObject({ capability: 'unavailable', problem: 'a saved key file is missing' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops trying once the keys are removed', async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      await t.start();
      await t.service.bootstrap(t.full.keyId);
      t.files.readError = new Error('EBUSY');
      await t.service.init();
      t.files.readError = null;
      await t.service.remove();
      const after = t.broadcasts.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.broadcasts.length).toBe(after);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('whether a setup makes the trading key (KaDesk\'s decision 20)', () => {
  it('takes the rule as it stands once the file is chosen, not before the dialog opened', async () => {
    const t = setup({ tradingKey: true });
    await t.start();
    t.onPick(async () => {
      t.setMayMakeTradingKey(false); // the rule changes while the file dialog is open
    });
    const outcome = await t.service.bootstrap(t.full.keyId);
    expect(outcome).toMatchObject({ ok: true, status: { capability: 'read-only', tradingFingerprint: null } });
  });

  it('names production in the old-keys question of a production setup', async () => {
    const t = setup({ environment: 'production', tradingKey: false });
    await t.start();
    await t.service.bootstrap(t.full.keyId); // a first read key
    await t.service.bootstrap(t.full.keyId); // a second setup offers the first one's key for deletion
    expect(t.confirms.at(-1)).toMatchObject({ kind: 'delete-old', environment: 'production' });
  });

  it('in production before the gate makes the read key alone, asks Kalshi for no write::trade key, and ends READ-ONLY', async () => {
    const t = setup({ environment: 'production', tradingKey: false });
    await t.start();
    const outcome = await t.service.bootstrap(t.full.keyId);
    expect(outcome.ok).toBe(true);
    expect(t.api.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/api_keys/generate'))).toHaveLength(1);
    expect(t.api.keyIds).toHaveLength(2); // the full-access key and the read key: no trading key was made
    expect(t.api.keyIds.map((id) => t.api.scopesOf(id)).some((scopes) => scopes?.includes('write::trade'))).toBe(false);
    expect(t.api.scopesOf(t.api.keyIds.find((id) => id !== t.full.keyId)!)).toEqual(['read']);
    expect(t.progress).toEqual(['Checking the key…', 'Creating the read key…', 'Checking the new keys with Kalshi…', 'Storing the keys…', 'Done.']);
    expect(t.progress).not.toContain('Creating the trading key…');
    const status = t.service.status();
    expect(status.capability).toBe('read-only');
    expect(status.readFingerprint).toHaveLength(4);
    expect(status.tradingFingerprint).toBeNull();
    if (outcome.ok) expect(outcome.status).toMatchObject({ capability: 'read-only', tradingFingerprint: null });
    expect(await t.store.has('read')).toBe(true);
    expect(await t.store.has('trading')).toBe(false);
    expect(t.files.files.has('trading.enc')).toBe(false);
    const last = keysMessages(t.sent).at(-1)!; // the core still gets the read key
    expect(last.read!.pem).toContain('BEGIN PRIVATE KEY');
  });

  it('asks at the start of each setup, so a change between two setups is honoured', async () => {
    const t = setup({ tradingKey: false });
    await t.start();
    expect((await t.service.bootstrap(t.full.keyId)).ok).toBe(true);
    expect(t.service.status()).toMatchObject({ capability: 'read-only', tradingFingerprint: null });
    t.setMayMakeTradingKey(true); // the gate opened
    expect((await t.service.bootstrap(t.full.keyId)).ok).toBe(true);
    expect(t.service.status().capability).toBe('trading');
    expect(t.service.status().tradingFingerprint).toHaveLength(4);
    t.setMayMakeTradingKey(false); // and shut again
    expect((await t.service.bootstrap(t.full.keyId)).ok).toBe(true);
    expect(t.service.status()).toMatchObject({ capability: 'read-only', tradingFingerprint: null });
  });

  it('makes no key when the owner cancels the file dialog, whatever the rule says', async () => {
    const t = setup({ pick: 'cancel', tradingKey: true });
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    await t.service.remove();
    expect(t.api.calls).toEqual([]);
    expect(t.service.status().capability).toBe('public');
  });

  it('fails closed: a rule that throws counts as no trading key, in a setup and in the status', async () => {
    const t = setup({ tradingKey: true });
    const throwing = new KeyService({
      store: t.store, environment: 'production', http: { fetch: t.api.fetch, environment: 'production' as const, baseUrl: KALSHI_BASE_URLS.production, now: () => NOW_MS },
      mayMakeTradingKey: () => { throw new Error('the rule broke'); },
      sendToCore: () => undefined, broadcast: () => undefined, progress: () => undefined, notify: () => undefined,
      confirm: async () => true, pickKeyFile: async () => t.full.pem, now: () => NOW, sleep: async () => undefined,
    });
    await throwing.init();
    expect(throwing.status().makesTradingKey).toBe(false);
    expect((await throwing.bootstrap(t.full.keyId)).ok).toBe(true);
    expect(throwing.status()).toMatchObject({ capability: 'read-only', tradingFingerprint: null, makesTradingKey: false });
    expect(t.api.keyIds.map((id) => t.api.scopesOf(id)).some((scopes) => scopes?.includes('write::trade'))).toBe(false);
  });

  it('counts anything but true as no trading key (a rule that answers something else)', async () => {
    const t = setup({ tradingKey: true });
    t.setMayMakeTradingKey('yes' as never);
    expect(t.service.status().makesTradingKey).toBe(false);
    await t.start();
    expect((await t.service.bootstrap(t.full.keyId)).ok).toBe(true);
    expect(t.service.status().capability).toBe('read-only');
  });

  it('says in the status what a setup will make, as the rule answers now', async () => {
    const t = setup({ tradingKey: false });
    expect(t.service.status().makesTradingKey).toBe(false);
    t.setMayMakeTradingKey(true);
    expect(t.service.status().makesTradingKey).toBe(true);
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    expect(t.service.status()).toMatchObject({ capability: 'trading', makesTradingKey: true });
    t.setMayMakeTradingKey(false);
    expect(t.service.status()).toMatchObject({ capability: 'trading', makesTradingKey: false }); // what a new setup would make, not what is held
    expect(t.broadcasts.at(-1)!.makesTradingKey).toBe(true); // a broadcast carries the answer of its moment
  });
});

describe('the rule as the desktop wires it (keyWiring, KaDesk\'s decision 20)', () => {
  /** A service whose rule is exactly what `keyWiring` gives for this environment, as `startDesktopKeys` does, against the synthetic key API. */
  function wired(environment: 'production') {
    const t = setup({ environment });
    const wiring = keyWiring('/userData', environment, true);
    const service = new KeyService({
      store: t.store, environment,
      http: { ...keyHttp(wiring, t.api.fetch), now: () => NOW_MS },
      mayMakeTradingKey: () => wiring.makesTradingKey,
      sendToCore: () => undefined, broadcast: () => undefined, progress: () => undefined, notify: () => undefined,
      confirm: async () => true, pickKeyFile: async () => t.full.pem, now: () => NOW, sleep: async () => undefined,
    });
    return { t, service };
  }
  const generates = (t: ReturnType<typeof setup>) => t.api.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/api_keys/generate'));

  it('production makes both keys and ends TRADING', async () => {
    const { t, service } = wired('production');
    await service.init();
    expect(service.status().makesTradingKey).toBe(true);
    expect((await service.bootstrap(t.full.keyId)).ok).toBe(true);
    expect(generates(t)).toHaveLength(2);
    const made = t.api.keyIds.filter((id) => id !== t.full.keyId).map((id) => t.api.scopesOf(id));
    expect(made).toEqual(expect.arrayContaining([['read'], ['write::trade', 'write::transfer']]));
    expect(service.status()).toMatchObject({ capability: 'trading', makesTradingKey: true });
    expect(service.status().tradingFingerprint).toHaveLength(4);
  });

});

describe('the clean-up of an unlisted trading key', () => {
  it('is done at each init(), after the information file was read', async () => {
    const t = setup();
    const order: string[] = [];
    const metadata = t.store.metadata.bind(t.store);
    vi.spyOn(t.store, 'metadata').mockImplementation(async () => (order.push('metadata'), metadata()));
    const cleanup = vi.spyOn(t.store, 'removeUnlistedTradingKey').mockImplementation(async () => void order.push('cleanup'));
    await t.service.init();
    expect(order).toEqual(['metadata', 'cleanup']);
    await t.service.init();
    expect(cleanup).toHaveBeenCalledTimes(2);
  });

  it('is not done when the information file could not be read', async () => {
    const t = setup();
    t.files.files.set('keys.json', new TextEncoder().encode('{broken'));
    const cleanup = vi.spyOn(t.store, 'removeUnlistedTradingKey');
    await t.service.init();
    expect(cleanup).not.toHaveBeenCalled();
    expect(t.service.status().capability).toBe('unavailable');
  });

  it('does not make the read fail when it throws (it should not, but the service guards anyway)', async () => {
    const t = setup();
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    vi.spyOn(t.store, 'removeUnlistedTradingKey').mockRejectedValue(new Error('EPERM: C:\\Users\\secret-name\\trading.enc'));
    await t.service.init();
    expect(t.service.status()).toMatchObject({ capability: 'trading', problem: null });
  });
});

describe('the environment (KaDesk\'s decision 19)', () => {
  const base = (t: ReturnType<typeof setup>) => ({
    store: t.store, mayMakeTradingKey: () => true, sendToCore: () => undefined, broadcast: () => undefined, progress: () => undefined, notify: () => undefined,
    confirm: async () => true, pickKeyFile: async () => null, now: () => NOW,
  });
  const MISMATCH = 'the key service and its Kalshi calls must be for the same environment';

  it('refuses to be built for one environment with Kalshi calls for another (values from outside the type system)', () => {
    const t = setup();
    const demo = 'demo' as unknown as Environment;
    expect(() => new KeyService({ ...base(t), environment: demo, http: { fetch: t.api.fetch, environment: 'production' as const, baseUrl: BASE } })).toThrow(MISMATCH);
    expect(() => new KeyService({ ...base(t), environment: 'production', http: { fetch: t.api.fetch, environment: demo as 'production', baseUrl: BASE } })).toThrow(MISMATCH);
  });

  it('refuses an environment that is not production, even when both sides agree', () => {
    const t = setup();
    const demo = 'demo' as unknown as Environment;
    expect(() => new KeyService({ ...base(t), environment: demo, http: { fetch: t.api.fetch, environment: demo as 'production', baseUrl: BASE } })).toThrow(MISMATCH);
    expect(() => new KeyService({ ...base(t), environment: 'staging' as never, http: { fetch: t.api.fetch, environment: 'staging' as never, baseUrl: BASE } })).toThrow(MISMATCH);
  });

  it('is built when both sides name the same environment, and its confirmations carry it', async () => {
    const t = setup();
    const asked: unknown[] = [];
    const service = new KeyService({
      ...base(t), environment: 'production', http: { fetch: t.api.fetch, environment: 'production' as const, baseUrl: BASE },
      confirm: async (what) => (asked.push(what), true),
    });
    expect((await service.remove()).ok).toBe(true);
    expect(asked).toEqual([{ kind: 'remove', environment: 'production' }]);
  });
});

describe('the environment in the status', () => {
  it('carries the environment the service was built for, in the status and in a broadcast', async () => {
    const t = setup();
    expect(t.service.status().environment).toBe('production');
    await t.service.init();
    expect(t.service.status().environment).toBe('production');
    await t.service.remove();
    expect(t.broadcasts.length).toBeGreaterThan(0);
    expect(t.broadcasts.every((b) => b.environment === 'production')).toBe(true);
  });
});

describe('a confirmation that throws', () => {
  it('answers a fixed phrase for a removal, removes nothing, and leaves the service free', async () => {
    const t = await keyed();
    t.makeConfirmationsFail(); // the dialog's window was destroyed
    const outcome = await t.service.remove();
    expect(outcome).toEqual({ ok: false, message: 'Nothing was removed: the confirmation could not be shown.' });
    expect(JSON.stringify(outcome)).not.toContain('dialog failed');
    expect(t.service.status().capability).toBe('trading');
    t.makeConfirmationsFail(false);
    expect((await t.service.remove()).ok).toBe(true); // not stuck busy
  });

  it('does not fail a setup whose delete-old question throws at once (not only one that rejects), and leaves the service free', async () => {
    const t = await keyed();
    const service = new KeyService({
      store: t.store, environment: 'production', http: { fetch: t.api.fetch, environment: 'production' as const, baseUrl: BASE, now: () => NOW_MS }, mayMakeTradingKey: () => true,
      sendToCore: () => undefined, broadcast: () => undefined, progress: () => undefined, notify: () => undefined,
      confirm: () => { throw new Error('Object has been destroyed'); }, pickKeyFile: async () => t.full.pem, now: () => NOW, sleep: async () => undefined,
    });
    await service.init();
    expect(await service.bootstrap(t.full.keyId)).toMatchObject({ ok: true, oldKeysLeft: 2 });
    expect((await service.bootstrap(t.full.keyId)).ok).toBe(true); // not stuck busy
  });
});

describe('a removal whose deletion fails', () => {
  it('says so in a fixed phrase, is never reported as done, reads the state again, and leaves the service free', async () => {
    const t = await keyed();
    const spy = vi.spyOn(t.store, 'remove').mockRejectedValue(new Error('EPERM: C:\\Users\\secret-name\\read.enc'));
    t.sent.length = 0;
    const before = t.broadcasts.length;
    const outcome = await t.service.remove();
    expect(outcome).toEqual({ ok: false, message: 'the keys could not be removed' });
    expect(JSON.stringify(outcome)).not.toContain('secret-name');
    expect(t.broadcasts.length).toBeGreaterThan(before); // the state was read again and the page told
    expect(t.service.status().capability).toBe('trading'); // nothing was deleted: the keys are still there
    expect(keysMessages(t.sent).at(-1)).toMatchObject({ type: 'keys', read: expect.anything() }); // and the core still has its key
    spy.mockRestore();
    expect((await t.service.remove()).ok).toBe(true); // not stuck busy
    expect(t.service.status().capability).toBe('public');
  });

  it('shows what is really left when some files are already gone, and drops an attestation date with no read key', async () => {
    const t = await keyed();
    t.service.onAttestation({ ok: true, expiresAt: NOW + 5 * 86_400, checkedAt: NOW });
    expect(t.service.status().attestation.expiresAt).toBe(NOW + 5 * 86_400);
    vi.spyOn(t.store, 'remove').mockImplementation(async () => {
      t.files.files.clear(); // the files went, then the call failed
      throw new Error('EBUSY');
    });
    t.sent.length = 0;
    expect(await t.service.remove()).toEqual({ ok: false, message: 'the keys could not be removed' });
    expect(t.service.status()).toMatchObject({ capability: 'public', readFingerprint: null, problem: null, attestation: { level: 'unknown', expiresAt: null, checkedAt: null } });
    expect(keysMessages(t.sent)).toEqual([{ type: 'keys', read: null, trading: null }]);
  });
});

describe('the key ID the owner types', () => {
  it('is taken without the spaces around it', async () => {
    const t = setup();
    await t.start();
    const outcome = await t.service.bootstrap(`  ${t.full.keyId}	 `);
    expect(outcome).toMatchObject({ ok: true });
    expect(t.service.status()).toMatchObject({ capability: 'trading' });
  });
});

describe('a read that is still going when the keys are removed (init)', () => {
  it('does not put back what it read: no late "a saved key file is missing", and no retry', async () => {
    vi.useFakeTimers();
    try {
      const t = await keyed();
      let release!: () => void;
      vi.spyOn(t.store, 'has').mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve(false)))); // the read waits at the file check
      const slow = t.service.init(); // as the retry timer would, after a lock at start-up
      await vi.advanceTimersByTimeAsync(0);
      expect(await t.service.remove()).toMatchObject({ ok: true });
      t.sent.length = 0;
      const broadcasts = t.broadcasts.length;
      release();
      await slow;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.service.status()).toMatchObject({ capability: 'public', readFingerprint: null, problem: null });
      expect(t.broadcasts).toHaveLength(broadcasts);
      expect(t.sent).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not put back what it read when the removal fails part-way either: the re-read after the failure counts', async () => {
    vi.useFakeTimers();
    try {
      const t = await keyed();
      const before = await t.store.metadata(); // both keys listed
      let release!: () => void;
      vi.spyOn(t.store, 'metadata').mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve(before))));
      const slow = t.service.init(); // a read that started before the removal
      await vi.advanceTimersByTimeAsync(0);
      const realRemove = t.store.remove.bind(t.store);
      vi.spyOn(t.store, 'remove').mockImplementationOnce(async () => {
        await realRemove(); // the files go
        throw new Error('EBUSY'); // but the removal reports a failure
      });
      expect(await t.service.remove()).toEqual({ ok: false, message: 'the keys could not be removed' });
      expect(t.service.status()).toMatchObject({ capability: 'public', problem: null }); // the re-read: nothing is left
      release();
      await slow;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.service.status()).toMatchObject({ capability: 'public', readFingerprint: null, problem: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not put back a read trouble either', async () => {
    vi.useFakeTimers();
    try {
      const t = await keyed();
      let fail!: () => void;
      vi.spyOn(t.store, 'metadata').mockImplementationOnce(() => new Promise((_, reject) => (fail = () => reject(new Error('EBUSY')))));
      const slow = t.service.init();
      await vi.advanceTimersByTimeAsync(0);
      expect(await t.service.remove()).toMatchObject({ ok: true });
      fail();
      await slow;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.service.status()).toMatchObject({ capability: 'public', problem: null });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a setup whose key files cannot be saved', () => {
  const NOT_SAVED = KEYS_NOT_SAVED;

  it('says so in a fixed phrase, not "failed unexpectedly", and never shows the file layer\'s own text', async () => {
    const t = setup();
    await t.start();
    t.files.failNextWrite = true; // the file layer throws "disk full"
    const outcome = await t.service.bootstrap(t.full.keyId);
    expect(outcome).toEqual({ ok: false, message: NOT_SAVED });
    expect(JSON.stringify(outcome)).not.toContain('disk full');
    expect(t.api.keyIds).toHaveLength(1); // the keys made on Kalshi were cleaned up
  });

  it('keeps the warning about unused keys on Kalshi when the clean-up could not finish', async () => {
    const t = setup();
    const service = new KeyService({
      store: t.store, environment: 'production', mayMakeTradingKey: () => true,
      http: {
        fetch: ((url: string, init: Parameters<typeof t.api.fetch>[1]) =>
          init.method === 'DELETE' ? Promise.resolve({ status: 500, ok: false, text: async () => '' }) : t.api.fetch(url, init)) as typeof t.api.fetch,
        environment: 'production' as const, baseUrl: BASE, now: () => NOW_MS,
      },
      sendToCore: () => undefined, broadcast: () => undefined, progress: () => undefined, notify: () => undefined,
      confirm: async () => true, pickKeyFile: async () => t.full.pem, now: () => NOW, sleep: async () => undefined,
    });
    await service.init();
    t.files.failNextWrite = true;
    expect(await service.bootstrap(t.full.keyId)).toEqual({ ok: false, message: `${NOT_SAVED}; unused improvedbroccoli keys may remain on Kalshi: check its API keys page` });
  });

  it('leaves the phrase for files that could not be restored as the setup gave it', async () => {
    const t = setup();
    await t.start();
    t.files.failNextWrite = 'inconsistent';
    const outcome = await t.service.bootstrap(t.full.keyId);
    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false && outcome.message).toMatch(/^the new keys could not be saved, and the state of the saved key files could not be confirmed/);
  });
});

describe('a setup that fails in a way nobody expected', () => {
  it('shows only the fixed phrase, never the error\'s own text, and leaves the service free', async () => {
    const t = setup();
    await t.start();
    const spy = vi.spyOn(t.store, 'preflight').mockRejectedValue(new Error('EPERM: C:\\Users\\secret-name\\keys.json'));
    const outcome = await t.service.bootstrap(t.full.keyId);
    expect(outcome).toEqual({ ok: false, message: 'the key setup failed unexpectedly' });
    expect(JSON.stringify(outcome)).not.toContain('secret-name');
    spy.mockRestore();
    expect((await t.service.bootstrap(t.full.keyId)).ok).toBe(true); // not stuck busy
  });
});

describe('an attestation report when no read key is held', () => {
  const report = { ok: true, expiresAt: NOW + 2 * 86_400, checkedAt: NOW };

  it('is ignored before any setup: no date, no notice, nothing sent to the page', async () => {
    const t = setup();
    await t.start();
    const before = t.broadcasts.length;
    t.service.onAttestation(report);
    expect(t.notes).toEqual([]);
    expect(t.broadcasts).toHaveLength(before);
    expect(t.service.status().attestation).toEqual({ level: 'unknown', expiresAt: null, checkedAt: null });
  });

  it('is ignored after a removal, so a report about the old key cannot refill the status or pop a notice', async () => {
    const t = await keyed();
    await t.service.remove();
    const before = t.broadcasts.length;
    t.service.onAttestation(report);
    expect(t.notes).toEqual([]);
    expect(t.broadcasts).toHaveLength(before);
    expect(t.service.status()).toMatchObject({ problem: null, attestation: { level: 'unknown', expiresAt: null, checkedAt: null } });
  });
});

describe('a key read that is still going when the keys are removed', () => {
  async function inFlight() {
    const t = await keyed();
    const key = (await t.store.loadKey('read'))!;
    let finish!: { ok: () => void; fail: () => void };
    vi.spyOn(t.store, 'loadKey').mockImplementation(
      () => new Promise((resolve, reject) => (finish = { ok: () => resolve(key), fail: () => reject(new KeyStoreError('unavailable', 'encryption is not available')) })),
    );
    const slow = t.service.onCoreReady(); // the read starts, and waits
    expect(await t.service.remove()).toMatchObject({ ok: true });
    t.sent.length = 0;
    const broadcasts = t.broadcasts.length;
    return { t, slow, finish, broadcasts };
  }

  it('delivers no key to the core when it finishes afterwards', async () => {
    const { t, slow, finish, broadcasts } = await inFlight();
    finish.ok();
    await slow;
    expect(keysMessages(t.sent)).toEqual([]); // the removal called the read off: the core keeps "no key"
    expect(t.broadcasts).toHaveLength(broadcasts);
    expect(t.service.status()).toMatchObject({ capability: 'public', readFingerprint: null, problem: null });
  });

  it('changes nothing when it fails afterwards: no late KEYS UNAVAILABLE, no retry', async () => {
    vi.useFakeTimers();
    try {
      const { t, slow, finish, broadcasts } = await inFlight();
      finish.fail();
      await slow;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.service.status()).toMatchObject({ capability: 'public', problem: null });
      expect(t.sent).toEqual([]);
      expect(t.broadcasts).toHaveLength(broadcasts);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the trading key and the core (KaDesk\'s decision 21 point 1)', () => {
  const TRADING_LOAD_FAILED = 'could not load the trading key; the core gets none';
  const loadedKinds = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((c) => c[0]);

  it('hands the core the stored trading key beside the read key, loading it afresh each time', async () => {
    const t = await keyed();
    const stored = (await t.store.loadKey('trading'))!;
    const load = vi.spyOn(t.store, 'loadKey');
    t.sent.length = 0;
    await t.service.onCoreReady();
    expect(keysMessages(t.sent)).toEqual([{ type: 'keys', read: await t.store.loadKey('read'), trading: stored, canMove: true }]);
    expect(loadedKinds(load)).toEqual(expect.arrayContaining(['read', 'trading']));
  });

  it('with no trading key in the metadata sends null and loads none', async () => {
    const t = setup({ tradingKey: false }); // the setup made the read key alone
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    expect(t.service.status().tradingFingerprint).toBeNull();
    const load = vi.spyOn(t.store, 'loadKey');
    t.sent.length = 0;
    await t.service.onCoreReady();
    expect(loadedKinds(load)).toEqual(['read']);
    const [msg] = keysMessages(t.sent);
    expect(msg!.read).not.toBeNull();
    expect(msg!.trading).toBeNull();
  });

  it('a trading key that cannot be loaded goes as null, the read key still goes, and one fixed phrase is logged', async () => {
    const t = await keyed();
    const stored = (await t.store.loadKey('trading'))!;
    const real = t.store.loadKey.bind(t.store);
    vi.spyOn(t.store, 'loadKey').mockImplementation(async (kind) => {
      if (kind === 'trading') throw new KeyStoreError('unavailable', `could not decrypt ${stored.keyId} ${stored.pem}`);
      return real(kind);
    });
    t.sent.length = 0;
    t.logs.length = 0;
    await t.service.onCoreReady();
    const [msg] = keysMessages(t.sent);
    expect(keysMessages(t.sent)).toHaveLength(1);
    expect(msg!.read).toEqual(await real('read'));
    expect(msg!.trading).toBeNull();
    expect(t.logs).toEqual([TRADING_LOAD_FAILED]);
  });

  it('a trading key whose file is gone goes as null too, and the read key still goes', async () => {
    const t = await keyed();
    const real = t.store.loadKey.bind(t.store);
    vi.spyOn(t.store, 'loadKey').mockImplementation(async (kind) => (kind === 'trading' ? null : real(kind)));
    t.sent.length = 0;
    await t.service.onCoreReady();
    const [msg] = keysMessages(t.sent);
    expect(msg!.read).not.toBeNull();
    expect(msg!.trading).toBeNull();
  });

  it('a read key that cannot be loaded sends no key at all, and does not load the trading key', async () => {
    const t = await keyed();
    const real = t.store.loadKey.bind(t.store);
    const load = vi.spyOn(t.store, 'loadKey').mockImplementation(async (kind) => {
      if (kind === 'read') throw new KeyStoreError('unavailable', 'encryption is not available');
      return real(kind);
    });
    t.sent.length = 0;
    await t.service.onCoreReady();
    expect(keysMessages(t.sent)).toEqual([{ type: 'keys', read: null, trading: null }]);
    expect(loadedKinds(load)).toEqual(['read']);
  });

  it('a hand-over overtaken while the trading key is being read sends nothing', async () => {
    const t = await keyed();
    const real = t.store.loadKey.bind(t.store);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(t.store, 'loadKey').mockImplementation(async (kind) => {
      const key = await real(kind);
      if (kind === 'trading') await gate; // the read key is loaded; the trading key waits here
      return key;
    });
    t.sent.length = 0;
    const slow = t.service.onCoreReady();
    await new Promise((resolve) => setTimeout(resolve, 0));
    t.service.onCoreGone(); // the core exits while the trading key is being decrypted
    release();
    await slow;
    expect(t.sent).toEqual([]);
  });

  it('writes no key text to the logs, an ID or a PEM, on any of these paths', async () => {
    const t = await keyed();
    const read = (await t.store.loadKey('read'))!;
    const trading = (await t.store.loadKey('trading'))!;
    await t.service.onCoreReady(); // a good hand-over
    t.box.isAvailable = false; // and one that cannot read the keys: it logs a fixed line
    await t.service.onCoreReady();
    expect(t.logs.length).toBeGreaterThan(0);
    const logged = JSON.stringify(t.logs);
    for (const secret of [read.keyId, trading.keyId, read.pem.slice(30, 60), trading.pem.slice(30, 60), 'BEGIN']) expect(logged, secret).not.toContain(secret);
  });
});

describe('the production trading key and the core (KaDesk\'s decision 51 points 5 and 6)', () => {
  const TRADING_LOAD_FAILED = 'could not load the trading key; the core gets none';
  const loadedKinds = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((c) => c[0]);

  /** A production service over the keys `keyed()` stored (both). */
  function production(t: Awaited<ReturnType<typeof keyed>>) {
    const sent: MainToCore[] = [];
    const logs: string[] = [];
    const service = new KeyService({
      store: t.store, environment: 'production', http: { fetch: t.api.fetch, environment: 'production' as const, baseUrl: BASE, now: () => NOW_MS }, mayMakeTradingKey: () => true,
      sendToCore: (m) => void sent.push(m), log: (line) => void logs.push(line), broadcast: () => undefined, progress: () => undefined, notify: () => undefined,
      confirm: async () => true, pickKeyFile: async () => null, now: () => NOW, sleep: async () => undefined,
    });
    return { service, sent, logs };
  }

  it('loads the stored trading key afresh and hands the core both keys', async () => {
    const t = await keyed();
    const stored = (await t.store.loadKey('trading'))!;
    const p = production(t);
    const load = vi.spyOn(t.store, 'loadKey');
    await p.service.init();
    await p.service.onCoreReady();
    await p.service.onCoreReady();
    expect(loadedKinds(load)).toEqual(['read', 'trading', 'read', 'trading']);
    expect(keysMessages(p.sent)).toEqual([
      { type: 'keys', read: await t.store.loadKey('read'), trading: stored, canMove: true },
      { type: 'keys', read: await t.store.loadKey('read'), trading: stored, canMove: true },
    ]);
  });

  it('with no trading key listed, sends null and loads none', async () => {
    const t = setup({ environment: 'production', tradingKey: false });
    await t.start();
    await t.service.bootstrap(t.full.keyId); // a read key alone
    const p = new KeyService({
      store: t.store, environment: 'production', http: { fetch: t.api.fetch, environment: 'production' as const, baseUrl: BASE, now: () => NOW_MS }, mayMakeTradingKey: () => true,
      sendToCore: (m) => void t.sent.push(m), broadcast: () => undefined, progress: () => undefined, notify: () => undefined,
      confirm: async () => true, pickKeyFile: async () => null, now: () => NOW, sleep: async () => undefined,
    });
    expect(await t.store.has('trading')).toBe(false);
    const load = vi.spyOn(t.store, 'loadKey');
    t.sent.length = 0;
    await p.init();
    await p.onCoreReady();
    expect(loadedKinds(load)).toEqual(['read']);
    expect(keysMessages(t.sent)[0]!.trading).toBeNull();
  });

  it('a trading key that cannot be loaded goes as null, the read key still goes, and the page is told in a fixed phrase', async () => {
    const t = await keyed();
    const stored = (await t.store.loadKey('trading'))!;
    const real = t.store.loadKey.bind(t.store);
    vi.spyOn(t.store, 'loadKey').mockImplementation(async (kind) => {
      if (kind === 'trading') throw new KeyStoreError('unavailable', `could not decrypt ${stored.keyId} ${stored.pem}`);
      return real(kind);
    });
    const p = production(t);
    await p.service.init();
    await p.service.onCoreReady();
    const [msg] = keysMessages(p.sent);
    expect(msg!.read).toEqual(await real('read'));
    expect(msg!.trading).toBeNull();
    expect(p.logs).toEqual([TRADING_LOAD_FAILED]);
    expect(p.service.status().problem).toBe('the trading key could not be read');
  });

  it('a production setup (as the desktop wires it) makes both keys, ends TRADING, and hands the core the trading key', async () => {
    const t = setup({ environment: 'production' });
    const wiring = keyWiring('/userData', 'production', true);
    const sent: MainToCore[] = [];
    const service = new KeyService({
      store: t.store, environment: 'production',
      http: { ...keyHttp(wiring, t.api.fetch), now: () => NOW_MS },
      mayMakeTradingKey: () => wiring.makesTradingKey,
      sendToCore: (m) => void sent.push(m), broadcast: () => undefined, progress: () => undefined, notify: () => undefined,
      confirm: async () => true, pickKeyFile: async () => t.full.pem, now: () => NOW, sleep: async () => undefined,
    });
    await service.init();
    await service.onCoreReady();
    expect(service.status().makesTradingKey).toBe(true);
    expect((await service.bootstrap(t.full.keyId)).ok).toBe(true);
    const generates = t.api.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/api_keys/generate'));
    expect(generates).toHaveLength(2);
    const made = t.api.keyIds.filter((id) => id !== t.full.keyId).map((id) => t.api.scopesOf(id));
    expect(made).toEqual(expect.arrayContaining([['read'], ['write::trade', 'write::transfer']]));
    expect(service.status()).toMatchObject({ capability: 'trading', makesTradingKey: true });
    const last = keysMessages(sent).at(-1)!;
    expect(last.read).not.toBeNull();
    expect(last.trading).toEqual(await t.store.loadKey('trading'));
    // KaDesk's decision 20: a later setup (a replacement) must keep making the trading key.
    expect((await service.bootstrap(t.full.keyId)).ok).toBe(true);
    expect(t.api.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/api_keys/generate'))).toHaveLength(4);
    expect(service.status()).toMatchObject({ capability: 'trading', makesTradingKey: true });
    expect(service.status().tradingFingerprint).not.toBeNull();
    const again = keysMessages(sent).at(-1)!;
    expect(again.read).not.toBeNull();
    expect(again.trading).not.toBeNull();
    expect(again.trading).toEqual(await t.store.loadKey('trading'));
  });

  it('a logger that throws costs nothing: the rule and a failed trading-key load still end as no key and the read key still goes', async () => {
    const t = await keyed();
    const real = t.store.loadKey.bind(t.store);
    vi.spyOn(t.store, 'loadKey').mockImplementation(async (kind) => {
      if (kind === 'trading') throw new KeyStoreError('unavailable', 'no');
      return real(kind);
    });
    const throwingLog = () => {
      throw new Error('log failed');
    };
    const make = (mayMake: () => boolean) => {
      const sent: MainToCore[] = [];
      const service = new KeyService({
        store: t.store, environment: 'production', http: { fetch: t.api.fetch, environment: 'production' as const, baseUrl: BASE, now: () => NOW_MS }, mayMakeTradingKey: mayMake,
        sendToCore: (m) => void sent.push(m), log: throwingLog, broadcast: () => undefined, progress: () => undefined, notify: () => undefined,
        confirm: async () => true, pickKeyFile: async () => null, now: () => NOW, sleep: async () => undefined,
      });
      return { service, sent };
    };
    const broken = () => {
      throw new Error('broke');
    };
    const failed = make(() => true);
    await failed.service.init();
    await expect(failed.service.onCoreReady()).resolves.toBeUndefined();
    const [msg] = keysMessages(failed.sent);
    expect(msg!.read).not.toBeNull();
    expect(msg!.trading).toBeNull();
    const ruleBroken = make(broken);
    await ruleBroken.service.init();
    expect(ruleBroken.service.status().makesTradingKey).toBe(false);
  });
});

/** A second service on the same stored keys, with its own core messages, for what the first one's helper can't vary. */
function another(t: Awaited<ReturnType<typeof keyed>>, over: { environment?: 'production'; sendToCore?: (m: MainToCore) => void } = {}) {
  const environment = over.environment ?? 'production';
  const sent: MainToCore[] = [];
  const logs: string[] = [];
  const service = new KeyService({
    store: t.store, environment, http: { fetch: t.api.fetch, environment, baseUrl: KALSHI_BASE_URLS[environment], now: () => NOW_MS }, mayMakeTradingKey: () => true,
    sendToCore: over.sendToCore ?? ((m) => void sent.push(m)), log: (line) => void logs.push(line), broadcast: () => undefined, progress: () => undefined, notify: () => undefined,
    confirm: async () => true, pickKeyFile: async () => null, now: () => NOW, sleep: async () => undefined,
  });
  return { service, sent, logs };
}

describe('the keys sent to the core', () => {
  it('sends no key before init has read the metadata, then the keys once it has', async () => {
    const t = await keyed();
    const fresh = another(t);
    await fresh.service.onCoreReady(); // before init: nothing is known of the stored keys yet
    await fresh.service.init();
    expect(keysMessages(fresh.sent).map((m) => m.trading !== null)).toEqual([false, true]);
  });

  it('sends nothing for a hand-over that was overtaken (the core went while the trading key was read)', async () => {
    const t = await keyed();
    const real = t.store.loadKey.bind(t.store);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(t.store, 'loadKey').mockImplementation(async (kind) => {
      const key = await real(kind);
      if (kind === 'trading') await gate;
      return key;
    });
    t.sent.length = 0;
    const slow = t.service.onCoreReady();
    await new Promise((resolve) => setTimeout(resolve, 0));
    t.service.onCoreGone();
    release();
    await slow;
    expect(t.sent).toEqual([]);
  });
});

describe('two hand-overs, the first slow', () => {
  it('sends exactly one message, from the second (the first is overtaken by the sequence number alone, the core never went)', async () => {
    const t = await keyed();
    const real = t.store.loadKey.bind(t.store);
    let tradingLoads = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(t.store, 'loadKey').mockImplementation(async (kind) => {
      const key = await real(kind);
      if (kind === 'trading') {
        tradingLoads += 1;
        if (tradingLoads === 1) await gate; // only the first hand-over waits here
      }
      return key;
    });
    t.sent.length = 0;
    const first = t.service.onCoreReady();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await t.service.onCoreReady(); // the second, newer hand-over finishes first
    release();
    await first;
    expect(keysMessages(t.sent)).toEqual([{ type: 'keys', read: await real('read'), trading: await real('trading'), canMove: true }]);
    expect(t.sent).toHaveLength(1);
  });
});

describe('a trading key that fails to load is shown and retried', () => {
  const PHRASE = 'the trading key could not be read';
  const failTrading = (t: Awaited<ReturnType<typeof keyed>>) => {
    const real = t.store.loadKey.bind(t.store);
    let failing = true;
    const spy = vi.spyOn(t.store, 'loadKey').mockImplementation(async (kind) => {
      if (kind === 'trading' && failing) throw new KeyStoreError('unavailable', 'could not decrypt BEGIN PRIVATE KEY');
      return real(kind);
    });
    return { spy, heal: () => void (failing = false) };
  };

  it('shows a fixed phrase to the page, with no key text, and keeps the capability', async () => {
    const t = await keyed();
    failTrading(t);
    t.broadcasts.length = 0;
    await t.service.onCoreReady();
    expect(t.service.status().problem).toBe(PHRASE);
    expect(t.service.status().capability).toBe('trading');
    expect(t.broadcasts.at(-1)?.problem).toBe(PHRASE); // the page was told
    expect(JSON.stringify(t.broadcasts)).not.toContain('BEGIN');
  });

  it('reads it again after 10 seconds, and a hand-over that loads it clears the problem and sends the key', async () => {
    vi.useFakeTimers();
    try {
      const t = await keyed();
      const f = failTrading(t);
      await t.service.onCoreReady();
      expect(t.service.status().problem).toBe(PHRASE);
      f.heal();
      t.sent.length = 0;
      await vi.advanceTimersByTimeAsync(9_000);
      expect(t.service.status().problem).toBe(PHRASE); // not yet
      await vi.advanceTimersByTimeAsync(2_000);
      expect(t.service.status().problem).toBeNull();
      const last = keysMessages(t.sent).at(-1)!;
      expect(last.read).not.toBeNull();
      expect(last.trading).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up after three tries', async () => {
    vi.useFakeTimers();
    try {
      const t = await keyed();
      const f = failTrading(t);
      await t.service.onCoreReady();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(f.spy.mock.calls.filter((c) => c[0] === 'trading')).toHaveLength(4); // the hand-over and three retries, then no more
      expect(t.service.status().problem).toBe(PHRASE);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is gone once the keys are removed, and nothing is retried', async () => {
    vi.useFakeTimers();
    try {
      const t = await keyed();
      const f = failTrading(t);
      await t.service.onCoreReady();
      await t.service.remove();
      expect(t.service.status().problem).toBeNull();
      const loads = f.spy.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.spy.mock.calls.length).toBe(loads);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is not set by a hand-over that was overtaken, and nothing is retried for it', async () => {
    vi.useFakeTimers();
    try {
      const t = await keyed();
      const real = t.store.loadKey.bind(t.store);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const spy = vi.spyOn(t.store, 'loadKey').mockImplementation(async (kind) => {
        if (kind === 'trading') {
          await gate;
          throw new KeyStoreError('unavailable', 'no');
        }
        return real(kind);
      });
      const slow = t.service.onCoreReady();
      await vi.advanceTimersByTimeAsync(0);
      t.service.onCoreGone(); // this hand-over is no longer wanted
      release();
      await slow;
      expect(t.service.status().problem).toBeNull();
      const loads = spy.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(spy.mock.calls.length).toBe(loads);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('an order-group call signed with the trading key (orderGroupCall, KaDesk\'s decision 30 point 5)', () => {
  type Seen = { url: string; method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal };
  /** A service for `environment` over the keys `keyed()` stored, whose Kalshi answers `status` and records what it was sent. */
  async function group(environment: 'production' = 'production', status = 200, body = '{}', wrapGroupFetch?: KeyServiceDeps['wrapGroupFetch']) {
    const t = await keyed();
    const calls: Seen[] = [];
    const logs: string[] = [];
    const fetch = async (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => {
      calls.push({ url, method: init.method, headers: init.headers, body: init.body, signal: init.signal });
      return { status, ok: status >= 200 && status < 300, text: async () => body };
    };
    const service = new KeyService({
      store: t.store, environment, http: { fetch, environment, baseUrl: KALSHI_BASE_URLS[environment], now: () => NOW_MS }, mayMakeTradingKey: () => true,
      sendToCore: () => undefined, log: (line) => void logs.push(line), broadcast: () => undefined, progress: () => undefined, notify: () => undefined,
      confirm: async () => true, pickKeyFile: async () => null, now: () => NOW, sleep: async () => undefined,
      ...(wrapGroupFetch === undefined ? {} : { wrapGroupFetch }),
    });
    await service.init();
    const trading = (await t.store.loadKey('trading'))!;
    return { t, service, calls, logs, trading };
  }

  it('the trigger and the re-arm reset still go ("done") when the stored key lists broad write: they load the stored key themselves', async () => {
    const g = await group('production');
    const key = g.trading;
    const meta = { ...(await g.t.store.metadata()).trading!, scopes: ['write'] };
    await g.t.store.saveKeys({ trading: { key, meta } });
    expect(await g.service.orderGroupCall('trigger', 'og-8', 0)).toBe('done');
    expect(await g.service.orderGroupCall('reset', 'og-8', 2)).toBe('done');
    expect(g.calls.map((c) => c.method)).toEqual(['PUT', 'PUT']);
  });

  it('signs a PUT to the trigger route with the ID, with the trading key, and is done on 200', async () => {
    const g = await group('production');
    const id = '0b7c1e52-9d3a-4f6e-8a21-5c4d3e2f1a0b';
    expect(await g.service.orderGroupCall('trigger', id, 0)).toBe('done');
    expect(g.calls).toHaveLength(1);
    expect(g.calls[0]!.method).toBe('PUT');
    expect(g.calls[0]!.url).toBe(`${KALSHI_BASE_URLS.production}/portfolio/order_groups/${id}/trigger?exchange_index=0`);
    // An empty JSON body and its Content-Type: Kalshi refused a trigger sent with none (400 invalid_content_type, seen on 2026-11-18).
    expect(g.calls[0]!.body).toBe('{}');
    expect(g.calls[0]!.headers['Content-Type']).toBe('application/json');
    expect(g.calls[0]!.headers['KALSHI-ACCESS-KEY']).toBe(g.trading.keyId); // the trading key, not the read key
    expect(g.calls[0]!.headers['KALSHI-ACCESS-SIGNATURE']).toBe(
      authHeaders(loadSigner(g.trading.pem), g.trading.keyId, 'PUT', `${new URL(KALSHI_BASE_URLS.production).pathname}/portfolio/order_groups/${id}/trigger`, NOW_MS)['KALSHI-ACCESS-SIGNATURE'],
    );
    expect(g.logs).toContain('order group trigger: done');
  });

  it('resets with PUT to the reset route', async () => {
    const g = await group('production');
    expect(await g.service.orderGroupCall('reset', 'og-7', 0)).toBe('done');
    expect(g.calls[0]!.method).toBe('PUT');
    expect(g.calls[0]!.url).toBe(`${KALSHI_BASE_URLS.production}/portfolio/order_groups/og-7/reset?exchange_index=0`);
    expect(g.calls[0]!.body).toBe('{}');
    expect(g.calls[0]!.headers['Content-Type']).toBe('application/json');
    expect(g.logs).toContain('order group reset: done');
  });

  it('sends the exchange index in the URL for a trigger and a reset, and signs the path without it', async () => {
    const g = await group('production');
    const base = new URL(KALSHI_BASE_URLS.production).pathname;
    expect(await g.service.orderGroupCall('trigger', 'og-7', 3)).toBe('done');
    expect(await g.service.orderGroupCall('reset', 'og-7', 1000)).toBe('done');
    expect(g.calls.map((c) => c.url)).toEqual([
      `${KALSHI_BASE_URLS.production}/portfolio/order_groups/og-7/trigger?exchange_index=3`,
      `${KALSHI_BASE_URLS.production}/portfolio/order_groups/og-7/reset?exchange_index=1000`,
    ]);
    const signer = loadSigner(g.trading.pem);
    expect(g.calls[0]!.headers['KALSHI-ACCESS-SIGNATURE']).toBe(authHeaders(signer, g.trading.keyId, 'PUT', `${base}/portfolio/order_groups/og-7/trigger`, NOW_MS)['KALSHI-ACCESS-SIGNATURE']);
    expect(g.calls[1]!.headers['KALSHI-ACCESS-SIGNATURE']).toBe(authHeaders(signer, g.trading.keyId, 'PUT', `${base}/portfolio/order_groups/og-7/reset`, NOW_MS)['KALSHI-ACCESS-SIGNATURE']);
  });

  it('is failed, with no load and no request, for an exchange index that is not a safe integer from 0 to 1000', async () => {
    const g = await group('production');
    const load = vi.spyOn(g.t.store, 'loadKey');
    for (const bad of [-1, 1001, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 2, '0', '3', null, undefined, {}] as unknown[]) {
      expect(await g.service.orderGroupCall('trigger', 'og-1', bad as number), String(bad)).toBe('failed');
      expect(await g.service.orderGroupCall('reset', 'og-1', bad as number), String(bad)).toBe('failed');
    }
    expect(load).not.toHaveBeenCalled();
    expect(g.calls).toEqual([]);
    expect(g.logs).toContain('order group trigger: not a usable exchange index');
  });

  it("hands the order-group call's fetch through the raw recorder's wrapper, and the call's result is the same", async () => {
    const wrapped: string[] = [];
    const wrap: KeyServiceDeps['wrapGroupFetch'] = (inner) => async (url, init) => {
      wrapped.push(`${init.method} ${url}`);
      return inner(url, init);
    };
    const g = await group('production', 404, '{"error":{"code":"order_group_not_found"}}', wrap);
    expect(await g.service.orderGroupCall('trigger', 'og-7', 0)).toBe('not-found');
    expect(wrapped).toEqual([`PUT ${KALSHI_BASE_URLS.production}/portfolio/order_groups/og-7/trigger?exchange_index=0`]);
    expect(g.calls).toHaveLength(1);
  });

  it('goes on with the plain fetch when the recorder wrapper throws', async () => {
    const g = await group('production', 200, '{}', () => {
      throw new Error('wrapper broke');
    });
    expect(await g.service.orderGroupCall('reset', 'og-7', 0)).toBe('done');
    expect(g.calls).toHaveLength(1);
  });

  it('in production, with a trading key listed, calls Kalshi too', async () => {
    const g = await group('production');
    expect(await g.service.orderGroupCall('trigger', 'og-8', 0)).toBe('done');
    expect(g.calls[0]!.url).toBe(`${KALSHI_BASE_URLS.production}/portfolio/order_groups/og-8/trigger?exchange_index=0`);
    expect(g.calls[0]!.headers['KALSHI-ACCESS-KEY']).toBe(g.trading.keyId);
  });

  it("is not-found only on a 404 with the code order_group_not_found, and failed on a 400 or a 500, logging the status and code but not Kalshi's text", async () => {
    const nf = await group('production', 404, '{"error":{"code":"order_group_not_found","message":"SECRET-TEXT"}}');
    expect(await nf.service.orderGroupCall('trigger', 'og-9', 0)).toBe('not-found');
    expect(nf.logs.join('\n')).not.toContain('SECRET-TEXT');
    const bad = await group('production', 400, '{"error":{"code":"invalid_parameters","message":"SECRET-TEXT"}}');
    expect(await bad.service.orderGroupCall('reset', 'og-9', 0)).toBe('failed');
    expect(bad.logs).toContain('order group reset: Kalshi refused it (400, invalid_parameters)');
    expect(bad.logs.join('\n')).not.toContain('SECRET-TEXT');
    const down = await group('production', 500, 'SECRET-TEXT');
    expect(await down.service.orderGroupCall('trigger', 'og-9', 0)).toBe('failed');
    expect(down.logs).toContain('order group trigger: Kalshi refused it (500)');
  });

  it('is failed, not not-found, on any other 404: another code, no body, or a body that is not JSON', async () => {
    const cases: [string, string, string][] = [
      ['{"error":{"code":"not_found","message":"SECRET-TEXT"}}', 'trigger', 'order group trigger: Kalshi answered 404 (not_found)'],
      ['', 'reset', 'order group reset: Kalshi answered 404 (no code)'],
      ['<html>SECRET-TEXT</html>', 'trigger', 'order group trigger: Kalshi answered 404 (no code)'],
      ['{"error":{"message":"SECRET-TEXT"}}', 'reset', 'order group reset: Kalshi answered 404 (no code)'],
    ];
    for (const [body, action, line] of cases) {
      const g = await group('production', 404, body);
      expect(await g.service.orderGroupCall(action as 'trigger', 'og-9', 0)).toBe('failed');
      expect(g.calls).toHaveLength(1);
      expect(g.logs).toContain(line);
      expect(g.logs.join('\n')).not.toContain('SECRET-TEXT');
    }
  });

  it('is failed when the call cannot reach Kalshi', async () => {
    const g = await group('production');
    const down = new KeyService({
      store: g.t.store, environment: 'production', http: { fetch: async () => Promise.reject(new TypeError('connect ECONNREFUSED 203.0.113.9:443')), environment: 'production', baseUrl: KALSHI_BASE_URLS.production, now: () => NOW_MS },
      mayMakeTradingKey: () => true, sendToCore: () => undefined, log: (line) => void g.logs.push(line), broadcast: () => undefined, progress: () => undefined, notify: () => undefined,
      confirm: async () => true, pickKeyFile: async () => null, now: () => NOW, sleep: async () => undefined,
    });
    await down.init();
    expect(await down.orderGroupCall('trigger', 'og-1', 0)).toBe('failed');
    expect(g.logs.join('\n')).not.toContain('203.0.113.9');
    expect(g.logs).toContain('order group trigger: the call did not go through'); // a call with no answer is not a refusal by Kalshi
    expect(g.logs.some((l) => l.includes('Kalshi refused it'))).toBe(false);
  });

  it('is failed, not not-found, when another status carries the code order_group_not_found', async () => {
    for (const status of [400, 409, 500]) {
      const g = await group('production', status, '{"error":{"code":"order_group_not_found","message":"SECRET-TEXT"}}');
      expect(await g.service.orderGroupCall('trigger', 'og-9', 0)).toBe('failed');
      expect(g.calls).toHaveLength(1);
      expect(g.logs).toContain(`order group trigger: Kalshi refused it (${status}, order_group_not_found)`);
      expect(g.logs.some((l) => l.includes('does not know the group'))).toBe(false);
      expect(g.logs.join('\n')).not.toContain('SECRET-TEXT');
    }
  });

  it('still loads the key and calls Kalshi while a key change holds the service busy', async () => {
    const g = await group('production');
    const calls: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const service = new KeyService({
      store: g.t.store, environment: 'production', http: { fetch: async (url) => (calls.push(url), { status: 200, ok: true, text: async () => '{}' }), environment: 'production', baseUrl: KALSHI_BASE_URLS.production, now: () => NOW_MS },
      mayMakeTradingKey: () => true, sendToCore: () => undefined, log: (line) => void g.logs.push(line), broadcast: () => undefined, progress: () => undefined, notify: () => undefined,
      confirm: async () => (await gate, true), pickKeyFile: async () => null, now: () => NOW, sleep: async () => undefined,
    });
    await service.init();
    const removing = service.remove(); // busy from here, until the confirmation is answered
    await Promise.resolve();
    expect(await service.bootstrap(g.t.full.keyId)).toEqual({ ok: false, message: 'a key change is already running' }); // it really is busy
    const load = vi.spyOn(g.t.store, 'loadKey');
    expect(await service.orderGroupCall('trigger', 'og-1', 0)).toBe('done');
    expect(load).toHaveBeenCalledWith('trading');
    expect(calls).toEqual([`${KALSHI_BASE_URLS.production}/portfolio/order_groups/og-1/trigger?exchange_index=0`]);
    expect(g.logs).toContain('order group trigger: done');
    release();
    await removing;
  });

  it('is no-key, sending nothing, when the store has no trading key (the load gives null)', async () => {
    const t = setup({ environment: 'production', tradingKey: false });
    const calls: string[] = [];
    const service = new KeyService({
      store: t.store, environment: 'production', http: { fetch: async (url) => (calls.push(url), { status: 200, ok: true, text: async () => '{}' }), environment: 'production', baseUrl: BASE, now: () => NOW_MS },
      mayMakeTradingKey: () => false, sendToCore: () => undefined, log: (line) => void t.logs.push(line), broadcast: () => undefined, progress: () => undefined, notify: () => undefined,
      confirm: async () => true, pickKeyFile: async () => null, now: () => NOW, sleep: async () => undefined,
    });
    await service.init(); // nothing stored at all
    const load = vi.spyOn(t.store, 'loadKey');
    expect(await service.orderGroupCall('trigger', 'og-1', 0)).toBe('no-key');
    expect(calls).toEqual([]);
    expect(load).toHaveBeenCalledWith('trading');
    expect(t.logs).toContain('order group trigger: no trading key');
  });

  it('still makes the call when the metadata could not be read or lists no trading key, as long as the trading key file loads', async () => {
    const g = await group('production');
    for (const failure of ['rejects', 'empty'] as const) {
      const metadata = vi.spyOn(g.t.store, 'metadata');
      if (failure === 'rejects') metadata.mockRejectedValue(new Error('EBUSY'));
      else metadata.mockResolvedValue({ version: 1 });
      const cleanup = vi.spyOn(g.t.store, 'removeUnlistedTradingKey').mockResolvedValue(undefined as never); // init would delete the unlisted file; the file is what is tested
      const calls: string[] = [];
      const service = new KeyService({
        store: g.t.store, environment: 'production', http: { fetch: async (url) => (calls.push(url), { status: 200, ok: true, text: async () => '{}' }), environment: 'production', baseUrl: KALSHI_BASE_URLS.production, now: () => NOW_MS },
        mayMakeTradingKey: () => true, sendToCore: () => undefined, log: (line) => void g.logs.push(line), broadcast: () => undefined, progress: () => undefined, notify: () => undefined,
        confirm: async () => true, pickKeyFile: async () => null, now: () => NOW, sleep: async () => undefined,
      });
      await service.init();
      expect(service.status().tradingFingerprint).toBeNull(); // the metadata did not give the service a trading key
      expect(await service.orderGroupCall('trigger', 'og-1', 0)).toBe('done');
      expect(calls).toEqual([`${KALSHI_BASE_URLS.production}/portfolio/order_groups/og-1/trigger?exchange_index=0`]);
      metadata.mockRestore();
      cleanup.mockRestore();
    }
  });

  it('is no-key, sending nothing, when loading the trading key throws, with its own log line', async () => {
    const g = await group('production');
    const load = vi.spyOn(g.t.store, 'loadKey').mockRejectedValue(new KeyStoreError('unavailable', 'SECRET-TEXT'));
    expect(await g.service.orderGroupCall('trigger', 'og-1', 0)).toBe('no-key');
    expect(load).toHaveBeenCalledWith('trading');
    expect(g.calls).toEqual([]);
    expect(g.logs).toContain('order group trigger: the trading key could not be read');
    expect(g.logs).not.toContain('order group trigger: no trading key');
    expect(g.logs.join('\n')).not.toContain('SECRET-TEXT');
  });

  it('is no-key, sending nothing, when the load finds nothing, with its own log line', async () => {
    const g = await group('production');
    vi.spyOn(g.t.store, 'loadKey').mockResolvedValue(null);
    expect(await g.service.orderGroupCall('reset', 'og-1', 0)).toBe('no-key');
    expect(g.calls).toEqual([]);
    expect(g.logs).toContain('order group reset: no trading key');
    expect(g.logs.some((l) => l.includes('could not be'))).toBe(false);
  });

  it('is no-key, sending nothing, when the stored text cannot make a signer, with its own log line', async () => {
    const g = await group('production');
    vi.spyOn(g.t.store, 'loadKey').mockResolvedValue({ keyId: g.trading.keyId, pem: 'not a key' } as typeof g.trading);
    expect(await g.service.orderGroupCall('trigger', 'og-1', 0)).toBe('no-key');
    expect(g.calls).toEqual([]);
    expect(g.logs).toContain('order group trigger: the trading key could not be used');
    expect(g.logs).not.toContain('order group trigger: no trading key');
  });

  it('is failed, with no load and no request, for an action that is not trigger or reset, or an ID that is not usable', async () => {
    const g = await group('production');
    const load = vi.spyOn(g.t.store, 'loadKey');
    for (const action of ['cancel', '', 'TRIGGER', undefined, null, 5] as unknown[]) {
      expect(await g.service.orderGroupCall(action as 'trigger', 'og-1', 0)).toBe('failed');
    }
    for (const id of ['', 'x'.repeat(201), 'abc\n', '\n', 'a\nb', 'a\u0000b', 'a\u007fb', '.', '..', 'a.b', 'a/b', 'a b', 'a?b', 'a\ud800b', '\ud800', undefined, null, 5, {}] as unknown[]) {
      expect(await g.service.orderGroupCall('trigger', id as string, 0)).toBe('failed');
    }
    expect(load).not.toHaveBeenCalled();
    expect(g.calls).toEqual([]);
    expect(await g.service.orderGroupCall('trigger', 'x'.repeat(200), 0)).toBe('done'); // the longest ID there is
    expect(await g.service.orderGroupCall('reset', '0b7c1e52-9d3a-4f6e-8a21-5c4d3e2f1a0b', 0)).toBe('done'); // a UUID
    expect(load).toHaveBeenCalledTimes(2);
    expect(g.calls).toHaveLength(2);
  });

  it('is failed, with no load and no request, for a signal already aborted', async () => {
    const g = await group('production');
    const load = vi.spyOn(g.t.store, 'loadKey');
    const controller = new AbortController();
    controller.abort();
    expect(await g.service.orderGroupCall('trigger', 'og-1', 0, controller.signal)).toBe('failed');
    expect(load).not.toHaveBeenCalled();
    expect(g.calls).toEqual([]);
  });

  it('sends nothing when the signal aborts while the key loads', async () => {
    const g = await group('production');
    const controller = new AbortController();
    const real = g.t.store.loadKey.bind(g.t.store);
    vi.spyOn(g.t.store, 'loadKey').mockImplementation(async (kind) => {
      const key = await real(kind);
      controller.abort();
      return key;
    });
    expect(await g.service.orderGroupCall('trigger', 'og-1', 0, controller.signal)).toBe('failed');
    expect(g.calls).toEqual([]);
    expect(g.logs).toContain('order group trigger: abandoned before it was sent'); // the service's own check, not signedCall's
  });

  it('hands the signal to the request, so an abort during it ends the call as failed', async () => {
    const g = await group('production');
    const controller = new AbortController();
    const hanging = new KeyService({
      store: g.t.store, environment: 'production', mayMakeTradingKey: () => true, sendToCore: () => undefined, broadcast: () => undefined, progress: () => undefined, notify: () => undefined,
      http: { fetch: (_url, init) => new Promise((_ok, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted')))), environment: 'production', baseUrl: KALSHI_BASE_URLS.production, now: () => NOW_MS },
      confirm: async () => true, pickKeyFile: async () => null, now: () => NOW, sleep: async () => undefined,
    });
    await hanging.init();
    const pending = hanging.orderGroupCall('trigger', 'og-1', 0, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    expect(await pending).toBe('failed');
  });

  it('works after quitting has begun, and keeps no key afterwards', async () => {
    const g = await group('production');
    g.service.beginClosing();
    expect(await g.service.orderGroupCall('trigger', 'og-1', 0)).toBe('done');
    const before = Object.keys(g.service as object);
    expect(await g.service.orderGroupCall('reset', 'og-1', 0)).toBe('done');
    expect(Object.keys(g.service as object)).toEqual(before); // no field was set
    for (const value of Object.values(g.service as unknown as Record<string, unknown>)) expect(JSON.stringify(value) ?? '').not.toContain(g.trading.pem.slice(30, 60));
  });

  it('logs no group ID, key ID or key text, and never rejects', async () => {
    const id = 'GROUP-ID-SECRET-123';
    const g = await group('production', 400, '{"error":{"code":"bad_request","message":"GROUP-ID-SECRET-123 KEY"}}');
    await g.service.orderGroupCall('trigger', id, 0);
    await g.service.orderGroupCall('reset', id, 0);
    await g.service.orderGroupCall('nope' as 'trigger', id, 0);
    await g.service.orderGroupCall('trigger', `${id}\n`, 0);
    vi.spyOn(g.t.store, 'loadKey').mockRejectedValue(new Error(`PEM ${g.trading.pem}`));
    await g.service.orderGroupCall('trigger', id, 0);
    const text = g.logs.filter((l) => l.startsWith('order group')).join('\n');
    expect(text).not.toContain('GROUP-ID-SECRET');
    expect(text).not.toContain(g.trading.keyId);
    expect(text).not.toContain(g.t.full.keyId);
    expect(text).not.toContain(g.trading.pem.slice(30, 60));
    expect(text).not.toContain('BEGIN');
    // A log that throws and a signal that throws end as an answer, never a rejection.
    const angry = new KeyService({
      store: g.t.store, environment: 'production', http: { fetch: async () => ({ status: 200, ok: true, text: async () => '{}' }), environment: 'production', baseUrl: KALSHI_BASE_URLS.production, now: () => NOW_MS },
      mayMakeTradingKey: () => true, sendToCore: () => undefined, log: () => { throw new Error('log failed'); }, broadcast: () => undefined, progress: () => undefined, notify: () => undefined,
      confirm: async () => true, pickKeyFile: async () => null, now: () => NOW, sleep: async () => undefined,
    });
    await angry.init();
    await expect(angry.orderGroupCall('trigger', id, 0)).resolves.toBe('no-key'); // the load above still throws
    const badSignal = { get aborted(): boolean { throw new Error('no'); } } as unknown as AbortSignal;
    await expect(angry.orderGroupCall('trigger', id, 0, badSignal)).resolves.toBe('failed');
  });

  it('logs only a fixed phrase for a failure nobody expected, never the error text', async () => {
    const g = await group('production');
    const badSignal = { get aborted(): boolean { throw new Error(`SECRET-TEXT ${g.trading.keyId}`); } } as unknown as AbortSignal;
    await expect(g.service.orderGroupCall('trigger', 'og-1', 0, badSignal)).resolves.toBe('failed');
    expect(g.calls).toEqual([]);
    expect(g.logs).toContain('order group call: failed unexpectedly');
    const text = g.logs.join('\n');
    expect(text).not.toContain('SECRET-TEXT');
    expect(text).not.toContain(g.trading.keyId);
    expect(text).not.toContain('Error');
  });
});

describe("the margin group's call signed with the trading key (marginGroupCall, decision 52's 142a)", () => {
  type Seen = { url: string; method: string; headers: Record<string, string>; body?: string };
  /** A service over the keys `keyed()` stored, with the perps subaccount `sub` recorded (null: none), whose Kalshi answers `status` and `body`. */
  async function margin(sub: number | null = 7, status = 200, body = '{}') {
    const t = await keyed();
    if (sub !== null) await t.store.setPerpsSubaccount(sub);
    const calls: Seen[] = [];
    const logs: string[] = [];
    const fetch = async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
      calls.push({ url, method: init.method, headers: init.headers, body: init.body });
      return { status, ok: status >= 200 && status < 300, text: async () => body };
    };
    const service = new KeyService({
      store: t.store, environment: 'production', http: { fetch, environment: 'production', baseUrl: KALSHI_BASE_URLS.production, now: () => NOW_MS }, mayMakeTradingKey: () => true,
      sendToCore: () => undefined, log: (line) => void logs.push(line), broadcast: () => undefined, progress: () => undefined, notify: () => undefined,
      confirm: async () => true, pickKeyFile: async () => null, now: () => NOW, sleep: async () => undefined,
    });
    await service.init();
    const trading = (await t.store.loadKey('trading'))!;
    return { t, service, calls, logs, trading };
  }

  it('signs a PUT to the margin trigger and reset routes in the app\'s perps subaccount, with the trading key and an empty JSON body', async () => {
    const g = await margin(7);
    expect(g.service.perpsSubaccountNow()).toBe(7);
    expect(await g.service.marginGroupCall('trigger', 'mg-1')).toBe('done');
    expect(await g.service.marginGroupCall('reset', 'mg-1')).toBe('done');
    expect(g.calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ['PUT', `${KALSHI_BASE_URLS.production}/margin/order_groups/mg-1/trigger?subaccount=7`, '{}'],
      ['PUT', `${KALSHI_BASE_URLS.production}/margin/order_groups/mg-1/reset?subaccount=7`, '{}'],
    ]);
    expect(g.calls[0]!.headers['Content-Type']).toBe('application/json');
    expect(g.calls[0]!.headers['KALSHI-ACCESS-KEY']).toBe(g.trading.keyId);
    const base = new URL(KALSHI_BASE_URLS.production).pathname;
    expect(g.calls[0]!.headers['KALSHI-ACCESS-SIGNATURE']).toBe(
      authHeaders(loadSigner(g.trading.pem), g.trading.keyId, 'PUT', `${base}/margin/order_groups/mg-1/trigger`, NOW_MS)['KALSHI-ACCESS-SIGNATURE'],
    );
    expect(g.logs).toContain('margin group trigger: done');
    expect(g.logs).toContain('margin group reset: done');
  });

  it("a later read of the number that fails keeps the run's last one for the kill switch; the core's hand-over goes by the read (decision 52's 142a)", async () => {
    const g = await margin(9);
    expect(g.service.perpsSubaccountNow()).toBe(9);
    vi.spyOn(g.t.store, 'perpsSubaccount').mockRejectedValue(new KeyStoreError('unavailable', 'SECRET-TEXT'));
    await g.service.init();
    expect(g.service.status()).not.toHaveProperty('perpsSubaccount'); // the read failed: the page and the core get none
    expect(g.service.perpsSubaccountNow()).toBe(9);
    expect(await g.service.marginGroupCall('trigger', 'mg-1')).toBe('done');
    expect(g.calls.at(-1)!.url).toBe(`${KALSHI_BASE_URLS.production}/margin/order_groups/mg-1/trigger?subaccount=9`);
  });

  it('with no perps subaccount recorded: failed, nothing sent', async () => {
    const g = await margin(null);
    expect(g.service.perpsSubaccountNow()).toBeNull();
    expect(await g.service.marginGroupCall('trigger', 'mg-1')).toBe('failed');
    expect(g.calls).toHaveLength(0);
    expect(g.logs).toContain('margin group trigger: no perps subaccount is recorded');
  });

  it("a 404 with Kalshi's not_found or order_group_not_found is not-found; any other 404 or refusal fails", async () => {
    for (const code of ['not_found', 'order_group_not_found']) {
      const g = await margin(7, 404, JSON.stringify({ error: { code } }));
      expect(await g.service.marginGroupCall('trigger', 'mg-1')).toBe('not-found');
    }
    expect(await (await margin(7, 404, JSON.stringify({ error: { code: 'route_missing' } }))).service.marginGroupCall('trigger', 'mg-1')).toBe('failed');
    expect(await (await margin(7, 404, '')).service.marginGroupCall('reset', 'mg-1')).toBe('failed');
    expect(await (await margin(7, 400, JSON.stringify({ error: { code: 'bad' } }))).service.marginGroupCall('trigger', 'mg-1')).toBe('failed');
  });

  it('a group ID not of the form, an action not known, or a signal already aborted: failed, nothing sent; an event 404 not_found still fails', async () => {
    const g = await margin(7);
    expect(await g.service.marginGroupCall('trigger', 'bad id/../x')).toBe('failed');
    expect(await g.service.marginGroupCall('delete' as 'trigger', 'mg-1')).toBe('failed');
    const aborted = new AbortController();
    aborted.abort();
    expect(await g.service.marginGroupCall('trigger', 'mg-1', aborted.signal)).toBe('failed');
    expect(g.calls).toHaveLength(0);
    // The event groups keep their own rule: only order_group_not_found confirms.
    const e = await margin(7, 404, JSON.stringify({ error: { code: 'not_found' } }));
    expect(await e.service.orderGroupCall('trigger', 'og-1', 0)).toBe('failed');
  });

  it('no trading key, or one that cannot be read: no-key, nothing sent, with its own line', async () => {
    const g = await margin(7);
    vi.spyOn(g.t.store, 'loadKey').mockResolvedValueOnce(null).mockRejectedValueOnce(new KeyStoreError('unavailable', 'SECRET-TEXT'));
    expect(await g.service.marginGroupCall('trigger', 'mg-1')).toBe('no-key');
    expect(await g.service.marginGroupCall('reset', 'mg-1')).toBe('no-key');
    expect(g.calls).toHaveLength(0);
    expect(g.logs).toContain('margin group trigger: no trading key');
    expect(g.logs).toContain('margin group reset: the trading key could not be read');
    expect(g.logs.join('\n')).not.toContain('SECRET-TEXT');
  });
});

describe('the core is told the subaccount of the HELD trading key (the key\'s metadata; absent means the primary account)', () => {
  const named = (sent: MainToCore[]) => keysMessages(sent).map((m) => ('subaccount' in m ? m.subaccount : 'none'));
  /** Stores the held trading key again with `subaccount` in its metadata (or without one); then init() reads it. */
  const holdKey = async (t: Awaited<ReturnType<typeof keyed>>, subaccount?: number) => {
    const key = (await t.store.loadKey('trading'))!;
    const meta = { ...(await t.store.metadata()).trading! };
    delete meta.subaccount;
    await t.store.saveKeys({ trading: { key, meta: subaccount === undefined ? meta : { ...meta, subaccount } } });
    t.sent.length = 0;
    await t.service.init();
  };

  it('names none for a key setup made here (the primary account)', async () => {
    const t = await keyed();
    t.sent.length = 0;
    t.service.onCoreGone();
    await t.service.onCoreReady();
    expect(named(t.sent)).toEqual(['none']);
    for (const m of keysMessages(t.sent)) expect(Object.keys(m)).toEqual(['type', 'read', 'trading', 'canMove']);
  });

  it('names the subaccount the held key is restricted to, at init() and after a core restart; names none once the held key is the unrestricted one', async () => {
    const t = await keyed();
    await holdKey(t, 3);
    expect(named(t.sent).at(-1)).toBe(3);
    t.sent.length = 0;
    t.service.onCoreGone();
    await t.service.onCoreReady();
    expect(named(t.sent)).toEqual([3]);
    await holdKey(t);
    expect(named(t.sent)).toEqual(['none']);
    t.service.onCoreGone();
    await t.service.onCoreReady();
    expect(named(t.sent)).toEqual(['none', 'none']);
  });

  it('a core restart after a key was stored but before init() refreshed the key information never hands that key naming the old key\'s subaccount', async () => {
    const t = await keyed();
    await holdKey(t, 3); // this.metadata now says subaccount 3
    const key = (await t.store.loadKey('trading'))!;
    const meta = { ...(await t.store.metadata()).trading! };
    delete meta.subaccount;
    await t.store.saveKeys({ trading: { key, meta } }); // stored with no init(): the cache still says 3
    t.sent.length = 0;
    t.service.onCoreGone();
    await t.service.onCoreReady();
    const msgs = keysMessages(t.sent);
    expect(msgs.length).toBe(1);
    expect(msgs[0]!.trading).not.toBeNull();
    expect('subaccount' in msgs[0]!).toBe(false);
  });

  it('names none with no read key held, even when the information file still lists a trading key restricted to a subaccount', async () => {
    const t = await keyed();
    await holdKey(t, 3);
    expect(named(t.sent).at(-1)).toBe(3);
    const noRead = { ...(await t.store.metadata()) };
    delete noRead.read;
    expect(noRead.trading?.subaccount).toBe(3);
    vi.spyOn(t.store, 'metadata').mockResolvedValue(noRead);
    t.sent.length = 0;
    await t.service.init();
    const msgs = keysMessages(t.sent);
    expect(msgs.length).toBeGreaterThan(0);
    for (const m of msgs) expect(m).toEqual({ type: 'keys', read: null, trading: null });
  });

  it('names none for a subaccount in the key information that is not a whole number from 1 to 63', async () => {
    const t = await keyed();
    const meta = (await t.store.metadata()).trading!;
    for (const bad of [0, 64, 2.5]) {
      vi.spyOn(t.store, 'metadata').mockResolvedValue({ ...(await t.store.metadata()), trading: { ...meta, subaccount: bad } });
      t.sent.length = 0;
      await t.service.init();
      expect(named(t.sent).at(-1)).toBe('none');
    }
  });
});

describe('the money key: canMove in the keys message (Kenning\'s decision 42 point 1)', () => {
  const CANCELS_ONLY_NOTE = 'the trading key is handed to the core for cancels only (its saved access is not the trading list)';
  const MISMATCH_NOTE = 'the trading key is handed to the core for cancels only (it does not match its saved details)';
  /** Rewrites the stored trading key's metadata scopes (the key itself is the one the setup made). */
  const withScopes = async (t: Awaited<ReturnType<typeof keyed>>, scopes: string[]) => {
    const key = (await t.store.loadKey('trading'))!;
    const meta = { ...(await t.store.metadata()).trading!, scopes };
    await t.store.saveKeys({ trading: { key, meta } });
  };
  const lastKeys = (t: Awaited<ReturnType<typeof keyed>>) => keysMessages(t.sent).at(-1)!;

  it('a setup makes the money key, and the core is told canMove: true with the trading key', async () => {
    const t = await keyed();
    expect((await t.store.metadata()).trading!.scopes).toEqual(['write::trade', 'write::transfer']);
    t.sent.length = 0;
    t.service.onCoreGone();
    await t.service.onCoreReady();
    expect(lastKeys(t).trading).not.toBeNull();
    expect(lastKeys(t).canMove).toBe(true);
    expect(t.service.status().capability).toBe('trading');
  });

  it('a trade-only trading key (made before the rotation) is still handed over for orders, with no canMove', async () => {
    const t = await keyed();
    await withScopes(t, ['write::trade']);
    t.sent.length = 0;
    await t.service.init();
    expect(lastKeys(t).trading).not.toBeNull();
    expect(lastKeys(t)).not.toHaveProperty('canMove');
    expect(t.service.status().capability).toBe('trading');
  });

  it.each([
    ['the broad write scope too', ['write::trade', 'write::transfer', 'write']],
    ['the broad write scope alone', ['write']],
    ['a scope Kalshi added later', ['write::trade', 'write::transfer', 'write::some_new_scope']],
    ['the transfer scope alone', ['write::transfer']],
    ['no scopes', []],
  ])('a trading key with %s is handed to the core for cancels only (no canMove), the marker is read-only, and no problem shows', async (_name, scopes) => {
    const t = await keyed();
    await withScopes(t, scopes);
    t.sent.length = 0;
    t.logs.length = 0;
    await t.service.init();
    expect(lastKeys(t).trading).not.toBeNull();
    expect(lastKeys(t).cancelsOnly).toBe(true);
    expect(lastKeys(t).read).not.toBeNull();
    expect(lastKeys(t)).not.toHaveProperty('canMove');
    expect(t.service.status().capability).toBe('read-only');
    expect(t.service.status().problem ?? null).toBeNull(); // deliberate, not a load failure: nothing to retry
    expect(t.logs).toContain(CANCELS_ONLY_NOTE);
    expect(JSON.stringify(t.logs)).not.toMatch(/write|scope|[A-Za-z0-9]{12}/);
  });

  it.each([
    ['the money key', ['write::trade', 'write::transfer'], true],
    ['the money key with read listed', ['write::trade', 'write::transfer', 'read'], true],
    ['a trade-only key', ['write::trade'], false],
    ['a trade-only key with read listed', ['write::trade', 'read'], false],
  ])('%s is handed over with no cancelsOnly flag (orders allowed)', async (_name, scopes, moves) => {
    const t = await keyed();
    await withScopes(t, scopes);
    t.sent.length = 0;
    await t.service.init();
    expect(lastKeys(t).trading).not.toBeNull();
    expect(lastKeys(t)).not.toHaveProperty('cancelsOnly');
    if (moves) expect(lastKeys(t).canMove).toBe(true);
    else expect(lastKeys(t)).not.toHaveProperty('canMove');
    expect(t.service.status().capability).toBe('trading');
  });

  it('the flag is read from the same metadata as the key that is sent, not from the status cached earlier', async () => {
    const t = await keyed(); // the cached metadata says: money key
    await withScopes(t, ['write::trade']); // the store now says: trade-only; nothing refreshed the cache
    t.sent.length = 0;
    await t.service.onCoreReady();
    expect(lastKeys(t).trading).not.toBeNull();
    expect(lastKeys(t)).not.toHaveProperty('canMove');
    expect(lastKeys(t)).not.toHaveProperty('cancelsOnly');
  });

  it('cancelsOnly is read from the store\'s metadata at send time, not the cache (the cache says money key, the store now says broad write)', async () => {
    const t = await keyed(); // the cached metadata says: money key
    await withScopes(t, ['write']); // the store now says: broad write; nothing refreshed the cache
    t.sent.length = 0;
    await t.service.onCoreReady();
    expect(lastKeys(t).trading).not.toBeNull();
    expect(lastKeys(t).cancelsOnly).toBe(true);
    expect(lastKeys(t)).not.toHaveProperty('canMove');
  });

  it('a loaded key whose fingerprint is not the one the metadata lists is handed over for cancels only, shows a problem, and is retried', async () => {
    vi.useFakeTimers();
    try {
      const t = await keyed(); // the store lists the money key's scopes
      const meta = { ...(await t.store.metadata()).trading!, fingerprint: 'ZZZZ' }; // ... but for another key than the one the file holds
      await t.store.saveKeys({ trading: { key: (await t.store.loadKey('trading'))!, meta } });
      t.sent.length = 0;
      t.logs.length = 0;
      await t.service.onCoreReady();
      expect(lastKeys(t).trading).not.toBeNull();
      expect(lastKeys(t).cancelsOnly).toBe(true);
      expect(lastKeys(t).read).not.toBeNull();
      expect(lastKeys(t)).not.toHaveProperty('canMove'); // never paired with the listed key's scopes
      expect(t.service.status().problem).toBe('the trading key does not match its saved details');
      expect(t.service.status().capability).toBe('read-only'); // the marker says what improvedbroccoli does: no orders
      expect(t.logs).toContain(MISMATCH_NOTE);
      // the retry: init() runs again (still mismatched) and hands it over again
      t.sent.length = 0;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(keysMessages(t.sent).length).toBeGreaterThan(0);
      expect(lastKeys(t).cancelsOnly).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('with no trading key, and when the keys are removed, the core is told no canMove', async () => {
    const t = setup({ tradingKey: false });
    await t.start();
    await t.service.bootstrap(t.full.keyId);
    t.sent.length = 0;
    t.service.onCoreGone();
    await t.service.onCoreReady();
    expect(lastKeys(t).trading).toBeNull();
    expect(lastKeys(t)).not.toHaveProperty('canMove');
    const k = await keyed();
    k.setAnswer(true);
    k.sent.length = 0;
    await k.service.remove();
    expect(lastKeys(k)).toEqual({ type: 'keys', read: null, trading: null });
  });

  it('a trading key that cannot be loaded is not a money key: null with no canMove, and the read key still goes', async () => {
    const t = await keyed();
    const real = t.store.loadKey.bind(t.store);
    vi.spyOn(t.store, 'loadKey').mockImplementation(async (kind) => {
      if (kind === 'trading') throw new Error('EBUSY');
      return real(kind);
    });
    t.sent.length = 0;
    t.service.onCoreGone();
    await t.service.onCoreReady();
    expect(lastKeys(t).trading).toBeNull();
    expect(lastKeys(t).read).not.toBeNull();
    expect(lastKeys(t)).not.toHaveProperty('canMove');
  });
});

describe("making the app's perps subaccount (decision 50, 117a)", () => {
  const N = 47; // the number the fake Kalshi gives: distinctive, so a log line holding it is found
  const MAKING = 'Making the perps subaccount…';
  const DELETING = 'Deleting the full-access key on Kalshi…';
  const LEFT_LINE = 'perps subaccount: the full-access key may still be on Kalshi; the owner deletes it there';
  const CLOSING = 'improvedbroccoli is closing';

  /** Keys set up and a core up. The one-off key's delete is off for the setup (it would take the key the action needs), and `deletes` for the action. */
  async function ready(opts: { deletes?: boolean } = {}) {
    let deletes = false;
    const t = setup({ extra: { deleteSetupKey: () => deletes } });
    await t.start();
    expect((await t.service.bootstrap(t.full.keyId)).ok).toBe(true);
    deletes = opts.deletes ?? false;
    t.progress.length = 0;
    t.inProgress.length = 0;
    t.confirms.length = 0;
    t.logs.length = 0;
    t.picks.count = 0;
    return { ...t, sentBefore: t.sent.length, broadcastsBefore: t.broadcasts.length };
  }

  /** Nothing was asked of Kalshi's subaccounts, and nothing is recorded. */
  async function nothingMade(t: ReturnType<typeof setup>) {
    expect(t.marginPosts).toEqual([]);
    expect(await t.store.perpsSubaccount()).toBeNull();
    expect(t.service.status()).not.toHaveProperty('perpsSubaccount');
    expect(t.service.setupInProgress).toBe(false);
    expect(t.service.runningAction).toBeNull();
  }

  /** The requests sent to delete a key on Kalshi (the one-off key's delete). */
  const deletes = (t: ReturnType<typeof setup>) => t.requests.filter((r) => r.method === 'DELETE' && new URL(r.url).pathname.startsWith('/trade-api/v2/api_keys/'));

  it('asks for the file, then the confirm; makes one subaccount, records it, tells the page and the core, and keeps the key unless told', async () => {
    const t = await ready();
    const out = await t.service.makePerpsSubaccount(t.full.keyId);
    expect(out).toEqual({ ok: true, status: t.service.status() });
    expect(out.ok && out.status.perpsSubaccount).toBe(N);
    expect(t.picks.count).toBe(1);
    expect(t.confirms).toEqual([{ kind: 'perps-subaccount', deletesSetupKey: false, environment: 'production' }]);
    expect(t.marginPosts).toEqual([t.full.keyId]); // one POST, signed by the one-off key
    expect(await t.store.perpsSubaccount()).toBe(N); // recorded, in `perps.json`
    expect(await t.store.metadata()).not.toHaveProperty('perpsSubaccount'); // not among the keys' details
    expect(t.broadcasts.slice(t.broadcastsBefore).at(-1)?.perpsSubaccount).toBe(N); // the page told
    const told = keysMessages(t.sent.slice(t.sentBefore));
    expect(told.at(-1)).toMatchObject({ type: 'keys', perpsSubaccount: N }); // the core told, with its keys
    expect(told.at(-1)!.read).not.toBeNull();
    expect(told.at(-1)!.trading).not.toBeNull();
    expect(t.api.keyIds).toContain(t.full.keyId);
    expect(t.progress).toEqual(['Checking the key…', MAKING, "Saving the perps subaccount's number…", 'Done.']);
    expect(t.inProgress).toEqual([true, true, true, false]); // the quit gate asks while Kalshi may make it, until the number is saved
    expect(t.service.setupInProgress).toBe(false);
  });

  it('POSTs, then saves the number, then deletes the one-off key; the quit gate names this action until done', async () => {
    const t = await ready({ deletes: true });
    const order: string[] = [];
    const real = t.store.setPerpsSubaccount.bind(t.store);
    vi.spyOn(t.store, 'setPerpsSubaccount').mockImplementation(async (n) => {
      order.push(`save after ${t.marginPosts.length} POST, ${deletes(t).length} delete`);
      await real(n);
    });
    const actions: unknown[] = [];
    t.onProgress(() => void actions.push(t.service.runningAction));
    const out = await t.service.makePerpsSubaccount(t.full.keyId);
    expect(out.ok).toBe(true);
    expect(order).toEqual(['save after 1 POST, 0 delete']);
    expect(deletes(t)).toHaveLength(1); // deleted after the save
    expect(t.api.keyIds).not.toContain(t.full.keyId);
    expect(t.progress).toEqual(['Checking the key…', MAKING, "Saving the perps subaccount's number…", DELETING, 'Done.']);
    expect(t.inProgress).toEqual([true, true, true, true, false]); // still asked about during the delete (decision 29)
    expect(actions).toEqual(['perps-subaccount', 'perps-subaccount', 'perps-subaccount', 'perps-subaccount', null]);
    expect(t.service.runningAction).toBeNull();
  });

  it('the key setup is named as such to the quit gate', async () => {
    const t = setup();
    await t.start();
    const actions: unknown[] = [];
    t.onProgress(() => void actions.push(t.service.runningAction));
    expect((await t.service.bootstrap(t.full.keyId)).ok).toBe(true);
    expect(actions).toContain('key-setup');
    expect(actions).not.toContain('perps-subaccount');
    expect(t.service.runningAction).toBeNull();
  });

  it('hands the number to a core that starts later, and keeps it in the status through a removal of the keys', async () => {
    const t = await ready();
    await t.service.makePerpsSubaccount(t.full.keyId);
    t.service.onCoreGone();
    await t.service.onCoreReady();
    expect(keysMessages(t.sent).at(-1)).toMatchObject({ perpsSubaccount: N });
    expect((await t.service.remove()).ok).toBe(true);
    expect(t.service.status().perpsSubaccount).toBe(N);
    expect(keysMessages(t.sent).at(-1)).toEqual({ type: 'keys', read: null, trading: null }); // no keys, so no number either
  });

  it('deletes the one-off key afterwards when the wiring says so, and the box says so', async () => {
    const t = await ready({ deletes: true });
    const out = await t.service.makePerpsSubaccount(t.full.keyId);
    expect(out).toEqual({ ok: true, status: t.service.status() });
    expect(t.confirms).toEqual([{ kind: 'perps-subaccount', deletesSetupKey: true, environment: 'production' }]);
    expect(t.api.keyIds).not.toContain(t.full.keyId);
    expect(t.progress).toContain(DELETING);
    expect(t.logs).not.toContain(LEFT_LINE);
  });

  it('says the one-off key is left, and logs one fixed line, when Kalshi does not delete it', async () => {
    const t = await ready({ deletes: true });
    t.onProgress((p) => p === DELETING && t.api.failNext(403, 'insufficient_scope', 2)); // the delete and the listing after it
    const out = await t.service.makePerpsSubaccount(t.full.keyId);
    expect(out).toEqual({ ok: true, status: t.service.status(), setupKeyLeft: true });
    expect(t.api.keyIds).toContain(t.full.keyId);
    expect(t.logs.filter((l) => l === LEFT_LINE)).toHaveLength(1);
  });

  describe('refuses before any dialog', () => {
    it('while improvedbroccoli is closing', async () => {
      const t = await ready();
      t.service.beginClosing();
      expect(await t.service.makePerpsSubaccount(t.full.keyId)).toEqual({ ok: false, message: CLOSING });
      expect(t.picks.count).toBe(0);
      await nothingMade(t);
    });

    it('while a key change runs', async () => {
      const t = await ready();
      let second: unknown;
      t.onPick(async () => {
        second = await t.service.makePerpsSubaccount(t.full.keyId); // asked while the first one's file dialog is open
      });
      t.setPick('cancel');
      await t.service.makePerpsSubaccount(t.full.keyId);
      expect(second).toEqual({ ok: false, message: 'a key change is already running' });
      expect(t.picks.count).toBe(1);
      await nothingMade(t);
    });

    it('with no read key', async () => {
      const t = setup();
      await t.start();
      expect(await t.service.makePerpsSubaccount(t.full.keyId)).toEqual({ ok: false, message: PERPS_NO_READ_KEY });
      expect(t.picks.count).toBe(0);
      await nothingMade(t);
    });

    it('when the saved keys cannot be read', async () => {
      const t = await ready();
      t.files.files.set('keys.json', new TextEncoder().encode('{broken'));
      expect(await t.service.makePerpsSubaccount(t.full.keyId)).toEqual({ ok: false, message: 'the saved keys could not be read' });
      expect(t.picks.count).toBe(0);
      expect(t.marginPosts).toEqual([]);
    });

    it('when one is recorded already, by this action or in the store since the last read', async () => {
      const t = await ready();
      await t.service.makePerpsSubaccount(t.full.keyId);
      t.picks.count = 0;
      t.confirms.length = 0;
      expect(await t.service.makePerpsSubaccount(t.full.keyId)).toEqual({ ok: false, message: "improvedbroccoli's perps subaccount is already made" });
      expect(PERPS_SUBACCOUNT_MADE).toBe("improvedbroccoli's perps subaccount is already made");
      expect(t.picks.count).toBe(0);
      expect(t.confirms).toEqual([]);
      expect(t.marginPosts).toHaveLength(1);

      const u = await ready();
      await u.store.setPerpsSubaccount(5); // recorded behind the service's back: what is stored decides
      expect(await u.service.makePerpsSubaccount(u.full.keyId)).toEqual({ ok: false, message: PERPS_SUBACCOUNT_MADE });
      expect(u.picks.count).toBe(0);
      expect(u.marginPosts).toEqual([]);
    });

    it('when the saved number cannot be read (a damaged perps.json): never taken for "none"', async () => {
      const t = await ready();
      t.files.files.set('perps.json', new TextEncoder().encode('{broken'));
      expect(await t.service.makePerpsSubaccount(t.full.keyId)).toEqual({ ok: false, message: PERPS_RECORD_UNREADABLE });
      expect(t.picks.count).toBe(0);
      expect(t.confirms).toEqual([]);
      expect(t.marginPosts).toEqual([]);
      expect(t.logs).toEqual(['perps subaccount: the saved number could not be read (unreadable); nothing was sent']);
    });
  });

  it('a damaged perps.json fails closed: the status leaves the number out and the core gets none, its keys still going', async () => {
    const t = await ready();
    expect((await t.service.makePerpsSubaccount(t.full.keyId)).ok).toBe(true);
    expect(t.service.status().perpsSubaccount).toBe(N);
    t.files.files.set('perps.json', new TextEncoder().encode('{"version":1,"perpsSubaccount":99}')); // out of 1 to 63: damaged
    t.logs.length = 0;
    const sentBefore = t.sent.length;
    await t.service.init();
    expect(t.service.status()).not.toHaveProperty('perpsSubaccount');
    const told = keysMessages(t.sent.slice(sentBefore));
    expect(told.at(-1)).not.toHaveProperty('perpsSubaccount');
    expect(told.at(-1)!.read).not.toBeNull();
    expect(told.at(-1)!.trading).not.toBeNull();
    expect(t.logs).toEqual(['the perps subaccount number could not be read (unreadable); the core gets none']);
    // a core that starts later gets none either
    t.service.onCoreGone();
    await t.service.onCoreReady();
    expect(keysMessages(t.sent).at(-1)).not.toHaveProperty('perpsSubaccount');
  });

  describe('stops with nothing sent', () => {
    it("at the confirm's Cancel", async () => {
      const t = await ready();
      t.setAnswer(false);
      const before = t.requests.length;
      expect(await t.service.makePerpsSubaccount(t.full.keyId)).toEqual({ ok: false, message: PERPS_NOTHING_SENT });
      expect(PERPS_NOTHING_SENT).toBe(
        "Nothing was sent: no perps subaccount was made. The full-access key is still on Kalshi: delete it on Kalshi's API keys page, or keep it to try again.",
      );
      expect(t.confirms).toHaveLength(1);
      expect(t.requests.length).toBe(before); // not even the key check
      await nothingMade(t);
    });

    it('when the confirm cannot be shown', async () => {
      const t = await ready();
      t.makeConfirmationsFail();
      const before = t.requests.length;
      expect(await t.service.makePerpsSubaccount(t.full.keyId)).toEqual({ ok: false, message: PERPS_NOTHING_SENT_NO_DIALOG });
      expect(t.requests.length).toBe(before);
      expect(t.logs).toEqual(['could not ask for the perps subaccount confirmation']);
      await nothingMade(t);
    });

    it('when no file is chosen, or the file is not a key (no confirm then)', async () => {
      for (const [mode, message] of [['cancel', 'No key file was chosen.'], ['bad-file', 'that is not a private-key file'], ['broken', 'that file could not be read']] as const) {
        const t = await ready();
        t.setPick(mode);
        expect(await t.service.makePerpsSubaccount(t.full.keyId)).toEqual({ ok: false, message });
        expect(t.confirms).toEqual([]);
        await nothingMade(t);
      }
    });

    it('when a quit begins during the file dialog or the confirm', async () => {
      const t = await ready();
      t.onPick(async () => t.service.beginClosing());
      expect(await t.service.makePerpsSubaccount(t.full.keyId)).toEqual({ ok: false, message: CLOSING });
      expect(t.confirms).toEqual([]);
      await nothingMade(t);

      const u = await ready();
      u.onConfirm(() => u.service.beginClosing());
      expect(await u.service.makePerpsSubaccount(u.full.keyId)).toEqual({ ok: false, message: CLOSING });
      expect(u.confirms).toHaveLength(1);
      await nothingMade(u);
    });

    it('when the read key cannot be loaded', async () => {
      const t = await ready();
      const load = vi.spyOn(t.store, 'loadKey');
      load.mockResolvedValueOnce(null);
      expect(await t.service.makePerpsSubaccount(t.full.keyId)).toEqual({ ok: false, message: PERPS_READ_KEY_UNUSABLE });
      load.mockRejectedValueOnce(new KeyStoreError('unreadable', 'C:\\secret\\read.enc'));
      expect(await t.service.makePerpsSubaccount(t.full.keyId)).toEqual({ ok: false, message: PERPS_READ_KEY_UNUSABLE });
      await nothingMade(t);
    });
  });

  describe("Kalshi's failure", () => {
    it("a refusal: its fixed phrase, nothing recorded, no word of one being made, and the one-off key left", async () => {
      const t = await ready({ deletes: true });
      t.setMargin({ status: 403, text: JSON.stringify({ error: { code: 'subaccount_creation_requires_advanced_api_usage_level', message: 'some Kalshi text' } }) });
      const out = await t.service.makePerpsSubaccount(t.full.keyId);
      expect(out).toEqual({
        ok: false,
        message: `Kalshi refused to make the perps subaccount (403, subaccount_creation_requires_advanced_api_usage_level). ${PERPS_SETUP_KEY_LEFT}`,
      });
      const message = out.ok ? '' : out.message;
      expect(message).not.toContain('some Kalshi text');
      expect(message).not.toContain('may have made one');
      expect(PERPS_SETUP_KEY_LEFT).toBe("The full-access key is still on Kalshi: delete it on Kalshi's API keys page, or keep it to try again.");
      expect(t.logs).toEqual(['perps subaccount: failed (making-subaccount)']);
      expect(await t.store.perpsSubaccount()).toBeNull();
      expect(t.service.status()).not.toHaveProperty('perpsSubaccount');
      expect(t.service.setupInProgress).toBe(false);
      expect(deletes(t)).toEqual([]);
      expect(t.api.keyIds).toContain(t.full.keyId);
    });

    it.each([
      ['an answer that was lost', 'lost' as const, SUBACCOUNT_OUTCOME_UNKNOWN],
      ['a success with no usable number', { status: 201, text: '{}' }, SUBACCOUNT_NUMBER_UNREADABLE],
      ['a 400 with no plain-word code', { status: 400, text: '{}' }, SUBACCOUNT_REFUSED_UNCLEAR],
    ])('%s: says one may have been made, holding no cash, and that the one-off key is left', async (_name, answer, phrase) => {
      const t = await ready({ deletes: true });
      t.setMargin(answer);
      const out = await t.service.makePerpsSubaccount(t.full.keyId);
      expect(out).toEqual({ ok: false, message: `${phrase}. ${PERPS_SETUP_KEY_LEFT}` });
      expect(phrase).toContain('may have made one');
      expect(phrase).toContain('trying again is safe');
      expect(t.logs).toEqual(['perps subaccount: failed (making-subaccount); one may have been made']);
      expect(t.marginPosts).toHaveLength(1); // never retried
      expect(deletes(t)).toEqual([]);
      expect(t.api.keyIds).toContain(t.full.keyId); // the one-off key is deleted only after a success
      expect(await t.store.perpsSubaccount()).toBeNull();
      expect(t.service.setupInProgress).toBe(false);
    });
  });

  describe('a store that refuses or fails after Kalshi made it (madeButNotSaved)', () => {
    it.each([
      ['refuses (one is recorded already)', new KeyStoreError('already-recorded', 'a perps subaccount is recorded already, so nothing was saved'), 'already-recorded'],
      ['fails to write', new KeyStoreError('not-written', 'the key files could not be written'), 'not-written'],
      ['throws something else', new Error('C:\\Users\\secret-name\\keys.json'), 'error'],
    ])("%s: the library's phrase, the one-off key kept and said to be left, never the number", async (_name, error, kind) => {
      const t = await ready({ deletes: true });
      vi.spyOn(t.store, 'setPerpsSubaccount').mockRejectedValueOnce(error);
      const out = await t.service.makePerpsSubaccount(t.full.keyId);
      expect(out).toEqual({ ok: false, message: `${SUBACCOUNT_NOT_SAVED}. ${PERPS_SETUP_KEY_LEFT}` });
      expect(JSON.stringify(out)).not.toContain(String(N)); // never the subaccount's number
      expect(t.logs).toEqual([`perps subaccount: made on Kalshi, but its number could not be saved (${kind})`]);
      expect(t.service.status()).not.toHaveProperty('perpsSubaccount');
      expect(keysMessages(t.sent).some((m) => 'perpsSubaccount' in m)).toBe(false);
      expect(t.progress).toEqual(['Checking the key…', MAKING, "Saving the perps subaccount's number…"]); // no delete, no Done
      expect(deletes(t)).toEqual([]); // the one-off key is not deleted
      expect(t.api.keyIds).toContain(t.full.keyId);
      expect(t.service.setupInProgress).toBe(false);
      expect(t.service.runningAction).toBeNull();
    });
  });

  it('logs fixed phrases only: never a key ID or the subaccount number', async () => {
    const t = await ready({ deletes: true });
    const readId = (await t.store.loadKeyIds()).read!;
    t.setMargin('lost');
    await t.service.makePerpsSubaccount(t.full.keyId);
    t.setMargin({ status: 201, text: JSON.stringify({ subaccount_number: N }) });
    vi.spyOn(t.store, 'setPerpsSubaccount').mockRejectedValueOnce(new KeyStoreError('not-written', 'x'));
    await t.service.makePerpsSubaccount(t.full.keyId);
    const u = await ready();
    await u.service.makePerpsSubaccount(u.full.keyId);
    expect(u.service.status().perpsSubaccount).toBe(N);
    u.files.files.set('perps.json', new TextEncoder().encode(`{"version":1,"perpsSubaccount":${N},`)); // damaged, holding the number
    await u.service.init();
    await u.service.makePerpsSubaccount(u.full.keyId);
    expect(u.logs).toContain('the perps subaccount number could not be read (unreadable); the core gets none');
    for (const l of [...t.logs, ...u.logs, ...t.progress, ...u.progress]) {
      expect(l).not.toContain(t.full.keyId);
      expect(l).not.toContain(u.full.keyId);
      expect(l).not.toContain(readId);
      expect(l).not.toMatch(/\d/); // no number at all, the subaccount's included
    }
    expect(t.logs.length).toBeGreaterThanOrEqual(2);
    expect(u.logs).toContain('perps subaccount: made and recorded');
  });
});
