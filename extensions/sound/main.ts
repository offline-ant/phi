import { runCli } from './cli.ts';

const controller = new AbortController();
const cancel = () => controller.abort();
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, cancel);
const args = process.argv.slice(2);
try { process.exitCode = await runCli(args, { signal: controller.signal }); }
finally { for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.off(signal, cancel); }
// A dictation has printed its last line; a speech connection may still be closing (the Anthropic
// server takes seconds to answer a close). Frontends wait for the exit, so don't wait for it.
if (args[0] === 'dictate') process.stdout.write('', () => process.exit());
