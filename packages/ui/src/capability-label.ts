import type { Capability, Environment, KeyStatus } from '@improvedbroccoli/protocol';

/**
 * How the capability marker looks: a colour family, chosen by what the keys can do (display only: nothing trusts it). `warning` is for
 * keys that look able (read-only, trading) while the status reports a problem: the marker never looks healthier than the status.
 */
export type CapabilityTone = 'trading' | 'read' | 'public' | 'unavailable' | 'unknown' | 'warning';

export interface CapabilityLabel {
  text: string;
  tone: CapabilityTone;
}

/**
 * The capability marker's words for the key status of the current environment (docs/stopping.md, "The status markers"). No status
 * (the bridge lacks `keys`, `status()` answered null or failed) is "KEY STATUS UNKNOWN". `trading-no-transfer` can't happen in improvedbroccoli
 * (its trading key never holds transfers), and a capability this page doesn't know is not guessed at: both read as unknown, so the
 * marker never claims what it can't vouch for. A status for another environment than the one shown is no status for this one: it reads as unknown too, whatever its capability. The words are the table's alone: a reported problem for READ-ONLY or TRADING changes
 * only the tone (amber), never the text.
 */
export function capabilityLabel(status: Pick<KeyStatus, 'environment' | 'capability' | 'problem'> | null | undefined, environment: Environment): CapabilityLabel {
  if (status && status.environment !== environment) return { text: 'KEY STATUS UNKNOWN', tone: 'unknown' };
  const c = (status?.capability ?? null) as Capability | null;
  const problem = status?.problem != null;
  switch (c) {
    case 'public':
      return { text: 'PUBLIC DATA ONLY', tone: 'public' };
    case 'read-only':
      return { text: 'READ-ONLY', tone: problem ? 'warning' : 'read' };
    case 'trading':
      return { text: 'TRADING', tone: problem ? 'warning' : 'trading' };
    case 'unavailable':
      return { text: 'KEYS UNAVAILABLE', tone: 'unavailable' };
    default:
      return { text: 'KEY STATUS UNKNOWN', tone: 'unknown' };
  }
}

/** The extra marker for the synthetic Kalshi (a run against the fake must not pass for a real one), or null when the keys are real. */
export function simulatedLabel(status: Pick<KeyStatus, 'synthetic'> | null | undefined): string | null {
  return status?.synthetic === true ? 'SIMULATED KALSHI' : null;
}

/**
 * The simulated-Kalshi band's words: shown when main's own flag (`core.synthetic`) or the key status says the run is synthetic, so a
 * simulated run whose key status is unknown still shows it. Null for a real run.
 */
export function simulatedBand(coreSynthetic: boolean | undefined, status: Pick<KeyStatus, 'synthetic'> | null | undefined): string | null {
  return coreSynthetic === true ? 'SIMULATED KALSHI' : simulatedLabel(status);
}
