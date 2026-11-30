/** How the saved settings reach the recorder: what it is given, and that it is asked for until the file can be read. */
import { DEFAULT_SETTINGS, type AppSettings } from '@improvedbroccoli/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readUntilRead, recorderSettings, retryDelayMs, ValueSettingsHolder, valueSettings } from './settings-apply';
import type { SettingsSnapshot } from './settings-store';

const changed: AppSettings = { snapshotIntervalSec: 30, tradesDays: 90, snapshotFullDays: 7, snapshotThinDays: 60, renderer: 'always', upDownColors: 'blue-orange', bankroll: 5_000_000_000, kellyFraction: 0.5, spreadThreshold: 500, referenceSize: 1000, interestRate: 0.05, gridColumns: ['price', 'value'], valueAgainst: 'mine', replaceDefault: 'new', alertSounds: false };

describe('what the recorder is given', () => {
  it('turns seconds into milliseconds and keeps the days as days', () => {
    expect(recorderSettings(changed)).toEqual({ snapshotEveryMs: 30_000, retention: { tradesDays: 90, snapshotFullDays: 7, snapshotThinDays: 60 } });
    expect(recorderSettings(DEFAULT_SETTINGS)).toEqual({ snapshotEveryMs: 60_000, retention: { tradesDays: 365, snapshotFullDays: 14, snapshotThinDays: 180 } });
  });

  it('gives nothing for settings the file lost (the defaults, not the owner choice) or restored from a backup (the version before their last save)', () => {
    expect(recorderSettings(DEFAULT_SETTINGS, 'started-empty')).toBeUndefined();
    expect(recorderSettings(changed, 'restored-from-backup')).toBeUndefined();
    expect(recorderSettings(changed, undefined)).toBeDefined();
  });
});

