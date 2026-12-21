import { mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Validator } from "@seriousme/openapi-schema-validator";
import { describe, expect, it } from "vitest";
import { generateFromHar } from "../src/index.js";
import { listenMock } from "../src/mock.js";
import { entry, har } from "./helpers.js";

const B = "https://api.acme.test";
const gen = (entries: ReturnType<typeof entry>[]) => generateFromHar(har(entries));

interface Sent { url: string; method: string; headers: Record<string, string>; body: any }

/** Load the generated client with a fetch that records requests and gives a fixed answer. */
async function load(r: ReturnType<typeof gen>, answer: () => Response) {
  const file = join(mkdtempSync(join(tmpdir(), "h2s-r25-")), "client.ts");
  writeFileSync(file, r.files["client.ts"]!);
  const mod: any = await import(/* @vite-ignore */ pathToFileURL(file).href);
  const sent: Sent[] = [];
  const Client = mod[r.plan.clientName];
  const client = new Client({
    fetch: async (url: URL, init: any) => {
      sent.push({ url: String(url), method: init.method, headers: init.headers, body: init.body && JSON.parse(init.body) });
      return answer();
    },
  });
  return { client, sent };
}
const json = (v: unknown) => () => new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });
const valid = async (r: ReturnType<typeof gen>) => expect((await new Validator().validate(JSON.parse(r.files["openapi.json"]!))).valid).toBe(true);

describe("ids equal to numbers har2sdk writes itself", () => {
  it("an id equal to a recorded status or count isn't a leak", () => {
    for (let id = 100; id < 600; id += 1) {
      const r = gen([entry({ url: `${B}/api/items`, status: id >= 200 && id < 300 && id !== 204 ? id : 200, resBody: [{ id, name: "x" }] })]);
      expect(r.leaks, String(id)).toEqual([]);
    }
    const many = Array.from({ length: 120 }, (_, i) => entry({ url: `${B}/api/items?page=${i}`, resBody: [{ id: 120 }] }));
    expect(gen(many).leaks).toEqual([]);
  });
  it("the same number elsewhere in the output is still reported", () => {
    const r = generateFromHar(har([entry({ url: `${B}/api/items`, resBody: [{ id: 200 }] })]), {
      annotations: { endpoints: { "GET /api/items": { description: "Lists item 200 first." } } },
    });
    expect(r.leaks.length).toBeGreaterThan(0);
  });
});

describe("GraphQL and RPC addresses (C2-02, C2-04)", () => {
  const gql = (shop: number) => entry({ method: "POST", url: `${B}/shops/${shop}/graphql?workspace=main&opname=Q`, reqBody: { operationName: "Q", query: "query Q($n: Int) { total(n: $n) }", variables: { n: 1 } }, resBody: { data: { total: 4 } } });
  it("fills in the path and keeps the query string", async () => {
    const r = gen([gql(48213), gql(48214), gql(48215)]);
    const { client, sent } = await load(r, json({ data: { total: 4 } }));
    expect(await client.q({ shopId: 77, workspace: "w2" }, { n: 3 })).toEqual({ total: 4 });
    expect(sent[0]!.url).toBe(`${B}/shops/77/graphql?workspace=w2`);
    expect(sent[0]!.body.variables).toEqual({ n: 3 });
    await valid(r);
  });
  it("JSON-RPC and tRPC", async () => {
    const rpc = gen([1, 2, 3].map((id) => entry({ method: "POST", url: `${B}/rpc?workspace=main`, reqBody: { jsonrpc: "2.0", id, method: "user.list", params: { page: id } }, resBody: { jsonrpc: "2.0", id, result: { total: 4 } } })));
    const a = await load(rpc, json({ jsonrpc: "2.0", id: 1, result: { total: 4 } }));
    expect(await a.client.userList({ workspace: "w2" }, { page: 1 })).toEqual({ total: 4 });
    expect(a.sent[0]!.url).toBe(`${B}/rpc?workspace=w2`);
    await valid(rpc);
    const input = encodeURIComponent(JSON.stringify({ page: 1 }));
    const trpc = gen([1, 2, 3].map(() => entry({ url: `${B}/api/trpc/user.list?input=${input}&workspace=main`, resBody: { result: { data: { total: 4 } } } })));
    const b = await load(trpc, json({ result: { data: { total: 4 } } }));
    expect(await b.client.userList({ workspace: "w2" }, { page: 5 })).toEqual({ total: 4 });
    const u = new URL(b.sent[0]!.url);
    expect([u.searchParams.get("workspace"), u.searchParams.get("input")]).toEqual(["w2", '{"page":5}']);
    await valid(trpc);
  });
});

