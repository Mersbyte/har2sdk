/**
 * A random but realistic API and the browser capture of an app using it.
 *
 * This file is the test's only source of truth. It decides what the app sent and what the server answered; the
 * expected request and result of every call come from here, never from har2sdk's model. It must not import from
 * `src/`.
 */
import { rng, type Rng } from "./rng.js";
import { date, datetime, draw, person, record, schema, SPECIAL, styled, uuid, type Field, type Json, type JsonObject, type Kind, type NameStyle, type Note } from "./values.js";

/** A parameter value as the app's code held it, before it became text in a URL or a form. */
export type Native = string | number | boolean;

export interface Seg {
  /** Decoded text. */
  text: string;
  /** Set when the API's route has a parameter here. `plain`: a word nothing in the capture marks as an id. */
  param?: "id" | "plain";
}

export interface QueryPart {
  name: string;
  value: Native | Native[];
  /** A cache-buster or another part har2sdk documents as left out (see "Differences that are accepted", compare.ts). */
  volatile?: boolean;
  /** har2sdk leaves it out with a warning, because its name could be data (compare.ts, 9). */
  leftOut?: boolean;
}

export type CallBody =
  | { kind: "json"; value: Json; mime: string }
  | { kind: "form"; fields: [string, Native | Native[]][] }
  | { kind: "multipart"; fields: [string, string][]; file?: { field: string; name: string; type: string; text: string }; recorded: boolean }
  | { kind: "text"; text: string; mime: string };

export interface GraphqlCall {
  operationName?: string;
  document?: string;
  /** What the app sent; undefined when the request had no `variables`. */
  variables?: JsonObject;
  hash?: string;
  viaGet: boolean;
  /** Values written into the document, in document order. */
  inline: { arg: string; value: Json }[];
  /** Defaults of the document's variable definitions. */
  defaults: JsonObject;
}

export interface RpcCall {
  kind: "jsonrpc" | "trpc";
  version?: "1.0" | "2.0";
  /** JSON-RPC: sent without an `id`, so the server doesn't answer. */
  notification?: boolean;
  procedure: string;
  input?: Json;
  viaGet: boolean;
  superjson: boolean;
  meta?: JsonObject;
}

export type Expected =
  /** The method resolves with this value (undefined for an empty body). */
  | { returns: "value"; value: unknown }
  | { returns: "bytes"; bytes: Uint8Array }
  /** It throws ApiError with this status and body. */
  | { returns: "http-error"; status: number; body: unknown }
  /** It throws GraphQLError / RpcError with this message. */
  | { returns: "graphql-error"; message: string }
  | { returns: "rpc-error"; message: string; code: number };

/** One logical call: what one method call of a correct client sends and returns. */
export interface Call {
  /** The route this call belongs to. Two calls with one key are one method of a correct client. */
  route: string;
  method: string;
  origin: string;
  path: Seg[];
  trailingSlash: boolean;
  query: QueryPart[];
  body?: CallBody;
  graphql?: GraphqlCall;
  rpc?: RpcCall;
  /** Was the user logged in (did the request carry the credentials)? */
  authed: boolean;
  /** Headers the app added to this one request (idempotency keys): the caller passes them in `options.headers`. */
  callHeaders: Record<string, string>;
  /** On the API's own origin, so with its app-wide headers. */
  primary: boolean;
  response: { status: number; mime: string; text?: string; bytes?: Uint8Array };
  expected: Expected;
}

export interface Auth {
  token?: { scheme: string; value: string };
  basic?: { username: string; password: string };
  apiKey?: { in: "header" | "query"; name: string; value: string };
  cookie?: string;
}

export interface Capture {
  seed: number;
  har: string;
  /** `calls[i]` were recorded in the HAR's entry `entry` (several for a batch). */
  recorded: { entry: number; calls: Call[]; batch: boolean }[];
  /** Calls of the same routes with other values, never recorded. */
  fresh: Call[];
  /** Entries that aren't API calls (scripts, images, trackers, preflights, pages). */
  noise: number[];
  auth: Auth;
  /** App-wide headers a client should send by itself (`x-app-version`). */
  appHeaders: Record<string, string>;
  /** App-wide headers a client must name but not contain (`x-tenant-id`): the user passes them in `headers`. */
  userHeaders: Record<string, string>;
  /** Second origins the app also sent its credentials and headers to. */
  trustedOrigins: string[];
  /** The API's own origin: what the client must call by default. */
  host: string;
  /** Values that are data (ids, names, tokens), for judging the leak guard. */
  data: Set<string>;
  /** Names of people and slots that the capture has only in dictionary keys (`okilic#EUW`): no file may contain one. */
  onlyInKeys: Set<string>;
  /** Compound property names of ordinary records (`user.name`, `application/json`): client.ts must declare them. */
  propertyNames: Set<string>;
}

interface Resource {
  many: string;
  one: string;
  style: NameStyle;
  fields: Field[];
  idName: string;
  ids: (string | number)[];
  idKind: "id" | "plain";
}

interface Api {
  r: Rng;
  host: string;
  base: Seg[];
  style: NameStyle;
  slash: boolean;
  note: Note;
  jsonMime: string;
  sendMime: string;
}

type Route = (r: Rng) => Call;

const RESOURCES: [string, string][] = [
  ["orders", "order"],
  ["products", "product"],
  ["invoices", "invoice"],
  ["projects", "project"],
  ["tickets", "ticket"],
  ["comments", "comment"],
  ["articles", "article"],
  ["events", "event"],
  ["payments", "payment"],
  ["customers", "customer"],
  ["messages", "message"],
  ["tasks", "task"],
  ["categories", "category"],
  ["reviews", "review"],
  ["devices", "device"],
  ["subscriptions", "subscription"],
  ["line items", "line item"],
  ["price lists", "price list"],
  ["companies", "company"],
  ["addresses", "address"],
  ["shipments", "shipment"],
  ["bookings", "booking"],
  // Words the generated client or TypeScript already uses.
  ["requests", "request"],
  ["errors", "error"],
  ["maps", "map"],
  ["sets", "set"],
  ["people", "person"],
  ["news", "news item"],
  ["client options", "client option"],
];

const seg = (text: string): Seg => ({ text });
const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);
const json = (v: unknown) => JSON.stringify(v);

/** Ids the way databases hand them out: sequences that start at a round number, uuids, prefixed and opaque ids. */
function idPool(r: Rng, one: string): { ids: (string | number)[]; kind: "id" | "plain" } {
  const n = 8;
  const digits = "0123456789";
  const mixed = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const style = r.pick(["sequence", "sequence", "sequence", "uuid", "prefixed", "opaque", "hex", "number", "snowflake", "ulid", "slug", "file"]);
  const list = (f: (i: number) => string | number) => Array.from({ length: n }, (_, i) => f(i));
  if (style === "sequence") {
    const base = r.pick([1, 100, 200, 500, 1000, 4000, 48000, 100000]) + r.int(0, 3);
    return { ids: list((i) => base + i), kind: "id" };
  }
  if (style === "uuid") return { ids: list(() => uuid(r)), kind: "id" };
  if (style === "prefixed") return { ids: list(() => `${one.slice(0, 3)}_${r.chars(5, mixed)}${r.chars(3, digits)}${r.chars(4, mixed)}`), kind: "id" };
  if (style === "opaque") return { ids: list(() => r.chars(8, mixed) + r.chars(4, digits) + r.chars(8, mixed)), kind: "id" };
  if (style === "hex") return { ids: list(() => r.chars(20, "0123456789abcdef") + r.chars(4, digits)), kind: "id" };
  if (style === "number") return { ids: list((i) => `${one.slice(0, 3).toUpperCase()}-${2024 + (i % 2)}-${String(r.int(1, 99999)).padStart(5, "0")}`), kind: "id" };
  if (style === "slug") return { ids: r.shuffle(["blue-mug", "oak-table", "winter-sale", "desk-lamp", "naïve-café", "c++", "q&a", "gift.card"]), kind: "plain" };
  if (style === "file") return { ids: r.shuffle(["Q3 report.pdf", "ünal çay.txt", "50% off.csv", "a/b.md", "notes (1).txt", "photo#2.png", "data.v2.json", "why?.txt"]), kind: "plain" };
  if (style === "ulid") return { ids: list(() => "01H" + r.chars(23, "0123456789ABCDEFGHJKMNPQRSTVWXYZ")), kind: "id" };
  return { ids: list(() => "1" + r.chars(18, digits)), kind: "id" };
}

function makeResource(api: Api, phrase: [string, string]): Resource {
  const { r } = api;
  const [many, one] = phrase;
  const pathStyle = r.pick<NameStyle>(["kebab", "snake", "camel"]);
  const pool = idPool(r, one.replace(" ", ""));
  for (const id of pool.ids) api.note(String(id));
  return {
    many: styled(many, pathStyle),
    one: styled(one, "camel"),
    style: api.style,
    fields: schema(r, api.style, { odd: true }),
    idName: r.pick(["id", "id", "id", styled(`${one} id`, api.style)]),
    ids: pool.ids,
    idKind: pool.kind,
  };
}

