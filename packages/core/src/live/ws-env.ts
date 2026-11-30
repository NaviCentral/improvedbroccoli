/**
 * `ws` can use two optional native add-ons (`bufferutil`, `utf-8-validate`) if they happen to be installed. The core never ships
 * them, and must not pick one up from somewhere else on the machine, so they are switched off before `ws` is loaded. This module
 * is imported first by `feed.ts` and `synthetic-ws.ts` for that reason. `||=` also replaces an empty value already set.
 */
process.env.WS_NO_BUFFER_UTIL ||= '1';
process.env.WS_NO_UTF_8_VALIDATE ||= '1';

export {};
