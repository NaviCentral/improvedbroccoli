/**
 * A fake `ws` socket for the replay tests (test support, not shipped): what `LiveFeed` and `PrivateFeed` use of a socket and no more,
 * and nothing touches the network. The feeds listen for `open`, `message`, `ping`, `unexpected-response`, `error` and `close`, read
 * `readyState` (against `WebSocket.OPEN`, which is 1), and call `send` and `terminate`.
 *
 * The feeds attach their listeners right after the factory returns, so a test or the player must not emit an event from inside the
 * factory call: use `openSoon()`, or open later.
 */
import { EventEmitter } from 'node:events';
import type WebSocket from 'ws';
import type { WsFactory } from '../../live/ws-factory';
import type { Stream } from './sequence-format';

export class FakeWs extends EventEmitter {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readyState: number = FakeWs.CONNECTING;
  /** Every command the feed sent on this socket, in order, as the text it sent. */
  readonly sent: string[] = [];
  /** Called with each text the feed sends (after it is kept in `sent`). The player answers a `subscribe` from here. */
  onSend: ((text: string) => void) | undefined;
  /** How often the feed asked to terminate this socket. */
  terminations = 0;

  constructor(
    readonly address: string = '',
    readonly options: { headers: Record<string, string>; handshakeTimeout: number; perMessageDeflate: boolean; maxPayload: number } | undefined = undefined,
  ) {
    super();
  }

  // ---- what the feed calls ---------------------------------------------------------------------

  /** Like ws: throws while connecting, does nothing once the socket is closing or closed. */
  send(text: string): void {
    if (this.readyState === FakeWs.CONNECTING) throw new Error('WebSocket is not open: readyState 0 (CONNECTING)');
    if (this.readyState !== FakeWs.OPEN) return;
    this.sent.push(text);
    this.onSend?.(text);
  }

  /** The feed's own close: the closing handshake is not played, the socket is gone at once (the `close` event follows, as ws's does). */
  close(code?: number): void {
    if (this.readyState === FakeWs.CLOSED || this.readyState === FakeWs.CLOSING) return;
    this.readyState = FakeWs.CLOSING;
    queueMicrotask(() => this.finish(code ?? 1005));
  }

  /** Destroys the connection at once; the `close` event (code 1006) follows, as it does on a real socket, a moment later. */
  terminate(): void {
    this.terminations += 1;
    if (this.readyState === FakeWs.CLOSED) return;
    this.readyState = FakeWs.CLOSING;
    queueMicrotask(() => this.finish(1006));
  }

  // ---- what the player and tests do (Kalshi's side) ---------------------------------------------

  /** The connection opens: `readyState` is OPEN and the feed's `open` listener runs. */
  open(): void {
    if (this.readyState !== FakeWs.CONNECTING) return;
    this.readyState = FakeWs.OPEN;
    this.emit('open');
  }

  /** The connection opens after the feed has attached its listeners (a microtask later). */
  openSoon(): void {
    queueMicrotask(() => this.open());
  }

  /** A text frame from Kalshi (delivered as a Buffer, not binary, as ws does). */
  receive(text: string): void {
    if (this.readyState !== FakeWs.OPEN) return;
    this.emit('message', Buffer.from(text, 'utf8'), false);
  }

  /** A WebSocket ping from Kalshi. */
  ping(): void {
    if (this.readyState !== FakeWs.OPEN) return;
    this.emit('ping', Buffer.alloc(0));
  }

  /** Kalshi closes the connection (the `close` event, with the code). */
  serverClose(code = 1000): void {
    if (this.readyState === FakeWs.CLOSED) return;
    this.finish(code);
  }

  /** The handshake is refused with this HTTP status (`unexpected-response`, then the feed's `close` handling). */
  refuse(statusCode: number): void {
    if (this.readyState !== FakeWs.CONNECTING) return;
    this.readyState = FakeWs.CLOSED;
    this.emit('unexpected-response', { destroy: () => undefined }, { statusCode, resume: () => undefined });
  }

  /** The `sent` texts that parse as JSON, in order. */
  sentJson(): Record<string, unknown>[] {
    return this.sent.map((t) => JSON.parse(t) as Record<string, unknown>);
  }

  private finish(code: number): void {
    if (this.readyState === FakeWs.CLOSED) return;
    this.readyState = FakeWs.CLOSED;
    this.emit('close', code, Buffer.alloc(0));
  }
}

/**
 * For both feeds' `socketFactory`: makes a `FakeWs` for each connection the feed starts and tells `onOpen` (the player decides when it
 * opens: it must not emit from inside the call, see the top of this file), with the stream its address belongs to.
 */
export function fakeWsFactory(onOpen: (ws: FakeWs, stream: Stream) => void, streamOf: (address: string) => Stream): WsFactory {
  return (address, options) => {
    const ws = new FakeWs(address, options);
    onOpen(ws, streamOf(address));
    return ws as unknown as WebSocket;
  };
}
