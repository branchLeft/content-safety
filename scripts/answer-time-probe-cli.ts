import { runCli } from './answer-time-probe.js';

// The only file with a side effect: it runs once, when started directly.
const code = await runCli(process.argv.slice(2), process.env, {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
});
process.exitCode = code;
