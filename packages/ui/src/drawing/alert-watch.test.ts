import { describe, expect, it } from 'vitest';
import { alertWatched, holdAlertWatch } from './alert-watch';

describe('the hidden-tab watch for alerts, counted (decision 60, 198a: two tabs of one instrument)', () => {
  it('watches an instrument while any chart holds it, a letting go counted once', () => {
    const a = holdAlertWatch('KXW');
    const b = holdAlertWatch('KXW');
    a();
    a(); // twice: once only
    expect(alertWatched('KXW')).toBe(true);
    b();
    expect([alertWatched('KXW'), alertWatched(null)]).toEqual([false, false]);
  });
});
