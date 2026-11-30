/**
 * The year's figures in the Records section (the records phase's step 3): the closed lots of a tax year as Form 8949 totals them, the fees,
 * credits and still-open lots as lines, the interest typed in from Kalshi's 1099-INT, and what the lots couldn't square. Account data: shown
 * here only. Only the latest ask's answer is shown; the figures shown stay while a new ask is out.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { LedgerExportApi, RecordsYear } from '@improvedbroccoli/protocol';
import { liveClient } from '../channel';
import { Button, Select, TextInput } from '../controls';
import { LedgerExportDialog } from '../records/LedgerExportDialog';
import { RequestFailed } from '../request-client';
import {
  ASKING_LINE, BAD_INTEREST_LINE, cantReadLine, cantSaveLine, creditsLine, dollarsText, exactTitle, interestAmount, interestTypedLine, LEFT_OUT_LINE, moneyText, NO_INTEREST_LINE, NO_PROBLEMS_LINE, openLine, problemsSummary, signOf,
} from '../records/year-model';
import { toneClass } from '../theme/semantic';
import { RecordsCheck } from './RecordsCheck';
import s from './YearFigures.module.css';

const TIMEOUT_MS = 30_000;
const RETRY_MS = 2000;
const NOT_READY_RETRY_MS = 1000; // the core isn't connected yet
const REFUSED_RETRY_MS = 5000; // the core refuses while its ledger is starting
const messageOf = (e: unknown): string => (e instanceof Error && e.message ? e.message : 'no answer');
const count = (n: number): string => n.toLocaleString('en-US');

type Ask = { type: 'records-year'; year: number | null } | { type: 'records-interest'; year: number; amount: string | null };

const BOXES = ['C', 'F', 'total'] as const;
const ROWS = [
  ['lots', 'Lots'],
  ['proceeds', 'Proceeds'],
  ['cost', 'Cost basis'],
  ['gain', 'Gain or loss'],
] as const;

/** A money figure to the cent in its gain or loss colour (zero uncoloured), the exact figure on hover when it has more than cents. */
function GainText({ text, dollars = false }: { text: string; dollars?: boolean }) {
  return (
    <span className={toneClass(signOf(text)) || undefined} title={exactTitle(text)}>
      {dollars ? dollarsText(text) : moneyText(text)}
    </span>
  );
}

