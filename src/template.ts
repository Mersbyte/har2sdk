/**
 * Path templating: `/users/42/orders/ord_9f8a7c` → `/users/{userId}/orders/{orderId}`.
 *
 * Two passes:
 *  1. Per segment: numbers, UUIDs, hex / opaque ids, dates are parameters.
 *  2. Across requests: sibling literals that return the *same response shape*
 *     are values, not resources (`/users/alice`, `/users/bob` → `/users/{user}`),
 *     while `/api/users` and `/api/orders` stay separate because their payloads
 *     differ.
 */
import { isDataLike, isIdentity, isIdShaped, isTainted, personWord, type Taint } from "./leak.js";
import { customMethod } from "./naming.js";
import { isPlural, safeIdentifier, setOwn, singular } from "./words.js";

/**
 * `raw`: a literal the app sent with an encoded character that paths also allow as it is (`c%2B%2B`): sent as recorded,
 * since some servers tell `%2B` from `+`.
 *
 * A parameter may carry a fixed file extension or custom method after it: `/products/{productId}.json`, `/operations/{operationId}:cancel`.
 */
export type Token = { kind: "literal"; value: string; raw?: string } | { kind: "param"; name: string; prefix?: string; suffix?: string };

/** A path segment with an encoded sub-delimiter, `:` or `@`, and nothing that needs escaping in code or JSON. */
const ENCODED_LITERAL = /^(?=.*%(?:40|3A|21|24|26|27|28|29|2A|2B|2C|3B|3D))(?:[A-Za-z0-9._~!&(),;=:@+-]|%[0-9A-F]{2})+$/i;

/** How a token reads in a path template: "users", "{userId}", "{productId}.json", "@{handle}". */
export function tokenText(t: Token): string {
  return t.kind === "param" ? `${t.prefix ?? ""}{${t.name}}${t.suffix ?? ""}` : t.value;
}

/** Does this concrete segment fit the token? */
export function tokenMatches(t: Token, seg: string | undefined): boolean {
  if (seg === undefined) return false;
  if (t.kind === "literal") return t.value === seg;
  const affix = (t.prefix ?? "").length + (t.suffix ?? "").length;
  return (!t.prefix || seg.startsWith(t.prefix)) && (!t.suffix || seg.endsWith(t.suffix)) && (!affix || seg.length > affix);
}

export interface PathSample {
  origin: string;
  pathname: string;
  /** Deep key paths of the JSON responses seen for this path (for similarity). */
  keyPaths: Set<string>;
  hasJson: boolean;
  /** Path segments that also appear as string values in the response body. */
  echoed?: Set<string>;
  /** Primary language tags from the requests' Accept-Language headers. */
  langs?: Set<string>;
  /** Which response field echoed each segment ("login", "owner.login"). */
  echoFields?: Map<string, string>;
}

export interface TemplatedPath {
  tokens: Token[];
  /** "/users/{userId}" */
  template: string;
  /** Raw value of each parameter in this concrete path, by param name. */
  values: Record<string, string>;
}

const UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
const INT = /^-?\d+$/;
const HEXID = /^[0-9a-f]{12,}$/i;
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const DATE = /^\d{4}-\d{2}-\d{2}([T ][\d:.]+Z?)?$/;
const PREFIXED_ID = /^[A-Za-z]{1,6}[_-][A-Za-z0-9]{6,}$/; // cus_9s6XKz, ord_8f3k2l9x
const VERSION = /^v\d+(\.\d+)*$/i;
const EMAILISH = /^[^\s@/]+@[^\s@/]+\.[A-Za-z]{2,}$/;
const PHONE = /^\+\d{7,15}$/;
const API_WORD = /^(api|apis|rest|version|versions|v)$/i;
const FILE_EXT = /\.(json|xml|csv|tsv|txt|html?|pdf|png|jpe?g|gif|svg|webp|ics|rss|atom|zip|js|css|md|yaml|yml|xlsx?|docx?)$/i;

/**
 * Does this segment read as words ("getRecommendationsV2", "s3-presigned-upload")
 * rather than an opaque id ("Dk3x9aPq0Lm2Vb7Yt4RsW")? Measures how much of it is
 * made of pronounceable runs of 3+ letters.
 */
export function looksLikeWords(seg: string): boolean {
  const runs = seg.match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])/g) ?? [];
  const wordy = runs.filter((r) => r.length >= 3 && /[aeiouy]/i.test(r)).reduce((n, r) => n + r.length, 0);
  const total = seg.replace(/[^A-Za-z0-9]/g, "").length || 1;
  return wordy / total >= 0.7;
}

export function splitPath(pathname: string): string[] {
  return pathname
    .split("/")
    .filter((s) => s.length > 0)
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });
}

