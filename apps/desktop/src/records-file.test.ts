import { describe, expect, it } from 'vitest';
import { MAX_RECORDS_FILE_BYTES } from '@improvedbroccoli/protocol';
import { createRecordsFile, registerRecordsFileHandlers, RECORDS_FILE_OPEN_CHANNEL } from './records-file';

// Synthetic only.
const make = (picked: string | null, size: number | null, read: () => string = () => 'a,b\n1,2\n') =>
  createRecordsFile({ pickFile: async () => picked, fs: { size: async () => size, readText: async () => read() } });

describe('opening the records file', () => {
  it('reads a small file with its base name, and refuses a big or an unreadable one', async () => {
    expect(await make('C:/x/kalshi-2026.csv', 9).open()).toEqual({ name: 'kalshi-2026.csv', text: 'a,b\n1,2\n' });
    expect(await make('C:/x/big.csv', MAX_RECORDS_FILE_BYTES + 1).open()).toEqual({ refused: "That file is over 20 MB; Kalshi's yearly transactions file is far smaller." });
    expect(await make('C:/x/gone.csv', null).open()).toEqual({ refused: "That file couldn't be read." });
    expect(await make('C:/x/bad.csv', 5, () => { throw new Error('EACCES C:/x/bad.csv'); }).open()).toEqual({ refused: "That file couldn't be read." });
  });
  it('answers null on a cancel and to an untrusted sender', async () => {
    expect(await make(null, 0).open()).toBeNull();
    const handlers = new Map<string, (e: { ok: boolean }) => unknown>();
    registerRecordsFileHandlers<{ ok: boolean }>({ handle: (c, l) => handlers.set(c, l), isTrusted: (e) => e.ok, recordsFile: make('C:/x/a.csv', 3) });
    expect(await handlers.get(RECORDS_FILE_OPEN_CHANNEL)!({ ok: false })).toBeNull();
    expect(await handlers.get(RECORDS_FILE_OPEN_CHANNEL)!({ ok: true })).toMatchObject({ name: 'a.csv' });
  });
});
