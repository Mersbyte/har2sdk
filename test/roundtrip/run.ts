/**
 * Generate the client for one capture, call every recorded call on it, and compare.
 *
 * har2sdk's plan is used as an address book only: which method and which argument belongs to a recorded request
 * (a person reads the same from client.ts). What goes into the arguments, what must be on the wire and what must come
 * back is always taken from the generated API (api.ts).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { generateFromHar, PlannedOp } from "../../src/index.js";
import { buildCapture, queryPairs, type Call, type Capture, type Native } from "./api.js";
import { compareRequest, type Sent } from "./compare.js";

export interface Mismatch {
  seed: number;
  /** What went wrong, without values: "request query", "types TS2322", "refused", "crash"… */
  kind: string;
  route: string;
  detail: string;
}

export interface SeedResult {
  seed: number;
  calls: number;
  fresh: number;
  /** Calls har2sdk doesn't take for API calls (compare.ts, 11). */
  skipped: number;
  mismatches: Mismatch[];
  /** Did the leak guard refuse the files (the CLI would write nothing)? `reason`: the recorded data that is in them. */
  refused?: { reason: string | undefined; previews: string[] };
  /** Did the app call more than one origin? */
  multiOrigin: boolean;
  /** For the type check: a line of calls.ts → what it checks. */
  lines: Map<number, { route: string; what: string }>;
  dir: string;
}

type Generate = typeof generateFromHar;

/** compare.ts, 11: an answer that looks like a page or a static file, not like an API's. */
const notAnApi = (c: Call): boolean =>
  c.method === "GET" && !/json/.test(c.response.mime) && (c.response.mime === "text/html" || /\.(png|pdf|html?|zip|js|css|jpe?g|svg)$/i.test(c.path[c.path.length - 1]!.text));

