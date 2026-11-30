/**
 * The Account tab's Records section (the records phase, docs/ledger.md): where the ledger's exports and the tax report's steps sit. One
 * button reads the owner's history from Kalshi into the ledger (the backfill, with its status line and Cancel); the other is "Export the ledger…" (Kenning's decision 66). Outside the desktop app the page has no way to write files, so the button is
 * greyed and says so.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { LedgerExportApi, RecordsBackfillState } from '@improvedbroccoli/protocol';
import { liveClient } from '../channel';
import { readBridge } from '../bridge';
import { Button } from '../controls';
import { backfillLine, cantCancelLine, cantStartLine, IDLE_LINE } from '../records/backfill-model';
import { LedgerExportDialog } from '../records/LedgerExportDialog';
import { RequestFailed } from '../request-client';
import { YearFigures } from './YearFigures';
import s from './RecordsSection.module.css';

/** The bridge's export calls, or null when this page has none. */
function exportApi(): LedgerExportApi | null {
  const api = readBridge(window as unknown as { improvedbroccoli?: unknown })?.ledgerExport as Partial<LedgerExportApi> | undefined;
  return api && typeof api.defaults === 'function' && typeof api.chooseFolder === 'function' && typeof api.write === 'function' && typeof api.showInFolder === 'function' ? (api as LedgerExportApi) : null;
}

const POLL_MS = 1000;
const REQUEST_TIMEOUT_MS = 15_000;
const messageOf = (e: unknown): string => (e instanceof Error && e.message ? e.message : 'no answer');

/** The backfill's state and its calls: `status` on mount, then every second while it runs. The counts are all the page keeps. */
function useBackfill() {
  const [state, setState] = useState<RecordsBackfillState | null>(null);
  const [problem, setProblem] = useState<{ action: 'start' | 'cancel'; message: string } | null>(null);
  const [refused, setRefused] = useState(false); // the core refused a status ask: it has no backfill to ask about, so the page stops asking
  const alive = useRef(true);
  // When a read this page saw running has finished (its end time): the year's figures are asked for again then, and not for a read that
  // had finished before the page opened.
  const [finishedAt, setFinishedAt] = useState<number | null>(null);
  const lastStatus = useRef<RecordsBackfillState['status'] | null>(null);
  const inFlight = useRef(false);
  const ask = useCallback(async (action: 'start' | 'status' | 'cancel') => {
    if (action === 'status' && inFlight.current) return; // a poll waits for the last answer; a click never does
    if (action === 'status') inFlight.current = true;
    try {
      const reply = await liveClient.request({ type: 'records-backfill', action }, 'records-backfill-state', REQUEST_TIMEOUT_MS);
      if (!alive.current) return;
      if (lastStatus.current === 'running' && (reply.state.status === 'done' || reply.state.status === 'failed' || reply.state.status === 'cancelled')) setFinishedAt(reply.state.endedAtMs ?? Date.now());
      lastStatus.current = reply.state.status;
      setState(reply.state);
      setProblem(null);
      setRefused(false);
    } catch (e) {
      if (!alive.current) return;
      if (action !== 'status') setProblem({ action, message: messageOf(e) });
      else if (e instanceof RequestFailed && e.reason === 'refused') setRefused(true); // any other failed status ask (no core yet, no answer) is asked again below
    } finally {
      if (action === 'status') inFlight.current = false;
    }
  }, []);
  useEffect(() => {
    alive.current = true;
    void ask('status');
    return () => {
      alive.current = false;
    };
  }, [ask]);
  const running = state?.status === 'running';
  // Asked again every second while it runs, and while no answer has come yet (the page can open before the core is connected), unless the core refused.
  const polling = (running || state === null) && !refused;
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(() => void ask('status'), POLL_MS);
    return () => clearInterval(timer);
  }, [polling, ask]);
  return { state, problem, running, finishedAt, ask };
}

export function RecordsSection() {
  const api = exportApi();
  const [open, setOpen] = useState(false);
  const { state, problem, running, finishedAt, ask } = useBackfill();
  const line = problem !== null ? (problem.action === 'cancel' ? cantCancelLine(problem.message) : cantStartLine(problem.message)) : state ? backfillLine(state) : IDLE_LINE;
  return (
    <section className={s.section} data-testid="records-section">
      <h2 className={s.heading}>Records</h2>
      <YearFigures reloadKey={finishedAt} api={api} />
      <div className={s.backfill}>
        <div className={s.buttons}>
          <Button variant="secondary" data-testid="backfill-start" disabled={running} onClick={() => void ask('start')}>
            Read my history from Kalshi
          </Button>
          {running && (
            <Button variant="secondary" data-testid="backfill-cancel" onClick={() => void ask('cancel')}>
              Cancel
            </Button>
          )}
        </div>
        <p className={s.line} data-testid="backfill-status" role="status">
          {line}
        </p>
      </div>
      <div>
        <Button
          variant="secondary"
          data-testid="ledger-export-open"
          disabled={!api}
          title={api ? undefined : 'Exporting the ledger needs the desktop app.'}
          onClick={() => setOpen(true)}
        >
          Export the ledger…
        </Button>
      </div>
      {open && api && <LedgerExportDialog api={api} onClose={() => setOpen(false)} />}
    </section>
  );
}
