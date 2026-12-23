# Answer-time probe

`npm run answer-time-probe` is a run-once command for measuring how long the hash source takes to answer. It is not part of the service: nothing starts it, no timer, unit file or host file runs it, and importing its modules makes no request and writes no file.

- `ask --config CONFIG_FILE_PATH --out TIMES_FILE_PATH` sends one question to the hash source with the same client and credential reader the service uses, then appends one line to the file: the UTC time, the outcome (`match`, `no-match`, `error` or `timeout`) and the milliseconds. The question is abandoned at the service's own `arachnid.timeoutMs`, and that is recorded as `timeout`, not as a crash. The key is read from the configured files as the service reads it; it is never printed or written to the times file.
- `summary TIMES_FILE_PATH` prints the count, the failures (errors and timeouts), the median, the 95th percentile and the worst time.

The question is a fixed fingerprint of 32 zero bytes, base64 encoded. It is a flat field, not a hash of any photograph, so it names no person and no picture, and it is not any known hash. A no-match is the expected answer; a match would be reported as such and nothing else is done with it. The repository holds no Arachnid test value that was checked against a live source, so this fingerprint was chosen rather than taken from Arachnid's documentation.

Build and run: `npm run answer-time-probe -- ask --config CONFIG_FILE_PATH --out TIMES_FILE_PATH`. Tests use a loopback stand-in for the hash source only (`test/answer-time-probe.test.ts`).
