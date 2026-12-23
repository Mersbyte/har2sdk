# har2sdk — notes for Claude

har2sdk turns a browser HAR capture into a typed, zero-dependency TypeScript client (`client.ts`), an OpenAPI 3.1 spec, a mock server and an MCP server. Everything runs locally and needs no API key.

## Commands

- `npm install`
- `npm test`: build (tsc) + vitest. Every test must pass before a commit.
- `HAR2SDK_FUZZ_SEEDS=1000 npx vitest run test/privacy-fuzz.test.ts`: the long privacy run. Run it after any change to `leak.ts`, `keys.ts`, `redact.ts`, `template.ts`, `infer.ts`, `types.ts` or `mock.ts`.
- `HAR2SDK_ROUNDTRIP_SEEDS=1000 npx vitest run test/roundtrip.test.ts`: the long round-trip run (random APIs → HAR → client → the same requests?). Run it after a change to what the client sends or returns. `docs/FUZZ-PROGRESS.md` explains it and lists open bugs.
- `node dist/cli.js examples/demo-shop/acme-shop.har -o /tmp/out`: the demo end to end.

While working, run only the tests for the code you changed, and `npm test` once before the commit. The long privacy run stays required for the files listed above. Don't fix unrelated problems you notice: list them at the end.

## Toolchain

- TypeScript 7 (native). It has no JS API, so `ts.transpileModule` is not available. Vitest imports `.ts` files directly.
- Node 20+.
- Generated code must pass `strict`, `exactOptionalPropertyTypes` and `erasableSyntaxOnly`.

## Map of `src/`

| File | Role |
|---|---|
| `har.ts` | Parse HAR 1.2 into `Exchange`s |
| `filter.ts` | Separate noise and trackers from API calls |
| `template.ts` | Path templating (`/users/{userId}`) |
| `infer.ts` | Shapes from JSON samples |
| `types.ts` | Named types, enums, aliases |
| `model.ts` | Pipeline: GraphQL / JSON-RPC / tRPC, auth, headers |
| `plan.ts` | Generation plan |
| `codegen.ts` | `client.ts` emitter |
| `openapi.ts` | OpenAPI 3.1 emitter |
| `keys.ts` | Compound keys (`okilic#EUW`, `user.name`): dictionary entry or property name |
| `leak.ts` | Leak guard: taint, identities, scanning |
| `redact.ts` | Secret and PII rules, `Scrubber` (fake data for mock and `--examples`) |
| `mock.ts` | Mock server |
| `mcp.ts` | MCP server |
| `cli.ts` | CLI |

## Rules

- **Privacy is the product.** No recorded value may reach `client.ts`, `openapi.json`, prompts, MCP responses, `inspect --json` or default mock responses. Read SECURITY.md before changing anything in the pipeline.
  - A privacy fix must be general, never tuned to one example input.
  - A privacy fix must not break correct output. `test/fixtures/demo-snapshot.json` pins the demo's endpoints and types. Update it only on purpose, and say why in the commit message.
- **Never commit real HAR files.** `.gitignore` blocks `*.har` except `examples/`. Never ask a user for a HAR: ask for `har2sdk inspect --json` output instead.
- **Claims in README / SECURITY / CHANGELOG must match the code.** Each external review found overstated claims; keep them honest.
- **Tests for review findings** go in `test/reviewN.test.ts`, one describe block per finding, using the reviewer's input. Also add a generated (fuzz) variant where possible.
- **Branches.** Work on a branch and open a PR. Don't push to `main` directly.

## History

Twenty-four reviews so far, at v0.1, v0.3, v0.4, v0.5, two at v0.6.0 (a pre-release security audit), one at v0.6.1 (an end-to-end audit), one at v0.6.2 (the last audit before publishing), two at v0.6.4 (CodeQL's regex alerts, then the ones it still flagged) one at v0.6.5 (before launch: non-Latin scripts and the mock's free-text regexes) one at v0.6.6 (names in parts, GraphQL decimals, digits of any script, deep nesting) one at v0.6.7 (an email's local part, a quadratic slug pass), one at v0.6.8 (Codex Security: short and multi-part usernames, escaped keys, protocol keys in REST bodies, three mock leaks, two cubic loops), one at v0.6.9 (Claude Code: evidence in dropped requests and in carriers the collector didn't parse, dropped paths in warnings, short-name slugs, bare strings in the mock, a quadratic scrub, and OpenAPI / codegen integrity), one at v0.6.10 (Codex, of the 0.6.10 changes only: server headers taken for personal ones, GraphQL defaults parsed as JSON, and multipart, SSE and script edge cases), one at v0.6.11 (Claude Code before launch: framed WebSocket messages, page JSON in strings and attributes, identity keys in five languages, cookies, beacons, other json media types, compound mock keys, and normal apps refused over words under `from` / `to` / `ref`) and one at v0.6.12 (Codex, of the 0.6.12 changes only: the relaxations for normal apps let some real usernames through again, plus a quadratic attribute reader and gaps in the new carriers) and one at v0.6.14 (before launch: credentials sent to third-party origins, dropped trailing slashes, an API key in error messages, an email inside a sentence, and overwrite and media-type gaps) and one at v0.6.15 (a full audit before launch: credentials on redirects and to the wrong `baseUrl`, array bodies that didn't compile, `openapi.json` path keys and security, mock text and markup, and false refusals of people's names in paths) and one at v0.6.16 (another AI assistant's security pass: MCP `base_url`, names inside a JWT, `mock --raw` CORS, MCP links) and one at v0.6.17 (the MCP server as a model drives it: `base_url` and `hosts` moving the client's address, and `allow_leaks`) and one more at v0.6.17 (an independent test list: empty lists merged with numbers, short sibling ids, `$ref` keys, Object member names, mock 1xx statuses, reserved client and type names) and one at v0.6.18 (another AI model's pre-launch audit: a vendor called with a key taking `baseUrl` from a cookie-session app, auth mixed across origins, recorded numbers in the mock, ids behind a prefix in paths, annotation text echoed raw, and type soundness gaps). Their findings and fixes are in CHANGELOG.md and `test/review*.test.ts`. The recurring lesson: heuristics fixed against one reviewer's inputs failed on the next reviewer's new inputs. Prefer evidence from the capture itself, such as how a value is used elsewhere in it, over judging a value by its shape.
