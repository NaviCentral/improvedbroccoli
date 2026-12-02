import { useEffect, useState, type CSSProperties, type FormEvent } from 'react';
import type { Environment, KeyStatus, KeysApi } from '@improvedbroccoli/protocol';
import { attestationText, cleanKeyId, keysHeldText, setupIntroText, setupSuccessText, type KeyResult, type SuccessText } from './key-panel-text';
import { runKeyAction } from './run-key-action';
import { resultStillApplies } from './status-same';

const label: CSSProperties = { fontSize: 12, textTransform: 'uppercase', letterSpacing: 1, color: 'var(--improvedbroccoli-text-heading)' };
const button: CSSProperties = { padding: '6px 12px', fontSize: 14 };

/** The perps subaccount's one-off action (decision 50, 117a), worded as the key setup's (decision 29: the key given is deleted at the end). */
export const PERPS_SUBACCOUNT_INTRO =
  "Make a full-access key on Kalshi's API keys page for your production account, then type its ID here; you'll pick its private-key file next. " +
  'improvedbroccoli makes its perps subaccount with it, records its number, then deletes the full-access key on Kalshi, so use one made for this.';

/** The perps subaccount's success line. */
export const perpsSubaccountSuccessText = (s: KeyStatus): string =>
  s.perpsSubaccount !== undefined ? `Perps subaccount ${s.perpsSubaccount} made.` : 'Perps subaccount made.';

/** The key panel's actions; one runs at a time, and its progress shows under its own part. */
export type KeyAction = 'setup' | 'perps' | 'remove';

/** The progress line under a part: the latest phrase, only while that part's action runs. */
export const progressFor = (part: KeyAction, running: KeyAction | null, progress: string | null): string | null =>
  running === part && progress ? progress : null;

/** A result line and the status that was current when it came: a change of that status's content after that (from `onChange`) hides it. */
interface ShownResult extends KeyResult {
  forStatus: KeyStatus | null;
}

/**
 * The key panel: what is held, what is wrong, the location verification, and setting up or removing keys. No secrets: the status holds
 * only fingerprints and fixed phrases. `onRecheck` reads the status again (offered while it is unknown). `latest` is the newest status
 * applied, which can be ahead of `status` (a successful outcome hands its status over just before the reply).
 */
