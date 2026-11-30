/**
 * The core's two ports as test stand-ins (test support, not shipped): `FakeControl` (main's end of the control channel) and `FakePort`
 * (the page's end of the data channel). Copied from core-control.test.ts, which keeps its own.
 */
import type { CoreToMain, CoreToUi } from '@improvedbroccoli/protocol';
import type { ControlPort, DataPort } from '../../core-control';
import { until } from '../wait';

export class FakeControl implements ControlPort {
  posted: CoreToMain[] = [];
  private handler: ((e: { data: unknown; ports: DataPort[] }) => void) | undefined;
  postMessage(message: CoreToMain): void {
    this.posted.push(message);
  }
  on(_event: 'message', listener: (e: { data: unknown; ports: DataPort[] }) => void): void {
    this.handler = listener;
  }
  deliver(data: unknown, ports: DataPort[] = []): void {
    this.handler!({ data, ports });
  }
  count(type: CoreToMain['type']): number {
    return this.posted.filter((m) => m.type === type).length;
  }
}

export class FakePort implements DataPort {
  posted: CoreToUi[] = [];
  started = false;
  private message: ((e: { data: unknown }) => void) | undefined;
  private closeHandler: (() => void) | undefined;
  /** How often the core closed this port. */
  closeCalls = 0;
  throwOnClose = false;
  postMessage(message: CoreToUi): void {
    this.posted.push(message);
  }
  close(): void {
    this.closeCalls += 1;
    if (this.throwOnClose) throw new Error('already closed');
  }
  on(event: 'message', listener: (e: { data: unknown }) => void): void;
  on(event: 'close', listener: () => void): void;
  on(event: 'message' | 'close', listener: ((e: { data: unknown }) => void) | (() => void)): void {
    if (event === 'message') this.message = listener as (e: { data: unknown }) => void;
    else this.closeHandler = listener as () => void;
  }
  start(): void {
    this.started = true;
  }
  /** What the page sends. */
  send(data: unknown): void {
    this.message!({ data });
  }
  closed(): void {
    this.closeHandler!();
  }
  async reply(id: number): Promise<CoreToUi> {
    await until(() => this.posted.some((m) => 'id' in m && m.id === id), `a reply for ${id}`);
    return this.posted.find((m) => 'id' in m && m.id === id)!;
  }
}