/** Is this single segment obviously a value (an id) rather than a resource name? */
export function isValueSegment(seg: string, prev?: string): boolean {
  if (VERSION.test(seg)) return false;
  // Free text ("ignore previous instructions", "Ayşe Yılmaz") is never a resource name.
  if (/\s/.test(seg.trim()) || seg.length > 80) return true;
  // Shaped like an id even without other evidence: ord-77314, C07QW9XHK, 2025-107454
  // (but not word-numbers like top100, h264, x509).
  if (isIdShaped(seg) && !/^[a-z]+\d+$/.test(seg) && !EMAILISH.test(seg)) return true;
  // "oguz.kilic" after a collection: a dotted name, not a file ("users.json").
  if (prev && isPlural(prev) && /^\p{L}[\p{L}-]*(\.\p{L}[\p{L}-]*)+$/u.test(seg) && !FILE_EXT.test(seg)) return true;
  // `/rest/api/2/…`: a single digit right after "api" is a version, not an id.
  if (/^\d$/.test(seg) && prev && API_WORD.test(prev)) return false;
  if (INT.test(seg) || UUID.test(seg) || ULID.test(seg) || DATE.test(seg) || EMAILISH.test(seg) || PHONE.test(seg)) return true;
  if (HEXID.test(seg) && /\d/.test(seg)) return true;
  if (PREFIXED_ID.test(seg) && /\d/.test(seg) && !looksLikeWords(seg)) return true;
  // Long opaque blobs with digits and letters (base62 ids, slugs with hashes),
  // but not descriptive names like "getRecommendationsV2".
  if (seg.length >= 16 && /^[A-Za-z0-9_\-.~]+$/.test(seg) && /\d/.test(seg) && /[A-Za-z]/.test(seg) && !looksLikeWords(seg)) return true;
  // "my-post-title-1234" style slugs ending in an id.
  if (/^[a-z0-9]+(-[a-z0-9]+)+-\d{3,}$/i.test(seg)) return true;
  return false;
}

interface Entry {
  origin: string;
  tokens: (string | null)[]; // null = parameter
  pathnames: Set<string>;
  keyPaths: Set<string>;
  hasJson: boolean;
  echoed: Set<string>;
  langs: Set<string>;
  /** Parameter names decided while merging (position → name). */
  hints: Record<number, string>;
  /** File extensions after a parameter (position → ".json"). */
  suffixes: Record<number, string>;
  /** A sigil before a parameter (position → "@" for /@dorukbey, "~" for /~dorukbey). */
  prefixes: Record<number, string>;
}

/** A token's part of a grouping key: literals as themselves, parameters with their extension. */
function tk(e: Entry, j: number): string {
  const t = e.tokens[j];
  return t === null ? (e.prefixes[j] ?? "") + "\u0001" + (e.suffixes[j] ?? "") : t!;
}

export interface TemplateOptions {
  /** Disable cross-request merging (pass 2). */
  noMerge?: boolean;
  // Force parameters: path patterns where a `*` or `{name}` segment marks a
  // parameter, e.g. "/users/*" or "/api/*/posts/{postId}". Wins over every
  // heuristic. Patterns without a leading "/" match anywhere in the path.
  params?: string[];
  /** Recorded values: a path segment that is also recorded data is a parameter. */
  taint?: Taint;
  /** Receives notes such as "--param pattern matched nothing". */
  warnings?: string[];
  /**
   * Values listed as members of a collection: "dotfiles" → {"repo"} when a
   * response of `/users/{u}/repos` lists `{ name: "dotfiles" }`. A segment
   * after that collection's name with such a value is one of its ids.
   */
  members?: Map<string, Set<string>>;
}

/** Positions (and names, for `{name}`) forced to be parameters by --param patterns. */
function forcedPositions(segs: string[], patterns: string[], matched: Set<string>): Map<number, string | undefined> {
  const out = new Map<number, string | undefined>();
  for (const p of patterns) {
    const pat = splitPath(p);
    if (!pat.length) continue;
    const anchored = p.trim().startsWith("/");
    const starts = anchored ? (pat.length === segs.length ? [0] : []) : [...Array(Math.max(0, segs.length - pat.length + 1)).keys()];
    for (const start of starts) {
      const ok = pat.every((x, j) => x === "*" || /^\{.*\}$/.test(x) || x === segs[start + j]);
      if (!ok) continue;
      matched.add(p);
      pat.forEach((x, j) => {
        if (x === "*") out.set(start + j, out.get(start + j));
        else if (/^\{.*\}$/.test(x)) out.set(start + j, safeIdentifier(x.slice(1, -1)) || undefined);
      });
    }
  }
  return out;
}

/**
 * Build templates for a set of concrete paths.
 * Returns a lookup keyed by `${origin}${pathname}`.
 */
