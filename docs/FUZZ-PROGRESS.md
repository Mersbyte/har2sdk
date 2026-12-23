# Round-trip fuzzer: progress

`test/roundtrip.test.ts` makes up an API from a seed, records an app using it as a HAR, generates the client, makes every recorded call with it (and calls with values it has never seen), and compares requests, results, errors and types with what the made-up API says. It never compares with har2sdk's own model.

| Command | What it does |
|---|---|
| `npm test` | 80 seeds and the self-check, about 10 seconds |
| `HAR2SDK_ROUNDTRIP_SEEDS=1000 npx vitest run test/roundtrip.test.ts` | the long run, about a minute |
| `HAR2SDK_ROUNDTRIP_FROM=271 HAR2SDK_ROUNDTRIP_SEEDS=1 …` | one seed; the capture, `client.ts` and the calls are kept in the printed folder when it fails |
| `HAR2SDK_ROUNDTRIP_TARGET=/path/to/dist/index.js …` | the same run against another build |

Files in `test/roundtrip/`: `api.ts` (the APIs and their captures), `values.ts` (records and awkward values), `graphql.ts`, `run.ts` (runs one seed), `compare.ts` (the comparison, with every accepted difference and its reason), `typecheck.ts` (strict `tsc`), `known.ts` (open bugs).

A mismatch is one of three things: a bug to fix, an open bug listed in `known.ts` and below, or an intended behavior listed with its reason at the top of `compare.ts`. Anything else fails the test.

## Does it find bugs?

- **On v0.6.20** (300 seeds) it finds the two bugs known to be there: captures refused because a record's id is 200 (`refused without recorded data in the output … 2… (number, 3 chars)`, 23 seeds: 3, 9, 24, 34, 42, 59, 66…) and dropped query parameters of GraphQL and RPC calls (`request query … expected [["workspace",["main"]]], sent []`, seeds 1, 7, 13, 14, 21…). It also finds others fixed in 0.7.0: `/shops/{shopId}/graphql` sent literally, `for(;;);` answers returned as text.
- **Self-check** in every run: twelve ways of breaking the client (a lost parameter, an extra header, a wrong type, a leaked value…) must each be noticed.

## Bugs found in 0.7.0

Counted over seeds 1 to 1000 of 0.7.0. Each has a small test in `test/fuzz-findings.test.ts`. RT-15 is counted over the same seeds with RT-01 to RT-14 fixed.

| Id | Bug | Seeds of 1000 | First seeds | Status |
|---|---|---|---|---|
| RT-01 | `amount=2.50` or `version=1.0` in a query or form is typed `number`; the client sends `2.5`, `1` | 275 | 2, 4, 8 | fixed |
| RT-02 | Query parameters named `items[0]` are dropped | 203 | 24, 28, 41 | fixed |
| RT-03 | JSON the app sent as `text/plain` is sent as `application/json` | 151 | 10, 22, 27 | fixed |
| RT-04 | JSON-RPC notifications are sent with an `id` | 81 | 3, 35, 39 | fixed |
| RT-05 | `basicAuth` with a character outside Latin-1 throws before any request | 29 | 6, 23, 132 | fixed |
| RT-06 | Calls to other origins hide the API's constant headers (`x-app-version`), which are then not sent | 38 | 30, 59, 87 | fixed |
| RT-07 | An app that serves many GraphQL or RPC operations at one URL can get another origin as `baseUrl`: its own calls lose their credentials | 1 | 861 (and 3894) | fixed |
| RT-08 | A capture is refused because the client's own words `username` and `password` are also recorded values | 12 | 170, 231, 239 | fixed |
| RT-09 | Without `_resourceType` (only Chromium writes it), GET calls answered with text, CSV or a file are taken for page noise | 67 | 32, 37, 39 | fixed |
| RT-10 | An API key in the query is a required parameter of every method, although the `apiKey` option sends it | 72 | 10, 19, 32 | fixed |
| RT-11 | `:cancel` after some ids becomes part of the parameter and is sent as `%3Acancel` | 5 | 300, 763, 874 | fixed |
| RT-12 | A path word recorded as `c%2B%2B` is requested as `c++` | 11 | 15, 61, 216 | fixed |
| RT-13 | `DELETE /files/report.pdf` is taken for a static file | 7 | 20, 36, 40 | fixed |
| RT-14 | **Leak:** a dictionary keyed by ids such as `photo#2.png` became named properties in the generated files, unnoticed by the leak guard (0.6.20 too) | 0 | 13401 | fixed |
| RT-15 | **Leak:** dictionary keys that join a person or a slot with something else (`okilic#EUW`, `zkaya/home`, `o.kilic`, `okilic[1]`, `05\|32`) became named properties, unnoticed by the leak guard. Reported by hand; the fuzzer had no such keys and makes them since | 510 | 1, 3, 4 | fixed |

RT-15's check doesn't ask har2sdk what a key is. `keyRoutes` in `api.ts` makes up handles that are in the capture only as parts of dictionary keys (no file may contain one) and records whose names have a dot, a slash or brackets (`client.ts` must declare each), with values of the same shape in both. `namespaceRoutes` adds the hard cases: handles behind a shared prefix or sigil (`user.…`, `$…`, `xs:…`), names a specification defines (`$ref`, `xs:int`), and dotted names of made-up words that another record of the API has as plain property names.

## Refused captures

Counted apart in every run. A refusal is justified when the fuzzer itself finds recorded data in the files: 3 of 1000 captures (seeds 165, 343, 461). In each, a word-like id (`desk-lamp`) was used in a path once and nothing marked it as an id, so it stayed in the path, and the guard is right to refuse. `--param` solves it for a user. Any other refusal fails the test.

## Left to do

Every bug above is fixed; no seed fails. The fuzzer doesn't cover yet: redirects, 304 answers, response bodies missing from the capture, uploads other than `FormData`, GraphQL sent as something other than `application/json`, and whether a lifted GraphQL variable has the schema's type (`ID` or `Int`; the capture doesn't say).
