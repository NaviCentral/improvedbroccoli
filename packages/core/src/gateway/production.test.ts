import { describe, expect, it } from 'vitest';
import { ordersAllowedIn } from './production';

describe("which environments take orders (the owner's setting, Kenning's decision 38)", () => {
  it('refuses a run-time demo, whatever the owner setting', () => {
    expect(ordersAllowedIn('demo' as unknown as 'production', true)).toBe(false);
    expect(ordersAllowedIn('demo' as unknown as 'production', false)).toBe(false);
  });

  it("allows production only while the owner's setting is exactly on", () => {
    expect(ordersAllowedIn('production', true)).toBe(true);
    expect(ordersAllowedIn('production', false)).toBe(false);
    for (const setting of [0, 1, 'true', 'false', null, undefined, {}, []]) {
      expect(ordersAllowedIn('production', setting as never)).toBe(false);
    }
  });

  it('refuses an unknown environment, whatever the setting says', () => {
    for (const env of ['', 'Demo', 'PRODUCTION', 'prod', 'staging', ' demo', 'demo ', null, undefined, 0, 1, true, {}, []]) {
      for (const setting of [true, false]) {
        expect(ordersAllowedIn(env as never, setting)).toBe(false);
      }
    }
  });
});