const withId = (r: Rng, api: Api, res: Resource, id: string | number): JsonObject => ({ [res.idName]: id, ...record(r, res.fields, api.note) });

// ── Responses ─────────────────────────────────────────────────────────────────────────────────────────────────

function answerJson(api: Api, r: Rng, value: Json, status = 200, prefix = ""): Pick<Call, "response" | "expected"> {
  return { response: { status, mime: api.jsonMime, text: prefix + json(value) }, expected: { returns: "value", value } };
}

function answerEmpty(status: number): Pick<Call, "response" | "expected"> {
  return { response: { status, mime: "" }, expected: { returns: "value", value: undefined } };
}

function failure(r: Rng, api: Api): Pick<Call, "response" | "expected"> {
  const status = r.pick([400, 401, 403, 404, 409, 422, 429, 500]);
  const kind = r.pick(["json", "json", "json", "problem", "text", "empty", "html"]);
  if (kind === "text") return { response: { status, mime: "text/plain", text: "Something went wrong" }, expected: { returns: "http-error", status, body: "Something went wrong" } };
  if (kind === "empty") return { response: { status, mime: "" }, expected: { returns: "http-error", status, body: undefined } };
  if (kind === "html") return { response: { status, mime: "text/html", text: "<h1>Bad gateway</h1>" }, expected: { returns: "http-error", status, body: "<h1>Bad gateway</h1>" } };
  const body: Json =
    kind === "problem"
      ? { type: "about:blank", title: "Invalid request", status }
      : r.pick<Json>([{ error: "invalid_request" }, { message: "Not allowed", code: status }, { errors: [{ field: "title", message: "is required" }] }]);
  return { response: { status, mime: kind === "problem" ? "application/problem+json" : api.jsonMime, text: json(body) }, expected: { returns: "http-error", status, body } };
}

// ── Parameters ────────────────────────────────────────────────────────────────────────────────────────────────

const QUERY: Record<string, (r: Rng) => Native | Native[]> = {
  page: (r) => r.int(1, 9),
  limit: (r) => r.pick([10, 20, 50]),
  per_page: (r) => r.pick([25, 100]),
  offset: (r) => r.int(0, 5) * 20,
  sort: (r) => r.pick(["-createdAt", "title", "price:desc", "+rank"]),
  order: (r) => r.pick(["asc", "desc"]),
  status: (r) => r.pick(["open", "closed", "pending"]),
  q: (r) => r.pick(SPECIAL),
  search: (r) => r.pick(["", "oak", "blue mug", ...SPECIAL.slice(0, 6)]),
  archived: (r) => r.chance(0.5),
  minPrice: (r) => r.pick([2.5, 10, 0.1, 99.99]),
  amount: (r) => r.pick(["2.50", "10.00", "7.25"]),
  "api-version": (r) => r.pick(["1.0", "2.0"]),
  zip: (r) => r.pick(["01234", "34000", "00501"]),
  ids: (r) => r.pick(["4,8,15", "16", "23,42"]),
  fields: (r) => r.pick(["title,status", "title"]),
  tag: (r) => Array.from({ length: r.int(1, 3) }, () => r.pick(["new", "sale", "a&b"])),
  tags: (r) => r.pick(["new", "sale"]),
  "tags[]": (r) => Array.from({ length: r.int(1, 3) }, () => r.pick(["new", "sale", "50%"])),
  size: (r) => Array.from({ length: r.int(1, 3) }, () => r.int(36, 46)),
  "filter[status]": (r) => r.pick(["open", "closed"]),
  "page[number]": (r) => r.int(1, 9),
  "items[0]": (r) => r.pick(["mug", "lamp"]),
  "items[1]": (r) => r.pick(["mug", "lamp"]),
  "where[price][gte]": (r) => r.int(1, 50),
  from: (r) => date(r),
  since: (r) => datetime(r),
  cursor: (r) => Buffer.from(json({ after: r.int(1000, 9999), dir: "next" })).toString("base64"),
  lat: (r) => r.pick([41.01, 59.91, -8.61]),
  include: (r) => r.pick(["owner", "owner,tags"]),
  $top: (r) => r.int(1, 50),
  "user.lang": (r) => r.pick(["tr", "en"]),
  constructor: (r) => r.pick(["acme", "globex"]),
  class: (r) => r.pick(["economy", "business"]),
  options: (r) => r.pick(["full", "short"]),
  body: (r) => r.pick(["full", "short"]),
  "X-Mode": (r) => r.pick(["a", "b"]),
  "user name": (r) => r.pick(["guest one", "guest two"]),
  flag: () => "",
  bbox: (r) => `${r.int(1, 9)}.5,41.25,${r.int(10, 19)}.5,42`,
  callback_url: (r) => `https://app.example/done?step=${r.int(1, 9)}&ok=1`,
};

/** A route's query parameters: some always sent, some only at times. */
function queryPlan(r: Rng, count: [number, number]): (r: Rng) => QueryPart[] {
  const names = r.shuffle(Object.keys(QUERY)).slice(0, r.int(...count));
  if (names.includes("items[1]") && !names.includes("items[0]")) names.push("items[0]");
  const optional = new Set(r.some(names, 0.4));
  return (r2) => names.filter((n) => !optional.has(n) || r2.chance(0.6)).map((name) => ({ name, value: QUERY[name]!(r2), ...(/\s/.test(name) ? { leftOut: true } : {}) }));
}

const noQuery = (): QueryPart[] => [];

// ── REST ──────────────────────────────────────────────────────────────────────────────────────────────────────

