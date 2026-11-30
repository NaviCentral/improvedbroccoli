/**
 * The core's own log line (`core-main.ts` passes it to `startCore` as `log`). It goes to main as a `diagnostic`, which main prints as
 * `[core] <line>` and writes to its log file (apps/desktop/src/log-file.ts); if main can't be told (no port, or the post throws) the line is
 * printed by the core's own console as `[core] <line>`, as it always was.
 */
import type { CoreToMain } from '@improvedbroccoli/protocol';

export function createCoreLog(port: { postMessage(message: CoreToMain): void } | undefined, fallback: (text: string) => void = (text) => console.log(text)): (line: string) => void {
  return (line) => {
    try {
      if (!port) throw new Error('no port');
      port.postMessage({ type: 'diagnostic', detail: line });
    } catch {
      fallback(`[core] ${line}`);
    }
  };
}