/** JSON as a TypeScript literal. `"__proto__": x` in a literal sets the prototype; a computed key is a property. */
function literal(v: unknown): string {
  if (v === undefined) return "undefined";
  if (Array.isArray(v)) return `[${v.map(literal).join(", ")}]`;
  if (v !== null && typeof v === "object") return `{ ${Object.entries(v).map(([k, x]) => `${k === "__proto__" ? '["__proto__"]' : JSON.stringify(k)}: ${literal(x)}`).join(", ")} }`;
  return JSON.stringify(v).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

/**
 * Text from a URL or a form as the value a caller would write: a number or boolean only when it turns into exactly
 * this text again. `1.0` or `007` as a number would send `1` and `7`.
 */
function natural(text: string): Native {
  if (text === "true" || text === "false") return text === "true";
  return /^-?\d{1,15}(\.\d{1,12})?$/.test(text) && String(Number(text)) === text ? Number(text) : text;
}

const own = (o: object, k: string, value: unknown) => void Object.defineProperty(o, k, { value, enumerable: true, configurable: true, writable: true });

/** The method for a recorded call: among those har2sdk made from this entry, the one of its procedure or operation. */
function findOp(ops: readonly PlannedOp[], entry: number, call: Call): PlannedOp | undefined {
  const here = ops.filter((o) => o.ep.samples.includes(entry));
  if (call.rpc) return here.find((o) => o.ep.rpc?.procedure === call.rpc!.procedure);
  if (call.graphql) {
    const name = call.graphql.operationName ?? call.graphql.document?.match(/(?:query|mutation)\s+([A-Za-z_]\w*)/)?.[1];
    return here.find((o) => o.ep.graphql && (name ? o.ep.graphql.operationName === name : o.ep.graphql.anonymous));
  }
  return here[0];
}

interface Args {
  args: unknown[];
  problems: string[];
}

/** The arguments a user would pass to make this call, by the names the generated client gives them. */
function argumentsFor(op: PlannedOp, call: Call, lists: ReadonlySet<string>): Args {
  const problems: string[] = [];
  const args: unknown[] = [];
  if (op.paramsTypeName) {
    const params: Record<string, unknown> = {};
    op.ep.tokens.forEach((t, i) => {
      if (t.kind !== "param") return;
      let text = call.path[i]?.text;
      if (text === undefined) return void problems.push(`no path segment ${i} for {${t.name}}`);
      if (t.prefix) text = text.slice(t.prefix.length);
      if (t.suffix) text = text.slice(0, -t.suffix.length);
      own(params, t.name, natural(text));
    });
    const seen = new Set<string>();
    for (const [wire] of queryPairs(call)) {
      if (seen.has(wire)) continue;
      seen.add(wire);
      const p = op.queryParams.find((q) => q.wire === wire);
      if (!p) continue; // the comparison of the query reports it
      const values = queryPairs(call).filter(([k]) => k === wire).map(([, v]) => natural(v));
      own(params, p.name, lists.has(wire) ? values : values[0]);
    }
    args.push(params);
  }
  if (call.graphql) {
    const g = call.graphql;
    const variables: Record<string, unknown> = {};
    // Lifted values: named after their argument (`term`, a second one `term2`), or after the variable that had a default.
    const inline = [...g.inline];
    for (const name of op.ep.graphql?.liftedVariables ?? []) {
      if (name in g.defaults) {
        own(variables, name, g.defaults[name]);
        continue;
      }
      const at = inline.findIndex((x) => x.arg === name || x.arg === name.replace(/\d+$/, ""));
      if (at >= 0) own(variables, name, inline.splice(at, 1)[0]!.value);
    }
    for (const [k, v] of Object.entries(g.variables ?? {})) own(variables, k, v);
    args.push(variables);
  } else if (call.rpc) {
    if (op.body) args.push(call.rpc.input);
  } else if (op.body) {
    const b = call.body;
    if (!b) args.push(undefined);
    else if (b.kind === "json") args.push(b.value);
    else if (b.kind === "text") args.push(b.text);
    else if (b.kind === "multipart") {
      const form = new FormData();
      for (const [k, v] of b.fields) form.append(k, v);
      if (b.file) form.append(b.file.field, new Blob([b.file.text], { type: b.file.type }), b.file.name);
      args.push(form);
    } else {
      const body: Record<string, unknown> = {};
      for (const [k, v] of b.fields) {
        const values = (Array.isArray(v) ? v : [v]).map((x) => natural(String(x)));
        own(body, k, Array.isArray(v) && lists.has(k) ? values : values[0]);
      }
      args.push(body);
    }
  }
  return { args, problems };
}

/** Names sent as a list in some recorded call of this method: only then can har2sdk know they are lists. */
function listNames(calls: readonly Call[]): Set<string> {
  const out = new Set<string>();
  for (const c of calls) {
    const pairs = [...queryPairs(c).map(([k]) => k), "\u0000", ...(c.body?.kind === "form" ? c.body.fields.flatMap(([k, v]) => (Array.isArray(v) ? v.map(() => k) : [k])) : [])];
    pairs.slice(0, pairs.indexOf("\u0000")).forEach((k, i, xs) => (xs.indexOf(k) !== i || k.endsWith("[]")) && out.add(k));
    pairs.slice(pairs.indexOf("\u0000") + 1).forEach((k, i, xs) => (xs.indexOf(k) !== i || k.endsWith("[]")) && out.add(k));
  }
  return out;
}

/** The leak guard refused. Is recorded data really in the files, in a place that comes from the capture? */
function recordedDataIn(cap: Capture, files: Record<string, string>): string | undefined {
  const code = files["client.ts"]!.replace(/\/\*[\s\S]*?\*\//g, " ").toLowerCase();
  const runtime = code.indexOf("const default_base_url");
  const spec = JSON.parse(files["openapi.json"]!) as { paths: Record<string, unknown> };
  const raw = `${code.slice(0, runtime)} ${[...code.matchAll(/"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g)].map((m) => m[0]).join(" ")} ${Object.keys(spec.paths).join(" ").toLowerCase()}`;
  // A path literal is written percent-encoded.
  const text = raw + raw.replace(/(?:%[0-9a-f]{2})+/g, (m) => {
    try {
      return decodeURIComponent(m);
    } catch {
      return m;
    }
  });
  for (const v of cap.data) {
    const needle = v.toLowerCase();
    if (needle.length < 2) continue;
    for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + 1)) {
      if (!/[\p{L}\p{N}]/u.test(text[i - 1] ?? " ") && !/[\p{L}\p{N}]/u.test(text[i + needle.length] ?? " ")) return v;
    }
  }
  return undefined;
}

/** Data so distinctive that finding it in the files is a leak, not a coincidence. */
const distinctive = (v: string) => v.length >= 9 && (/\d/.test(v) || /[@ ]/.test(v)) && !/^\d{1,9}$/.test(v);

