/**
 * Compare the request a client sent with the request the app sent.
 *
 * Differences that are accepted, and why. Nothing else is: a new entry here needs a reason that holds for every API.
 *
 *  1. Headers the browser sets (`accept`, `user-agent`, `referer`, `sec-*`, `accept-language`): not the app's.
 *  2. Cache-busters (`_=1760000000000`) and a query parameter that repeats the GraphQL operation's name
 *     (`?opname=GetCart`): har2sdk leaves them out on purpose (`IGNORED_QUERY`, `isProtocolQuery` in model.ts).
 *  3. The order of query parameters and form fields with different names. The order of one name's values counts.
 *  4. `%20` or `+` for a space in a query or form: the same value to every form decoder.
 *  5. A JSON body's key order and white space, and the media type's parameters for JSON (`; charset=utf-8`): JSON is
 *     always UTF-8 (RFC 8259 §8.1). A multipart boundary is chosen by the sender.
 *  6. The `id` of a JSON-RPC request: the client numbers its own calls. It must be there.
 *  7. A batch (tRPC, JSON-RPC, GraphQL) is sent as single calls: one method is one procedure. Each one is compared
 *     with the element of the batch.
 *  8. GraphQL: `variables` absent, null or `{}` mean the same (GraphQL over HTTP, "Request Parameters"), and an
 *     absent `operationName` equals the name of a document's only operation. An inline value or a variable's default
 *     may move into the variables (a recorded value must not stay in client.ts, SECURITY.md): the operations
 *     are compared with every value in its place (graphql.ts). A document without inline values must be unchanged.
 *  9. A query parameter whose name has white space in it (`?user name=…`) is left out, with a warning: free text in a
 *     name may be recorded data (SECURITY.md, "query parameters whose names carry data"). run.ts checks the warning.
 *     `user.name` in a record is the same name then, and may become a dictionary key instead of a property.
 * 10. A word in a path (`/items/winter-sale`) that nothing else in the capture marks as an id stays in the path, so
 *     one route can become several methods, or two routes (`/items/winter-sale`, `/items/status`) one. Each still
 *     sends its recorded request. Numbers, uuids and other
 *     id shapes must become parameters (run.ts, `param: "id"`).
 * 11. A GET answered with an HTML page, or without JSON at a path that ends like a static file (`photo.png`), is not
 *     taken for an API call (filter.ts): a login or error page says nothing about the API. run.ts counts these.
 * 12. A header is sent by default only when at least two requests to the API had it with the same value (model.ts,
 *     `detectDefaultHeaders`). From a capture of one request the client names it, and the caller passes it.
 *
 * Not covered: redirects, 304 answers, response bodies the capture doesn't contain, uploads other than FormData, and
 * whether a lifted GraphQL variable's type (`ID` or `Int`) is the schema's: the capture doesn't say.
 */
import { isDeepStrictEqual } from "node:util";
import { envelope, formPairs, pathText, queryPairs, type Auth, type Call, type Capture, authHeaders } from "./api.js";
import { effectiveOperation, hasInlineValues } from "./graphql.js";

export interface Sent {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Uint8Array;
  form?: [string, string][];
}

export interface Difference {
  aspect: string;
  detail: string;
}

const show = (v: unknown): string => {
  const s = typeof v === "string" ? v : (JSON.stringify(v) ?? "undefined");
  return s.length > 300 ? s.slice(0, 300) + "…" : s;
};

function byName(pairs: Iterable<[string, string]>): Record<string, string[]> {
  const out: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
  for (const [k, v] of pairs) (out[k] ??= []).push(v);
  return out;
}

/** Pairs as sorted name → values, so `isDeepStrictEqual` ignores the order of different names only. */
const grouped = (pairs: Iterable<[string, string]>) => Object.entries(byName(pairs)).sort(([a], [b]) => (a < b ? -1 : 1));

const essence = (mime: string) => mime.split(";")[0]!.trim().toLowerCase();

