/** One `tsc` run over many seeds' clients and calls, with the settings generated code must pass. */
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../helpers.js";
import type { SeedResult } from "./run.js";

export function typecheck(root: string, results: readonly SeedResult[]): void {
  const checked = results.filter((r) => !r.mismatches.some((m) => m.kind === "crash"));
  if (!checked.length) return;
  const config = join(root, "tsconfig.json");
  writeFileSync(join(root, "package.json"), `{ "type": "module" }`);
  writeFileSync(
    config,
    JSON.stringify({
      compilerOptions: { strict: true, noEmit: true, target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", lib: ["ES2022", "DOM"], types: ["node"], typeRoots: [join(ROOT, "node_modules/@types")], exactOptionalPropertyTypes: true, erasableSyntaxOnly: true, skipLibCheck: true },
      files: checked.map((r) => join(r.dir, "calls.ts")),
    }),
  );
  const run = spawnSync(process.execPath, [join(ROOT, "node_modules/typescript/bin/tsc"), "-p", config, "--pretty", "false"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
  if (run.error) throw run.error;
  let found = 0;
  let last: { detail: string } | undefined;
  for (const text of run.stdout.split(/\r?\n/)) {
    const m = /^(.*?)seed-(\d+)[\\/](\w+)\.ts\((\d+),\d+\): error (TS\d+): (.*)$/.exec(text);
    if (!m) {
      // Indented lines explain the error above them.
      if (/^\s+\S/.test(text) && last && last.detail.length < 700) last.detail += " ←" + text.trim();
      continue;
    }
    found++;
    const r = checked.find((x) => x.seed === Number(m[2]))!;
    const where = m[3] === "calls" ? r.lines.get(Number(m[4])) : undefined;
    const mismatch = { seed: r.seed, kind: where ? `types of ${where.what}` : "client.ts doesn't compile", route: where?.route ?? "-", detail: `${m[3]}.ts:${m[4]} ${m[5]} ${m[6]}` };
    r.mismatches.push(mismatch);
    last = mismatch;
  }
  // tsc failed in a way this doesn't read (a bad config, a crash): never count that as a pass.
  if (run.status !== 0 && !found) throw new Error(`tsc failed: ${run.stdout.slice(0, 2000)}${run.stderr.slice(0, 2000)}`);
}
