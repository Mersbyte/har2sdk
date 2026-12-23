/**
 * Round-trip fuzzer: random APIs → a HAR capture → the generated client → the same requests again?
 *
 * For every seed, `roundtrip/api.ts` makes up an API (REST, GraphQL, JSON-RPC, tRPC, forms, uploads, lists in the query,
 * optional fields, empty answers, awkward characters, ten kinds of auth) and the capture of an app using it. har2sdk
 * generates the client, which then makes every recorded call, and calls with values it has never seen. What goes over
 * the wire, what comes back, what is thrown and the types (strict `tsc`) are compared with what the API's own
 * code says, never with har2sdk's model. The accepted differences are listed, with reasons, in `roundtrip/compare.ts`.
 *
 *   HAR2SDK_ROUNDTRIP_SEEDS=1000 npx vitest run test/roundtrip.test.ts   the long run
 *   HAR2SDK_ROUNDTRIP_FROM=271 HAR2SDK_ROUNDTRIP_SEEDS=1 …               one seed; its files are kept when it fails
 *   HAR2SDK_ROUNDTRIP_TARGET=/path/to/dist/index.js …                    another build of har2sdk
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { generateFromHar as current } from "../src/index.js";
import { buildCapture } from "./roundtrip/api.js";
import { KNOWN } from "./roundtrip/known.js";
import { runSeed, type Mismatch, type SeedResult } from "./roundtrip/run.js";
import { typecheck } from "./roundtrip/typecheck.js";

const SEEDS = Number(process.env.HAR2SDK_ROUNDTRIP_SEEDS ?? 80);
const FROM = Number(process.env.HAR2SDK_ROUNDTRIP_FROM ?? 1);
const TARGET = process.env.HAR2SDK_ROUNDTRIP_TARGET;
/** One `tsc` run per this many seeds. */
const CHUNK = 250;

const temp = () => mkdtempSync(join(tmpdir(), "h2s-roundtrip-"));

async function fuzz(generate: typeof current, from: number, count: number, root: string): Promise<SeedResult[]> {
  const out: SeedResult[] = [];
  for (let start = from; start < from + count; start += CHUNK) {
    const chunk: SeedResult[] = [];
    for (let s = start; s < Math.min(start + CHUNK, from + count); s++) chunk.push(await runSeed(s, generate, join(root, `seed-${s}`)));
    typecheck(root, chunk);
    out.push(...chunk);
  }
  return out;
}

/** Mismatches by kind, most seeds first, with a few examples each. */
function report(list: readonly Mismatch[]): string {
  const kinds = new Map<string, Mismatch[]>();
  for (const m of list) kinds.set(m.kind, [...(kinds.get(m.kind) ?? []), m]);
  const seeds = (ms: readonly Mismatch[]) => [...new Set(ms.map((m) => m.seed))];
  return [...kinds]
    .sort(([, a], [, b]) => seeds(b).length - seeds(a).length)
    .map(([kind, ms]) => `${kind}: ${ms.length} in seeds ${seeds(ms).slice(0, 12).join(", ")}${seeds(ms).length > 12 ? "…" : ""}\n${ms.slice(0, 4).map((m) => `    seed ${m.seed} [${m.route}] ${m.detail.slice(0, 600)}`).join("\n")}`)
    .join("\n");
}