export function KeyPanel({
  keys,
  status,
  latest,
  onStatus,
  onRecheck,
  environment,
}: {
  keys: KeysApi | undefined;
  status: KeyStatus | null;
  latest: () => KeyStatus | null;
  onStatus: (s: KeyStatus) => void;
  onRecheck: () => void;
  /** The run's environment (`window.improvedbroccoli.core.environment`): production words the set-up differently (KaDesk's decision 20). */
  environment: Environment;
}) {
  const [typed, setTyped] = useState('');
  const [typedSub, setTypedSub] = useState('');
  // Which action runs: every action's controls stay disabled while any does.
  const [busyAction, setBusyAction] = useState<KeyAction | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [result, setResult] = useState<ShownResult | null>(null);
  // The time, refreshed once a minute, so the attestation's words follow an expiry while the window stays open.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  // Progress phrases arrive while a set-up runs; the latest one is shown.
  useEffect(() => {
    if (!keys) return undefined;
    let off: (() => void) | undefined;
    try {
      off = keys.onProgress((p) => setProgress(p));
    } catch {
      off = undefined;
    }
    return () => {
      if (typeof off === 'function') off();
    };
  }, [keys]);

  if (!keys) {
    return (
      <section aria-label="Keys">
        <div style={label}>Keys</div>
        <div style={{ fontSize: 14 }}>This window has no key setup.</div>
      </section>
    );
  }

  const busy = busyAction !== null;
  const run = (which: KeyAction, action: () => ReturnType<KeysApi['bootstrap']>, successText: SuccessText, clear: () => void = () => setTyped('')) => {
    void runKeyAction(action, successText, {
      begin: () => {
        setBusyAction(which);
        setProgress(null);
        setResult(null);
      },
      onStatus,
      onSucceeded: clear,
      setResult: (r) => setResult({ ...r, forStatus: latest() }),
      end: () => {
        setBusyAction(null);
        setProgress(null);
      },
    });
  };

  const keyId = cleanKeyId(typed);
  const subKeyId = cleanKeyId(typedSub);
  const attestation = status ? attestationText(status.attestation, now / 1000) : 'not checked yet';
  const shownResult = result && resultStillApplies(result.forStatus, status) ? result : null;

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (busy || keyId === '') return;
    run('setup', () => keys.bootstrap(keyId), setupSuccessText);
  };

  const progressLine = (part: KeyAction) => {
    const text = progressFor(part, busyAction, progress);
    return text === null ? null : <div style={{ fontSize: 14, opacity: 0.85 }}>{text}</div>;
  };

  const onSubmitSub = (e: FormEvent) => {
    e.preventDefault();
    if (busy || subKeyId === '') return;
    run('perps', () => keys.makePerpsSubaccount(subKeyId), perpsSubaccountSuccessText, () => setTypedSub(''));
  };

  return (
    <section aria-label="Keys" style={{ display: 'grid', gap: 10 }}>
      <div style={label}>Keys</div>
      <div style={{ fontSize: 16 }}>{status ? keysHeldText(status) : 'Key status unknown'}</div>
      {status ? null : (
        <div>
          <button type="button" style={button} onClick={onRecheck}>
            Check again
          </button>
        </div>
      )}
      {status?.problem != null ? <div style={{ fontSize: 14, color: 'var(--improvedbroccoli-danger-text)' }}>{status.problem}</div> : null}
      <div style={{ fontSize: 14 }}>
        Location verification: {attestation}
        <div>
          <button type="button" style={{ ...button, marginTop: 4 }} onClick={() => void Promise.resolve().then(() => keys.openAttestationPage()).catch(() => undefined)}>
            Open Kalshi's location verification page
          </button>
        </div>
      </div>

      <div style={{ display: 'grid', gap: 6 }}>
        <div style={label}>Set up keys</div>
        <div style={{ fontSize: 14 }}>{setupIntroText(status, environment)}</div>
        <form onSubmit={onSubmit} style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <input
            type="text"
            aria-label="Full-access key ID"
            placeholder="For Set up keys: full-access key ID"
            value={typed}
            disabled={busy}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setTyped(e.target.value)}
            style={{ padding: '6px 8px', fontSize: 14, minWidth: 280 }}
          />
          <button type="submit" disabled={busy || keyId === ''} style={button}>
            Set up keys
          </button>
        </form>
        {progressLine('setup')}
      </div>

      <div style={{ display: 'grid', gap: 6 }}>
        <div style={label}>Perps subaccount</div>
        {status?.perpsSubaccount !== undefined ? (
          <div style={{ fontSize: 14 }}>Perps subaccount: made (number {status.perpsSubaccount})</div>
        ) : (
          <>
            <div style={{ fontSize: 14 }}>{PERPS_SUBACCOUNT_INTRO}</div>
            <form onSubmit={onSubmitSub} style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <input
                type="text"
                aria-label="Full-access key ID for the perps subaccount"
                placeholder="For Make perps subaccount: full-access key ID"
                value={typedSub}
                disabled={busy}
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => setTypedSub(e.target.value)}
                style={{ padding: '6px 8px', fontSize: 14, minWidth: 280 }}
              />
              <button type="submit" disabled={busy || subKeyId === ''} style={button}>
                Make perps subaccount
              </button>
            </form>
          </>
        )}
        {progressLine('perps')}
      </div>

      <div>
        <button type="button" disabled={busy} style={button} onClick={() => run('remove', () => keys.remove(), 'Keys removed from this computer.')}>
          Remove keys from this computer
        </button>
        {progressLine('remove')}
      </div>
      {shownResult ? (
        <div role={shownResult.failed ? 'alert' : 'status'} style={{ fontSize: 14, color: shownResult.failed ? 'var(--improvedbroccoli-danger-text)' : undefined }}>
          {shownResult.text}
        </div>
      ) : null}
    </section>
  );
}
