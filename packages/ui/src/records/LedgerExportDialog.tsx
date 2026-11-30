/**
 * The ledger export's dialog (Kenning's decision 66): the formats, the folder, the name, the rows' count and dates, then Export. The page reads
 * the ledger's rows from the core and hands them to main, which writes the files; the rows are the owner's account data, so they are
 * never logged and never held in the dialog's state: the first read keeps only the count line's words, and the rows of each export are a
 * local of its run, read again for it and gone when it returns.
 *
 * A dialog can't open another dialog (controls/Dialog.tsx), so the question "replace these files?" is asked inside this one, in place
 * of the form, and not as a confirm dialog.
 */
import type { ExportSheet, LedgerExportApi, LedgerExportOutcome, LedgerExportRequest, LedgerExportRow } from '@improvedbroccoli/protocol';
import { useEffect, useRef, useState } from 'react';
import { liveClient } from '../channel';
import { Button, Checkbox, DialogShell, TextInput } from '../controls';
import { baseName, countLine, exportedLine, fileNames, form8949CountLine, form8949Name, form8949Title, nameProblem, todayName } from './ledger-export-model';
import s from './LedgerExportDialog.module.css';

const READ_TIMEOUT_MS = 60_000;

/** The count line's state: its words, never the rows. */
type Reading = { kind: 'reading' } | { kind: 'ready'; text: string } | { kind: 'error'; message: string };
/** What an export asks, but for the rows (read afresh for each try) and `replace`. */
type Ask = Omit<LedgerExportRequest, 'rows' | 'replace' | 'form8949'>;
type View = { kind: 'form' } | { kind: 'replace'; files: string[]; req: Ask } | { kind: 'done'; count: number; files: string[] };

const messageOf = (e: unknown): string => (e instanceof Error && e.message ? e.message : 'no answer');
const cantRead = (message: string): string => `The ledger can't be read now: ${message}`;

/** One read of what is to be written: the ledger's rows, or (the Form 8949 export) its file's text and sheet; the count and the line's words. */
interface Read {
  rows: LedgerExportRow[];
  form8949?: { csv: string; sheet: ExportSheet };
  count: number;
  line: string;
}

async function readFor(year: number | undefined): Promise<Read> {
  if (year === undefined) {
    const reply = await liveClient.request({ type: 'ledger-export' }, 'ledger-export-result', READ_TIMEOUT_MS);
    return { rows: reply.rows, count: reply.rows.length, line: countLine(reply.rows) };
  }
  const { file } = await liveClient.request({ type: 'records-8949', year }, 'records-8949-result', READ_TIMEOUT_MS);
  return { rows: [], form8949: { csv: file.csv, sheet: file.sheet }, count: file.rows, line: form8949CountLine(file.rows, file.leftOut, file.problems, year) };
}