function restRoutes(api: Api, res: Resource): Route[] {
  const { r } = api;
  const root = [...api.base, seg(res.many)];
  const idSeg = (id: string | number): Seg => ({ text: String(id), param: res.idKind });
  const item = (r2: Rng) => r2.pick(res.ids);
  const wrapOne = r.pick<(v: Json) => Json>([(v) => v, (v) => v, (v) => ({ data: v }), (v) => ({ [res.one]: v })]);
  const wrapMany = r.pick<(v: Json[], r2: Rng) => Json>([
    (v) => v,
    (v, r2) => ({ data: v, meta: { page: r2.int(1, 9), total: r2.int(0, 400) } }),
    (v, r2) => ({ items: v, total: r2.int(0, 400), next: r2.chance(0.3) ? null : "eyJhIjoxfQ==" }),
    (v) => ({ [res.many]: v }),
  ]);
  const base = (name: string, method: string, path: Seg[], rest: Partial<Call> & Pick<Call, "response" | "expected">): Call => ({
    route: `${method} ${res.many} ${name}`,
    method,
    origin: api.host,
    path,
    trailingSlash: api.slash,
    query: [],
    authed: true,
    callHeaders: {},
    primary: true,
    ...rest,
  });
  const input = res.fields.filter((f) => f.kind.k !== "null");
  const jsonBody = (value: Json, mime = api.sendMime): CallBody => ({ kind: "json", value, mime });
  const xssi = r.chance(0.08) ? r.pick([")]}'\n", "for (;;);", "\uFEFF"]) : "";
  const listQuery = queryPlan(r, [0, 6]);
  const itemQuery = r.chance(0.3) ? queryPlan(r, [1, 2]) : noQuery;
  const child = r.pick(RESOURCES.filter(([m]) => styled(m, "camel") !== res.many));
  const childRes = makeResource(api, child);
  const childName = childRes.many === res.many ? "notes" : childRes.many;
  const verb = r.pick(["cancel", "archive", "publish", "approve", "retry"]);
  const mutationQuery = r.chance(0.2) ? queryPlan(r, [1, 2]) : noQuery;
  const patchMime = r.pick([api.sendMime, api.sendMime, "application/merge-patch+json"]);
  const updateMethod = r.pick(["PUT", "PATCH"]);
  const createMode = r.pick(["created", "created", "empty", "id"]);
  const deleteMode = r.pick(["204", "204", "200-empty", "ok"]);
  const idempotent = r.chance(0.15);

  const routes: Record<string, Route> = {
    list: (r2) => base("list", "GET", root, { query: listQuery(r2), ...answerJson(api, r2, wrapMany(Array.from({ length: r2.pick([0, 1, 2, 3, 5]) }, () => withId(r2, api, res, item(r2))), r2), 200, xssi) }),
    get: (r2) => {
      const id = item(r2);
      if (r2.chance(0.12)) return base("get", "GET", [...root, idSeg(id)], { query: itemQuery(r2), ...failure(r2, api) });
      return base("get", "GET", [...root, idSeg(id)], { query: itemQuery(r2), ...answerJson(api, r2, wrapOne(withId(r2, api, res, id)), 200, xssi) });
    },
    create: (r2) => {
      const value = record(r2, input, api.note);
      const id = item(r2);
      return base("create", "POST", root, {
        query: mutationQuery(r2),
        body: jsonBody(value),
        callHeaders: idempotent ? { "idempotency-key": uuid(r2) } : {},
        ...(r2.chance(0.1) ? failure(r2, api) : createMode === "empty" ? answerEmpty(201) : answerJson(api, r2, createMode === "id" ? { [res.idName]: id } : wrapOne({ [res.idName]: id, ...value }), 201)),
      });
    },
    update: (r2) => {
      const id = item(r2);
      const value = record(r2, input.map((f) => ({ ...f, optional: true })), api.note);
      return base("update", updateMethod, [...root, idSeg(id)], { query: mutationQuery(r2), body: jsonBody(value, patchMime), ...answerJson(api, r2, wrapOne(withId(r2, api, res, id))) });
    },
    delete: (r2) => base("delete", "DELETE", [...root, idSeg(item(r2))], deleteMode === "204" ? answerEmpty(204) : deleteMode === "200-empty" ? answerEmpty(200) : answerJson(api, r2, { ok: true })),
    action: (r2) => {
      const id = item(r2);
      const withBody = r2.chance(0.5);
      return base(verb, "POST", [...root, idSeg(id), seg(verb)], { ...(withBody ? { body: jsonBody({ reason: r2.pick(SPECIAL) }) } : {}), ...answerJson(api, r2, { status: r2.pick(["queued", "done"]) }, r2.pick([200, 200, 202])) });
    },
    children: (r2) => base("children", "GET", [...root, idSeg(item(r2)), seg(childName)], { query: itemQuery(r2), ...answerJson(api, r2, Array.from({ length: r2.int(0, 3) }, () => withId(r2, api, childRes, r2.pick(childRes.ids)))) }),
    child: (r2) => {
      const id = r2.pick(childRes.ids);
      return base("child", "GET", [...root, idSeg(item(r2)), seg(childName), { text: String(id), param: childRes.idKind }], answerJson(api, r2, withId(r2, api, childRes, id)));
    },
    count: (r2) => base("count", "GET", [...root, seg("count")], answerJson(api, r2, r2.pick<Json>([r2.int(0, 500), { count: r2.int(0, 90) }]))),
    exists: (r2) => base("exists", "GET", [...root, idSeg(item(r2)), seg("exists")], answerJson(api, r2, r2.chance(0.5))),
    batch: (r2) => base("batch", "POST", [...root, seg("batch")], { body: jsonBody(Array.from({ length: r2.int(1, 3) }, () => record(r2, input, api.note))), ...answerJson(api, r2, { created: r2.int(1, 3) }, 201) }),
    bulkDelete: (r2) => base("bulkDelete", "DELETE", root, { body: jsonBody({ ids: r2.some(res.ids, 0.4) }), ...answerEmpty(204) }),
    byDate: (r2) => base("byDate", "GET", [...root, seg("daily"), { text: date(r2), param: "id" }], answerJson(api, r2, { total: r2.int(0, 90) })),
    custom: (r2) => base("custom", "POST", [...root, { text: `${item(r2)}:${verb}`, param: res.idKind }], answerJson(api, r2, { done: r2.chance(0.5) })),
    search: (r2) => base("search", "GET", [...root, seg("search")], { query: [{ name: "q", value: r2.pick(SPECIAL) }], ...answerJson(api, r2, { hits: Array.from({ length: r2.int(0, 2) }, () => withId(r2, api, res, item(r2))), took: r2.int(1, 90) }) }),
    csv: (r2) => {
      const text = `title;total\n${r2.pick(["Blue Mug", "Oak table"])};${r2.int(1, 99)}\n`;
      return base("csv", "GET", [...root, seg("export")], { query: [{ name: "format", value: "csv" }], response: { status: 200, mime: "text/csv; charset=utf-8", text }, expected: { returns: "value", value: text } });
    },
    download: (r2) => {
      const bytes = Uint8Array.from({ length: r2.int(4, 60) }, () => r2.int(0, 255));
      return base("download", "GET", [...root, idSeg(item(r2)), seg("download")], { response: { status: 200, mime: r2.pick(["application/pdf", "application/octet-stream"]), bytes }, expected: { returns: "bytes", bytes } });
    },
    upload: (r2) => {
      const recorded = r2.chance(0.6);
      return base("upload", "POST", [...root, idSeg(item(r2)), seg("attachments")], {
        body: { kind: "multipart", fields: [["caption", r2.pick(SPECIAL).replace(/\n/g, "\r\n")], ["tag", "new"], ["tag", "sale"]], file: { field: "file", name: "photo.png", type: "image/png", text: "PNG" }, recorded },
        ...answerJson(api, r2, { url: `https://cdn.example/files/${r2.chars(8, "abcdefghjkmnpqrstuvwxyz23456789")}.png` }, 201),
      });
    },
    form: (r2) => {
      const tags = Array.from({ length: r2.int(1, 3) }, () => r2.pick(["new", "sale", "a&b=c"]));
      const fields: [string, Native | Native[]][] = [
        ["subject", r2.pick(SPECIAL)],
        ["count", r2.int(1, 9)],
        ["amount", r2.pick(["2.50", "10.00"])],
        ["urgent", r2.chance(0.5)],
        ["tags[]", tags],
        ["address[city]", r2.pick(["Oslo", "Porto"])],
        ["items[0][qty]", r2.int(1, 9)],
      ];
      if (r.chance(0.2)) fields.push(["Full name", person(r2).full]);
      if (r2.chance(0.5)) fields.push(["note", r2.pick(["", "call first", "ünal"])]);
      return base("form", "POST", [...root, seg("request")], { body: { kind: "form", fields }, ...answerJson(api, r2, { accepted: true }) });
    },
    text: (r2) => {
      const [mime, text] = r2.pick([["application/xml", `<note><body>${r2.pick(["hi", "later"])}</body></note>`]] as const);
      return base("text", "PUT", [...root, idSeg(item(r2)), seg("content")], { body: { kind: "text", text, mime }, ...answerEmpty(204) });
    },
    // A plain-text answer that looks like another type, or JSON labelled as text.
    status: (r2) => {
      const text = r2.pick(["pong", "123", "true", "null", "2.50"]);
      return base("status", "GET", [...root, seg("status")], { response: { status: 200, mime: "text/plain", text }, expected: { returns: "value", value: text } });
    },
    legacy: (r2) => {
      const value = { ready: r2.chance(0.5), queue: r2.int(0, 9) };
      return base("legacy", "GET", [...root, seg("legacy")], { response: { status: 200, mime: "text/plain", text: json(value) }, expected: { returns: "value", value } });
    },
    // Sometimes nothing to say: null, an empty body, or a record.
    current: (r2) => base("current", "GET", [...root, seg("current")], r2.pick([() => answerJson(api, r2, null), () => answerEmpty(204), () => answerJson(api, r2, withId(r2, api, res, item(r2)))])()),
    byKey: (r2) => base("byKey", "GET", [...root, seg("by-id")], answerJson(api, r2, Object.fromEntries(r2.some(res.ids, 0.4).map((id) => [String(id), record(r2, res.fields, api.note)])))),
    head: (r2) => base("head", "HEAD", [...root, idSeg(item(r2))], { ...answerEmpty(200), response: { status: 200, mime: api.jsonMime } }),
    format: (r2) => {
      const id = item(r2);
      return base("format", "GET", [...root, { text: `${id}.json`, param: res.idKind }], answerJson(api, r2, withId(r2, api, res, id)));
    },
    batchGet: (r2) => base("batchGet", "POST", [...api.base, seg(`${res.many}:batchGet`)], { body: jsonBody({ ids: r2.some(res.ids, 0.4) }), ...answerJson(api, r2, { found: r2.int(0, 9) }) }),
    // The same route takes JSON from one screen and a form from another; the body is one plain word or a number.
    setValue: (r2) => base("setValue", "PUT", [...root, idSeg(item(r2)), seg("value")], { body: jsonBody(r2.pick<Json>(["dark", 5, true, ["a", "b"], null])), ...answerEmpty(204) }),
    shared: (r2) => base("shared", "GET", [...api.base, seg("shared"), seg(res.many), { text: uuid(r2), param: "id" }], { query: [{ name: "id", value: r2.int(1, 9) }, { name: `${res.one}Id`, value: r2.int(1, 9) }], ...answerJson(api, r2, { ok: true }) }),
    plain: (r2) => base("plain", "PUT", [...root, idSeg(item(r2)), seg("notes")], { body: { kind: "text", text: r2.pick(["remember the milk", "çay\nkahve", "- one\n- two"]), mime: "text/plain;charset=UTF-8" }, ...answerJson(api, r2, { saved: true }) }),
  };
  // `c++.json` or `photo.png.json`: whether the extension belongs to the id can't be told.
  if (res.idKind === "plain") delete routes.format;
  const names = Object.keys(routes);
  const wanted = new Set(["list", "get", ...r.shuffle(names).slice(0, r.int(2, 7))]);
  return names.filter((n) => wanted.has(n)).map((n) => routes[n]!);
}

