// What electron-keys.ts hands the key service. The file needs Electron, so it has no unit tests of its own; these read its source, comments left
// out, to pin the lines that decide where the key lives and what the setup does with the one-off key: that the wiring is built from the run's one
// environment, and that the service's rule for deleting the one-off key (decision 29) is that wiring's own answer. An edit of either line, to
// `() => true`, say, would stop the rule following the wiring, and every other test would stay green.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** Source text without its comments: it knows '...', "..." and `...` strings, block and line comments. */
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

  it("gives the service the wiring's own answer for whether a setup deletes the one-off key (decision 29), once", () => {
    expect(count('deleteSetupKey: () => wiring.deletesSetupKey,')).toBe(1);
    expect(count('deleteSetupKey')).toBe(1);
  });

  it("builds the service's Kalshi calls, the key folder and the clean-up from that same wiring", () => {
    expect(count('const http = keyHttp(\n    wiring,')).toBe(1);
    expect(count('files: createKeyFiles(wiring.keysFolder)')).toBe(1);
    expect(count('emptySyntheticKeys(wiring, app.getPath(')).toBe(1);
    expect(count('new KeyService({\n    environment,\n')).toBe(1);
  });

  it('names no trading key, no order group and no perps subaccount (decision 53)', () => {
    for (const word of ['trading', 'Trading', 'orderGroup', 'wrapGroupFetch', 'perps', 'Perps']) expect(count(word), word).toBe(0);
  });
});
