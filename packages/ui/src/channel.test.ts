import { describe, expect, it, vi } from 'vitest';
import { withPerpsAlerts } from './channel';

describe('withPerpsAlerts', () => {
  it('raises a perps-alert push and hands every other message on to the request client', () => {
    const client = { nextId: vi.fn(() => 7), attach: vi.fn(), detach: vi.fn(), receive: vi.fn() };
    const report = vi.fn();
    const port = withPerpsAlerts(client, report);
    port.receive({ type: 'perps-alert', what: 'close-not-filling' });
    expect(report).toHaveBeenCalledExactlyOnceWith('close-not-filling');
    expect(client.receive).not.toHaveBeenCalled();
    const reply = { type: 'ticket-perps-take-result', id: 3, result: { kind: 'unknown' } };
    port.receive(reply);
    expect(client.receive).toHaveBeenCalledExactlyOnceWith(reply);
    expect(port.nextId()).toBe(7);
    port.detach();
    expect(client.detach).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledOnce();
  });
});