/** `api`: the bridge's export calls, or null when this page has none (read once by the Records section). */
export function YearFigures({ reloadKey, api }: { reloadKey: number | null; api: LedgerExportApi | null }) {
  const [figures, setFigures] = useState<RecordsYear | null>(null);
  const [asking, setAsking] = useState(false);
  const [failure, setFailure] = useState<{ message: string; refused: boolean; notReady: boolean } | null>(null);
  const [exportYear, setExportYear] = useState<number | null>(null); // the year of the open Form 8949 dialog
  const [text, setText] = useState('');
  const [interestNote, setInterestNote] = useState<'saving' | 'bad' | { failed: string } | null>(null);
  const alive = useRef(true);
  const latest = useRef(0);
  const shown = useRef<number | null>(null);
  const seen = useRef<number | null>(null);
  const wanted = useRef<number | null>(null); // the year last picked or answered: Refresh and the reload ask for it
  const typed = useRef(false); // the owner has typed in the box since it was last filled
  const mountAsked = useRef(false);

  const ask = useCallback(async (request: Ask) => {
    const mine = ++latest.current;
    setAsking(true);
    if (request.type === 'records-interest') setInterestNote('saving');
    try {
      const reply = await liveClient.request({ ...request }, 'records-year-result', TIMEOUT_MS);
      if (!alive.current || mine !== latest.current) return;
      const refill = request.type === 'records-interest' || shown.current !== reply.figures.year || !typed.current;
      shown.current = reply.figures.year;
      wanted.current = reply.figures.year;
      setFigures(reply.figures);
      if (refill) {
        setText(reply.figures.interest?.amount ?? '');
        typed.current = false;
      }
      setFailure(null);
      setInterestNote(null);
      setAsking(false);
    } catch (e) {
      if (!alive.current || mine !== latest.current) return;
      setAsking(false);
      if (request.type === 'records-interest') setInterestNote({ failed: messageOf(e) });
      else {
        setInterestNote((n) => (n === 'saving' ? null : n)); // a save this ask replaced can no longer answer
        setFailure({
          message: messageOf(e),
          refused: e instanceof RequestFailed && e.reason === 'refused',
          notReady: e instanceof RequestFailed && (e.reason === 'no-port' || e.reason === 'reset'),
        });
      }
    }
  }, []);
  const askYear = useCallback((year: number | null = wanted.current) => void ask({ type: 'records-year', year }), [ask]);

  useEffect(() => {
    alive.current = true;
    if (!mountAsked.current) {
      mountAsked.current = true; // StrictMode runs this twice: one ask is out, not two
      askYear(null);
    }
    return () => {
      alive.current = false;
    };
  }, [askYear]);
  // The page can open before the core connects or while its ledger starts: while no figures have come and the ask failed, ask again.
  useEffect(() => {
    if (figures !== null || failure === null) return;
    const timer = setTimeout(() => askYear(null), failure.refused ? REFUSED_RETRY_MS : failure.notReady ? NOT_READY_RETRY_MS : RETRY_MS);
    return () => clearTimeout(timer);
  }, [figures, failure, askYear]);
  // A read of the history that has just finished: its fills may have changed the year.
  useEffect(() => {
    if (reloadKey === null || reloadKey === seen.current) return;
    seen.current = reloadKey;
    askYear();
  }, [reloadKey, askYear]);

  const save = () => {
    const parsed = interestAmount(text);
    if (!parsed.ok) return setInterestNote('bad');
    if (figures) void ask({ type: 'records-interest', year: figures.year, amount: parsed.amount });
  };

  const saving = interestNote === 'saving';
  const status = asking || (failure?.notReady && figures === null) ? ASKING_LINE : failure ? cantReadLine(failure.message) : '';
  const interestLine =
    interestNote === 'saving' ? 'Saving…'
    : interestNote === 'bad' ? BAD_INTEREST_LINE
    : interestNote ? cantSaveLine(interestNote.failed)
    : figures?.interest ? interestTypedLine(figures.interest.enteredMs)
    : NO_INTEREST_LINE;
  const total = figures && { lots: figures.lots, proceeds: figures.proceeds, cost: figures.cost, gain: figures.gain };

  return (
    <div className={s.block} data-testid="records-year">
      <div className={s.top}>
        <span id="records-year-label" className={s.label}>
          Tax year
        </span>
        <Select
          small
          testId="records-year-select"
          labelledBy="records-year-label"
          disabled={!figures || saving}
          value={String(figures?.year ?? '')}
          options={(figures?.years ?? []).map((y) => ({ value: String(y), label: String(y) }))}
          onChange={(y) => {
            wanted.current = Number(y);
            askYear(Number(y));
          }}
        />
        <Button small variant="secondary" data-testid="records-year-refresh" disabled={saving} onClick={() => askYear()}>
          Refresh
        </Button>
      </div>
      <p className={s.line} data-testid="records-year-status" role="status">
        {status}
      </p>
      {figures && total && (
        <>
          <table className={s.table} data-testid="records-year-table">
            <thead>
              <tr>
                <td aria-hidden="true" />
                <th>Short term (C)</th>
                <th>Long term (F)</th>
                <th>Total</th>
              </tr>
            </thead>
            <tbody>
              {ROWS.map(([key, label]) => (
                <tr key={key}>
                  <th scope="row">{label}</th>
                  {BOXES.map((box) => {
                    const row = box === 'total' ? total : figures.byBox[box];
                    return (
                      <td key={box} data-testid={`records-year-${box}-${key}`} title={key === 'lots' || key === 'gain' ? undefined : exactTitle(row[key])}>
                        {key === 'lots' ? count(row.lots) : key === 'gain' ? <GainText text={row.gain} /> : moneyText(row[key])}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
          <p className={s.line} data-testid="records-year-before-fees">
            Gain or loss before fees: <GainText text={figures.gainWithoutFees} dollars />
          </p>
          <p className={s.line} data-testid="records-year-fees">
            Fees: <span title={exactTitle(figures.fees)}>{dollarsText(figures.fees)}</span>
          </p>
          <p className={s.line} data-testid="records-year-credits" title={exactTitle(figures.credits.total)}>
            {creditsLine(figures.credits)}
          </p>
          <p className={s.line} data-testid="records-year-open">
            {openLine(figures.openLots, figures.year === figures.years[0])}
          </p>
          <p className={s.line} data-testid="records-year-left-out">
            {LEFT_OUT_LINE}
          </p>
          <div className={s.interest}>
            <label htmlFor="records-interest-input" className={s.label}>
              Interest (Kalshi&apos;s 1099-INT)
            </label>
            <div className={s.top}>
              <TextInput
                compact
                id="records-interest-input"
                data-testid="records-interest-input"
                className={s.input}
                inputMode="decimal"
                placeholder="0.00"
                value={text}
                aria-invalid={interestNote === 'bad' || undefined}
                aria-describedby="records-interest-line"
                onChange={(e) => {
                  typed.current = true;
                  setText(e.target.value);
                  if (interestNote !== 'saving') setInterestNote(null);
                }}
                onKeyDown={(e) => e.key === 'Enter' && interestNote !== 'saving' && save()}
              />
              <Button small variant="secondary" data-testid="records-interest-save" disabled={interestNote === 'saving'} onClick={save}>
                Save
              </Button>
            </div>
            <p id="records-interest-line" className={s.line} data-testid="records-interest-line" role="status">
              {interestLine}
            </p>
          </div>
          {figures.problems.count === 0 ? (
            <p className={s.line} data-testid="records-year-problems-none">
              {NO_PROBLEMS_LINE}
            </p>
          ) : (
            <details className={s.problems} data-testid="records-year-problems">
              <summary>{problemsSummary(figures.problems.count)}</summary>
              <ul>
                {figures.problems.lines.map((line, i) => (
                  <li key={i} data-testid="records-year-problem">
                    {line}
                  </li>
                ))}
                {figures.problems.count > figures.problems.lines.length && (
                  <li data-testid="records-year-problems-more">and {count(figures.problems.count - figures.problems.lines.length)} more</li>
                )}
              </ul>
            </details>
          )}
          <div>
            <Button
              small
              variant="secondary"
              data-testid="records-8949-open"
              disabled={!api}
              title={api ? undefined : 'Exporting needs the desktop app.'}
              onClick={() => setExportYear(figures.year)}
            >
              Export Form 8949…
            </Button>
          </div>
          <RecordsCheck year={figures.year} />
          {exportYear !== null && api && <LedgerExportDialog api={api} form8949={{ year: exportYear }} onClose={() => setExportYear(null)} />}
        </>
      )}
    </div>
  );
}
