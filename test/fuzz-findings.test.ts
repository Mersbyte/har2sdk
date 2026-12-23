/** Bugs the round-trip fuzzer found (docs/FUZZ-PROGRESS.md), one describe block each, as small as the bug allows. */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { generateFromHar } from "../src/index.js";
import { scanText } from "../src/leak.js";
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

describe("RT-04 JSON-RPC notifications", () => {
  const rpc = (method: string, id?: number) =>
    entry({ method: "POST", url: `${B}/rpc`, reqBody: { jsonrpc: "2.0", ...(id === undefined ? {} : { id }), method, params: { room: "main" } }, ...(id === undefined ? { status: 204 } : { resBody: { jsonrpc: "2.0", id, result: {} } }) });
  it("are sent without an id; other calls keep theirs", async () => {
    const { client, sent } = await load(gen([rpc("typing.start"), rpc("room.join", 1), rpc("room.sync"), rpc("room.sync", 2)]));
    await client.typingStart({ room: "ops" });
    expect(JSON.parse(sent[0]!.body)).toEqual({ jsonrpc: "2.0", method: "typing.start", params: { room: "ops" } });
    await client.roomJoin({ room: "ops" });
    expect(JSON.parse(sent[1]!.body)).toHaveProperty("id");
    // Recorded both ways: the caller may need the answer.
    await client.roomSync({ room: "ops" });
    expect(JSON.parse(sent[2]!.body)).toHaveProperty("id");
  });
});

describe("RT-07 baseUrl of an app that uses GraphQL or RPC", () => {
  const auth = { reqHeaders: { authorization: "Bearer kT9xQ2mV7bLp4RzW8sNd" } };
  const files = ["files", "folders", "shares"].map((p) => entry({ url: `https://files.acme.test/v1/${p}`, ...auth, resBody: [] }));
  const names = ["Cart", "Orders", "Profile", "Search", "Settings"];
  it("counts each operation at one URL, as each is a method", () => {
    const gql = names.map((n) => entry({ method: "POST", url: `${B}/graphql`, ...auth, reqBody: { operationName: n, query: `query ${n} { ${n.toLowerCase()} { total } }` }, resBody: { data: {} } }));
    expect(gen([...files, ...gql]).model.primaryOrigin).toBe(B);
    const rpc = names.map((n, id) => entry({ method: "POST", url: `${B}/rpc`, ...auth, reqBody: { jsonrpc: "2.0", id, method: `${n}.get` }, resBody: { jsonrpc: "2.0", id, result: {} } }));
    expect(gen([...files, ...rpc]).model.primaryOrigin).toBe(B);
  });
  it("one operation repeated is still one", () => {
    const poll = names.map(() => entry({ method: "POST", url: `${B}/graphql`, ...auth, reqBody: { operationName: "Poll", query: "query Poll { poll { total } }" }, resBody: { data: {} } }));
    expect(gen([...files, ...poll]).model.primaryOrigin).toBe("https://files.acme.test");
  });
});

describe("RT-10 an API key in the query", () => {
  const key = "kT9xQ2mV7bLp4RzW8sNdaa77";
  const calls = (origin: string, p: string, k = key) => [1, 2, 3].map((page) => entry({ url: `${origin}/api/${p}?page=${page}&api_key=${k}`, resBody: [] }));
  const required = (r: ReturnType<typeof gen>, path: string) => r.plan.ops.find((o) => o.ep.path === path)!.queryParams.filter((q) => q.required).map((q) => q.wire);
  it("comes from the apiKey option: no method requires it", async () => {
    const r = gen([...calls(B, "items"), ...calls(B, "orders")]);
    expect(required(r, "/api/items")).toEqual(["page"]);
    const { client, sent } = await load(r, { apiKey: "mine" });
    await client.listItems({ page: 2 });
    expect(new URL(sent[0]!.url).searchParams.getAll("api_key")).toEqual(["mine"]);
  });
  it("another origin's own key stays required: the option isn't sent there", () => {
    const r = gen([...calls(B, "items"), ...calls(B, "orders"), ...calls("https://maps.vendor.example", "tiles", "Zq8WmR3tYv6HcJ2nXs5Pbb44")]);
    expect(required(r, "/api/items")).toEqual(["page"]);
    expect(required(r, "/api/tiles")).toEqual(["api_key", "page"]);
  });
});

