/**
 * The one way a feed opens its socket, so a test can hand it a fake one. A TEST SEAM ONLY (the replay tests, KaDesk's decision 48 point 7): the
 * live app never passes a factory, and both feeds then call `new WebSocket(address, options)` from `ws`, exactly as before. A factory is
 * called with the same address and the same options the feed would have used (the signed headers included), and what it returns is used
 * in the same way as a real socket.
 */
import type WebSocket from 'ws';

export type WsFactory = (
  address: string,
  options: { headers: Record<string, string>; handshakeTimeout: number; perMessageDeflate: boolean; maxPayload: number },
) => WebSocket;