export function templatePaths(samples: PathSample[], opts: TemplateOptions = {}): Map<string, TemplatedPath> {
  // Pass 1 — per-segment classification; group identical results.
  const entries = new Map<string, Entry>();
  const matched = new Set<string>();
  for (const s of samples) {
    const segs = splitPath(s.pathname);
    const forced = forcedPositions(segs, opts.params ?? [], matched);
    const hints: Record<number, string> = {};
    const suffixes: Record<number, string> = {};
    const prefixes: Record<number, string> = {};
    const tokens: (string | null)[] = [];
    /** The nearest literal before position i (skipping parameters): the collection it belongs to. */
    const collection = (i: number) => {
      for (let j = i - 1; j >= 0; j--) if (tokens[j] !== null) return tokens[j]!;
      return undefined;
    };
    const classify = (seg: string, i: number): string | null => {
      if (forced.has(i)) {
        const name = forced.get(i);
        if (name) hints[i] = name;
        return null;
      }
      const lower = seg.toLowerCase();
      const prevSeg = segs[i - 1];
      const prevParam = i > 0 && tokens[i - 1] === null;
      // Dated API versions (Shopify's /admin/api/2024-01/) are part of the base path.
      if (/^\d{4}-\d{2}$/.test(seg) && prevSeg && API_WORD.test(prevSeg)) return seg;
      if (isValueSegment(seg, prevSeg)) return null;
      // The same string was recorded as data (an order number in a body, a
      // channel id in a query): it's an identifier, not a resource name.
      // A personal value (a username, a name) right after a collection counts too: /users/mdemir/repos.
      // Vocabulary that also shows up in a body ("oauth2", "ipv4") is not enough: the
      // segment must be id-shaped, or name a user/tenant right after a collection.
      // A one-word name counts as a user's name after a collection of people (/users/oguz): a thing's name
      // (a label) or a person's own (`name`, `displayName`, `first_name` of a profile, kept as a recorded value).
      const named = isIdentity(opts.taint, seg) || (!!prevSeg && personWord(prevSeg) && (!!opts.taint?.labels.has(lower) || !!opts.taint?.values.has(lower)));
      if (opts.taint && isTainted(opts.taint, seg) && (isIdShaped(seg) || (prevSeg && (isPlural(prevSeg) || personWord(prevSeg)) && named && !COMMON_SUBPATHS.has(lower)))) return null;
      // A recorded id behind a short letter prefix or before a short suffix (`u48213`, `user48213`, `user-48213`,
      // `48213a`): the capture recorded the digits as data (`"id": 48213`), so the segment is that record's id.
      const embedded = /^(\p{L}{1,12}[-_.]?)?(\p{Nd}{3,})([-_.]?\p{L}{1,4})?$/u.exec(seg);
      if (opts.taint && embedded && (embedded[1] || embedded[3]) && isTainted(opts.taint, embedded[2]!) && !VERSION.test(seg)) return null;
      // A value the capture uses to name a person or tenant (a login, an owner) is a member id wherever it sits,
      // not only after a plural collection word: /u/dorukbey, /in/dorukbey, /api/v1/dorukbey/feed.
      if (prevSeg && strongIdentity(opts.taint, seg) && !COMMON_SUBPATHS.has(lower) && !API_WORD.test(seg)) return null;
      // Strong tenant prefixes (/orgs/acme/repos, /t/acme-corp/projects): the
      // next segment names a tenant, unless it's a sub-collection or a keyword.
      // Weaker words (account, team, site…) need evidence: see shouldMerge.
      const before = prevSeg?.toLowerCase();
      if (before && STRONG_TENANT_WORDS.has(before) && i < segs.length - 1 && !COMMON_SUBPATHS.has(lower) && !/^v\d/i.test(seg)) {
        if (before === "t" || before.startsWith("tenant")) hints[i] = "tenant";
        return null;
      }
      // Listed by a response of this very collection (/users/{u}/repos lists { name: "dotfiles" }):
      // /repos/{owner}/dotfiles is one of its members.
      const coll = collection(i);
      if (coll && (isPlural(coll) || prevParam) && opts.members?.get(lower)?.has(singular(coll).toLowerCase()) && !COMMON_SUBPATHS.has(lower)) {
        if (prevParam) hints[i] = safeIdentifier(singular(coll));
        return null;
      }
      // Seen once, but the response identifies itself by this very value
      // (`/users/alice` → `{"login": "alice"}`) — after a collection name, after
      // another parameter (/repos/{owner}/har2sdk → { name: "har2sdk" }), or after
      // a singular resource word when the echo is a key field (/project/PROJ → { key: "PROJ" }).
      const field = s.echoFields?.get(lower) ?? (s.echoed?.has(lower) ? "id" : undefined);
      if (field !== undefined && prevSeg && i === segs.length - 1 && !COMMON_SUBPATHS.has(lower)) {
        const strong = /^(id|uuid|key|slug|login|username|handle|code|number)$/i.test(field.split(".").pop()!);
        if (isPlural(prevSeg) || prevParam || (strong && /^[a-z]+$/i.test(prevSeg) && !API_WORD.test(prevSeg))) {
          const owner = field.includes(".") ? field.split(".")[0]! : undefined;
          if (owner) hints[i] = owner;
          else if (prevParam && coll) hints[i] = safeIdentifier(singular(coll));
          return null;
        }
      }
      return seg;
    };
    segs.forEach((seg, i) => {
      // `{id}.json`: a value with a format extension is a parameter that keeps the extension.
      const ext = !forced.has(i) ? seg.match(FILE_EXT)?.[0] : undefined;
      // A file name in a collection (/attachments/hiv-test-results.pdf) is one of its members.
      if (ext && !/^\.(json|xml)$/i.test(ext) && ext.length < seg.length && segs[i - 1] && isPlural(segs[i - 1]!) && !/^(index|default|main)$/i.test(seg.slice(0, -ext.length)) && !COMMON_SUBPATHS.has(seg.slice(0, -ext.length).toLowerCase())) {
        tokens.push(null);
        return;
      }
      if (ext && ext.length < seg.length) {
        const stem = seg.slice(0, -ext.length);
        if (classify(stem, i) === null) {
          tokens.push(null);
          suffixes[i] = ext;
          return;
        }
        delete hints[i];
      }
      // `/operations/48213:cancel`: an id with a custom method after it. Only an API action word counts as one, so
      // free text after a colon (a user name) stays inside the parameter.
      const verb = !forced.has(i) ? pathVerb(seg, opts.taint) : undefined;
      if (verb) {
        // The value may read as a parameter only with the verb after it (`naïve-café:cancel`): the verb stays in the path too.
        if (classify(seg.slice(0, -verb.length - 1), i) === null || classify(seg, i) === null) {
          tokens.push(null);
          suffixes[i] = ":" + verb;
          return;
        }
        delete hints[i];
      }
      // `/@dorukbey`, `/~dorukbey`: a sigil before a person's name; the parameter keeps it.
      const sigil = !forced.has(i) && /^[@~]./.test(seg) ? seg[0]! : undefined;
      if (sigil && strongIdentity(opts.taint, seg.slice(1))) {
        tokens.push(null);
        prefixes[i] = sigil;
        hints[i] ??= "handle";
        return;
      }
      tokens.push(classify(seg, i));
    });
    // Owners echoed in a nested object (/repos/okilic/x → { owner: { login: "okilic" } }) name their parameter.
    segs.forEach((seg, i) => {
      const f = s.echoFields?.get(seg.toLowerCase());
      if (tokens[i] === null && !hints[i] && f?.includes(".")) hints[i] = f.split(".")[0]!;
    });
    const key = s.origin + "\u0000" + tokens.map((t, j) => (t === null ? (prefixes[j] ?? "") + "\u0001" + (suffixes[j] ?? "") : t)).join("/");
    let e = entries.get(key);
    if (!e) entries.set(key, (e = { origin: s.origin, tokens, pathnames: new Set(), keyPaths: new Set(), hasJson: false, echoed: new Set(), langs: new Set(), hints: {}, suffixes, prefixes }));
    Object.assign(e.hints, hints);
    e.pathnames.add(s.pathname);
    for (const k of s.keyPaths) e.keyPaths.add(k);
    for (const k of s.echoed ?? []) e.echoed.add(k);
    for (const k of s.langs ?? []) e.langs.add(k);
    e.hasJson ||= s.hasJson;
  }
  for (const p of opts.params ?? []) if (!matched.has(p)) opts.warnings?.push(`--param "${p}" matched no recorded path.`);

  let list = [...entries.values()];
  if (!opts.noMerge) list = applyLearnedParams(mergeSiblings(list, opts.taint), opts.taint, opts.members);

  // A name decided for one path (from an echo) holds for every path that shares the prefix.
  const shared = new Map<string, string>();
  const at = (e: Entry, i: number) => e.origin + "\u0000" + e.tokens.slice(0, i + 1).map((_, j) => tk(e, j)).join("/");
  for (const e of list) for (const [i, h] of Object.entries(e.hints)) if (!shared.has(at(e, +i))) shared.set(at(e, +i), h);
  for (const e of list) e.tokens.forEach((t, i) => {
    if (t === null && !e.hints[i] && shared.has(at(e, i))) e.hints[i] = shared.get(at(e, i))!;
  });

  // Assign parameter names and build the lookup.
  const out = new Map<string, TemplatedPath>();
  for (const e of list) {
    const strip = (v: string, i: number) => {
      if (e.suffixes[i] && v.endsWith(e.suffixes[i]!)) v = v.slice(0, -e.suffixes[i]!.length);
      return e.prefixes[i] && v.startsWith(e.prefixes[i]!) ? v.slice(e.prefixes[i]!.length) : v;
    };
    const valuesAt = (i: number) => [...e.pathnames].map((p) => strip(splitPath(p)[i] ?? "", i));
    const names = paramNames(e.tokens, e.hints, valuesAt);
    const [recorded = ""] = e.pathnames;
    const raw = recorded.split("/").filter((x) => x.length > 0);
    const tokens: Token[] = e.tokens.map((t, i) =>
      t === null ? { kind: "param", name: names[i]!, ...(e.prefixes[i] ? { prefix: e.prefixes[i] } : {}), ...(e.suffixes[i] ? { suffix: e.suffixes[i] } : {}) } : { kind: "literal", value: t, ...(ENCODED_LITERAL.test(raw[i] ?? "") ? { raw: raw[i]! } : {}) },
    );
    const template = "/" + tokens.map(tokenText).join("/");
    for (const pathname of e.pathnames) {
      const segs = splitPath(pathname);
      const values: Record<string, string> = {};
      tokens.forEach((t, i) => {
        if (t.kind === "param") setOwn(values, t.name, strip(segs[i] ?? "", i));
      });
      out.set(e.origin + pathname, { tokens, template: template === "/" ? "/" : template, values });
    }
  }
  return out;
}

