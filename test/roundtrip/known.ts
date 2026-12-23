/**
 * Open bugs the fuzzer has found, so that `npm test` can be green before they are fixed. An entry is a bug, not an
 * accepted difference (those are in compare.ts): it is counted and printed in every run, listed in
 * docs/FUZZ-PROGRESS.md, and leaves this list in the pull request that fixes it.
 *
 * A match is as narrow as the bug: the kind of mismatch and what the bug does to it, never a seed or a route.
 */
import type { Mismatch, SeedResult } from "./run.js";

export interface KnownBug {
  id: string;
  title: string;
  match(m: Mismatch, r: SeedResult): boolean;
}

/** "expected A, sent B" (compare.ts). */
const sides = (m: Mismatch): [string, string] => {
  const at = m.detail.lastIndexOf(", sent ");
  return [m.detail.slice(0, at), m.detail.slice(at)];
};
const INDEXED = /"[^"[\]]+\[\d+\]"/;
const JSON_AS_TEXT = /expected text\/plain;\s?charset=utf-8, sent application\/json$/i;

export const KNOWN: KnownBug[] = [
  {
    id: "RT-01",
    title: "decimals such as `2.50` in a query or form are typed `number`, which sends `2.5`",
    match: (m) => m.kind === "types of arguments" && /TS2322 Type '(string|\(string \| number\)\[\]|string\[\])' is not assignable to type '(number|number\[\]|number \| boolean( \| undefined)?)'/.test(m.detail),
  },
  {
    id: "RT-02",
    title: "query parameters named `items[0]` are dropped",
    match: (m) => m.kind === "request query" && INDEXED.test(sides(m)[0]) && !INDEXED.test(sides(m)[1]),
  },
  {
    id: "RT-03",
    title: "JSON the app sent as `text/plain` is sent as `application/json`",
    match: (m) => m.kind === "request content-type" && JSON_AS_TEXT.test(m.detail),
  },
  {
    id: "RT-04",
    title: "JSON-RPC notifications are sent with an `id`",
    match: (m) => m.kind === "request rpc id" && m.detail.includes("expected no id (a notification)"),
  },
  {
    id: "RT-05",
    title: "`basicAuth` with characters outside Latin-1 throws",
    match: (m) => m.kind === "the call failed before a request was sent" && m.detail.startsWith("InvalidCharacterError"),
  },
  {
    id: "RT-07",
    title: "another origin takes `baseUrl` when GraphQL or RPC serves many operations at one URL",
    // The API's own calls then go out without the headers, key and credentials meant for `baseUrl`.
    match: (m, r) => m.kind === "baseUrl is another origin" || (r.mismatches.some((x) => x.kind === "baseUrl is another origin") && /^request (header|query)/.test(m.kind) && /sent (nothing|\[\])$/.test(m.detail)),
  },
  {
    id: "RT-06",
    title: "calls to other origins hide the API's constant headers, which are then not sent",
    match: (m, r) => r.multiOrigin && /^request header x-(app-version|client-name|requested-with)$/.test(m.kind) && m.detail.endsWith("sent nothing"),
  },
  {
    id: "RT-08",
    title: "a capture is refused because `username` or `password`, the client's own words, are also recorded values",
    match: (m) => m.kind === "refused without recorded data in the output" && m.detail.split("; ").every((p) => /: [up]… \(value, 8 chars\)$/.test(p)),
  },
  {
    id: "RT-09",
    title: "without `_resourceType`, GET calls answered with something other than JSON are taken for page noise",
    match: (m) => m.kind === "no method for a recorded call" && /^GET .*, answer \d+ (?!application\/json)/.test(m.detail),
  },
  {
    id: "RT-10",
    title: "an API key in the query is a required parameter of every method, next to the `apiKey` option",
    match: (m) => m.kind === "types of arguments" && /'(access_token|api_?key)' is missing|(access_token|api_?key): string/.test(m.detail),
  },
  {
    id: "RT-11",
    title: "`:cancel` after some ids becomes part of the parameter and is sent as `%3Acancel`",
    match: (m) => m.kind === "request path" && /%3A/i.test(sides(m)[1]) && !/%3A/i.test(sides(m)[0]),
  },
  {
    id: "RT-12",
    title: "a path word recorded as `c%2B%2B` is requested as `c++`",
    // The word is in the method's path (`GET /sets/c++/products`), so it isn't an argument that lost its encoding.
    match: (m) => {
      const [route, wanted] = sides(m)[0].split("): expected ");
      const words = (wanted ?? "").split("/").filter((s) => /%[0-9a-f]{2}/i.test(s));
      return m.kind === "request path" && words.length > 0 && words.every((w) => route!.split("/").includes(decodeURIComponent(w)));
    },
  },
  {
    id: "RT-13",
    title: "`DELETE /files/report.pdf` is taken for a static file",
    match: (m) => m.kind === "no method for a recorded call" && /^(?!GET|HEAD)[A-Z]+ .*\.[a-z0-9]{2,5}, answer /.test(m.detail),
  },
];