/** A made-up handle: letters only, and no word of any API ("zokavi"). */
const handle = (r: Rng): string => Array.from({ length: r.int(3, 4) }, () => r.chars(1, "bdghjkmnpvyz") + r.chars(1, "aeiou")).join("");

/** How apps join a person or a slot with something else into one dictionary key. `hide` marks the part that is data. */
const KEY_STYLES: ((r: Rng, sep: string) => (hide: (v: string) => string) => string)[] = [
  (r, sep) => (hide) => `${hide(handle(r))}${sep}${r.pick(["EUW", "TR", "NA", "KR"])}`,
  (r, sep) => (hide) => `${hide(handle(r))}${sep}${r.pick(["work", "home", "mobile"])}`,
  (r, sep) => (hide) => `${r.pick(["work", "home", "team"])}${sep}${hide(handle(r))}`,
  (r, sep) => (hide) => `${r.chars(1, "abcdefgh")}${sep}${hide(handle(r))}`,
  (r, sep) => (hide) => `${hide(handle(r))}${sep}${hide(handle(r))}`,
  (r) => (hide) => `${hide(handle(r))}[${r.int(0, 30)}]`,
  (r) => (hide) => `items[${r.int(0, 30)}][${hide(handle(r))}]`,
  (r) => (hide) => hide(`${r.chars(2, "0123456789")}|${r.chars(2, "0123456789")}`),
];

/** Records whose property names have a dot, a slash or a bracket in them, as real APIs write them. */
const COMPOUND_NAMES = [
  ["user.name", "user.email", "user.role"],
  ["user.name", "order.status", "order.note"],
  ["address.city", "address.country"],
  ["page.size", "page.number", "page.total"],
  ["service.name", "service.version", "host.name"],
  ["app.theme", "app.language", "editor.theme"],
  ["application/json", "text/plain"],
  ["application/json", "application/xml", "image/svg+xml"],
  ["items[0]", "items[1]"],
  ["filter[status]", "filter[type]"],
];

/**
 * Dictionaries keyed by a person or a slot joined with something else, where nothing else in the capture names them,
 * and ordinary records with compound property names. Both hold values of one shape, so only the keys differ.
 */
function keyRoutes(api: Api, r: Rng, onlyInKeys: Set<string>, propertyNames: Set<string>): Route[] {
  const base = (name: string, body: Json, r2: Rng): Call => ({ route: `GET keys ${name}`, method: "GET", origin: api.host, path: [...api.base, seg("overview"), seg(name)], trailingSlash: api.slash, query: [], authed: true, callHeaders: {}, primary: true, ...answerJson(api, r2, body) });
  const valueOf = (): ((r2: Rng) => Json) => r.pick<(r2: Rng) => Json>([(r2) => ({ wins: r2.int(1, 90) }), (r2) => ({ wins: r2.int(1, 90), rank: r2.pick(["gold", "silver"]) }), (r2) => r2.int(1, 90), (r2) => r2.pick(["gold", "silver"]), (r2) => [r2.int(1, 9)], (r2) => r2.chance(0.5)]);
  const routes: Route[] = [];
  if (r.chance(0.7)) {
    const style = r.pick(KEY_STYLES);
    const sep = r.pick(["#", "/", "|", ".", ":", "@", "~", "+", "=", ",", ";", "!", "&", "*", "$", "%", "^"]);
    const value = valueOf();
    routes.push((r2) => base("standings", Object.fromEntries(Array.from({ length: r2.int(2, 5) }, () => [style(r2, sep)((v) => (onlyInKeys.add(v), v)), value(r2)])), r2));
  }
  if (r.chance(0.5)) {
    const names = r.pick(COMPOUND_NAMES);
    const value = valueOf();
    names.forEach((n) => propertyNames.add(n));
    routes.push((r2) => base("details", Object.fromEntries(names.map((n) => [n, value(r2)])), r2));
  }
  return routes;
}

/** People behind a sigil, a namespace or a prefix that property names use too. */
const PREFIXED_STYLES: ((name: string) => string)[] = [
  (n) => `$${n}`,
  (n) => `xs:${n}`,
  (n) => `@${n}`,
  (n) => `image/${n}`,
  (n) => `user.${n}`,
  (n) => `feature.${n}`,
  (n) => `spring.${n}.url`,
];

/** A made-up property word ("felosi"): no consonant of a handle, so that neither is ever found in the other. */
const madeUpWord = (r: Rng): string => Array.from({ length: 3 }, () => r.chars(1, "flrstw") + r.chars(1, "aeiou")).join("");

/** Names that a specification defines. */
const STANDARD = [
  ["$ref", "$id"],
  ["$schema", "$defs", "$comment"],
  ["xs:string", "xs:int", "xs:dateTime"],
  ["xsd:element", "xsd:complexType"],
  ["@context", "@vocab"],
  ["video/mp4", "font/woff2", "application/x-amz-json-1.1"],
];

/**
 * The hard cases of keyRoutes: people that share a prefix, names a specification defines, and names made of made-up
 * words, which are known only because another record of the API has them as plain property names.
 */
function namespaceRoutes(api: Api, r: Rng, onlyInKeys: Set<string>, propertyNames: Set<string>): Route[] {
  const base = (name: string, body: Json, r2: Rng): Call => ({ route: `GET names ${name}`, method: "GET", origin: api.host, path: [...api.base, seg("names"), seg(name)], trailingSlash: api.slash, query: [], authed: true, callHeaders: {}, primary: true, ...answerJson(api, r2, body) });
  const values: ((r2: Rng) => Json)[] = [(r2) => ({ wins: r2.int(1, 90) }), (r2) => r2.int(1, 90), (r2) => r2.pick(["gold", "silver"]), (r2) => r2.chance(0.5)];
  const routes: Route[] = [];
  const record = (path: string, names: string[]) => {
    const value = r.pick(values);
    for (const n of names) propertyNames.add(n);
    routes.push((r2) => base(path, Object.fromEntries(names.map((n) => [n, value(r2)])), r2));
  };
  if (r.chance(0.5)) {
    const style = r.pick(PREFIXED_STYLES);
    const value = r.pick(values);
    routes.push((r2) => {
      const people = Array.from({ length: r2.int(2, 4) }, () => handle(r2));
      for (const p of people) onlyInKeys.add(p);
      return base("players", Object.fromEntries(people.map((p) => [style(p), value(r2)])), r2);
    });
  }
  if (r.chance(0.3)) record("standard", r.pick(STANDARD));
  if (r.chance(0.3)) {
    const [space, part] = [madeUpWord(r), madeUpWord(r)];
    routes.push((r2) => base("about", { [space]: "x", [part]: r2.int(1, 9), ready: true }, r2));
    record("spaces", r.pick([[`${space}.weight`, `${space}.height`], [`${space}.${part}`, `${space}.size`], [`page.${part}`, "page.size"]]));
  }
  return routes;
}

function sessionRoutes(api: Api): Route[] {
  const { r } = api;
  const user = person(r);
  const id = r.pick([r.int(1, 9999), uuid(r)]);
  for (const v of [user.full, user.username, user.email, String(id)]) api.note(v);
  const me: JsonObject = { id, username: user.username, name: user.full, email: user.email };
  const common = { origin: api.host, trailingSlash: api.slash, query: [], callHeaders: {}, primary: true };
  const loginForm = r.chance(0.5);
  const credentials = { username: user.username, password: `${r.chars(10, "abcdefghijkmnpqrstuvwxyz")}!${r.int(10, 99)}` };
  return [
    (r2) => ({ ...common, route: "me", method: "GET", path: [...api.base, seg("me")], authed: true, ...answerJson(api, r2, me) }),
    (r2) => ({
      ...common,
      route: "login",
      method: "POST",
      path: [...api.base, seg("auth"), seg("login")],
      authed: false,
      body: loginForm ? { kind: "form", fields: [...Object.entries(credentials), ["remember", true]] } : { kind: "json", value: { ...credentials, remember: true }, mime: api.sendMime },
      ...answerJson(api, r2, { ok: true, user: me }),
    }),
    (r2) => ({ ...common, route: "logout", method: "POST", path: [...api.base, seg("auth"), seg("logout")], authed: true, ...answerEmpty(r2.pick([204])) }),
  ];
}