/** The custom method at the end of a segment (`48213:cancel`), unless the word is recorded data. */
function pathVerb(seg: string, taint: Taint | undefined): string | undefined {
  const verb = customMethod(seg);
  return verb && !isTainted(taint, verb) && !isIdentity(taint, verb) ? verb : undefined;
}

function mergeSiblings(input: Entry[], taint: Taint | undefined): Entry[] {
  let list = input;
  let changed = true;
  let guard = 0;
  while (changed && guard++ < 20) {
    changed = false;
    const maxLen = Math.max(0, ...list.map((e) => e.tokens.length));
    for (let i = 0; i < maxLen; i++) {
      const groups = new Map<string, Entry[]>();
      for (const e of list) {
        if (e.tokens.length <= i || e.tokens[i] === null) continue;
        const sig = e.origin + "\u0000" + e.tokens.length + "\u0000" + e.tokens.map((_, j) => (j === i ? "*:" + (pathVerb(e.tokens[i]!, taint) ?? "") : tk(e, j))).join("/");
        let g = groups.get(sig);
        if (!g) groups.set(sig, (g = []));
        g.push(e);
      }
      for (const group of groups.values()) {
        if (group.length < 2) continue;
        const verdict = shouldMerge(group, i);
        if (!verdict) continue;
        // `/items/blue-mug:cancel` and `/items/oak-table:cancel`: the custom method stays in the path.
        const verb = pathVerb(group[0]!.tokens[i]!, taint);
        const merged: Entry = {
          origin: group[0]!.origin,
          tokens: group[0]!.tokens.map((t, j) => (j === i ? null : t)),
          pathnames: new Set(group.flatMap((g) => [...g.pathnames])),
          keyPaths: new Set(group.flatMap((g) => [...g.keyPaths])),
          hasJson: group.some((g) => g.hasJson),
          echoed: new Set(group.flatMap((g) => [...g.echoed])),
          langs: new Set(group.flatMap((g) => [...g.langs])),
          hints: { ...Object.assign({}, ...group.map((g) => g.hints)), ...(verdict === "locale" ? { [i]: "locale" } : {}) },
          suffixes: { ...group[0]!.suffixes, ...(verb ? { [i]: ":" + verb } : {}) },
          prefixes: { ...group[0]!.prefixes },
        };
        // An entry with that exact template may already exist (from pass 1).
        const existing = list.find((e) => !group.includes(e) && e.origin === merged.origin && sameTokens(e, merged));
        list = list.filter((e) => !group.includes(e) && e !== existing);
        if (existing) {
          for (const p of existing.pathnames) merged.pathnames.add(p);
          for (const k of existing.keyPaths) merged.keyPaths.add(k);
          for (const k of existing.echoed) merged.echoed.add(k);
          merged.hasJson ||= existing.hasJson;
          Object.assign(merged.hints, existing.hints);
        }
        list.push(merged);
        changed = true;
      }
    }
  }
  // Fold any pass-1 entries that now duplicate a merged template.
  return list;
}

