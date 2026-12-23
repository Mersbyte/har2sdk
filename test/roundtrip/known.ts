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

export const KNOWN: KnownBug[] = [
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
    id: "RT-11",
    title: "`:cancel` after some ids becomes part of the parameter and is sent as `%3Acancel`",
    match: (m) => m.kind === "request path" && /%3A/i.test(sides(m)[1]) && !/%3A/i.test(sides(m)[0]),
  },
  {
    id: "RT-13",
    title: "`DELETE /files/report.pdf` is taken for a static file",
    match: (m) => m.kind === "no method for a recorded call" && /^(?!GET|HEAD)[A-Z]+ .*\.[a-z0-9]{2,5}, answer /.test(m.detail),
  },
];