/** Is the value recorded anywhere besides a path? One that isn't can't be known to be data (SECURITY.md, "Limits"). */
function hasEvidence(cap: Capture, v: string): boolean {
  const { log } = JSON.parse(cap.har) as { log: { entries: { request: { url: string; postData?: { text?: string } }; response: { content: { text?: string } } }[] } };
  const escaped = JSON.stringify(v).slice(1, -1);
  return log.entries.some((e) => [new URL(e.request.url).searchParams.toString(), e.request.postData?.text, e.response.content.text].some((t) => t?.includes(escaped)));
}

export async function runSeed(seed: number, generate: Generate, dir: string): Promise<SeedResult> {
  const cap = buildCapture(seed);
  const res: SeedResult = { seed, calls: 0, fresh: 0, skipped: 0, mismatches: [], multiOrigin: new Set(cap.recorded.map((x) => x.calls[0]!.origin)).size > 1, lines: new Map(), dir };
  const add = (kind: string, route: string, detail: string) => void res.mismatches.push({ seed, kind, route, detail });
  let g: ReturnType<Generate>;
  try {
    g = generate(cap.har);
  } catch (err) {
    add("crash", "-", String(err));
    return res;
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "client.ts"), g.files["client.ts"]!);
  writeFileSync(join(dir, "capture.har"), cap.har);

  // ── The leak guard ──
  if (g.leaks.length) {
    const reason = recordedDataIn(cap, g.files);
    res.refused = { reason, previews: g.leaks.map((l) => `${l.where}: ${l.preview}`) };
    if (reason === undefined) add("refused without recorded data in the output", "-", res.refused.previews.slice(0, 4).join("; "));
  } else {
    const all = Object.values(g.files).join("\n").toLowerCase();
    for (const v of cap.data) if (distinctive(v) && all.includes(v.toLowerCase()) && hasEvidence(cap, v)) add("leak", "-", v);
    for (const v of cap.onlyInKeys) if (all.includes(v.toLowerCase())) add("leak of a dictionary key", "-", v);
    // `?user name=…` is a name that could be data (compare.ts, 9), and `user.name` is the same name.
    const letters = (name: string) => name.replace(/[^a-z]/gi, "");
    const couldBeData = new Set(cap.recorded.flatMap((x) => x.calls.flatMap((c) => c.query.filter((q) => q.leftOut).map((q) => letters(q.name)))));
    const record = [...cap.propertyNames];
    for (const name of record.some((n) => couldBeData.has(letters(n))) ? [] : record) if (![name, JSON.stringify(name)].some((n) => ["", "?"].some((o) => g.files["client.ts"]!.includes(`\n  ${n}${o}: `)))) add("a property name is missing from the types", "-", name);
  }

  const base = /DEFAULT_BASE_URL = "([^"]*)"/.exec(g.files["client.ts"]!)?.[1];
  if (base !== cap.host) add("baseUrl is another origin", "-", `expected ${cap.host}, got ${base}`);

  // ── Which method belongs to which call ──
  const ops = g.plan.ops;
  for (const o of ops) for (const i of o.ep.samples) if (cap.noise.includes(i)) add("a method made from page noise", o.ep.id, `entry ${i}`);
  const planned: { call: Call; op: PlannedOp; recorded: boolean }[] = [];
  const byOp = new Map<PlannedOp, Call[]>();
  for (const { entry, calls } of cap.recorded) {
    for (const call of calls) {
      res.calls++;
      const op = findOp(ops, entry, call);
      if (op) {
        planned.push({ call, op, recorded: true });
        byOp.set(op, [...(byOp.get(op) ?? []), call]);
      } else if (notAnApi(call)) res.skipped++;
      else add("no method for a recorded call", call.route, `${call.method} ${call.path.map((s) => s.text).join("/")}${call.rpc ? " " + call.rpc.procedure : ""}, answer ${call.response.status} ${call.response.mime}`);
    }
  }
  if (planned.some((p) => p.call.query.some((q) => q.leftOut)) && !g.warnings.some((w) => w.startsWith("Left out query parameters"))) add("a query parameter was left out without a warning", "-", "");
  // One route is one method, and one method is one route.
  const opsOf = new Map<string, Set<PlannedOp>>();
  for (const { call, op } of planned) opsOf.set(call.route, (opsOf.get(call.route) ?? new Set()).add(op));
  const word = (route: string) => planned.some((p) => p.call.route === route && p.call.path.some((s) => s.param === "plain")); // compare.ts, 10
  for (const [route, set] of opsOf) if (set.size > 1 && !word(route)) add("one route became several methods", route, [...set].map((o) => o.ep.id).join(" | "));
  for (const [op, calls] of byOp) {
    const routes = new Set(calls.map((c) => c.route));
    if (routes.size > 1 && ![...routes].some(word)) add("several routes became one method", [...routes].join(" + "), op.ep.id);
  }

  // Calls nobody recorded: same routes, other values. Only with parameters the capture showed.
  for (const call of cap.fresh) {
    const set = opsOf.get(call.route);
    if (set?.size !== 1) continue;
    const op = [...set][0]!;
    const known = new Set(byOp.get(op)!.flatMap((c) => queryPairs(c).map(([k]) => k)));
    const lists = listNames(byOp.get(op)!);
    if (queryPairs(call).some(([k], i, xs) => !known.has(k) || (!lists.has(k) && xs.findIndex(([n]) => n === k) !== i))) continue;
    const bodies = new Set(byOp.get(op)!.map((c) => c.body?.kind));
    if (!bodies.has(call.body?.kind)) continue;
    if (call.body?.kind === "form" && call.body.fields.some(([k, v]) => Array.isArray(v) && v.length > 1 && !lists.has(k))) continue;
    // A result har2sdk never saw (only errors were recorded) has no type to be read with.
    if (!byOp.get(op)!.some((c) => c.expected.returns === call.expected.returns && c.response.mime === call.response.mime)) continue;
    // A word in the path that was recorded once: nothing says it is a parameter.
    if (call.path.some((s, i) => s.param && op.ep.tokens[i]?.kind === "literal" && op.ep.tokens[i].value !== s.text)) {
      if (word(call.route)) continue; // compare.ts, 10
      const values = new Set(byOp.get(op)!.map((c) => c.path.map((s) => (s.param ? s.text : "")).join("/")));
      add(values.size > 1 ? "an id stayed in the path (recorded with several values)" : "an id stayed in the path", call.route, op.ep.id);
      continue;
    }
    // `/files/{fileId}.pdf`: the extension is part of the path, so another one is another method.
    if (word(call.route) && op.ep.tokens.some((t, i) => t.kind === "param" && t.suffix && !call.path[i]!.text.endsWith(t.suffix))) continue;
    res.fresh++;
    planned.push({ call, op, recorded: false });
  }

  // ── Run ──
  const mod = (await import(/* @vite-ignore */ `${pathToFileURL(join(dir, "client.ts")).href}?t=${Date.now()}`)) as Record<string, any>;
  let sent: Sent | undefined;
  let answer: Call["response"] = { status: 200, mime: "" };
  const fakeFetch = async (url: URL, init: RequestInit): Promise<Response> => {
    // `Request` applies fetch's own rules: valid method and header names, the content type of forms, GET without a body.
    const req = new Request(url, init);
    const copy = req.clone();
    const body = new Uint8Array(await req.arrayBuffer());
    const headers = Object.fromEntries(req.headers);
    sent = { method: req.method, url: req.url, headers, body };
    if (headers["content-type"]?.startsWith("multipart/")) {
      const pairs: [string, string][] = [];
      for (const [k, v] of await copy.formData()) pairs.push([k, typeof v === "string" ? v : `${v.name}:${await v.text()}`]);
      sent.form = pairs;
    }
    const payload = answer.bytes ?? answer.text;
    return new Response(payload === undefined || [204, 205, 304].includes(answer.status) ? null : (payload as BodyInit), { status: answer.status, headers: answer.mime ? { "content-type": answer.mime } : {} });
  };
  // One recorded request can't show that a header is constant (compare.ts, 12): the caller passes it then.
  const seen = cap.recorded.filter((x) => x.calls[0]!.primary && !cap.trustedOrigins.includes(x.calls[0]!.origin)).length;
  const userHeaders = seen < 2 ? { ...cap.appHeaders, ...cap.userHeaders } : cap.userHeaders;
  const optionsFor = (authed: boolean): Record<string, unknown> => ({
    ...(authed && cap.auth.token ? { token: cap.auth.token.value } : {}),
    ...(authed && cap.auth.basic ? { basicAuth: cap.auth.basic } : {}),
    ...(authed && cap.auth.apiKey ? { apiKey: cap.auth.apiKey.value } : {}),
    ...(authed && cap.auth.cookie ? { cookie: cap.auth.cookie } : {}),
    ...(Object.keys(userHeaders).length ? { headers: userHeaders } : {}),
    ...(cap.trustedOrigins.some((o) => ops.some((op) => op.ep.origin === o)) && ops.some((o) => o.foreignOrigin) ? { trustedOrigins: cap.trustedOrigins } : {}),
  });
  const clientName = g.plan.clientName;
  const make = (authed: boolean) => new mod[clientName]({ ...optionsFor(authed), fetch: fakeFetch });
  const clients = { yes: make(true), no: make(false) };
  for (const name of Object.keys(userHeaders)) if (!g.files["client.ts"]!.includes(name)) add("a header the app sent isn't mentioned", "-", name);

  const code: string[] = [`import * as sdk from "./client.js";`, `type Client = InstanceType<typeof sdk.${clientName}>;`];
  const line = (text: string, route: string, what: string) => {
    code.push(text);
    res.lines.set(code.length, { route, what });
  };
  for (const authed of [true, false]) if (planned.some((p) => p.call.authed === authed)) line(`const ${authed ? "yes" : "no"} = new sdk.${clientName}(${literal(optionsFor(authed))});`, "-", "client options");

  const returned = new Set<string>();
  for (const { call, op, recorded } of planned) {
    const route = recorded ? call.route : `${call.route} (new values)`;
    const { args, problems } = argumentsFor(op, call, listNames(byOp.get(op)!));
    for (const p of problems) add("arguments", route, p);
    const options = Object.keys(call.callHeaders).length ? { headers: call.callHeaders } : undefined;
    while (!options && args.length && args[args.length - 1] === undefined) args.pop();
    const all = options ? [...args, options] : args;
    const name = op.ep.name;
    if (recorded) line(`void ${call.authed ? "yes" : "no"}.${name}(${all.map((a) => (a instanceof FormData ? "new FormData()" : literal(a))).join(", ")});`, route, "arguments");
    sent = undefined;
    answer = call.response;
    let result: unknown;
    let error: any;
    try {
      result = await clients[call.authed ? "yes" : "no"][name](...all);
    } catch (err) {
      error = err;
    }
    if (!sent) {
      add("the call failed before a request was sent", route, String(error));
      continue;
    }
    for (const d of compareRequest(cap, call, sent)) add(`request ${d.aspect}`, route, `${name} (${op.ep.id}): ${d.detail}`);

    const e = call.expected;
    const got = error ? `threw ${error.name}: ${error.message}` : `returned ${literal(result)?.slice(0, 300)}`;
    if (e.returns === "value") {
      if (error || !isDeepStrictEqual(result, e.value)) add("result", route, `${name}: expected ${literal(e.value).slice(0, 300)}, ${got}`);
      const type = `Awaited<ReturnType<Client[${JSON.stringify(name)}]>>`;
      const check = `void (${literal(e.value)} satisfies ${type});`;
      if (recorded && !returned.has(check)) {
        line(check, route, "result");
        // `unknown` takes every value: an answer that was recorded must have a type that says something.
        if (e.value !== null && e.value !== undefined) line(`void (1 satisfies unknown extends ${type} ? "unknown" : 1);`, route, "result (unknown)");
      }
      returned.add(check);
    } else if (e.returns === "bytes") {
      const same = result instanceof Blob && isDeepStrictEqual(new Uint8Array(await result.arrayBuffer()), e.bytes);
      if (!same) add("result", route, `${name}: expected ${e.bytes.length} bytes, ${got}`);
    } else if (e.returns === "http-error") {
      if (!(error instanceof mod.ApiError) || error.status !== e.status || !isDeepStrictEqual(error.body, e.body)) add("error", route, `${name}: expected HTTP ${e.status} ${literal(e.body)}, ${got} ${literal(error?.body)}`);
      if (recorded && !call.rpc && e.body !== null && typeof e.body === "object") {
        if (op.error) line(`void (${literal(e.body)} satisfies sdk.${op.error.typeName});`, route, "error body");
        else add("an error body without a type", route, name);
      }
    } else {
      const type = e.returns === "graphql-error" ? mod.GraphQLError : mod.RpcError;
      if (!type || !(error instanceof type) || error.message !== e.message || (e.returns === "rpc-error" && error.code !== e.code)) add("error", route, `${name}: expected ${e.returns} "${e.message}", ${got}`);
    }
  }
  writeFileSync(join(dir, "calls.ts"), code.join("\n") + "\n");
  return res;
}