/** `form8949`: the Form 8949 export of that year (the records phase's step 5) in place of the ledger's rows. */
export function LedgerExportDialog({ api, onClose, form8949 }: { api: LedgerExportApi; onClose: () => void; form8949?: { year: number } }) {
  const year = form8949?.year;
  const title = year === undefined ? 'Export the ledger' : form8949Title(year);
  const [csv, setCsv] = useState(true);
  const [xlsx, setXlsx] = useState(true);
  const [folder, setFolder] = useState('');
  // Prefilled as the dialog opens: the PC's date then.
  const [name, setName] = useState(() => (year === undefined ? todayName() : form8949Name(year)));
  const [reading, setReading] = useState<Reading>({ kind: 'reading' });
  const [view, setView] = useState<View>({ kind: 'form' });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const alive = useRef(true);
  const replaceNote = useRef<HTMLParagraphElement>(null);
  const resultNote = useRef<HTMLParagraphElement>(null);
  const firstView = useRef(true);

  useEffect(() => {
    alive.current = true;
    api
      .defaults()
      .then((d) => {
        if (alive.current && d) setFolder((f) => f || d.folder);
      })
      .catch(() => {});
    readFor(year).then(
      (read) => alive.current && setReading({ kind: 'ready', text: read.line }),
      (e: unknown) => alive.current && setReading({ kind: 'error', message: messageOf(e) }),
    );
    return () => {
      alive.current = false;
    };
  }, [api, year]);

  // After a view switch the focus goes to the new view's note (the form: the name), so the keyboard isn't left on the page's body.
  useEffect(() => {
    if (firstView.current) {
      firstView.current = false;
      return;
    }
    if (view.kind === 'replace') replaceNote.current?.focus();
    else if (view.kind === 'done') resultNote.current?.focus();
    else document.getElementById('ledger-export-name')?.focus();
  }, [view.kind]);

  const files = fileNames(name, csv, xlsx);
  const nameIssue = nameProblem(name);
  const canExport = !busy && reading.kind !== 'reading' && folder !== '' && nameIssue === undefined;

  /** A change to the name, a format or the folder clears the last problem, which was about the old one. */
  function changed<T>(set: (v: T) => void, v: T) {
    set(v);
    setProblem('');
  }

  const browse = () => {
    api.chooseFolder(folder).then(
      (chosen) => {
        if (alive.current && chosen) changed(setFolder, chosen);
      },
      () => {},
    );
  };

  const run = async (req: Ask, replace: boolean) => {
    setBusy(true);
    setProblem('');
    try {
      let read: Read;
      try {
        read = await readFor(year); // again, so the file is current
      } catch (e) {
        if (alive.current) {
          setReading({ kind: 'error', message: messageOf(e) });
          // The form's count line already says it; the replace question has no count line.
          if (replace) setProblem(cantRead(messageOf(e)));
        }
        return;
      }
      if (!alive.current) return;
      setReading({ kind: 'ready', text: read.line });
      let outcome: LedgerExportOutcome;
      try {
        outcome = await api.write({ ...req, replace, rows: read.rows, ...(read.form8949 && { form8949: read.form8949 }) });
      } catch (e) {
        if (alive.current) setProblem(`The files weren't written: ${messageOf(e)}`);
        return;
      }
      if (!alive.current) return;
      if (outcome.kind === 'written') {
        setView({ kind: 'done', count: read.count, files: outcome.files });
      } else if (outcome.kind === 'exists') {
        setView({ kind: 'replace', files: outcome.files, req });
      } else {
        setProblem(outcome.reason);
        setView({ kind: 'form' });
      }
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  // While a write is under way the dialog can't be closed (Escape, outside click and Cancel all come here).
  const cancel = () => {
    if (!busy) onClose();
  };

  const countText = reading.kind === 'reading' ? 'Reading the ledger…' : reading.kind === 'error' ? cantRead(reading.message) : reading.text;

  if (view.kind === 'done') {
    const names = view.files.map(baseName);
    return (
      <DialogShell
        title={title}
        onCancel={onClose}
        testId="ledger-export-dialog"
        wide
        footer={
          <Button variant="primary" data-testid="ledger-export-close" onClick={onClose}>
            Close
          </Button>
        }
      >
        <p ref={resultNote} tabIndex={-1} className={s.result} data-testid="ledger-export-result">
          {exportedLine(view.count, names)}
        </p>
        <div>
          <Button variant="secondary" data-testid="ledger-export-show" disabled={view.files.length === 0} onClick={() => void api.showInFolder(view.files[0]!).catch(() => {})}>
            Show in folder
          </Button>
        </div>
      </DialogShell>
    );
  }

  if (view.kind === 'replace') {
    const names = view.files.map(baseName);
    const req = view.req;
    return (
      <DialogShell
        title={title}
        onCancel={cancel}
        testId="ledger-export-dialog"
        wide
        footer={
          <>
            <Button
              variant="secondary"
              data-testid="ledger-export-replace-no"
              disabled={busy}
              onClick={() => {
                setProblem('');
                setView({ kind: 'form' });
              }}
            >
              Back
            </Button>
            <Button variant="danger" data-testid="ledger-export-replace-yes" disabled={busy} onClick={() => void run(req, true)}>
              Replace
            </Button>
          </>
        }
      >
        <p ref={replaceNote} tabIndex={-1} className={s.result} data-testid="ledger-export-replace">
          {`Replace ${names.join(' and ')}?`}
        </p>
        <div className={s.problem} role="status">
          {problem}
        </div>
      </DialogShell>
    );
  }

  const onlyOne = csv !== xlsx;
  const lastTicked = 'At least one format stays ticked.';
  return (
    <DialogShell
      title={title}
      onCancel={cancel}
      testId="ledger-export-dialog"
      wide
      footer={
        <>
          <Button variant="secondary" data-testid="ledger-export-cancel" disabled={busy} onClick={cancel}>
            Cancel
          </Button>
          <Button variant="primary" data-testid="ledger-export-go" disabled={!canExport} onClick={() => void run({ folder, name, csv, xlsx }, false)}>
            Export
          </Button>
        </>
      }
    >
      <div className={s.form}>
        <div className={s.label}>Format</div>
        <div className={s.formats}>
          <Checkbox
            testId="ledger-export-csv"
            label="CSV (.csv)"
            checked={csv}
            disabled={busy || (csv && onlyOne)}
            title={csv && onlyOne ? lastTicked : undefined}
            onChange={(v) => changed(setCsv, v)}
          />
          <Checkbox
            testId="ledger-export-xlsx"
            label="Excel (.xlsx)"
            checked={xlsx}
            disabled={busy || (xlsx && onlyOne)}
            title={xlsx && onlyOne ? lastTicked : undefined}
            onChange={(v) => changed(setXlsx, v)}
          />
        </div>
        <div className={s.label}>Folder</div>
        <div className={s.folder}>
          <TextInput className={s.grow} data-testid="ledger-export-folder" readOnly value={folder} title={folder} aria-label="Folder" />
          <Button variant="secondary" data-testid="ledger-export-browse" disabled={busy} onClick={browse}>
            Browse…
          </Button>
        </div>
        <label className={s.label} htmlFor="ledger-export-name">
          Name
        </label>
        <div className={s.nameCell}>
          <TextInput
            id="ledger-export-name"
            data-testid="ledger-export-name"
            value={name}
            disabled={busy}
            aria-invalid={nameIssue !== undefined}
            onChange={(e) => changed(setName, e.target.value)}
          />
          <div className={s.files} data-testid="ledger-export-files">
            {nameIssue === undefined ? `→ ${files.join(', ')}` : ''}
          </div>
        </div>
      </div>
      <div className={s.count} data-testid="ledger-export-count" role="status">
        {countText}
      </div>
      <div className={s.problem} data-testid="ledger-export-problem" role="status">
        {nameIssue ?? problem}
      </div>
    </DialogShell>
  );
}
