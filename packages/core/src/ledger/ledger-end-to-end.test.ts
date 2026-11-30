/**
 * The ledger from the client to the file with nothing faked: `startLedgerWorker` with the real store on one end of a MessageChannel
 * (in this thread, so the messages are structured-cloned as they are between threads), and a real `LedgerClient` on the other end.
 * Synthetic data only.
 */
import { EventEmitter } from 'node:events';
import { readdirSync } from 'node:fs';
import { MessageChannel, type MessagePort } from 'node:worker_threads';
import { afterEach, describe, expect, it } from 'vitest';
import type { PrivateFill } from '../live/private-messages';
import { useTempDir } from '../test-support/temp-dir';
import { LedgerClient } from './ledger-client';
import { LedgerStore } from './ledger-store';
import type { LedgerFillInput, LedgerRecordInput, LedgerRequest, LedgerWorkerLike } from './types';
import { startLedgerWorker } from './worker-start';

const tmp = useTempDir('improvedbroccoli-ledger-e2e-');

/** The client's end of the channel as the worker handle the client expects: 'exit' when the port closes, terminate closes it. */
class PortWorker extends EventEmitter implements LedgerWorkerLike {
  constructor(private readonly port: MessagePort) {
    super();
    port.on('message', (m) => this.emit('message', m));
    port.on('close', () => this.emit('exit', 0));
  }
  postMessage(message: LedgerRequest): void {
    this.port.postMessage(message);
  }
  terminate(): Promise<number> {
    this.port.close();
    return Promise.resolve(0);
  }
}

const clients: LedgerClient[] = [];
const ports: MessagePort[] = [];

afterEach(async () => {
  while (clients.length > 0) await clients.pop()?.close(500);
  while (ports.length > 0) ports.pop()?.close();
});

async function startAll(): Promise<LedgerClient> {
  const { port1, port2 } = new MessageChannel();
  ports.push(port1, port2);
  const client = await LedgerClient.start(
    () => {
      const worker = new PortWorker(port2);
      startLedgerWorker(port1, { file: tmp.file('production', 'ledger.db'), environment: 'production' }, (file, environment) => LedgerStore.open(file, environment));
      return worker;
    },
    { startTimeoutMs: 5_000, callTimeoutMs: 5_000 },
  );
  clients.push(client);
  return client;
}

function required(over: Partial<PrivateFill> = {}): PrivateFill {
  return {
    tradeId: 'trade-1',
    orderId: 'order-1',
    ticker: 'KXTEST-26JAN01-A',
    isTaker: true,
    outcomeSide: 'yes',
    yesPrice: 4_200,
    count: 150,
    fee: 12_345,
    tsMs: 1_800_000_000_250,
    ...over,
  };
}

function input(fill: PrivateFill): LedgerFillInput {
  return { source: 'feed', receivedAtMs: 1_800_000_000_900, fill, raw: '{"type":"fill"}' };
}

describe('the ledger, end to end', () => {
  it('is ready with the file\'s schema version', async () => {
    const client = await startAll();
    expect(client.schemaVersion).toBe(5);
    expect(client.alive).toBe(true);
    await expect(client.call('schemaVersion')).resolves.toBe(5);
    await expect(client.call('quickCheck')).resolves.toBe(true);
  });

  it('adds a fill, then calls the same one a repeat, one that only adds a fact an extra, and one that differs a conflict', async () => {
    const client = await startAll();
    await expect(client.call('addFill', input(required()))).resolves.toBe('added');
    await expect(client.call('addFill', input(required()))).resolves.toBe('repeat');
    await expect(client.call('addFill', input(required({ subaccount: 2 })))).resolves.toBe('extra');
    await expect(client.call('addFill', input(required({ count: 151 })))).resolves.toBe('conflict');
    await expect(client.call('conflictCount')).resolves.toBe(1);
    expect(await client.call('fillCount')).toBeGreaterThanOrEqual(1);
  });

  it('reads back a fill with its optional fields left out, and one with them all present', async () => {
    const client = await startAll();
    // Left out, and sent as `undefined` (structured clone keeps the key with an undefined value).
    await client.call('addFill', input(required({ tradeId: 'plain' })));
    await client.call('addFill', input(required({ tradeId: 'undefs', bookSide: undefined, subaccount: undefined, action: undefined })));
    const complete = required({
      tradeId: 'complete',
      clientOrderId: 'client-1',
      bookSide: 'bid',
      purchasedSide: 'yes',
      action: 'buy',
      postPosition: -250,
      subaccount: 3,
      exchangeIndex: 77,
    });
    await expect(client.call('addFill', input(complete))).resolves.toBe('added');

    const plain = await client.call('getFill', 'plain');
    expect(plain).toEqual({ environment: 'production', source: 'feed', receivedAtMs: 1_800_000_000_900, fill: required({ tradeId: 'plain' }), raw: '{"type":"fill"}' });
    expect(Object.keys(plain?.fill ?? {}).sort()).toEqual(Object.keys(required()).sort());
    expect((await client.call('getFill', 'undefs'))?.fill).toEqual(required({ tradeId: 'undefs' }));
    expect((await client.call('getFill', 'complete'))?.fill).toEqual(complete);
    await expect(client.call('getFill', 'nobody')).resolves.toBeUndefined();
  });

  it('answers a malformed fill with the fixed phrase, and stays usable', async () => {
    const client = await startAll();
    await expect(client.call('addFill', input(required({ count: 0 })))).rejects.toThrow(/^a fill could not be read$/);
    await expect(client.call('addFill', { nonsense: true } as unknown as LedgerFillInput)).rejects.toThrow(/^a fill could not be read$/);
    expect(client.alive).toBe(true);
    await expect(client.call('fillCount')).resolves.toBe(0);
  });

  it('answers a malformed account record with the fixed phrase, and stays usable', async () => {
    const client = await startAll();
    const bad = { nonsense: true } as unknown as LedgerRecordInput;
    await expect(client.call('addRecord', bad)).rejects.toThrow(/^a record could not be read$/);
    expect(client.alive).toBe(true);
    await expect(client.call('recordCount')).resolves.toBe(0);
  });

  it('makes the daily backup once through the client, and calls a second ask an hour later not due', async () => {
    const client = await startAll();
    await client.call('addFill', input(required()));
    const now = 1_800_000_000_000;
    await expect(client.call('backUpDaily', now)).resolves.toBe('made');
    await expect(client.call('backUpDaily', now + 3_600_000)).resolves.toBe('not-due');
    const names = readdirSync(tmp.file('production', 'ledger-backups'));
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^ledger-daily-.+\.db$/);
    expect(client.alive).toBe(true);
  });

  it('closes: the client is no longer alive and calls fail as unavailable', async () => {
    const client = await startAll();
    await client.call('addFill', input(required()));
    await client.close(2_000);
    expect(client.alive).toBe(false);
    await expect(client.call('fillCount')).rejects.toThrow(/^the ledger is unavailable$/);
  });
});
