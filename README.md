# content-safety

The safety service for the branchLeft Ghost platform. It checks uploaded media against known-abuse hash lists (Arachnid Shield) before publication. It is designed to be reusable by other organisations later, so it carries no Ghost-specific assumptions.

**Status: the service core and its transport, tested locally against stubs, not deployed. It ships as a digest-pinned, attested container image (`Dockerfile`, `.github/workflows/image.yml`); the image workflow has run green on push to `main` since 2026-11-07.** This repository holds no credential and no test touches a live service. The service reads its credential from a file on the host that runs it.

## What is here

| Module | Role |
|---|---|
| `src/contract.ts` | The interfaces: `Check`, `Verdict`, `Policy`, `Decision`, `VerdictCache`, `AuditSink`, `PdqLookup`. |
| `src/pdq-hash.ts` | The only way to make a `PdqHash`: the canonical base64 of exactly 32 bytes. |
| `src/arachnid-client.ts` | `POST /v1/pdq` with a body of hashes. No other endpoint has a code path. |
| `src/pdq-known-material-check.ts` | The blocking media check: cache first, one batched lookup, a timeout after which every waiting hash is `unavailable`. |
| `src/verdict-cache.ts` | Positives kept for ever, negatives for a bounded lifetime of at most seven days (`MAX_NEGATIVE_TTL_MS`, refused above it), `unavailable` never. A size bound (`maxEntries`) sweeps expired negatives, then evicts the oldest negative; a positive is never evicted. |
| `src/policy.ts` | `decide(verdict, context)`: the two tiers, and the demo-versus-tenant split for tier two only. |
| `src/audit.ts` | Digests, verdicts and decisions. Never bytes, never a thumbnail. |
| `src/safety-service.ts` | Hashes in, one decision per hash out, each with `audited: true` or `false`. |
| `src/deadline.ts` | The bound on every cache read and write and every audit write. |
| `src/channel-contract.ts` | The wire contract's constants, the strict reader of a poll answer and the builder of a verdicts body. See [docs/verdict-channel.md](docs/verdict-channel.md). |
| `src/host-channel.ts` | One host's channel: poll, assess, return verdicts, back off, stop. Dials; never listens. |
| `src/request-signer.ts` | Ed25519 request signing, so a host can tell this service from anyone else who reaches it. |
| `src/credential.ts` | Reads a secret from an owner-only file into a value that logs and serialises as a placeholder, and joins the username and password into the Basic header value. |
| `src/config.ts` | The service's configuration file: strict, with no default that names a file, host or address. |
| `src/audit-file.ts` | The audit trail as an append-only, synced, owner-only file. |
| `src/service-runner.ts`, `src/main.ts`, `src/bin.ts` | The process: read both secrets, open the audit file, dial every host, stop on a signal. |

## Answer-time probe

`npm run answer-time-probe` is a run-once command for measuring how long the hash source takes to answer. It is not part of the service: nothing starts it, no timer, unit file or host file runs it, and importing its modules makes no request and writes no file.

- `ask --config CONFIG_FILE_PATH --out TIMES_FILE_PATH` sends one question to the hash source with the same client and credential reader the service uses, then appends one line to the file: the UTC time, the outcome (`match`, `no-match`, `error` or `timeout`) and the milliseconds. The question is abandoned at the service's own `arachnid.timeoutMs`, and that is recorded as `timeout`, not as a crash. The key is read from the configured files as the service reads it; it is never printed or written to the times file.
- `summary TIMES_FILE_PATH` prints the count, the failures (errors and timeouts), the median, the 95th percentile and the worst time.

The question is a fixed fingerprint of 32 zero bytes, base64 encoded. It is a flat field, not a hash of any photograph, so it names no person and no picture, and it is not any known hash. A no-match is the expected answer; a match would be reported as such and nothing else is done with it. The repository holds no Arachnid test value that was checked against a live source, so this fingerprint was chosen rather than taken from Arachnid's documentation.

Build and run: `npm run answer-time-probe -- ask --config CONFIG_FILE_PATH --out TIMES_FILE_PATH`. Tests use a loopback stand-in for the hash source only (`test/answer-time-probe.test.ts`).

## Running it

```sh
npm run build
SAFETY_SERVICE_CONFIG=CONFIG_FILE_PATH npm start
```

The configuration names five files and the hosts to dial:

