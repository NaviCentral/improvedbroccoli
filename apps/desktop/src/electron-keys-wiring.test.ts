// What electron-keys.ts hands the key service (step 11b, KaDesk's decision 20). The file needs Electron, so it has no unit tests of its own; these
// read its source, comments left out, to pin the lines that decide whether a trading key is made: that the wiring is built from the run's one
// environment, and that the service's rule is that wiring's own answer. The two lines pin the wiring's own answer: an edit of either, to
// `() => true`, say, would stop the rule following it, and every other test would stay green.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** Source text without its comments (the scanner of kill-switch-ipc.test.ts: it knows '...', "..." and `...` strings, block and line comments). */
function stripComments(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    const next = src[i + 1];
    if (c === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 2;
    } else if (c === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i++;
    } else if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === '\\' ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out.replace(/[ \t]+$/gm, '');
}

const SOURCE = stripComments(readFileSync(new URL('./electron-keys.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n'));

const count = (text: string): number => SOURCE.split(text).length - 1;

describe("electron-keys.ts's key wiring (read as source)", () => {
  it('derives the wiring from the one environment with exactly three arguments', () => {
    expect(count("const wiring = keyWiring(app.getPath('userData'), environment, synthetic);")).toBe(1);
    expect(count('keyWiring(')).toBe(1);
  });

  it("gives the service the wiring's own answer for whether a setup makes the trading key, once", () => {
    expect(count('mayMakeTradingKey: () => wiring.makesTradingKey,')).toBe(1);
    expect(count('mayMakeTradingKey')).toBe(1);
  });

  it("builds the service's Kalshi calls, the key folder and the clean-up from that same wiring", () => {
    expect(count('const http = keyHttp(\n    wiring,')).toBe(1);
    expect(count('files: createKeyFiles(wiring.keysFolder)')).toBe(1);
    expect(count('emptySyntheticKeys(wiring, app.getPath(')).toBe(1);
    expect(count('new KeyService({\n    environment,\n')).toBe(1);
  });

  it("hands the key service main's recorder wrapper for the order-group calls once, only when main gave one (KaDesk's decision 65 point 2)", () => {
    expect(count('    ...(d.wrapGroupFetch === undefined ? {} : { wrapGroupFetch: d.wrapGroupFetch }),\n')).toBe(1);
    expect(count('wrapGroupFetch: d.wrapGroupFetch')).toBe(1);
    expect(count('  wrapGroupFetch?: (inner: FetchLike) => FetchLike;')).toBe(1);
  });
});