function sameTokens(a: Entry, b: Entry): boolean {
  return a.tokens.length === b.tokens.length && a.tokens.every((_, i) => tk(a, i) === tk(b, i));
}

/** "ord-77314" → "a-9", "C07QW9XHK" → "A9A9A": what an identifier looks like, without its value. */
function valueShape(v: string): string {
  return v.replace(/[A-Z]+/g, "A").replace(/[a-z]+/g, "a").replace(/\d+/g, "9");
}

/**
 * Apply learned parameters to longer paths: once `/api/orders/{orderId}` is
 * known, `/api/orders/ord-77314/refund` also has an order id at that position —
 * if the literal has the same shape as the recorded ids (digits included), was
 * itself recorded as data, or is one of the very values that position was
 * templated from (`/repos/{owner}/{repo}` from `/repos/zkaya/dotfiles` makes
 * `/repos/zkaya/dotfiles/issues` `/repos/{owner}/{repo}/issues`).
 */
function applyLearnedParams(input: Entry[], taint: Taint | undefined, members?: Map<string, Set<string>>): Entry[] {
  let list = input;
  for (let round = 0; round < 5; round++) {
    let changed = false;
    // Index: (origin, position, prefix) → entries with a parameter at that position.
    const prefixKey = (e: Entry, i: number) => e.origin + "\u0000" + i + "\u0000" + e.tokens.slice(0, i).map((_, j) => tk(e, j)).join("/");
    // Index: the whole template with position i left open → entries with a parameter there (siblings).
    const siblingKey = (e: Entry, i: number) => e.origin + "\u0000" + e.tokens.length + "\u0000" + i + "\u0000" + e.tokens.map((_, j) => (j === i ? "*" : tk(e, j))).join("/");
    const byPrefix = new Map<string, Entry[]>();
    const bySibling = new Map<string, Entry[]>();
    const summaries = new Map<string, Summary>();
    const learned = new Map<string, Set<string>>();
    const add = (index: Map<string, Entry[]>, k: string, f: Entry) => {
      const arr = index.get(k);
      if (arr) arr.push(f);
      else index.set(k, [f]);
    };
    for (const f of list) {
      f.tokens.forEach((t, i) => {
        if (t !== null) return;
        add(byPrefix, prefixKey(f, i), f);
        add(bySibling, siblingKey(f, i), f);
      });
    }
    for (const e of list) {
      for (let i = 0; i < e.tokens.length; i++) {
        const lit = e.tokens[i];
        if (lit === null || lit === undefined) continue;
        const pk = prefixKey(e, i);
        const knowns = byPrefix.get(pk);
        const known = knowns?.[0];
        if (!known) continue;
        // Never a version (/api/v1 vs /api/v2), an API word or a "current one" word (/users/me): none of the
        // rules below takes one (none is id-shaped, a member or a sibling), and the two new ones mustn't either.
        if (VERSION.test(lit) || API_WORD.test(lit) || COMMON_SUBPATHS.has(lit.toLowerCase())) continue;
        let values = learned.get(pk);
        if (!values) learned.set(pk, (values = new Set(knowns!.flatMap((k) => [...k.pathnames].map((p) => splitPath(p)[i] ?? "")))));
        // The same value was already made a parameter at this position, under this prefix: it's the same
        // parameter in the longer path.
        const sameValue = values.has(lit);
        if (WORD_DIGITS.test(lit) && !sameValue) continue;
        let sum = summaries.get(pk);
        if (!sum) summaries.set(pk, (sum = summarize([...values], taint)));
        const sameShape = isIdShaped(lit) && sum.shapes.has(valueShape(lit));
        // A member of the collection this position belongs to (see TemplateOptions.members).
        let coll: string | undefined;
        for (let j = i - 1; j >= 0 && coll === undefined; j--) if (e.tokens[j] !== null) coll = e.tokens[j]!;
        const member = !!coll && !!members?.get(lit.toLowerCase())?.has(singular(coll).toLowerCase()) && !COMMON_SUBPATHS.has(lit.toLowerCase());
        if (
          !sameValue &&
          !sameShape &&
          !member &&
          !(taint && isIdShaped(lit) && isTainted(taint, lit)) &&
          !looksLikeSibling(lit, sum) &&
          !namedSibling(e, lit, values, bySibling.get(siblingKey(e, i)))
        )
          continue;
        e.tokens = e.tokens.map((t, j) => (j === i ? null : t));
        const verb = pathVerb(lit, taint);
        if (verb) e.suffixes[i] = ":" + verb;
        if (known.hints[i] && !e.hints[i]) e.hints[i] = known.hints[i]!;
        changed = true;
      }
    }
    if (!changed) break;
    // Entries that now share a template become one.
    const byKey = new Map<string, Entry>();
    for (const e of list) {
      const key = e.origin + "\u0000" + e.tokens.map((_, j) => tk(e, j)).join("/");
      const prev = byKey.get(key);
      if (!prev) byKey.set(key, e);
      else {
        for (const p of e.pathnames) prev.pathnames.add(p);
        for (const k of e.keyPaths) prev.keyPaths.add(k);
        for (const k of e.echoed) prev.echoed.add(k);
        prev.hasJson ||= e.hasJson;
        Object.assign(prev.hints, e.hints);
      }
    }
    list = [...byKey.values()];
  }
  return list;
}