export function compareRequest(cap: Capture, call: Call, sent: Sent): Difference[] {
  const out: Difference[] = [];
  const diff = (aspect: string, expected: unknown, actual: unknown) => out.push({ aspect, detail: `expected ${show(expected)}, sent ${show(actual)}` });
  const url = new URL(sent.url);
  const want = envelope(call);

  if (sent.method !== call.method) diff("method", call.method, sent.method);
  if (url.origin !== call.origin) diff("origin", call.origin, url.origin);
  const path = new URL(call.origin + pathText(call)).pathname;
  if (url.pathname !== path) diff("path", path, url.pathname);

  // ── Query ──
  const auth: Auth = call.authed ? cap.auth : {};
  const expectedQuery = queryPairs({ ...call, query: call.query.filter((q) => !q.volatile && !q.leftOut) });
  if (auth.apiKey?.in === "query") expectedQuery.push([auth.apiKey.name, auth.apiKey.value]);
  let actualQuery = [...url.searchParams] as [string, string][];
  let wantQuery = want.query;
  if (call.graphql?.viaGet) {
    const names = ["query", "operationName", "variables", "extensions"];
    compareGraphql(call, Object.fromEntries(actualQuery.filter(([k]) => names.includes(k)).map(([k, v]) => [k, k === "variables" || k === "extensions" ? parse(v) : v])), diff);
    actualQuery = actualQuery.filter(([k]) => !names.includes(k));
    wantQuery = [];
  } else if (call.rpc?.kind === "trpc" && call.rpc.viaGet) {
    // `input` is JSON: compare the value, not the text.
    const input = actualQuery.filter(([k]) => k === "input").map(([, v]) => parse(v));
    const expected = wantQuery.map(([, v]) => parse(v));
    if (!isDeepStrictEqual(input, expected)) diff("rpc input", expected, input);
    actualQuery = actualQuery.filter(([k]) => k !== "input");
    wantQuery = [];
  }
  const eq = grouped([...expectedQuery, ...wantQuery]);
  const aq = grouped(actualQuery);
  if (!isDeepStrictEqual(eq, aq)) diff("query", eq, aq);

  // ── Headers ──
  const body = call.graphql?.viaGet || (call.rpc?.kind === "trpc" && call.rpc.viaGet) ? undefined : want.body;
  const headers = { ...sent.headers };
  delete headers.accept;
  const type = headers["content-type"];
  delete headers["content-type"];
  const wantHeaders: Record<string, string> = { ...(call.primary ? { ...cap.appHeaders, ...cap.userHeaders } : {}), ...authHeaders(auth), ...call.callHeaders };
  const lower = Object.fromEntries(Object.entries(wantHeaders).map(([k, v]) => [k.toLowerCase(), v]));
  for (const name of new Set([...Object.keys(lower), ...Object.keys(headers)])) {
    if (lower[name] !== headers[name]) diff(`header ${name}`, lower[name] ?? "nothing", headers[name] ?? "nothing");
  }

  // ── Body ──
  const text = Buffer.from(sent.body).toString("utf8");
  if (!body) {
    if (sent.body.length) diff("body", "no body", text);
    if (type !== undefined) diff("content-type", "nothing", type);
    return out;
  }
  if (!sent.body.length && !(body.kind === "text" && body.text === "")) {
    diff("body", body.kind, "no body");
    return out;
  }
  if (body.kind === "json") {
    if (essence(type ?? "") !== essence(body.mime)) diff("content-type", body.mime, type);
    const actual = parse(text);
    if (call.graphql) compareGraphql(call, actual, diff);
    else if (call.rpc?.kind === "jsonrpc") {
      const { id, ...rest } = (actual ?? {}) as Record<string, unknown>;
      const { id: _, ...expected } = body.value as Record<string, unknown>;
      if ((id === undefined || id === null) !== !!call.rpc.notification) diff("rpc id", call.rpc.notification ? "no id (a notification)" : "an id", id);
      if (!isDeepStrictEqual(rest, expected)) diff("body", expected, rest);
    } else if (!isDeepStrictEqual(actual, body.value)) diff("body", body.value, actual);
  } else if (body.kind === "form") {
    if (essence(type ?? "") !== "application/x-www-form-urlencoded") diff("content-type", "application/x-www-form-urlencoded", type);
    const e = grouped(formPairs(body.fields));
    const a = grouped(new URLSearchParams(text));
    if (!isDeepStrictEqual(e, a)) diff("body", e, a);
  } else if (body.kind === "multipart") {
    if (essence(type ?? "") !== "multipart/form-data") diff("content-type", "multipart/form-data", type);
    const e = [...body.fields, ...(body.file ? [[body.file.field, `${body.file.name}:${body.file.text}`] as [string, string]] : [])];
    if (!isDeepStrictEqual(grouped(e), grouped(sent.form ?? []))) diff("body", e, sent.form);
  } else {
    if ((type ?? "").toLowerCase().replace(/\s/g, "") !== body.mime.toLowerCase().replace(/\s/g, "")) {
      // fetch adds the charset it encodes with when the app's code named none.
      if (essence(type ?? "") !== essence(body.mime) || /charset/i.test(body.mime)) diff("content-type", body.mime, type);
    }
    if (text !== body.text) diff("body", body.text, text);
  }
  return out;
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return `not JSON: ${text}`;
  }
}

function compareGraphql(call: Call, actual: unknown, diff: (aspect: string, expected: unknown, actual: unknown) => void): void {
  const g = call.graphql!;
  const sent = (actual ?? {}) as { query?: string; operationName?: string | null; variables?: Record<string, unknown> | null; extensions?: { persistedQuery?: { sha256Hash?: string } } };
  const extra = Object.keys(sent).filter((k) => !["query", "operationName", "variables", "extensions"].includes(k));
  if (extra.length) diff("graphql envelope", [], extra);
  if (sent.extensions?.persistedQuery?.sha256Hash !== g.hash) diff("graphql hash", g.hash, sent.extensions);
  const only = g.document?.match(/(?:^|\n|\s)(?:query|mutation)\s+([A-Za-z_]\w*)/)?.[1];
  if ((sent.operationName ?? only) !== (g.operationName ?? only)) diff("graphql operationName", g.operationName, sent.operationName);
  if (g.document === undefined) {
    if (sent.query !== undefined) diff("graphql document", "no document", sent.query);
    if (!isDeepStrictEqual(sent.variables ?? {}, g.variables ?? {})) diff("graphql variables", g.variables, sent.variables);
    return;
  }
  if (typeof sent.query !== "string") return diff("graphql document", g.document, sent.query);
  if (!hasInlineValues(g.document)) {
    if (sent.query.trim() !== g.document.trim()) diff("graphql document", g.document, sent.query);
    if (!isDeepStrictEqual(sent.variables ?? {}, g.variables ?? {})) diff("graphql variables", g.variables, sent.variables);
    return;
  }
  const e = effectiveOperation(g.document, g.variables ?? {});
  const a = effectiveOperation(sent.query, sent.variables ?? {});
  if (e !== a) diff("graphql operation", e, a);
}