describe("RT-06 constant headers next to calls to other origins", () => {
  it("are sent to the API, and never to the other origin", async () => {
    const headers = { "x-app-version": "2.14.0" };
    const vendor = Array.from({ length: 8 }, (_, i) => entry({ url: `https://rates.vendor.example/v1/rates?page=${i}`, resBody: { rate: 1.5 } }));
    const own = ["items", "orders", "carts"].map((p) => entry({ url: `${B}/api/${p}`, reqHeaders: { ...headers, authorization: "Bearer kT9xQ2mV7bLp4RzW8sNd" }, resBody: [] }));
    const { client, sent } = await load(gen([...own, ...vendor]));
    await client.listItems();
    expect(sent[0]!.headers.get("x-app-version")).toBe("2.14.0");
    await client.listRates({ page: 1 });
    expect(sent[1]!.url).toContain("vendor.example");
    expect(sent[1]!.headers.has("x-app-version")).toBe(false);
  });
});

describe("RT-03 JSON the app sent as text/plain", () => {
  it("is sent as text/plain, in the client and the spec", async () => {
    // `fetch(url, { method: "POST", body: JSON.stringify(…) })` without a content type.
    const r = gen([entry({ method: "POST", url: `${B}/api/notes`, reqMime: "text/plain;charset=UTF-8", reqBody: { text: "a" }, resBody: { id: 1 } })]);
    const { client, sent } = await load(r);
    await client.createNote({ text: "b" });
    expect(sent[0]!.headers.get("content-type")).toBe("text/plain;charset=UTF-8");
    expect(sent[0]!.body).toBe('{"text":"b"}');
    expect(Object.keys(JSON.parse(r.files["openapi.json"]!).paths["/api/notes"].post.requestBody.content)).toEqual(["text/plain;charset=UTF-8"]);
  });
});

describe("RT-01 text that a number would change", () => {
  it("`2.50`, `1.0`, `-0` and long decimals are typed string and sent as given", async () => {
    for (const text of ["2.50", "1.0", "-0", "0.10", "00.5", "123456789012345.67"]) {
      const r = gen([entry({ url: `${B}/api/items?amount=${text}`, resBody: [] })]);
      const { client, sent } = await load(r);
      expect(r.files["client.ts"], text).toMatch(/amount\??: string\b/);
      await client.listItems({ amount: text });
      expect(new URL(sent[0]!.url).searchParams.get("amount")).toBe(text);
    }
  });
  it("numbers that survive stay numbers", () => {
    for (const text of ["2.5", "10", "-3", "0", "0.125"]) expect(gen([entry({ url: `${B}/api/items?amount=${text}`, resBody: [] })]).files["client.ts"], text).toMatch(/amount\??: number\b/);
  });
  it("a form field too", () => {
    const r = gen([entry({ method: "POST", url: `${B}/api/payments`, reqMime: "application/x-www-form-urlencoded", reqBody: "amount=2.50&count=2", resBody: {} })]);
    expect(r.files["client.ts"]).toMatch(/amount: string;\s+count: number;/);
  });
});

describe("RT-02 query parameters with a list position in the name", () => {
  it("`items[0]` and `lines[12][qty]` are parameters", async () => {
    const r = gen([entry({ url: `${B}/api/quote?items[0]=mug&items[1]=lamp&lines[12][qty]=2`, resBody: {} })]);
    expect(r.warnings.join("\n")).not.toContain("Left out query parameters");
    const { client, sent } = await load(r);
    await client.getQuote({ "items[0]": "cup", "items[1]": "bed", "lines[12][qty]": 3 });
    expect([...new URL(sent[0]!.url).searchParams]).toEqual([["items[0]", "cup"], ["items[1]", "bed"], ["lines[12][qty]", "3"]]);
  });
  it("an id, an email or a name with digits in brackets is still left out, with a warning", () => {
    for (const name of ["role[48213]", "role[100]", "role[ece@corp.example]", "role[ece.kaya77]"]) {
      const r = gen([entry({ url: `${B}/api/quote?page=1&${encodeURIComponent(name)}=x`, resBody: {} })]);
      expect(r.warnings.join("\n"), name).toContain("Left out query parameters");
      expect(Object.values(r.files).join("\n"), name).not.toContain(name.slice(5, -1));
    }
  });
});