```json
{
  "arachnid": { "baseUrl": "https://HASH_SOURCE_ORIGIN", "usernameFile": "USERNAME_FILE_PATH", "passwordFile": "PASSWORD_FILE_PATH" },
  "channel": { "signingKeyFile": "SIGNING_KEY_FILE_PATH" },
  "cache": { "negativeTtlMs": 86400000 },
  "audit": { "file": "AUDIT_FILE_PATH" },
  "hosts": [
    { "id": "HOST_ID", "kind": "demo", "safety": { "near": true, "exact": true }, "endpoint": "https://HOST_ORIGIN", "pin": "SHA256_OF_SPKI_HEX", "next_pin": "OPTIONAL_SHA256_OF_SPKI_HEX", "maxHashesPerMinute": 600, "maxHashesPerDay": 10000 }
  ]
}
```

- Each host entry may set `maxHashesPerMinute` and `maxHashesPerDay`, both whole numbers of 1 or more, and the day limit is at least the minute limit. Set both or neither. A `demo` entry must set both; a `tenant` entry may set neither. The limits cap how many hashes one host has assessed, because the hash source and its credential and cache are shared by every host. A host at a full window is not polled until the window has room, and the service logs `host-over-limit` with the window name once each time a window fills. A batch already leased is answered in full, so a host can pass its limit by one batch (at most 500 hashes). Each window is fixed: it starts at the first hash counted after the previous window expired and lasts its full length, so a span that crosses a window's edge can hold up to twice the limit. The counts are held in memory and start again from zero when the service restarts.

- The hash source authenticates with HTTP Basic, so its credential is a pair: a username and a password. `arachnid.usernameFile` and `arachnid.passwordFile` name two different files, each holding one line. The two are joined as RFC 7617 does (`Authorization: Basic base64(username:password)`); a colon in the username, an empty half and a control character in either half are refused, naming the half and never its content. Each is read once, never from the environment. Each must be a regular file: a symbolic link is refused, and so is a file readable by anyone but its owner (checked on the one descriptor the file is read from). The retired `arachnid.credentialFile` setting is refused as an unknown key.
- Each host entry pins the host's TLS identity: `pin` (and optionally `next_pin`) is the lower-case hex SHA-256 of the certificate's SubjectPublicKeyInfo. The service dials a host only when the peer presents TLS 1.3, an unexpired certificate, and a key whose pin is the entry's own `pin` or `next_pin`. Any other peer is refused before a request is sent, and the refusal is logged with the entry's id and a fixed reason. An entry with no usable pin is refused each time it is dialled, and the other entries are unaffected. A refusal never falls back to trusting the certificate.
- The signing key file holds the base64 of a 32-byte Ed25519 seed. Hosts hold only the public key.
- The process refuses to start, with exit code 1 and a one-line reason that never quotes a file's content, when a file is missing, empty or open to others, or a setting is absent or unknown.
- Output is one JSON line per event, carrying fixed names and counts only.

### As an image

- Entrypoint `node dist/bin.js`, as uid:gid 1000:1000 (`USER 1000:1000`). The image exposes no port: the service only dials.
- The configuration path comes from `--config` or `SAFETY_SERVICE_CONFIG`. The configuration, the username and password files, the signing key and the audit file are bind-mounted at run time; none is baked into the image.
- The username file, password file, signing key and audit file must be owned by uid 1000 and mode 0600 or tighter. The service refuses a file open to group or others. From the password file only one trailing line ending is stripped, so a password with a leading or trailing space is sent as written; the username and the signing key lose every surrounding space.
- Exit codes: 0 stopped cleanly, 1 refused to start, 2 no configuration named.
- Images are tagged by commit only, never `latest`, and pulled by the digest the push job prints. `gh attestation verify` checks the build provenance.

## What a verdict leads to

| Verdict | Decision | Demo | Tenant |
|---|---|---|---|
| `exact` + `csam` | tier two, irreversible | withhold, seal, start the reporting clock, page, kill the slot quietly | the same, but the site keeps serving |
| `near` + `csam` | tier one | withhold and freeze | withhold and freeze |
| any `harmful-abusive-material` | tier one | withhold and freeze | withhold and freeze |
| `test` | as the match type selects, marked as a control | | |
| `no-known-match` | allow | | |
| `unavailable` | hold | | |

A context whose safety axis is not fully on, or whose estate is unknown, is held. An allow that cannot be audited within its budget is held; a refusal or a hold that cannot be audited stands, with `audited: false` so the caller can raise it. A cache read past its budget is a miss, and a verdict about a different hash than the one asked is no verdict.

## License

Source-available under the PolyForm Shield License 1.0.0. See [LICENSE](LICENSE).
