// Main's wiring of the log file (main.ts, read as text): the tee before the start decision, the early exits' bounded wait, the flush after the raw recorder's stop,
// the core's inherited output.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe("main's wiring of the log file (main.ts, read as text)", () => {
  const main = readFileSync(path.join(__dirname, 'main.ts'), 'utf8');

  it('installs the tee before the start decision, so the early exits are logged', () => {
    expect(main).toContain('teeConsole(console, logFile);');
    expect(main.indexOf('teeConsole(console, logFile);')).toBeLessThan(main.indexOf('const start = startDecision('));
  });

  it('ends the three early exits through exitAfterLog, with no bare app.exit before the app runs', () => {
    const early = main.slice(main.indexOf('const start = startDecision('), main.indexOf('  run();\n}'));
    expect(early.match(/exitAfterLog\((?:0|1)\);/g)).toHaveLength(3);
    expect(early).not.toMatch(/app\.exit\(/);
    expect(main).toMatch(/function exitAfterLog\(code: number\): void \{\s*void logFile\.flush\(1000\)\.then\(\(\) => app\.exit\(code\)\);/);
  });

  it("flushes the log file after the raw recorder's stop in askCore, bounded and never rejecting", () => {
    expect(main).toContain('.finally(() => mainRawRecorder?.stop()).finally(() => logFile.flush())');
    expect(main.indexOf('coreShutdownDone = resolve;')).toBeLessThan(main.indexOf('.finally(() => logFile.flush())'));
  });

  it("the core's entry (core-main.ts, read as text) sends its log to main as diagnostics and prints on its own console only through logLocal", () => {
    const coreMain = readFileSync(path.join(__dirname, '..', '..', '..', 'packages', 'core', 'src', 'core-main.ts'), 'utf8');
    expect(coreMain).toContain('log: createCoreLog(parentPort),');
    expect(coreMain).toContain("logLocal: (l) => console.log('[core] ' + l),");
    expect(coreMain.match(/console\.log\(/g)).toHaveLength(1);
  });

  it("forks the core with its output inherited: no piped stdio, and the core's lines reach the file as diagnostics", () => {
    const fork = main.slice(main.indexOf('utilityProcess.fork('), main.indexOf('as unknown as ChildLike'));
    expect(fork).toContain("path.join(__dirname, 'core.cjs')");
    expect(fork).not.toMatch(/stdio/);
    expect(main).not.toContain('forwardChildOutput');
    expect(main).toMatch(/case 'diagnostic':\s*console\.log\(`\[core\] \$\{msg\.detail\}`\);/);
  });
});