describe("round trip: the generated client repeats the recorded traffic", () => {
  it(`${SEEDS} random APIs from seed ${FROM}`, { timeout: 60_000 + SEEDS * 2_000 }, async () => {
    const generate = TARGET ? ((await import(/* @vite-ignore */ pathToFileURL(resolve(TARGET)).href)) as { generateFromHar: typeof current }).generateFromHar : current;
    const root = temp();
    const results = await fuzz(generate, FROM, SEEDS, root);
    const unexplained: Mismatch[] = [];
    const known = new Map<string, Set<number>>();
    for (const r of results) {
      for (const m of r.mismatches) {
        const bug = KNOWN.find((b) => b.match(m, r));
        if (bug) known.set(`${bug.id} ${bug.title}`, (known.get(`${bug.id} ${bug.title}`) ?? new Set()).add(m.seed));
        else unexplained.push(m);
      }
    }
    const sum = (f: (r: SeedResult) => number) => results.reduce((n, r) => n + f(r), 0);
    const refused = results.filter((r) => r.refused);
    const justified = refused.filter((r) => r.refused!.reason !== undefined);
    console.log(
      [
        `${results.length} APIs: ${sum((r) => r.calls)} recorded calls, ${sum((r) => r.fresh)} with new values, ${sum((r) => r.skipped)} skipped (compare.ts, 11).`,
        `Leak guard: ${refused.length} captures refused, ${justified.length} with recorded data in the output${justified.length ? ` (seeds ${justified.map((r) => r.seed).join(", ")})` : ""}, ${refused.length - justified.length} without.`,
        `Unexplained mismatches: ${unexplained.length}.`,
        ...[...known].sort().map(([title, seeds]) => `Known, open: ${title}: ${seeds.size} seeds (${[...seeds].slice(0, 8).join(", ")}${seeds.size > 8 ? "…" : ""})`),
      ].join("\n"),
    );
    if (unexplained.length) expect.fail(`Files: ${root}\n${report(unexplained)}`);
    rmSync(root, { recursive: true, force: true });
  });
});

describe("the fuzzer itself", () => {
  it("a seed always gives the same capture, and neighbours differ", () => {
    for (const seed of [1, 2, 77]) expect(buildCapture(seed).har).toBe(buildCapture(seed).har);
    expect(buildCapture(1).har).not.toBe(buildCapture(2).har);
  });

  // A test that never fails proves nothing: each of these breaks the client in one way the fuzzer must notice.
  const code = (from: string | RegExp, to: string) => (files: Record<string, string>) => void (files["client.ts"] = files["client.ts"]!.replace(from, to));
  const sabotage: [string, RegExp, (files: Record<string, string>, har: string) => void][] = [
    ["a query parameter is lost", /^request query$/, code("else url.searchParams.set(key, String(value));", "")],
    ["only the first item of a list is sent", /^request query$/, code("for (const item of value) url.searchParams.append(key, String(item));", "url.searchParams.append(key, String(value[0]));")],
    ["path values aren't encoded", /^request path$/, code("return encodeURIComponent(s);", "return s;")],
    ["the wrong method", /^request method$/, code(/"GET", (["`])/, '"POST", $1')],
    ["the content type is lost", /^request content-type$/, code(`if (contentType !== undefined) headers["content-type"] = contentType;`, "")],
    ["GraphQL variables are lost", /^request graphql/, code("body: { operationName, query, variables, extensions }", "body: { operationName, query, extensions }")],
    ["an extra header", /^request header x-extra$/, code(`{ accept: "application/json, */*" }`, `{ accept: "application/json, */*", "x-extra": "1" }`)],
    ["another result", /^result$/, code("return data as T;", "return [data] as T;")],
    ["errors don't throw", /^error$/, code("if (!res.ok) throw", "if (false) throw")],
    ["a wrong type", /^types of result$/, code(/\??: (?:number|string|boolean);/g, ": symbol;")],
    ["a type error in the client", /^client.ts doesn't compile$/, code("let url = new URL(", "let url: number = new URL(")],
    ["a recorded value in the client", /^leak$/, (files, har) => void (files["client.ts"] += `// ${/[a-z.]+@(?:mail|corp|uni)\.example/.exec(har)?.[0] ?? ""}\n`)],
  ];
  it("notices each way of breaking the client", { timeout: 120_000 }, async () => {
    const root = temp();
    const missed: string[] = [];
    for (const [name, kind, damage] of sabotage) {
      const broken: typeof current = (har, opts) => {
        const g = current(har, opts);
        damage(g.files, har);
        return g;
      };
      const results: SeedResult[] = [];
      const found = () => results.some((r) => r.mismatches.some((m) => kind.test(m.kind) && !KNOWN.some((b) => b.match(m, r))));
      const dir = join(root, name.replace(/\W+/g, "-"));
      for (let s = 1; s <= 12 && !found(); s++) results.push(await runSeed(s, broken, join(dir, `seed-${s}`)));
      if (!found()) typecheck(dir, results);
      if (!found()) missed.push(name);
    }
    expect(missed).toEqual([]);
    rmSync(root, { recursive: true, force: true });
  });
});
