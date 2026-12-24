# The local answer: contract, version 1

The storage gateway on the same server asks this service whether a picture is known material. The
service listens on a Unix socket for that; nothing else in the service listens. The picture itself never
crosses: only fingerprints (PDQ hashes) and a quality score for each frame.

The code is `src/local-answer.ts` (listener) and `src/local-answer-wire.ts` (reader and builder). Both
are the reference for the gateway's client.

## Turning it on

The socket is off unless the configuration has a `localAnswer` object. Without it, nothing listens and
nothing changes. Settings (all in the configuration file):

| Setting | Required | Default | Meaning |
|---|---|---|---|
| `socketPath` | yes | none | An absolute path. A socket left by an earlier run is replaced; any other file there is refused. |
| `socketGroupId` | no | the process's group | The numeric group set on the socket file. |
| `kind` | yes | none | `demo` or `tenant`: the estate answered for. |
| `safety` | yes | none | `{ "near": true, "exact": true }`. Both must be `true`. |
| `deadlineMs` | no | 1500 | Time from accepting a connection to its answer. |
| `maxConcurrent` | no | 8 | Connections served at once. A connection past this is answered `busy` at once. |
| `maxQuestionBytes` | no | 16384 | Bytes of one question, including its newline. |

The socket file has mode `0660`: its owner and its group may connect; nobody else.

## The question

One question per connection. One line of JSON, ended by a newline (a client that half-closes after
sending is answered too).

```json
{"v":1,"request":"REQUEST_NUMBER","frames":[{"hash":"PDQ_HASH_BASE64","quality":QUALITY}]}
```

- `v` must be `1`.
- `request` is 1 to 64 characters from `[A-Za-z0-9._-]`. It is opaque: the service echoes it, and does
  nothing else with it.
- `frames` holds 1 to 32 entries, one per frame of the picture. The gateway sends one frame for a
  still picture.
- `hash` is the canonical base64 of exactly 32 bytes: the PDQ fingerprint. Any other value is a refused
  question, never a partly answered one.
- `quality` is a whole number from 0 to 100. A value outside that, or not a whole number, makes the
  question unreadable: it is answered `cannot-answer` with reason `refused`.
- `quality` does not change the answer. A low-quality fingerprint is answered like any other, so that
  ordinary logos and screenshots are not refused for it. It is written to the picture's audit record as
  `quality`, and it is counted (see below).
- No other key is allowed at any level. A question that does not read is refused whole.

## The answer

One line of JSON, then the service closes the connection.

```json
{"v":1,"request":"REQUEST_NUMBER","answer":"clean"}
{"v":1,"request":"REQUEST_NUMBER","answer":"listed"}
{"v":1,"request":"REQUEST_NUMBER","answer":"cannot-answer","reason":"deadline"}
```

Three answers only:

| Answer | Means | The gateway |
|---|---|---|
| `clean` | Every frame is allowed by the service's policy. | May store the picture. |
| `listed` | At least one frame is a known match. | Refuses the picture. |
| `cannot-answer` | No definitive answer. Never the same as clean. | Refuses the picture. |

When frames disagree, `listed` wins over `cannot-answer`, and `cannot-answer` wins over `clean`.

`cannot-answer` carries one reason, a fixed name:

| Reason | When |
|---|---|
| `unavailable` | The hash source failed or did not answer in its own budget. |
| `deadline` | The answer did not come within `deadlineMs`. |
| `refused` | The question did not read, or was longer than `maxQuestionBytes`. The source was not asked. |
| `busy` | `maxConcurrent` connections were already in hand. |
| `audit-unavailable` | A frame was allowed, but its audit record could not be written, so it is held. |
| `context-rejected` | The configured estate is not one the policy acts on. Not reachable with a valid configuration. |

A refused question, or a busy answer, carries no `request`, because the service did not read one. A
deadline answer carries the `request` when the question had already been read.

## What the gateway does with each answer

- Only `clean` lets the picture on. Every other answer, and a closed connection with no answer, refuses it.
- The gateway should wait at most a little over `deadlineMs` and treat no answer as `cannot-answer`.
- A `busy` or `deadline` answer is safe to retry later; `listed` is not a reason to retry.

## Logs, counts and the audit file

The program log holds one line per connection, `local-answer`, with no fields: it says that a question
was answered and nothing about the answer, so a listed picture leaves the same line as a clean one. A
match is recorded in the audit file only. The log never holds a hash or a request number.

The audit file records each hash asked, with the answer's decision and, when the question gave one, its
`quality`. The picture bytes are never sent to or kept by the service.

Counts, readable without any picture's details, are written as one line when the listener stops:
`local-answer-stopped` with `questions` (questions served, whatever their answer) and `belowFifty`
(questions with at least one frame of quality below 50).

## Not in version 1

- Quality does not change any answer.
- The socket file's group is set by configuration; creating that group is the operator's step.
- One service instance per socket path. A second instance on the same path replaces the first's socket.