/** Members of an organisation found by name: `/orgs/{org}/members/{username}`. */
function peopleRoutes(api: Api): Route[] {
  const { r } = api;
  const people = Array.from({ length: 5 }, () => person(r));
  for (const p of people) for (const v of [p.full, p.username, p.email]) api.note(v);
  const card = (p: (typeof people)[number]): JsonObject => ({ username: p.username, name: p.full, email: p.email });
  const common = { origin: api.host, trailingSlash: api.slash, query: [], callHeaders: {}, primary: true, authed: true };
  return [
    (r2) => ({ ...common, route: "users list", method: "GET", path: [...api.base, seg("users")], ...answerJson(api, r2, people.map(card)) }),
    (r2) => {
      const p = r2.pick(people);
      return { ...common, route: "users get", method: "GET", path: [...api.base, seg("users"), { text: p.username, param: "id" as const }], ...answerJson(api, r2, card(p)) };
    },
    (r2) => {
      const p = r2.pick(people);
      return { ...common, route: "users activity", method: "GET", path: [...api.base, seg("users"), { text: p.username, param: "id" as const }, seg("activity")], ...answerJson(api, r2, [{ kind: r2.pick(["login", "edit"]), at: datetime(r2) }]) };
    },
  ];
}

// ── GraphQL ───────────────────────────────────────────────────────────────────────────────────────────────────

const GQL_FIELDS: [string, Kind][] = [
  ["title", { k: "label" }],
  ["status", { k: "vocab", words: ["OPEN", "CLOSED", "DRAFT"] }],
  ["createdAt", { k: "datetime" }],
  ["total", { k: "float" }],
  ["quantity", { k: "int", lo: 0, hi: 9 }],
  ["note", { k: "special" }],
  ["isActive", { k: "bool" }],
];

function graphqlRoutes(api: Api): Route[] {
  const { r } = api;
  const endpoint: Seg[] = r.pick([[seg("graphql")], [...api.base, seg("graphql")], [...api.base, seg("shops"), { text: String(r.int(40000, 49999)), param: "id" }, seg("graphql")]]);
  for (const s of endpoint) if (s.param) api.note(s.text);
  const viaGet = r.chance(0.2);
  const persisted = r.chance(0.12);
  const sendsName = persisted || r.chance(0.75);
  const pretty = r.chance(0.6);
  const extra: ((name: string | undefined) => QueryPart[]) | undefined = r.pick([undefined, undefined, () => [{ name: "workspace", value: r.pick(["main", "ops"]) }], (name) => (name ? [{ name: "opname", value: name, volatile: true }] : []), () => [{ name: "locale", value: "tr-TR" }, { name: "preview", value: true }]]);
  const [many, one] = r.pick(RESOURCES.filter(([m, o]) => !m.includes(" ") && !o.includes(" ")));
  const ids = idPool(r, one).ids;
  ids.forEach((id) => api.note(String(id)));
  const fields = r.shuffle(GQL_FIELDS).slice(0, r.int(1, 5));
  const schemaFields: Field[] = fields.map(([name, kind]) => ({ name, kind, nullable: r.chance(0.2) }));
  const node = (r2: Rng, id: string | number): JsonObject => ({ id, ...record(r2, schemaFields, api.note) });
  const nl = pretty ? "\n  " : " ";
  const sel = `{${nl}  id${fields.map(([n]) => nl + "  " + n).join("")}${nl}}`;
  const T = cap(one.replace(/ (.)/g, (_, c: string) => c.toUpperCase()));
  // Operation names that are also members of the generated client, or of every object.
  const viewer = r.pick(["Viewer", "Viewer", "Options", "BaseUrl", "Request", "Graphql", "Then", "constructor"]);

  type Shape = { name?: string; doc: (r2: Rng) => { doc: string; variables?: JsonObject; inline?: GraphqlCall["inline"]; defaults?: JsonObject }; data: (r2: Rng, vars: JsonObject) => JsonObject };
  const nodes = (r2: Rng) => Array.from({ length: r2.int(0, 3) }, () => node(r2, r2.pick(ids)));
  const quoted = (v: string) => json(v);
  const shapes: Shape[] = [
    { name: `Get${T}`, doc: (r2) => ({ doc: `query Get${T}($id: ID!) {${nl}${one}(id: $id) ${sel}${pretty ? "\n" : " "}}`, variables: { id: r2.pick(ids) } }), data: (r2, v) => ({ [one]: r2.chance(0.1) ? null : node(r2, v.id as string) }) },
    {
      name: `List${cap(many)}`,
      doc: (r2) => ({
        doc: `query List${cap(many)}($first: Int!, $after: String, $filter: ${T}Filter) {${nl}${many}(first: $first, after: $after, filter: $filter) ${sel}${nl}total\n}`,
        variables: { first: r2.pick([10, 20]), ...(r2.chance(0.5) ? { after: r2.chance(0.3) ? null : "Y3Vyc29yOjEw" } : {}), ...(r2.chance(0.5) ? { filter: { status: r2.pick(["OPEN", "CLOSED"]), titleLike: r2.pick(SPECIAL) } } : {}) },
      }),
      data: (r2) => ({ [many]: nodes(r2), total: r2.int(0, 90) }),
    },
    { name: `Create${T}`, doc: (r2) => ({ doc: `mutation Create${T}($input: Create${T}Input!) {${nl}create${T}(input: $input) ${sel}\n}`, variables: { input: record(r2, schemaFields, api.note) } }), data: (r2) => ({ [`create${T}`]: node(r2, r2.pick(ids)) }) },
    { name: viewer, doc: () => ({ doc: `query ${viewer} {${nl}viewer { locale plan }\n}` }), data: (r2) => ({ viewer: { locale: "tr", plan: r2.pick(["FREE", "PRO"]) } }) },
    { doc: () => ({ doc: `{ settings { theme pageSize } }` }), data: (r2) => ({ settings: { theme: r2.pick(["dark", "light"]), pageSize: 20 } }) },
    {
      name: `Search${cap(many)}`,
      doc: (r2) => {
        const term = r2.pick(SPECIAL);
        return { doc: `query Search${cap(many)} {${nl}search(term: ${quoted(term)}, first: 5, sort: RELEVANCE) ${sel}\n}`, inline: [{ arg: "term", value: term }] };
      },
      data: (r2) => ({ search: nodes(r2) }),
    },
    {
      name: `Inline${T}`,
      doc: (r2) => {
        const id = r2.pick(ids);
        return { doc: `query Inline${T} { ${one}(id: ${json(id)}) ${sel} }`, inline: [{ arg: "id", value: id }] };
      },
      data: (r2) => ({ [one]: node(r2, r2.pick(ids)) }),
    },
    {
      name: `Filtered${cap(many)}`,
      doc: (r2) => {
        const like = r2.pick(["oak", "blue mug", 'the "best"']);
        const list = [r2.pick(ids), r2.pick(ids)].map(String);
        return {
          doc: `query Filtered${cap(many)}($first: Int = 20) { ${many}(first: $first, filter: {status: OPEN, title: ${quoted(like)}, ids: [${list.map(quoted).join(", ")}]}, reverse: true) ${sel} }`,
          inline: [{ arg: "title", value: like }, { arg: "ids", value: list }],
          defaults: { first: 20 },
          ...(r2.chance(0.5) ? { variables: { first: r2.pick([5, 10]) } } : {}),
        };
      },
      data: (r2) => ({ [many]: nodes(r2) }),
    },
    {
      name: "Nearby",
      doc: (r2) => {
        const [lat, lng, min] = [r2.pick([41.0123, 59.9139]), r2.pick([28.97951, -10.7522]), r2.pick([1500000, 2750000])];
        return { doc: `query Nearby {\n  # shops around the user\n  nearby(lat: ${lat}, lng: ${lng}, minRevenue: ${min}, first: 3, note: """two\nlines""") ${sel}\n}`, inline: [{ arg: "lat", value: lat }, { arg: "lng", value: lng }, { arg: "minRevenue", value: min }, { arg: "note", value: "two\nlines" }] };
      },
      data: (r2) => ({ nearby: nodes(r2) }),
    },
    {
      name: `${T}Card`,
      doc: (r2) => ({ doc: `fragment ${T}Parts on ${T} ${sel}\nquery ${T}Card($id: ID!, $full: Boolean! = false) {\n  card: ${one}(id: $id) { ...${T}Parts }\n  extra @include(if: $full)\n}`, variables: { id: r2.pick(ids), ...(r2.chance(0.4) ? { full: false } : {}) }, defaults: {} }),
      data: (r2, v) => ({ card: node(r2, v.id as string) }),
    },
  ];
  // Without a sent operationName a persisted query can't be told apart, and an anonymous one has no name to send.
  const usable = shapes.filter((s) => !persisted || (s.name && !/^(Search|Inline|Filtered|Nearby)/.test(s.name)));
  const emptyVariables = r.pick<JsonObject | undefined>([undefined, {}]);
  return r
    .shuffle(usable)
    .slice(0, r.int(2, 5))
    .map((s) => (r2: Rng): Call => {
      const d = s.doc(r2);
      const variables = d.variables ?? emptyVariables;
      const failed = r2.chance(0.08);
      const partial = !failed && r2.chance(0.05);
      const data = s.data(r2, d.variables ?? {});
      const message = "Not authorised";
      const body: Json = failed ? { errors: [{ message }], data: null } : { data, ...(partial ? { errors: [{ message }] } : {}) };
      return {
        route: `graphql ${s.name ?? "settings"}`,
        method: viaGet && !s.name?.startsWith("Create") ? "GET" : "POST",
        origin: api.host,
        path: endpoint,
        trailingSlash: false,
        query: extra?.(s.name) ?? [],
        authed: true,
        callHeaders: {},
        primary: true,
        graphql: {
          ...(sendsName && s.name ? { operationName: s.name } : {}),
          ...(persisted ? { hash: hashOf(d.doc) } : { document: d.doc }),
          ...(variables !== undefined ? { variables } : {}),
          viaGet: viaGet && !s.name?.startsWith("Create"),
          inline: d.inline ?? [],
          defaults: d.defaults ?? {},
        },
        response: { status: 200, mime: r2.pick(["application/json", "application/graphql-response+json"]), text: json(body) },
        expected: failed ? { returns: "graphql-error", message } : { returns: "value", value: data },
      };
    });
}

