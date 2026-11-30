import { describe, expect, it } from 'vitest';
import { readBridge, readZoom, sendAlert } from './bridge';

const core = (environment: unknown) => ({ environment, state: async () => 'ready', onState: () => () => {} });

describe('readBridge', () => {
  it('returns the bridge for production', () => {
    const improvedbroccoli = { core: core('production') };
    expect(readBridge({ improvedbroccoli })).toBe(improvedbroccoli);
  });

  it('returns a bridge that carries the synthetic flag, and one without it', () => {
    const withFlag = { core: { ...core('production'), synthetic: true } };
    expect(readBridge({ improvedbroccoli: withFlag })).toBe(withFlag);
    expect(readBridge({ improvedbroccoli: { core: core('production') } })).not.toBeNull();
  });

  it('still fails closed on a wrong environment when the synthetic flag is set', () => {
    expect(readBridge({ improvedbroccoli: { core: { ...core('staging'), synthetic: true } } })).toBeNull();
    expect(readBridge({ improvedbroccoli: { core: { ...core(undefined), synthetic: true } } })).toBeNull();
  });

  it('returns null when there is no bridge or it is malformed', () => {
    expect(readBridge({})).toBeNull();
    expect(readBridge({ improvedbroccoli: null })).toBeNull();
    expect(readBridge({ improvedbroccoli: 'x' })).toBeNull();
    expect(readBridge({ improvedbroccoli: {} })).toBeNull();
    expect(readBridge({ improvedbroccoli: { core: core('staging') } })).toBeNull();
    expect(readBridge({ improvedbroccoli: { core: core(undefined) } })).toBeNull();
    expect(readBridge({ improvedbroccoli: { core: { environment: 'production' } } })).toBeNull();
  });

  it('returns null when the core lacks state or onState, each missing the other', () => {
    expect(readBridge({ improvedbroccoli: { core: { environment: 'production', state: async () => 'ready' } } })).toBeNull();
    expect(readBridge({ improvedbroccoli: { core: { environment: 'production', onState: () => () => {} } } })).toBeNull();
  });

  it('sendAlert calls the bridge, and does nothing without a bridge or in an older preload', () => {
    const kinds: string[] = [];
    sendAlert({ improvedbroccoli: { core: core('production'), alert: (k: string) => kinds.push(k) } }, 'interrupt');
    expect(kinds).toEqual(['interrupt']);
    expect(() => sendAlert({ improvedbroccoli: { core: core('production') } }, 'interrupt')).not.toThrow();
    expect(() => sendAlert({}, 'interrupt')).not.toThrow();
    const throwing = { core: core('production'), alert: () => { throw new Error('x'); } };
    expect(() => sendAlert({ improvedbroccoli: throwing }, 'interrupt')).not.toThrow();
  });

  it('readZoom returns the bridge zoom, and null without one', () => {
    const zoom = { get: () => 1, set: () => {} };
    expect(readZoom({ improvedbroccoli: { core: core('production'), zoom } })).toBe(zoom);
    expect(readZoom({ improvedbroccoli: { core: core('production') } })).toBeNull();
    expect(readZoom({ improvedbroccoli: { core: core('production'), zoom: { get: () => 1 } } })).toBeNull();
  });

  it('returns null for an environment that is not exactly production, demo included', () => {
    for (const env of ['demo', 'Demo', 'PRODUCTION', ' production', '', {}, [], 0, true]) {
      expect(readBridge({ improvedbroccoli: { core: core(env) } })).toBeNull();
    }
  });
});
