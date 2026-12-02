import { describe, expect, it } from 'vitest';
import type { Capability, Environment } from '@improvedbroccoli/protocol';
import { capabilityLabel, simulatedBand, simulatedLabel, type CapabilityTone } from './capability-label';

describe('capabilityLabel', () => {
  it('maps each capability to its marker', () => {
    expect(capabilityLabel({ environment: 'production', capability: 'public', problem: null }, 'production').text).toBe('PUBLIC DATA ONLY');
    expect(capabilityLabel({ environment: 'production', capability: 'read-only', problem: null }, 'production').text).toBe('READ-ONLY');
    expect(capabilityLabel({ environment: 'production', capability: 'unavailable', problem: null }, 'production').text).toBe('KEYS UNAVAILABLE');
  });

  it('pins every capability tone when there is no problem', () => {
    const tones: Record<Capability, CapabilityTone> = {
      public: 'public',
      'read-only': 'read',
      unavailable: 'unavailable',
    };
    for (const [cap, tone] of Object.entries(tones)) {
      expect(capabilityLabel({ environment: 'production', capability: cap as Capability, problem: null }, 'production').tone).toBe(tone);
    }
  });

  it('says unknown when there is no status', () => {
    expect(capabilityLabel(null, 'production')).toEqual({ text: 'KEY STATUS UNKNOWN', tone: 'unknown' });
    expect(capabilityLabel(undefined, 'production').text).toBe('KEY STATUS UNKNOWN');
  });

  it('does not claim a capability it does not know, trading included (decision 53)', () => {
    for (const cap of ['bogus', 'trading', 'trading-no-transfer']) {
      expect(capabilityLabel({ environment: 'production', capability: cap as Capability, problem: null }, 'production')).toEqual({ text: 'KEY STATUS UNKNOWN', tone: 'unknown' });
    }
  });

  it('keeps the table text but turns a read-only marker to the warning tone when the status reports a problem', () => {
    expect(capabilityLabel({ environment: 'production', capability: 'read-only', problem: 'The key was not accepted.' }, 'production')).toEqual({ text: 'READ-ONLY', tone: 'warning' });
  });

  it('leaves the other markers alone when there is a problem', () => {
    expect(capabilityLabel({ environment: 'production', capability: 'public', problem: 'x' }, 'production')).toEqual({ text: 'PUBLIC DATA ONLY', tone: 'public' });
    expect(capabilityLabel({ environment: 'production', capability: 'unavailable', problem: 'x' }, 'production')).toEqual({ text: 'KEYS UNAVAILABLE', tone: 'unavailable' });
    expect(capabilityLabel({ environment: 'production', capability: 'bogus' as Capability, problem: 'x' }, 'production').tone).toBe('unknown');
  });

  it('says unknown for a status of the other environment, whatever its capability', () => {
    const unknown = { text: 'KEY STATUS UNKNOWN', tone: 'unknown' };
    const caps: Capability[] = ['public', 'read-only', 'unavailable'];
    const other = 'demo' as unknown as Environment;
    for (const cap of caps) {
      expect(capabilityLabel({ environment: other, capability: cap, problem: null }, 'production')).toEqual(unknown);
      expect(capabilityLabel({ environment: 'production', capability: cap, problem: null }, other)).toEqual(unknown);
      expect(capabilityLabel({ environment: other, capability: cap, problem: 'x' }, 'production')).toEqual(unknown);
    }
  });

  it('shows the marker for a status of the environment shown', () => {
    expect(capabilityLabel({ environment: 'production', capability: 'read-only', problem: null }, 'production')).toEqual({ text: 'READ-ONLY', tone: 'read' });
  });
});

describe('simulatedLabel', () => {
  it('shows the band only for the synthetic Kalshi', () => {
    expect(simulatedLabel({ synthetic: true })).toBe('SIMULATED KALSHI');
    expect(simulatedLabel({ synthetic: false })).toBeNull();
    expect(simulatedLabel(null)).toBeNull();
    expect(simulatedLabel(undefined)).toBeNull();
  });
});

describe('simulatedBand', () => {
  it('shows the band when main says the run is synthetic, whatever the key status is', () => {
    expect(simulatedBand(true, null)).toBe('SIMULATED KALSHI');
    expect(simulatedBand(true, undefined)).toBe('SIMULATED KALSHI');
    expect(simulatedBand(true, { synthetic: false })).toBe('SIMULATED KALSHI');
  });

  it('shows the band when the key status says synthetic, even if main did not', () => {
    expect(simulatedBand(false, { synthetic: true })).toBe('SIMULATED KALSHI');
    expect(simulatedBand(undefined, { synthetic: true })).toBe('SIMULATED KALSHI');
  });

  it('shows no band for a real run', () => {
    expect(simulatedBand(false, { synthetic: false })).toBeNull();
    expect(simulatedBand(false, null)).toBeNull();
    expect(simulatedBand(undefined, null)).toBeNull();
  });
});