/** 64 hex digits that stand for a document, as a persisted query's sha256 does. */
function hashOf(doc: string): string {
  let h = 7;
  for (const c of doc) h = (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0;
  return rng(h).chars(64, "0123456789abcdef");
}

// ── JSON-RPC and tRPC ─────────────────────────────────────────────────────────────────────────────────────────

function rpcRoutes(api: Api, kind: "jsonrpc" | "trpc"): Route[] {
  const { r } = api;
  const path = kind === "trpc" ? [...api.base, seg("trpc")] : [...api.base, seg(r.pick(["rpc", "jsonrpc"]))];
  const version = r.chance(0.2) ? ("1.0" as const) : ("2.0" as const);
  const superjson = kind === "trpc" && r.chance(0.35);
  const extra: QueryPart[] = r.pick([[], [], [{ name: "workspace", value: "main" }], [{ name: "session", value: 4 }, { name: "debug", value: false }]]);
  const [many, one] = r.pick(RESOURCES.filter(([m, o]) => !m.includes(" ") && !o.includes(" ")));
  const ids = idPool(r, one).ids;
  ids.forEach((id) => api.note(String(id)));
  const fields = schema(r, "camel", { odd: false });
  const sep = kind === "trpc" ? "." : r.pick([".", "_", "/"]);
  const item = (r2: Rng, id: string | number): JsonObject => ({ id, ...record(r2, fields, api.note) });
  type Proc = { name: string; get: boolean; notification?: boolean; input: (r2: Rng) => { input?: Json; meta?: JsonObject }; output: (r2: Rng) => Json };
  const procs: Proc[] = [
    { name: `${one}${sep}get`, get: true, input: (r2) => ({ input: { id: r2.pick(ids) } }), output: (r2) => item(r2, r2.pick(ids)) },
    { name: `${one}${sep}list`, get: true, input: (r2) => ({ input: { limit: r2.pick([10, 20]), ...(r2.chance(0.5) ? { search: r2.pick(SPECIAL) } : {}) } }), output: (r2) => Array.from({ length: r2.int(0, 3) }, () => item(r2, r2.pick(ids))) },
    { name: `${one}${sep}create`, get: false, input: (r2) => ({ input: record(r2, fields, api.note) }), output: (r2) => ({ id: r2.pick(ids) }) },
    { name: r.pick([`system${sep}ping`, "request", "options", "rpcId", "toString", "delete"]), get: true, input: () => ({}), output: () => "pong" },
    { name: `${one}${sep}remove`, get: false, input: (r2) => ({ input: { id: r2.pick(ids), hard: r2.chance(0.5) } }), output: () => null },
    ...(kind === "jsonrpc" ? [{ name: `${one}${sep}range`, get: false, input: (r2: Rng) => ({ input: [r2.int(1, 9), r2.pick(["latest", "earliest"]), r2.chance(0.5)] as Json }), output: (r2: Rng) => r2.int(0, 9) }] : []),
    ...(kind === "jsonrpc" && version === "2.0" ? [{ name: `notifications${sep}seen`, get: false, notification: true, input: (r2: Rng) => ({ input: { upTo: r2.int(1, 90) } }), output: () => null }] : []),
    ...(superjson ? [{ name: `${many}${sep}since`, get: true, input: (r2: Rng) => ({ input: { since: "2026-01-05T10:00:00.000Z", ...(r2.chance(0.5) ? { limit: 5 } : {}) }, meta: { since: ["Date"] } }), output: (r2: Rng) => ({ total: r2.int(0, 9) }) }] : []),
  ];
  return r
    .shuffle(procs)
    .slice(0, r.int(2, 5))
    .map((p) => (r2: Rng): Call => {
      const { input, meta } = p.input(r2);
      const failed = r2.chance(0.08);
      const output = p.output(r2);
      const message = "Not found";
      const viaGet = kind === "trpc" && p.get;
      const v1Error = version === "1.0" ? { error: null } : {};
      const params = kind === "jsonrpc" && version === "1.0" ? (input ?? []) : input;
      const payload: Json = failed
        ? kind === "trpc"
          ? { error: superjson ? { json: { message, code: -32004, data: { httpStatus: 404 } } } : { message, code: -32004, data: { httpStatus: 404 } } }
          : { ...(version === "1.0" ? { result: null } : { jsonrpc: "2.0" }), id: 1, error: { code: -32004, message } }
        : kind === "trpc"
          ? { result: { data: superjson ? { json: output } : output } }
          : { ...(version === "1.0" ? {} : { jsonrpc: "2.0" }), id: 1, result: output, ...v1Error };
      const status = failed && kind === "trpc" ? 404 : 200;
      if (p.notification)
        return { route: `${kind} ${p.name}`, method: "POST", origin: api.host, path, trailingSlash: false, query: extra, authed: true, callHeaders: {}, primary: true, rpc: { kind, version, notification: true, procedure: p.name, viaGet: false, superjson: false, input: input! }, ...answerEmpty(r2.pick([202, 204])) };
      return {
        route: `${kind} ${p.name}`,
        method: viaGet ? "GET" : "POST",
        origin: api.host,
        path,
        trailingSlash: false,
        query: extra,
        authed: true,
        callHeaders: {},
        primary: true,
        rpc: { kind, procedure: p.name, viaGet, superjson, ...(kind === "jsonrpc" ? { version } : {}), ...(params !== undefined ? { input: params } : {}), ...(meta ? { meta: meta } : {}) },
        response: { status, mime: "application/json", text: json(payload) },
        expected: failed ? (kind === "trpc" ? { returns: "http-error", status, body: payload } : { returns: "rpc-error", message, code: -32004 }) : { returns: "value", value: output },
      };
    });
}

// ── The capture ───────────────────────────────────────────────────────────────────────────────────────────────

/** The query string as an app writes it: `URLSearchParams`, with one part per item of a list. */
export function queryPairs(call: Call): [string, string][] {
  return call.query.flatMap((q): [string, string][] => (Array.isArray(q.value) ? q.value.map((v): [string, string] => [q.name, String(v)]) : [[q.name, String(q.value)]]));
}

export function pathText(call: Call): string {
  const segs = call.path.map((s) => (s.param ? encodeURIComponent(s.text).replace(/%3A/g, ":") : encodeURI(s.text)));
  if (call.rpc?.kind === "trpc") segs.push(call.rpc.procedure);
  return "/" + segs.join("/") + (call.trailingSlash ? "/" : "");
}

const superWrap = (rpc: RpcCall): Json | undefined => (rpc.input === undefined || !rpc.superjson ? rpc.input : { json: rpc.input, ...(rpc.meta ? { meta: { values: rpc.meta } } : {}) });

/** The query and body of a call that only its protocol envelope determines. */
export function envelope(call: Call): { query: [string, string][]; body?: CallBody } {
  const { graphql: g, rpc } = call;
  if (g) {
    const ext = g.hash ? { persistedQuery: { version: 1, sha256Hash: g.hash } } : undefined;
    if (g.viaGet) {
      const parts: [string, string | undefined][] = [["query", g.document], ["operationName", g.operationName], ["variables", g.variables && json(g.variables)], ["extensions", ext && json(ext)]];
      return { query: parts.filter((p): p is [string, string] => p[1] !== undefined) };
    }
    const value = { ...(g.operationName ? { operationName: g.operationName } : {}), ...(g.document ? { query: g.document } : {}), ...(g.variables !== undefined ? { variables: g.variables } : {}), ...(ext ? { extensions: ext } : {}) } as JsonObject;
    return { query: [], body: { kind: "json", value, mime: "application/json" } };
  }
  if (rpc?.kind === "jsonrpc") {
    const value = { ...(rpc.version === "2.0" ? { jsonrpc: "2.0" } : {}), ...(rpc.notification ? {} : { id: 1 }), method: rpc.procedure, ...(rpc.input !== undefined ? { params: rpc.input } : {}) } as JsonObject;
    return { query: [], body: { kind: "json", value, mime: "application/json" } };
  }
  if (rpc) {
    const payload = superWrap(rpc);
    if (rpc.viaGet) return { query: payload === undefined ? [] : [["input", json(payload)]] };
    return payload === undefined ? { query: [] } : { query: [], body: { kind: "json", value: payload, mime: "application/json" } };
  }
  return { query: [], ...(call.body ? { body: call.body } : {}) };
}

const BOUNDARY = "----WebKitFormBoundary7MA4YWxkTrZu0gW";

function postData(body: CallBody): { mimeType: string; text?: string; params?: { name: string; value: string }[] } | undefined {
  if (body.kind === "json") return { mimeType: body.mime, text: json(body.value) };
  if (body.kind === "text") return { mimeType: body.mime, text: body.text };
  if (body.kind === "form") {
    const p = new URLSearchParams(formPairs(body.fields));
    return { mimeType: "application/x-www-form-urlencoded", text: p.toString(), params: [...p].map(([name, value]) => ({ name, value })) };
  }
  if (!body.recorded) return undefined;
  const parts = body.fields.map(([n, v]) => `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${n}"\r\n\r\n${v}\r\n`);
  if (body.file) parts.push(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${body.file.field}"; filename="${body.file.name}"\r\nContent-Type: ${body.file.type}\r\n\r\n${body.file.text}\r\n`);
  return { mimeType: `multipart/form-data; boundary=${BOUNDARY}`, text: parts.join("") + `--${BOUNDARY}--\r\n` };
}

export function formPairs(fields: [string, Native | Native[]][]): [string, string][] {
  return fields.flatMap(([k, v]): [string, string][] => (Array.isArray(v) ? v.map((x): [string, string] => [k, String(x)]) : [[k, String(v)]]));
}

export function authHeaders(auth: Auth): Record<string, string> {
  return {
    ...(auth.token ? { authorization: (auth.token.scheme ? auth.token.scheme + " " : "") + auth.token.value } : {}),
    ...(auth.basic ? { authorization: "Basic " + Buffer.from(`${auth.basic.username}:${auth.basic.password}`).toString("base64") } : {}),
    ...(auth.apiKey?.in === "header" ? { [auth.apiKey.name]: auth.apiKey.value } : {}),
    ...(auth.cookie ? { cookie: auth.cookie } : {}),
  };
}

function makeAuth(r: Rng, note: Note): Auth {
  const alnum = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const opaque = () => r.chars(32, alnum) + r.chars(4, "23456789");
  const jwt = () => `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(json({ sub: r.chars(8, "23456789"), iat: 1_760_000_000 })).toString("base64url")}.${r.chars(43, alnum)}`;
  const secret = <T extends string>(v: T): T => (note(v), v);
  const out: Auth = {};
  const kind = r.pick(["none", "bearer", "bearer", "jwt", "scheme", "raw", "basic", "key-header", "key-query", "cookie", "cookie", "key+bearer"]);
  if (kind === "bearer" || kind === "key+bearer") out.token = { scheme: "Bearer", value: secret(opaque()) };
  if (kind === "jwt") out.token = { scheme: "Bearer", value: secret(jwt()) };
  if (kind === "scheme") out.token = { scheme: r.pick(["Token", "JWT"]), value: secret(opaque()) };
  if (kind === "raw") out.token = { scheme: "", value: secret(opaque()) };
  // Browsers send Basic credentials as UTF-8 (RFC 7617, charset="UTF-8").
  if (kind === "basic") out.basic = { username: person(r).username, password: secret(opaque()) + r.pick(["", "", "ş€ß"]) };
  if (kind === "key-header" || kind === "key+bearer") out.apiKey = { in: "header", name: r.pick(["x-api-key", "apikey", "api-key", "x-app-key"]), value: secret(opaque()) };
  if (kind === "key-query") out.apiKey = { in: "query", name: r.pick(["api_key", "apikey", "access_token"]), value: secret(opaque()) };
  if (kind === "cookie") out.cookie = `${r.pick(["sessionid", "connect.sid", "app_session"])}=${secret(opaque())}${r.chance(0.5) ? "; theme=dark" : ""}`;
  return out;
}

const BROWSER_HEADERS = (host: string): Record<string, string> => ({
  accept: "application/json, text/plain, */*",
  "accept-language": "en-US,en;q=0.9",
  "user-agent": "Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0.0.0",
  referer: host.replace("api.", "app.") + "/",
  "sec-fetch-mode": "cors",
  "sec-fetch-dest": "empty",
});

const list = (h: Record<string, string>) => Object.entries(h).map(([name, value]) => ({ name, value }));

export function buildCapture(seed: number): Capture {
  const r = rng(seed);
  const data = new Set<string>();
  const note: Note = (v) => void data.add(v);
  const auth = makeAuth(r, note);
  const brand = r.pick(["acme", "globex", "initech"]);
  const host = r.pick([`https://api.${brand}.test`, `https://${brand}.test`, `http://localhost:${r.int(3000, 3999)}`]);
  const api: Api = {
    r,
    host,
    base: r.pick([["api"], ["api", "v1"], ["v2"], ["rest", "api", "2"], [], ["api", "2024-01"]]).map(seg),
    style: r.pick<NameStyle>(["camel", "camel", "snake", "pascal", "kebab"]),
    slash: r.chance(0.12),
    note,
    jsonMime: r.pick(["application/json", "application/json; charset=utf-8", "application/vnd.api+json"]),
    sendMime: r.pick(["application/json", "application/json", "application/json;charset=UTF-8", "application/vnd.api+json", "text/plain;charset=UTF-8"]),
  };

  const appHeaders: Record<string, string> = {};
  const userHeaders: Record<string, string> = {};
  if (r.chance(0.4)) appHeaders["x-app-version"] = r.pick(["2.14.0", "3.1"]);
  if (r.chance(0.2)) appHeaders["x-requested-with"] = "XMLHttpRequest";
  if (r.chance(0.2)) appHeaders["x-client-name"] = "web";
  if (r.chance(0.25)) userHeaders["x-tenant-id"] = String(r.int(100, 9999));
  if (r.chance(0.15)) userHeaders["x-workspace"] = r.pick(["main", "ops"]);
  if (auth.cookie && r.chance(0.5)) userHeaders["x-csrf-token"] = r.chars(24, "abcdefghjkmnpqrstuvwxyz23456789");
  for (const v of Object.values(userHeaders)) note(v);

  const routes: Route[] = [];
  if (r.chance(0.7)) for (const p of r.shuffle(RESOURCES).slice(0, r.int(1, 3))) routes.push(...restRoutes(api, makeResource(api, p)));
  if (r.chance(0.35)) routes.push(...graphqlRoutes(api));
  if (r.chance(0.2)) routes.push(...rpcRoutes(api, "jsonrpc"));
  if (r.chance(0.2)) routes.push(...rpcRoutes(api, "trpc"));
  const session = r.chance(0.5) || !routes.length;
  if (session) routes.push(...sessionRoutes(api));
  if (r.chance(0.25)) routes.push(...peopleRoutes(api));
  // A second origin: another service of the same app (gets the credentials), or a third party (never does).
  const trustedOrigins: string[] = [];
  // The API itself has clearly more routes (a GraphQL or RPC operation is one): which of two origins that both got the
  // credentials is the main one is otherwise a guess.
  if (r.chance(0.25)) {
    if (!session && routes.length < 6) routes.push(...sessionRoutes(api));
    const own = r.chance(0.5) && Object.keys(auth).length > 0;
    const other: Api = { ...api, host: own ? `https://files.${brand}.test` : "https://rates.vendor.example", base: [seg("v1")], slash: false };
    // A vendor's own key: the caller passes it with each call, since the client's credentials go to the API only.
    const vendorKey = !own && r.chance(0.3) ? r.chars(24, "abcdefghjkmnpqrstuvwxyz23456789") : undefined;
    if (own) trustedOrigins.push(other.host);
    const all = restRoutes(other, makeResource(other, r.pick(RESOURCES)));
    const main = routes.length;
    for (const route of all.slice(0, Math.min(r.int(1, 4), Math.floor(main / 2)))) routes.push((r2) => ({ ...route(r2), primary: own, authed: own, callHeaders: { ...route(rng(1)).callHeaders, ...(vendorKey ? { "x-vendor-key": vendorKey } : {}) }, route: `other ${route(rng(1)).route}` }));
  }

  const entries: { json: object; calls: Call[]; batch: boolean }[] = [];
  const quirks = { resourceType: r.chance(0.85), contentLength: r.chance(0.5), base64: r.chance(0.1), http2: r.chance(0.5), cacheBuster: r.chance(0.1) };
  const headersOf = (c: Call, body: CallBody | undefined): Record<string, string> => ({
    ...(quirks.http2 ? { ":authority": new URL(c.origin).host, ":path": pathText(c) } : {}),
    ...BROWSER_HEADERS(c.origin),
    ...(c.primary ? { ...appHeaders, ...userHeaders } : {}),
    ...(c.authed ? authHeaders(auth) : {}),
    ...c.callHeaders,
    ...(body ? { "content-type": body.kind === "json" || body.kind === "text" ? body.mime : body.kind === "form" ? "application/x-www-form-urlencoded;charset=UTF-8" : `multipart/form-data; boundary=${BOUNDARY}`, ...(quirks.contentLength ? { "content-length": "120" } : {}) } : {}),
  });
  const harEntry = (c: Call, url: string, body: CallBody | undefined, response: Call["response"]): object => {
    const post = body && postData(body);
    const mimeHeader = response.mime ? [{ name: "Content-Type", value: response.mime }] : [];
    const text = response.bytes ? Buffer.from(response.bytes).toString("base64") : response.text;
    const b64 = !!response.bytes || (quirks.base64 && text !== undefined);
    return {
      startedDateTime: "2026-10-17T10:00:00.000Z",
      request: { method: c.method, url, httpVersion: "HTTP/1.1", headers: list(headersOf(c, body)), queryString: [...new URL(url).searchParams].map(([name, value]) => ({ name, value })), ...(post ? { postData: post } : {}) },
      response: {
        status: response.status,
        headers: mimeHeader,
        content: { mimeType: response.mime, size: text?.length ?? 0, ...(text !== undefined ? { text: b64 && !response.bytes ? Buffer.from(text).toString("base64") : text } : {}), ...(b64 ? { encoding: "base64" } : {}) },
      },
      ...(quirks.resourceType ? { _resourceType: r.pick(["xhr", "fetch"]) } : {}),
    };
  };
  const urlOf = (c: Call): string => {
    const q = new URLSearchParams([...queryPairs(c), ...envelope(c).query]);
    if (c.authed && auth.apiKey?.in === "query") q.append(auth.apiKey.name, auth.apiKey.value);
    if (quirks.cacheBuster) q.append("_", String(1_760_000_000_000 + r.int(0, 9_999_999)));
    const s = q.toString();
    return c.origin + pathText(c) + (s ? "?" + s : "");
  };
  const single = (c: Call): void => void entries.push({ json: harEntry(c, urlOf(c), envelope(c).body, c.response), calls: [c], batch: false });

  const calls: Call[] = [];
  for (const route of routes) for (let n = r.pick([1, 1, 2, 3, 3, 4, 7]); n > 0; n--) calls.push(route(r));

  // Some RPC and GraphQL clients put several calls in one request.
  const batchable = (c: Call) => (c.rpc && c.response.status === 200 && (c.rpc.kind === "trpc" ? c.rpc.viaGet : c.rpc.version === "2.0" && !c.rpc.notification)) || (c.graphql && !c.graphql.viaGet);
  const batches = r.chance(0.35);
  const queue = r.shuffle(calls);
  while (queue.length) {
    const c = queue.shift()!;
    const mates = batches && batchable(c) ? queue.filter((o) => batchable(o) && !!o.rpc === !!c.rpc && o.rpc?.kind === c.rpc?.kind && o.route !== c.route).filter((o, i, xs) => xs.findIndex((x) => x.route === o.route) === i).slice(0, 2) : [];
    // tRPC's batch link marks every request as a batch, also a single call.
    if (!mates.length && !(batches && c.rpc?.kind === "trpc" && c.response.status === 200)) {
      single(c);
      continue;
    }
    for (const m of mates) queue.splice(queue.indexOf(m), 1);
    const group = [c, ...mates];
    const bodies = group.map((g) => JSON.parse(g.response.text!) as Json);
    if (c.rpc?.kind === "trpc") {
      const input: JsonObject = {};
      group.forEach((g, i) => {
        const p = superWrap(g.rpc!);
        if (p !== undefined) input[String(i)] = p;
      });
      const viaGet = c.rpc.viaGet;
      const body: CallBody | undefined = viaGet || !Object.keys(input).length ? undefined : { kind: "json", value: input, mime: "application/json" };
      const q = new URLSearchParams([...queryPairs(c), ["batch", "1"], ...(viaGet ? [["input", json(input)] as [string, string]] : [])]);
      if (auth.apiKey?.in === "query") q.append(auth.apiKey.name, auth.apiKey.value);
      const url = `${c.origin}${pathText(c).replace(/[^/]+$/, group.map((g) => g.rpc!.procedure).join(","))}?${q}`;
      entries.push({ json: harEntry(c, url, body, { status: 200, mime: "application/json", text: json(bodies) }), calls: group, batch: true });
    } else {
      const value = group.map((g, i) => ({ ...((envelope(g).body as { value: JsonObject }).value), ...(g.rpc ? { id: i + 1 } : {}) })) as Json;
      const answers = group[0]!.rpc ? r.shuffle(bodies.map((b, i) => ({ ...(b as JsonObject), id: i + 1 }))) : bodies;
      const named = { ...c, query: c.query.filter((q) => !q.volatile) };
      entries.push({ json: harEntry(c, urlOf({ ...named, ...(c.graphql ? { graphql: c.graphql } : {}) }), { kind: "json", value, mime: "application/json" }, { status: 200, mime: "application/json", text: json(answers) }), calls: group, batch: true });
    }
  }

  // Page noise between the calls.
  const noiseJson = (url: string, init: { method?: string; type: string; mime: string; text?: string; status?: number }): object => ({
    startedDateTime: "2026-10-17T10:00:00.000Z",
    request: { method: init.method ?? "GET", url, headers: list({ ...BROWSER_HEADERS(host), "sec-fetch-mode": init.type === "document" ? "navigate" : "no-cors", "sec-fetch-dest": init.type === "ping" ? "empty" : init.type }), queryString: [] },
    response: { status: init.status ?? 200, headers: [{ name: "Content-Type", value: init.mime }], content: { mimeType: init.mime, size: 1, ...(init.text !== undefined ? { text: init.text } : {}) } },
    _resourceType: init.type,
  });
  const noise = [
    noiseJson(`${host}/`, { type: "document", mime: "text/html", text: "<!doctype html><title>App</title>" }),
    noiseJson(`${host}/static/app.3f2a.js`, { type: "script", mime: "application/javascript", text: "void 0" }),
    noiseJson(`${host}/logo.svg`, { type: "image", mime: "image/svg+xml" }),
    noiseJson(`${host}/api/v1/anything`, { method: "OPTIONS", type: "preflight", mime: "", status: 204 }),
    noiseJson("https://www.google-analytics.com/g/collect?v=2&tid=G-1", { type: "ping", mime: "text/plain", text: "" }),
  ];
  const all = r.shuffle([...entries, ...r.some(noise, 0.5).map((n) => ({ json: n, calls: [] as Call[], batch: false }))]);
  const recorded: Capture["recorded"] = [];
  const noiseAt: number[] = [];
  all.forEach((e, entry) => (e.calls.length ? recorded.push({ entry, calls: e.calls, batch: e.batch }) : noiseAt.push(entry)));

  const fresh: Call[] = [];
  for (const route of routes) {
    const c = route(r);
    if (c.expected.returns === "value") fresh.push(c);
  }
  // Drawn from a generator of their own and recorded last, so that a seed's other calls don't depend on them.
  const onlyInKeys = new Set<string>();
  const propertyNames = new Set<string>();
  const rk = rng(seed + 1_000_000_007);
  const rn = rng(seed + 2_000_000_011);
  for (const [r3, extra] of [[rk, keyRoutes(api, rk, onlyInKeys, propertyNames)], [rn, namespaceRoutes(api, rn, onlyInKeys, propertyNames)]] as const) {
    for (const route of extra) {
      for (let n = r3.pick([1, 1, 2, 3]); n > 0; n--) {
        const c = route(r3);
        recorded.push({ entry: all.length, calls: [c], batch: false });
        all.push({ json: harEntry(c, urlOf(c), undefined, c.response), calls: [c], batch: false });
      }
      fresh.push(route(r3));
    }
  }
  const har = JSON.stringify({ log: { version: "1.2", creator: { name: "WebInspector", version: "537.36" }, entries: all.map((e) => e.json) } });
  return { seed, har, recorded, fresh, noise: noiseAt, auth, appHeaders, userHeaders, trustedOrigins, host, data, onlyInKeys, propertyNames };
}
