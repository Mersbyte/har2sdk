/** Bugs the round-trip fuzzer found (docs/FUZZ-PROGRESS.md), one describe block each, as small as the bug allows. */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { generateFromHar } from "../src/index.js";
import { entry, har } from "./helpers.js";

const B = "https://api.acme.test";
const gen = (entries: ReturnType<typeof entry>[]) => generateFromHar(har(entries));

/** The generated client with a fetch that keeps each request, as the platform would send it, and always answers `{}`. */
async function load(r: ReturnType<typeof gen>, options: Record<string, unknown> = {}) {
  const file = join(mkdtempSync(join(tmpdir(), "h2s-rt-")), "client.ts");
  writeFileSync(file, r.files["client.ts"]!);
  const mod: any = await import(/* @vite-ignore */ pathToFileURL(file).href);
  const sent: { method: string; url: string; headers: Headers; body: string }[] = [];
  const client = new mod[r.plan.clientName]({
    ...options,
    fetch: async (url: URL, init: RequestInit) => {
      const req = new Request(url, init);
      sent.push({ method: req.method, url: req.url, headers: req.headers, body: await req.text() });
      return new Response("{}", { headers: { "content-type": "application/json" } });
    },
  });
  return { client, sent };
}
const methods = (r: ReturnType<typeof gen>) => r.plan.ops.map((o) => o.ep.id).sort();

describe("RT-05 basicAuth outside Latin-1", () => {
  it("is sent as UTF-8 (RFC 7617)", async () => {
    const basic = (s: string) => "Basic " + Buffer.from(s).toString("base64");
    const r = gen([entry({ url: `${B}/api/items`, reqHeaders: { authorization: basic("robot:swordfish-22-x") }, resBody: [] })]);
    for (const [username, password] of [["ayşe", "şifre€1"], ["jo", "plain"]] as const) {
      const { client, sent } = await load(r, { basicAuth: { username, password } });
      await client.listItems();
      expect(sent[0]!.headers.get("authorization")).toBe(basic(`${username}:${password}`));
    }
  });
});