describe("RT-12 a path word recorded percent-encoded", () => {
  it("is requested as recorded, in the client and the spec", async () => {
    const r = gen([entry({ url: `${B}/api/tags/c%2B%2B/posts`, resBody: [] }), entry({ url: `${B}/api/users/@me`, resBody: {} })]);
    const { client, sent } = await load(r);
    for (const o of r.plan.ops) await client[o.ep.name]();
    expect(sent.map((s) => s.url).sort()).toEqual([`${B}/api/tags/c%2B%2B/posts`, `${B}/api/users/@me`]);
    expect(Object.keys(JSON.parse(r.files["openapi.json"]!).paths).sort()).toEqual(["/api/tags/c%2B%2B/posts", "/api/users/@me"]);
  });
  it("the leak guard finds a recorded value in such a word", () => {
    const r = gen([entry({ url: `${B}/api/session`, resBody: { username: "ece+kaya" } }), entry({ url: `${B}/api/reports/ece%2Bkaya/summary`, resBody: {} })]);
    expect(Object.values(r.files).join("\n")).not.toMatch(/ece(%2B|\+)kaya/i);
    expect(scanText('request("GET", "/api/reports/ece%2Bkaya/summary")', r.model.taint, "client.ts").length).toBeGreaterThan(0);
  });
});

describe("RT-11 a custom method after an id that doesn't look like one", () => {
  const order = (id: string, verb = "") => entry({ method: verb ? "POST" : "GET", url: `${B}/v1/orders/${encodeURIComponent(id)}${verb}`, resBody: { total: 5 } });
  it("stays in the path", async () => {
    for (const ids of [["48213", "48214", "q&a", "c++"], ["Q3 report.pdf", "why?.txt", "48213"]]) {
      const r = gen(ids.flatMap((id) => [order(id), order(id, ":cancel")]));
      expect(methods(r).filter((id) => id.includes("cancel") || id.startsWith("POST")), ids.join()).toEqual(["POST /v1/orders/{orderId}:cancel"]);
      const { client, sent } = await load(r);
      await client.cancelOrder({ orderId: "a b" });
      expect(sent[0]!.url).toBe(`${B}/v1/orders/a%20b:cancel`);
    }
  });
  it("stays in the path when only the siblings show that it is an id", () => {
    const body = { subject: "x", total: 5, open: true };
    const cancel = (id: string) => entry({ method: "POST", url: `${B}/v1/orders/${encodeURIComponent(id)}:cancel`, resBody: body });
    expect(methods(gen(["naïve-café", "c++", "q&a"].map(cancel)))).toEqual(["POST /v1/orders/{orderId}:cancel"]);
  });
  it("a word that isn't a known action stays inside the parameter: it can be a user name", () => {
    const r = gen([1, 2, 3].map((i) => entry({ method: "POST", url: `${B}/v1/orders/4821${i}:okilic`, resBody: { owner: "okilic" } })));
    expect(methods(r)).toEqual(["POST /v1/orders/{orderId}"]);
    expect(r.files["client.ts"]).not.toContain("okilic");
  });
});

describe("RT-08 the client's own words as recorded values", () => {
  const basic = { authorization: "Basic " + Buffer.from("robot:swordfish-22-x").toString("base64") };
  it("`username` and `password` from the basicAuth option aren't leaks", () => {
    expect(gen([entry({ url: `${B}/api/fields?user=password`, reqHeaders: basic, resBody: [] })]).leaks).toEqual([]);
    // A query parameter named with a space is data; written as an identifier it is `username`.
    expect(gen([entry({ url: `${B}/api/fields?page=1&user%20name=x`, reqHeaders: basic, resBody: [] })]).leaks).toEqual([]);
  });
  it("any other recorded value is still reported, and so is this one where the client has no such option", () => {
    const leaks = (value: string, reqHeaders: Record<string, string>) =>
      generateFromHar(har([entry({ url: `${B}/api/fields?user=${value}`, reqHeaders, resBody: [] })]), { annotations: { endpoints: { "GET /api/fields": { description: `Fields of ${value}.` } } } }).leaks;
    expect(leaks("okilic", basic).length).toBeGreaterThan(0);
    expect(leaks("password", {}).length).toBeGreaterThan(0);
  });
});

