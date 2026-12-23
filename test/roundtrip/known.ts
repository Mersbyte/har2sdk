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

export const KNOWN: KnownBug[] = [];