describe("custom methods (C2-05)", () => {
  const op = (id: number, verb: string) => entry({ method: "POST", url: `${B}/v1/operations/${id}${verb}`, reqBody: { reason: "x" }, resBody: { verb: verb || "none" } });
  it("each verb is its own method and stays in the URL", async () => {
    const r = gen([op(48213, ":cancel"), op(48214, ":cancel"), op(48213, ":retry"), op(48213, "")]);
    expect(r.model.endpoints.map((e) => e.id).sort()).toEqual(["POST /v1/operations/{operationId}", "POST /v1/operations/{operationId}:cancel", "POST /v1/operations/{operationId}:retry"]);
    expect(JSON.stringify(r.model.endpoints.map((e) => e.example))).not.toContain("48213");
    const { client, sent } = await load(r, json({ verb: "x" }));
    await client.cancelOperation({ operationId: 9 }, { reason: "y" });
    expect(sent[0]!.url).toBe(`${B}/v1/operations/9:cancel`);
    await valid(r);
    const server = await listenMock(r.model, r.exchanges, { port: 0 });
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/operations/48213:cancel`, { method: "POST", body: "{}" });
      expect(res.headers.get("x-har2sdk-endpoint")).toBe("POST /v1/operations/{operationId}:cancel");
    } finally {
      server.close();
    }
  });
  it("a name after the colon never reaches the output", () => {
    for (const name of ["okilic", "zeynepkaya", "mdemir", "cancelkaya"]) {
      const r = gen([op(48213, ":" + name)]);
      expect(Object.values(r.files).join("\n")).not.toContain(name);
    }
  });
});

describe("types that match what the client returns", () => {
  const status = [entry({ url: `${B}/api/status`, resMime: "text/plain", resText: "warming up" }), entry({ url: `${B}/api/status`, resBody: { ready: true } })];
  it("reads every item of a long list", () => {
    const r = gen([entry({ url: `${B}/api/items`, resBody: Array.from({ length: 300 }, (_, i) => (i < 250 ? { id: i, note: null } : { id: i, note: "hi" })) })]);
    expect(r.files["client.ts"]).toMatch(/note: string \| null;/);
  });
  it("JSON or plain text, in either order; an HTML page doesn't count", () => {
    expect(gen(status).files["client.ts"]).toContain("GetStatusResponse = Status | string;");
    expect(gen([...status].reverse()).files["client.ts"]).toContain("GetStatusResponse = Status | string;");
    const html = entry({ url: `${B}/api/status`, resMime: "text/html", resText: "<h1>Log in</h1>" });
    expect(gen([html, status[1]!]).files["client.ts"]).toContain("GetStatusResponse = Status;");
  });
  it("a text endpoint that also answered 204", () => {
    const r = gen([entry({ url: `${B}/api/export`, resMime: "text/csv", resText: "a,b" }), entry({ url: `${B}/api/export`, status: 204, resMime: "" })]);
    expect(r.files["client.ts"]).toContain("Promise<ExportResponse | undefined>");
  });
  it("a failed GraphQL call doesn't make the data nullable; `data: null` without errors does", () => {
    const q = (resBody: unknown) => entry({ method: "POST", url: `${B}/graphql`, reqBody: { operationName: "Q", query: "query Q { total }" }, resBody });
    expect(gen([q({ data: { total: 4 } }), q({ data: null, errors: [{ message: "x" }] })]).files["client.ts"]).toContain("QResponse = QData;");
    expect(gen([q({ data: { total: 4 } }), q({ data: null })]).files["client.ts"]).toContain("QResponse = QData | null;");
  });
  it("a body sent only sometimes is optional", async () => {
    const run = (reqBody?: unknown) => entry({ method: "POST", url: `${B}/api/jobs/run`, ...(reqBody ? { reqBody } : {}), resBody: { ok: true } });
    const r = gen([run({ force: true }), run()]);
    const { client, sent } = await load(r, json({ ok: true }));
    await client.createRun();
    expect(sent[0]!.body).toBeUndefined();
    expect(JSON.parse(r.files["openapi.json"]!).paths["/api/jobs/run"].post.requestBody.required).toBe(false);
  });
});

describe("JSON dialects", () => {
  it("for (;;); prefix", async () => {
    const r = gen([entry({ url: `${B}/api/feed`, resText: 'for (;;);{"count":1}' })]);
    const { client } = await load(r, () => new Response('for (;;);{"count":1}', { headers: { "content-type": "application/json" } }));
    expect(await client.getFeed()).toEqual({ count: 1 });
  });
  it("AWS JSON media type", async () => {
    const mime = "application/x-amz-json-1.1";
    const r = gen([entry({ method: "POST", url: `${B}/api/tables`, reqMime: mime, reqBody: { limit: 5 }, resMime: mime, resBody: { names: ["a"] } })]);
    const { client, sent } = await load(r, json({ names: [] }));
    await client.createTable({ limit: 1 });
    expect(sent[0]!.headers["content-type"]).toBe(mime);
  });
});