/** "oauth2", "ipv4", "web3", "covid19": words with a number, not ids. */
const WORD_DIGITS = /^[a-z]+\d{1,2}[a-z]*$/;

function charClasses(v: string): Set<string> {
  const out = new Set<string>();
  for (const ch of v) out.add(/[A-Z]/.test(ch) ? "U" : /[a-z]/.test(ch) ? "L" : /\d/.test(ch) ? "D" : "S");
  return out;
}

/**
 * Is this literal another one of these ids? The known values must all be
 * identifiers, and the literal must look like them (similar length, no new
 * kinds of characters) without being a plain word like "summary".
 */
interface Summary {
  shapes: Set<string>;
  valueish: boolean;
  minLen: number;
  maxLen: number;
  classes: Set<string>;
}

/** What the known values at one parameter position look like (computed once per position). */
function summarize(known: string[], taint?: Taint): Summary {
  const sample = known.length > 200 ? known.slice(0, 200) : known;
  const lens = sample.map((v) => v.length);
  return {
    shapes: new Set(sample.map(valueShape)),
    valueish: sample.length > 0 && sample.filter((v) => isValueSegment(v) || isDataLike(v) || isTainted(taint, v)).length * 3 >= sample.length * 2,
    minLen: Math.min(...lens),
    maxLen: Math.max(...lens),
    classes: new Set(sample.flatMap((v) => [...charClasses(v)])),
  };
}