describe("RT-09 captures without _resourceType (Firefox, Safari)", () => {
  const script = { "sec-fetch-dest": "empty", "sec-fetch-mode": "cors" };
  const plain = (init: Parameters<typeof entry>[0]) => {
    const { _resourceType, ...e } = entry(init);
    return e as ReturnType<typeof entry>;
  };
  it("text, CSV and files a script fetched are API calls", () => {
    const r = gen([
      plain({ url: `${B}/api/version`, reqHeaders: script, resMime: "text/plain", resText: "2.4" }),
      plain({ url: `${B}/api/orders/export`, reqHeaders: script, resMime: "text/csv", resText: "total\n5\n" }),
      plain({ url: `${B}/api/orders/48213/invoice`, reqHeaders: script, resMime: "application/pdf", resText: "JVBERi0=" }),
    ]);
    expect(methods(r)).toEqual(["GET /api/orders/export", "GET /api/orders/{orderId}/invoice", "GET /api/version"]);
  });
  it("pages, scripts, images and style sheets are not", () => {
    const r = gen([
      plain({ url: `${B}/api/version`, reqHeaders: script, resBody: {} }),
      plain({ url: `${B}/orders`, reqHeaders: { "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" }, resMime: "text/html", resText: "<p>hi</p>" }),
      plain({ url: `${B}/app.js`, reqHeaders: { "sec-fetch-dest": "script", "sec-fetch-mode": "no-cors" }, resMime: "text/javascript", resText: "1" }),
      plain({ url: `${B}/logo.png`, reqHeaders: { "sec-fetch-dest": "image", "sec-fetch-mode": "no-cors" }, resMime: "image/png", resText: "x" }),
      plain({ url: `${B}/robots`, resMime: "text/plain", resText: "x" }),
    ]);
    expect(methods(r)).toEqual(["GET /api/version"]);
  });
});

describe("RT-13 an API call on a path that ends like a static file", () => {
  it("is kept when it isn't a GET", () => {
    const r = gen([
      entry({ url: `${B}/api/files`, resBody: [{ id: "report.pdf" }] }),
      entry({ method: "DELETE", url: `${B}/api/files/report.pdf`, status: 204, resMime: "" }),
      entry({ url: `${B}/assets/logo.svg`, resMime: "image/svg+xml", resText: "<svg/>", resourceType: "image" }),
    ]);
    expect(methods(r)).toEqual(["DELETE /api/files/{fileId}", "GET /api/files"]);
  });
});

describe("RT-14 dictionaries keyed by a value with punctuation in it", () => {
  const record = { size: 5, open: true };
  const byId = (body: object) => gen([entry({ url: `${B}/api/files/by-id`, resBody: body })]);
  it("`{ \"photo#2.png\": {…} }` is a map: the key isn't written", () => {
    const r = byId({ "photo#2.png": record });
    expect(Object.values(r.files).join("\n")).not.toMatch(/photo/i);
    expect(r.files["client.ts"]).toContain("Record<string, ");
  });
  it("generated: any printable character between letters and digits", () => {
    for (let c = 0x21; c < 0x7f; c++) {
      const [a, b] = [`zkaya${String.fromCharCode(c)}77x`, `okilic${String.fromCharCode(c)}81y`];
      if (/[A-Za-z0-9_-]/.test(String.fromCharCode(c))) continue; // could be a property name (`thumb_200`)
      for (const body of [{ [a]: record }, { [a]: record, [b]: record }, { [a]: 1, [b]: 2 }, { total: 2, [a]: record }]) expect(Object.values(byId(body).files).join("\n"), JSON.stringify(body)).not.toMatch(/zkaya|okilic/i);
    }
  });
  it("property names stay: list positions in a form, `@odata.type`, `$ref`, `a.b`", () => {
    const form = gen([entry({ method: "POST", url: `${B}/api/quotes`, reqMime: "application/x-www-form-urlencoded", reqBody: "items[0]=mug&items[1]=lamp", resBody: {} })]).files["client.ts"]!;
    for (const name of ["items[0]", "items[1]"]) expect(form).toContain(`"${name}": string;`);
    const names = byId({ "@odata.type": "x", $ref: "y", "a.b": 1, "content-type": "z", thumb_200: "u" }).files["client.ts"]!;
    for (const name of ['"@odata.type"', "$ref", '"a.b"', '"content-type"', "thumb_200"]) expect(names).toContain(`${name}: `);
  });
});
