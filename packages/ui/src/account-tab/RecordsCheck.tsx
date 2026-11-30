/**
 * The check against Kalshi's file, in the Records section's year block (the records phase's step 4, Kenning's decision 65): the owner opens Kalshi's
 * yearly transactions file with the desktop app's Open dialog, the core checks it against the ledger's lots of the year shown, and the page
 * shows the totals side by side and the lots that need a look. Account data: shown here only. The file's text is passed to the request and
 * kept nowhere; only the latest check's answer is shown, and it clears when the year shown changes.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { RecordsCheck as Check, RecordsCheckTotals, RecordsFileApi } from '@improvedbroccoli/protocol';
import { readBridge } from '../bridge';
import { liveClient } from '../channel';
import { Button } from '../controls';
import {
  cantCheckLine, checkCreditsLine, CHECK_BUTTON_LABEL, CHECK_NEEDS_APP, checkingLine, countsLine, EVERY_LOT_MATCHED, fileLine, lotLine, lotsSummary, subtraderLine, unreadableSummary, verdictLine,
} from '../records/check-model';
import { exactTitle, moneyText, signOf } from '../records/year-model';
import { toneClass } from '../theme/semantic';
import s from './RecordsCheck.module.css';

const TIMEOUT_MS = 120_000;
const messageOf = (e: unknown): string => (e instanceof Error && e.message ? e.message : 'no answer');
const count = (n: number): string => n.toLocaleString('en-US');

/** The bridge's file-opening call, or null when this page has none. */
function recordsFileApi(): RecordsFileApi | null {
  const api = readBridge(window as unknown as { improvedbroccoli?: unknown })?.recordsFile as Partial<RecordsFileApi> | undefined;
  return api && typeof api.open === 'function' ? (api as RecordsFileApi) : null;
}

const COLUMNS = [
  ['kalshi', 'Kalshi'],
  ['improvedbroccoli', 'improvedbroccoli'],
] as const;
const TOTAL_ROWS = [
  ['withFees', 'With fees'],
  ['withoutFees', 'Before fees'],
  ['fees', 'Fees'],
] as const;

function Totals({ check }: { check: Check }) {
  return (
    <table className={s.table} data-testid="records-check-totals">
      <thead>
        <tr>
          <td aria-hidden="true" />
          {COLUMNS.map(([, label]) => (
            <th key={label}>{label}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {TOTAL_ROWS.map(([key, label]) => (
          <tr key={key}>
            <th scope="row">{label}</th>
            {COLUMNS.map(([who]) => {
              const totals: RecordsCheckTotals = check[who];
              const tone = key === 'fees' ? '' : toneClass(signOf(totals[key]));
              return (
                <td key={who} data-testid={`records-check-${who}-${key}`} className={tone || undefined} title={exactTitle(totals[key])}>
                  {moneyText(totals[key])}
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Result({ name, check }: { name: string; check: Check }) {
  const { unreadable, lots } = check;
  const nothing = check.rows === 0;
  return (
    <div className={s.result} data-testid="records-check-result" role="region" aria-label="The check against Kalshi's file">
      <p className={s.line} data-testid="records-check-file">
        {fileLine(name, check)}
      </p>
      {nothing ? (
        <p className={s.line} data-testid="records-check-nothing">
          Nothing was compared.
        </p>
      ) : (
        <>
          <p className={s.line} data-testid="records-check-counts">
            {countsLine(check)}
          </p>
          <Totals check={check} />
          <p className={s.line} data-testid="records-check-verdict">
            {verdictLine(check.totalsAgree)}
          </p>
          <p className={s.line} data-testid="records-check-credits">
            {checkCreditsLine(check)}
          </p>
          {check.subtraders.map((t) => (
            <p key={t.id} className={s.line} data-testid="records-check-subtrader" title={t.id}>
              {subtraderLine(t)}
            </p>
          ))}
        </>
      )}
      {unreadable.count > 0 && (
        <details className={s.details} data-testid="records-check-unreadable">
          <summary>{unreadableSummary(unreadable.count)}</summary>
          <ul>
            {unreadable.lines.map((line, i) => (
              <li key={i} data-testid="records-check-unreadable-line">
                {line}
              </li>
            ))}
            {unreadable.count > unreadable.lines.length && <li data-testid="records-check-unreadable-more">and {count(unreadable.count - unreadable.lines.length)} more</li>}
          </ul>
        </details>
      )}
      {nothing ? null : lots.count === 0 ? (
        <p className={s.line} data-testid="records-check-lots-none">
          {EVERY_LOT_MATCHED}
        </p>
      ) : (
        <details className={s.details} data-testid="records-check-lots">
          <summary>{lotsSummary(lots.count)}</summary>
          <ul>
            {lots.lines.map((lot, i) => (
              <li key={i} data-testid="records-check-lot">
                {lotLine(lot)}
              </li>
            ))}
            {lots.count > lots.lines.length && <li data-testid="records-check-lots-more">and {count(lots.count - lots.lines.length)} more</li>}
          </ul>
        </details>
      )}
    </div>
  );
}

export function RecordsCheck({ year }: { year: number }) {
  const api = recordsFileApi();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [shown, setShown] = useState<{ name: string; check: Check } | null>(null);
  const alive = useRef(true);
  const latest = useRef(0);
  const yearNow = useRef(year);
  yearNow.current = year;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  // The year shown changed: the answer for the old year is cleared and one still out is dropped.
  useEffect(() => {
    latest.current += 1;
    setBusy(false);
    setStatus('');
    setShown(null);
  }, [year]);

  const run = useCallback(async () => {
    if (!api) return;
    const mine = ++latest.current;
    const asked = yearNow.current;
    const current = () => alive.current && mine === latest.current && asked === yearNow.current;
    setBusy(true); // the Open dialog counts: a second click waits for it
    try {
      const file = await api.open();
      if (!current()) return;
      if (file === null) return void setBusy(false); // cancelled: nothing changes
      if ('refused' in file) {
        setStatus(file.refused);
        return void setBusy(false);
      }
      setShown(null);
      setStatus(checkingLine(file.name));
      const reply = await liveClient.request({ type: 'records-check', year: asked, csv: file.text }, 'records-check-result', TIMEOUT_MS);
      if (!current()) return;
      setBusy(false);
      if (reply.outcome.ok) {
        setStatus('');
        setShown({ name: file.name, check: reply.outcome.check });
      } else setStatus(reply.outcome.reason);
    } catch (e) {
      if (!current()) return;
      setBusy(false);
      setStatus(cantCheckLine(messageOf(e)));
    }
  }, [api]);

  return (
    <div className={s.block}>
      <div>
        <Button
          small
          variant="secondary"
          data-testid="records-check-open"
          disabled={!api || busy}
          title={api ? undefined : CHECK_NEEDS_APP}
          onClick={() => void run()}
        >
          {CHECK_BUTTON_LABEL}
        </Button>
      </div>
      <p className={s.line} data-testid="records-check-status" role="status">
        {status}
      </p>
      {shown && shown.check.year === year && <Result name={shown.name} check={shown.check} />}
    </div>
  );
}
