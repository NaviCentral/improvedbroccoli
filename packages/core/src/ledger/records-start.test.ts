import { describe, expect, it } from 'vitest';
import { easternDate } from './form-8949';
import { RECORDS_START_MIN_TS, RECORDS_START_MS } from './records-start';

describe("the records' start (decisions 7 and 25)", () => {
  it("is the first instant of 2026 on the year's figures' own clock (US Eastern)", () => {
    expect(easternDate(RECORDS_START_MS)).toBe('2026-01-01');
    expect(easternDate(RECORDS_START_MS - 1)).toBe('2025-12-31');
    expect(new Date(RECORDS_START_MS).toISOString()).toBe('2026-01-01T05:00:00.000Z');
  });

  it("asks Kalshi from one whole second before it, so a filter that leaves out its own second loses nothing", () => {
    expect(RECORDS_START_MIN_TS).toBe(1_767_243_599);
    expect(Number.isSafeInteger(RECORDS_START_MIN_TS)).toBe(true);
  });
});