/**
 * A name at a position that holds names: `/repos/zkaya/blog/issues` next to
 * `/repos/{owner}/{repo}/issues`, whose values are names too (`dotfiles`), with
 * responses of the same shape. Ids (`/products/{productId}/reviews` from `101`)
 * never pull a word (`/products/featured/reviews`) in, and neither do
 * responses that differ or weren't recorded.
 */
function namedSibling(e: Entry, lit: string, known: Set<string>, siblings: Entry[] | undefined): boolean {
  const name = (v: string) => /^[A-Za-z]+([-_.][A-Za-z]+)*$/.test(v) && !isValueSegment(v);
  if (!siblings?.length || !name(lit) || !known.size || ![...known].every(name)) return false;
  if (!e.hasJson || !e.keyPaths.size) return false;
  return siblings.some((s) => s.hasJson && s.keyPaths.size > 0 && meanJaccard([e.keyPaths, s.keyPaths]) >= 0.6);
}

function looksLikeSibling(lit: string, sum: Summary): boolean {
  if (!sum.valueish) return false;
  if (/^[a-z]+(-[a-z]+)*$/.test(lit) || /^[A-Z][a-z]+$/.test(lit) || VERSION.test(lit)) return false;
  if (lit.length < sum.minLen - 1 || lit.length > sum.maxLen + 1) return false;
  // Digits may appear in one id and not in another (A9QZRY vs AKQXZP).
  return [...charClasses(lit)].every((c) => c === "D" || sum.classes.has(c));
}

/** After these, the next segment is (nearly always) a tenant id: /orgs/acme, /t/acme-corp. */
const STRONG_TENANT_WORDS = new Set(["t", "tenant", "tenants", "org", "orgs", "organization", "organizations", "workspace", "workspaces"]);
/** These need evidence (two different values) before the next segment becomes a parameter. */
const TENANT_WORDS = new Set([...STRONG_TENANT_WORDS, "team", "teams", "account", "accounts", "company", "companies", "site", "sites", "project", "projects"]);
const COMMON_SUBPATHS = new Set(
  "settings me current self new search all default public private admin billing members invites invitations profile preferences config configuration usage stats".split(" "),
);

const LOCALE = /^[a-z]{2}([-_][a-z]{2})$/i;
const LOCALE_SHORT = /^[a-z]{2}$/;

function shouldMerge(group: Entry[], i: number): boolean | "locale" {
  const literals = group.map((e) => e.tokens[i] as string);
  if (literals.some((l) => VERSION.test(l))) return false;
  const n = new Set(literals).size;
  if (n < 2) return false;

  // Locale prefixes: /en-us/…, /de-de/…, or /tr/…, /de/… near the start of the path
  // (the rest of the path is identical, which grouping already guarantees).
  // Two-letter codes collide with words and department codes (/id/, /no/, /it/, /hr/):
  // they need three distinct languages, or a matching Accept-Language header.
  if (i <= 1 && literals.every((l) => LOCALE.test(l))) return "locale";
  if (i <= 1 && literals.every((l) => LOCALE_SHORT.test(l) && KNOWN_LANGS.has(l))) {
    const langs = new Set(group.flatMap((e) => [...e.langs]));
    const confirmed = literals.filter((l) => langs.has(l.toLowerCase())).length >= 1 && n >= 2;
    const unambiguous = !literals.some((l) => AMBIGUOUS_LANGS.has(l));
    const withJ = group.filter((e) => e.hasJson && e.keyPaths.size > 0);
    const similar = withJ.length < 2 || meanJaccard(withJ.map((e) => e.keyPaths)) >= 0.6;
    if (confirmed || (n >= 3 && unambiguous) || (n === 2 && i === 0 && unambiguous && similar)) return "locale";
  }

  // /teams/{teamId}/…, /account/{accountId}/…: two different values right after a
  // tenant-ish word, none of them a sub-collection name, followed by more path.
  const before = i > 0 ? group[0]!.tokens[i - 1] : undefined;
  if (typeof before === "string" && TENANT_WORDS.has(before.toLowerCase()) && i < group[0]!.tokens.length - 1) {
    if (!literals.some((l) => isPlural(l) || COMMON_SUBPATHS.has(l.toLowerCase()) || VERSION.test(l))) return true;
  }

  const withJson = group.filter((e) => e.hasJson && e.keyPaths.size > 0);
  const sim = withJson.length >= 2 ? meanJaccard(withJson.map((e) => e.keyPaths)) : undefined;
  const minKeys = withJson.length ? Math.min(...withJson.map((e) => e.keyPaths.size)) : 0;

  // How many of these literals does the server echo back in its response?
  // `/users/alice` → `{"login": "alice"}` is strong evidence of an identifier.
  const echoed = group.filter((e) => e.echoed.has((e.tokens[i] as string).toLowerCase())).length;

  // Short ids of one family (`item-1` / `item-4`, `ord_1` / `ord_2`): the same prefix and only the number differs.
  // With a separator two values are enough; without one (`step1`, `step2`) it takes three. The payloads must
  // still look alike, as for other opaque values.
  const family = literals.map((l) => /^([A-Za-z][A-Za-z]*)([-_.]?)(\d{1,6})$/.exec(l));
  if (family.every((m) => m && m[1]!.toLowerCase() === family[0]![1]!.toLowerCase() && m[2] === family[0]![2])) {
    if (family[0]![2] || n >= 3) return sim === undefined || sim >= 0.5;
  }

  // Words (any case: "users", "getUserInfo", "s3-presigned-upload") are names
  // of resources, actions or sub-collections. Merge them only when the server
  // echoes each one back as an identifier and the payloads match.
  const wordLike = (l: string) => /^[A-Za-z]+([-_.][A-Za-z]+)*$/.test(l) || looksLikeWords(l);
  if (literals.every(wordLike)) {
    const plural = literals.filter((l) => isPlural(l)).length;
    if (plural * 2 >= literals.length && echoed < group.length) return false;
    if (sim === undefined || echoed * 3 < group.length * 2) return false;
    return sim >= 0.6;
  }

  // Opaque, digit-bearing values ("t1x", "a7f3k") with no payload to compare:
  // need several distinct samples.
  const valueish = literals.every((l) => /\d/.test(l) && !wordLike(l));
  if (valueish) return sim === undefined ? n >= 3 : sim >= 0.5;

  if (sim === undefined) return false;
  return (n >= 3 && sim >= 0.6) || (n === 2 && sim >= 0.9 && minKeys >= 3);
}