describe('reading the settings until a read works', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const snap = (settings: AppSettings = changed): SettingsSnapshot => ({ settings });

  it('applies them at once when the first read works, and asks no more', async () => {
    const get = vi.fn(async () => snap());
    const applied: SettingsSnapshot[] = [];
    readUntilRead(get, (s) => applied.push(s));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(get).toHaveBeenCalledTimes(1);
    expect(applied).toEqual([snap()]);
  });

  it('asks again after 1 s, 2 s, 4 s while the file cannot be read, and applies once when it can', async () => {
    let fails = 3;
    const get = vi.fn(async () => {
      if (fails-- > 0) throw new Error('the saved settings could not be read');
      return snap();
    });
    const applied: SettingsSnapshot[] = [];
    readUntilRead(get, (s) => applied.push(s));
    await vi.advanceTimersByTimeAsync(0);
    expect(get).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(get).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(get).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(get).toHaveBeenCalledTimes(3);
    expect(applied).toEqual([]);
    await vi.advanceTimersByTimeAsync(4000);
    expect(get).toHaveBeenCalledTimes(4);
    expect(applied).toEqual([snap()]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(get).toHaveBeenCalledTimes(4);
  });

  it('the pauses grow to 30 seconds and no further', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 10].map(retryDelayMs)).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000, 30_000]);
  });

  it('stop() ends the asking, also for a read that is already on its way', async () => {
    const get = vi.fn(async () => {
      throw new Error('x');
    });
    const applied: SettingsSnapshot[] = [];
    const r = readUntilRead(get, (s) => applied.push(s));
    await vi.advanceTimersByTimeAsync(0);
    r.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(get).toHaveBeenCalledTimes(1);
    let release!: (s: SettingsSnapshot) => void;
    const slow = readUntilRead(() => new Promise<SettingsSnapshot>((res) => (release = res)), (s) => applied.push(s));
    slow.stop();
    release(snap());
    await vi.advanceTimersByTimeAsync(0);
    expect(applied).toEqual([]);
  });

  it('does not ask again when the read worked and applying failed', async () => {
    const get = vi.fn(async () => snap());
    readUntilRead(get, () => {
      throw new Error('recorder is gone');
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe('the value settings the event views use', () => {
  it('start as the defaults and take only the five value numbers of a set', () => {
    const holder = new ValueSettingsHolder();
    expect(holder.current()).toEqual({ bankroll: null, kellyFraction: 0.25, spreadThreshold: 1000, referenceSize: 100, interestRate: 0.035 });
    expect(valueSettings(changed)).toEqual({ bankroll: 5_000_000_000, kellyFraction: 0.5, spreadThreshold: 500, referenceSize: 1000, interestRate: 0.05 });
    expect(holder.apply(changed)).toBe(true);
    expect(holder.current()).toEqual({ bankroll: 5_000_000_000, kellyFraction: 0.5, spreadThreshold: 500, referenceSize: 1000, interestRate: 0.05 });
  });

  it('tells the listeners of a change, not of a set where the five are the same, and not after they stopped listening', () => {
    const holder = new ValueSettingsHolder();
    const told: unknown[] = [];
    const stop = holder.onChange((v) => told.push(v));
    holder.apply(DEFAULT_SETTINGS); // the first set always counts, so this one is told
    expect(told).toHaveLength(1);
    told.length = 0;
    expect(holder.apply(DEFAULT_SETTINGS)).toBe(false); // the defaults are what it holds already
    holder.apply(changed);
    expect(holder.apply({ ...changed, renderer: 'onlyWhenVisible', tradesDays: 30 })).toBe(false); // an unrelated setting
    expect(told).toEqual([valueSettings(changed)]);
    holder.apply({ ...changed, bankroll: null }); // back to Kalshi's portfolio value is a change too
    expect(told).toHaveLength(2);
    stop();
    holder.apply(DEFAULT_SETTINGS);
    expect(told).toHaveLength(2);
  });

  it('counts a change of any one of the five numbers on its own, and keeps it', () => {
    for (const change of [{ bankroll: 2_000_000 }, { kellyFraction: 0.75 }, { spreadThreshold: 2000 }, { referenceSize: 500 }, { interestRate: 0.1 }]) {
      const holder = new ValueSettingsHolder();
      holder.apply(DEFAULT_SETTINGS); // the first set is a change whatever it holds; the one under test is a later one
      const told: unknown[] = [];
      holder.onChange((v) => told.push(v));
      expect(holder.apply({ ...DEFAULT_SETTINGS, ...change })).toBe(true);
      expect(told).toEqual([{ ...valueSettings(DEFAULT_SETTINGS), ...change }]); // told once, and of this change only
      expect(holder.current()).toEqual({ ...valueSettings(DEFAULT_SETTINGS), ...change });
      expect(holder.apply({ ...DEFAULT_SETTINGS, ...change })).toBe(false);
    }
  });

  it('says whether the settings were read: not before the first set, and the first set is told even when it equals the defaults', () => {
    const holder = new ValueSettingsHolder();
    const told: unknown[] = [];
    holder.onChange((v) => told.push(v));
    expect(holder.isRead()).toBe(false);
    expect(holder.apply(DEFAULT_SETTINGS)).toBe(true);
    expect(holder.isRead()).toBe(true);
    expect(told).toEqual([valueSettings(DEFAULT_SETTINGS)]);
    expect(holder.apply(DEFAULT_SETTINGS)).toBe(false); // a later identical set tells nobody
    expect(holder.apply({ ...DEFAULT_SETTINGS, tradesDays: 30 })).toBe(false);
    expect(told).toHaveLength(1);
    expect(holder.isRead()).toBe(true);
  });

  it('is already read when the listener hears of the first set', () => {
    const holder = new ValueSettingsHolder();
    const seen: boolean[] = [];
    holder.onChange(() => seen.push(holder.isRead()));
    holder.apply(changed);
    expect(seen).toEqual([true]);
  });

  it('gives each listener a copy it may change, tells it after the new numbers are held, and tells the listeners that were there when the change began', () => {
    const holder = new ValueSettingsHolder();
    const seen: number[] = [];
    holder.onChange((v) => {
      seen.push(holder.current().kellyFraction); // the new numbers are held already
      v.kellyFraction = 99; // a listener that changes what it was given
    });
    const late = vi.fn();
    holder.onChange(() => {
      holder.onChange(late); // added during the change: it hears the next one, not this
    });
    holder.apply(changed);
    expect(seen).toEqual([0.5]);
    expect(holder.current().kellyFraction).toBe(0.5);
    expect(late).not.toHaveBeenCalled();
  });

  it('stops only the listener whose stop function is called', () => {
    const holder = new ValueSettingsHolder();
    const a = vi.fn();
    const b = vi.fn();
    const stopA = holder.onChange(a);
    holder.onChange(b);
    stopA();
    holder.apply(changed);
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledTimes(1);
  });

  it('hands out copies, and a failing listener does not keep the others from hearing', () => {
    const holder = new ValueSettingsHolder();
    holder.current().kellyFraction = 1;
    expect(holder.current().kellyFraction).toBe(0.25);
    const heard: number[] = [];
    holder.onChange(() => {
      throw new Error('a view failed');
    });
    holder.onChange((v) => heard.push(v.kellyFraction));
    expect(() => holder.apply(changed)).not.toThrow();
    expect(heard).toEqual([0.5]);
  });
});