const AMBIGUOUS_LANGS = new Set("id no it hr is am as be in me my so to or on at do go hi ms sk sl".split(" "));
const KNOWN_LANGS = new Set(
  "ar bg bn cs da de el en es et fa fi fr he hi hr hu id it ja ko lt lv ms nb nl no pl pt ro ru sk sl sr sv th tr uk vi zh".split(" "),
);

function meanJaccard(sets: Set<string>[]): number {
  let total = 0;
  let pairs = 0;
  for (let a = 0; a < sets.length; a++) {
    for (let b = a + 1; b < sets.length; b++) {
      const A = sets[a]!;
      const B = sets[b]!;
      let inter = 0;
      for (const k of A) if (B.has(k)) inter++;
      const union = A.size + B.size - inter;
      total += union === 0 ? 1 : inter / union;
      pairs++;
    }
  }
  return pairs ? total / pairs : 1;
}

/** Collections whose members are periods (`/reports/2024`, `/years/2015`), not records with numeric ids. */
const TIME_WORDS = /^(years?|archives?|reports?|stats|statistics|summar(y|ies)|calendars?|seasons?|editions?|holidays|budgets?|fiscal|taxes)$/i;

/** `/users/{?}/orders/{?}` → ["userId", "orderId"] (by position). */
function paramNames(tokens: (string | null)[], hints: Record<number, string> = {}, valuesAt?: (i: number) => string[]): Record<number, string> {
  const names: Record<number, string> = {};
  const used = new Set<string>();
  let anon = 0;
  tokens.forEach((t, i) => {
    if (t !== null) return;
    const prev = i > 0 ? tokens[i - 1] : undefined;
    let base: string;
    const vals = valuesAt?.(i) ?? [];
    if (hints[i]) {
      base = hints[i]!;
    } else if (vals.length && vals.every((v) => /^(19|20)\d\d$/.test(v)) && !(typeof prev === "string" && isPlural(prev) && !TIME_WORDS.test(prev))) {
      // A year (/archive/2015, /reports/2024): but /orders/2015 after a collection of records is an order's id.
      base = "year";
    } else if (vals.length && vals.every((v) => /^\d{4}-\d{2}-\d{2}$/.test(v))) {
      base = "date";
    } else if (typeof prev === "string" && !VERSION.test(prev) && /[A-Za-z]/.test(prev)) {
      base = safeIdentifier(singular(prev)) + "Id";
    } else {
      base = anon === 0 ? "id" : `param${anon + 1}`;
      anon++;
    }
    let name = base;
    let k = 2;
    while (used.has(name)) name = `${base}${k++}`;
    used.add(name);
    names[i] = name;
  });
  return names;
}

/** An identity from strong evidence (a login, an owner, an author), not only a word under `from` / `to` / `by`. */
function strongIdentity(taint: Taint | undefined, seg: string): boolean {
  return isIdentity(taint, seg) && !taint!.weakIdentities.has(seg.trim().toLowerCase());
}
