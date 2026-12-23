/**
 * Random JSON values with a fixed schema, the way one API's records look: every record of a resource has the same
 * fields, some optional, some nullable. The schema belongs to the fuzzer; har2sdk only ever sees the values.
 */
import type { Rng } from "./rng.js";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export type Kind =
  | { k: "int"; lo: number; hi: number }
  | { k: "float" }
  | { k: "bool" }
  | { k: "vocab"; words: string[] }
  | { k: "text" }
  | { k: "special" }
  | { k: "label" }
  | { k: "person" }
  | { k: "username" }
  | { k: "email" }
  | { k: "phone" }
  | { k: "datetime" }
  | { k: "date" }
  | { k: "uuid" }
  | { k: "url" }
  | { k: "digits"; n: number }
  | { k: "version" }
  | { k: "epoch" }
  | { k: "null" }
  | { k: "const"; value: Json }
  | { k: "list"; of: Kind; min: number; max: number }
  | { k: "object"; fields: Field[] }
  | { k: "map"; of: Kind; keys?: "uuid" | "number" | "date" | "word" }
  | { k: "either"; options: Kind[] };

export interface Field {
  name: string;
  kind: Kind;
  optional?: boolean;
  nullable?: boolean;
}

export type NameStyle = "camel" | "snake" | "pascal" | "kebab";

export function styled(phrase: string, style: NameStyle): string {
  const w = phrase.split(" ");
  const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);
  if (style === "snake") return w.join("_");
  if (style === "kebab") return w.join("-");
  if (style === "pascal") return w.map(cap).join("");
  return w.map((s, i) => (i ? cap(s) : s)).join("");
}

const FIRST = ["Zeynep", "Mehmet", "Ingrid", "Priya", "Mateo", "Chiara", "Søren", "Nkechi", "Haruki", "Oğuzhan", "Defne", "Jonas"];
const LAST = ["Kayaoğlu", "Lindqvist", "Okafor", "Ferreira", "Novakova", "Takahashi", "Demirtaş", "Arslanbay", "Kowalczyk", "Brandt"];
const LABELS = ["Blue Mug", "Standard plan", "Oak table", "Travel adapter", "Winter sale", "Hiking boots", "Gift card", "Desk lamp", "Annual pass", "Espresso beans"];
const TEXTS = [
  "Please leave the parcel at the door",
  "Works as described, would buy again",
  "Second reminder before the deadline",
  "The left hinge is slightly loose",
  "Meeting moved to the small room",
  "Delivered with a delay of two days",
];
/** Text that breaks naive escaping, encoding or type inference. */
export const SPECIAL = [
  "O'Brien & Sons",
  "100% cotton",
  "a+b=c",
  "C# and F#",
  "docs/2024 plan",
  "çğış ÖÜ İı",
  "日本語のテキスト",
  "party 🎉 time",
  "two\nlines",
  "tab\there",
  'she said "hi"',
  "<b>bold</b>",
  "back\\slash",
  "${not} a `template`",
  "?what;is=this",
  " padded ",
  "*/ end of comment",
  "null",
  "undefined",
  "true",
  "007",
  "1e3",
  "1.0",
  "-0",
  "0.10",
  "+5",
  "[1,2]",
  '{"a":1}',
  "a,b,c",
  "e\u0301 combining",
];

const VOCAB: Record<string, string[]> = {
  status: ["open", "closed", "pending", "archived"],
  type: ["standard", "express", "bulk"],
  currency: ["EUR", "USD", "TRY"],
  state: ["ACTIVE", "INACTIVE", "BLOCKED"],
  priority: ["low", "medium", "high"],
  language: ["en", "tr", "de"],
  visibility: ["public", "private"],
};

const ascii = (s: string): string =>
  s
    .toLowerCase()
    .replace(/ı/g, "i")
    .replace(/ø/g, "o")
    .normalize("NFD")
    .replace(/[^a-z]/g, "");

export function person(r: Rng): { full: string; username: string; email: string } {
  const f = r.pick(FIRST);
  const l = r.pick(LAST);
  const username = r.pick([ascii(f)[0]! + ascii(l), `${ascii(f)}.${ascii(l)}`, `${ascii(f)}-${ascii(l)}`, `${ascii(l)}${r.int(10, 99)}`]);
  return { full: `${f} ${l}`, username, email: `${ascii(f)}.${ascii(l)}@${r.pick(["mail.example", "corp.example", "uni.example"])}` };
}

export const uuid = (r: Rng): string => {
  const h = r.chars(32, "0123456789abcdef");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20)}`;
};

const pad = (n: number, w = 2) => String(n).padStart(w, "0");
export const date = (r: Rng): string => `${r.int(2021, 2026)}-${pad(r.int(1, 12))}-${pad(r.int(1, 28))}`;
export const datetime = (r: Rng): string => `${date(r)}T${pad(r.int(0, 23))}:${pad(r.int(0, 59))}:${pad(r.int(0, 59))}${r.pick(["Z", ".000Z", "+03:00"])}`;

/** What the fuzzer knows to be data (not vocabulary), to judge refusals of the leak guard. */
export type Note = (value: string) => void;

export function draw(r: Rng, kind: Kind, note: Note): Json {
  switch (kind.k) {
    case "int":
      return r.int(kind.lo, kind.hi);
    case "float":
      return r.int(1, 99999) / 100;
    case "bool":
      return r.chance(0.5);
    case "vocab":
      return r.pick(kind.words);
    case "text":
      return r.pick(TEXTS);
    case "special":
      return r.pick(SPECIAL);
    case "label":
      return r.pick(LABELS);
    case "person": {
      const p = person(r).full;
      note(p);
      return p;
    }
    case "username": {
      const u = person(r).username;
      note(u);
      return u;
    }
    case "email": {
      const e = person(r).email;
      note(e);
      return e;
    }
    case "phone": {
      const p = `+90 5${r.chars(2, "0123456789")} ${r.chars(3, "0123456789")} ${r.chars(2, "0123456789")} ${r.chars(2, "0123456789")}`;
      note(p);
      return p;
    }
    case "datetime":
      return datetime(r);
    case "date":
      return date(r);
    case "uuid": {
      const u = uuid(r);
      note(u);
      return u;
    }
    case "url":
      return `https://cdn.example/${r.pick(["img", "files"])}/${r.chars(8, "abcdefghjkmnpqrstuvwxyz23456789")}.png`;
    case "digits":
      return r.chars(1, "0123456789") + r.chars(kind.n - 1, "0123456789");
    case "version":
      return `${r.int(0, 9)}.${r.int(0, 20)}`;
    case "epoch":
      return 1_700_000_000_000 + r.int(0, 99_999_999_999);
    case "null":
      return null;
    case "const":
      return kind.value;
    case "list":
      return Array.from({ length: r.int(kind.min, kind.max) }, () => draw(r, kind.of, note));
    case "map": {
      const out: JsonObject = {};
      for (let i = r.int(1, 3); i > 0; i--) {
        const key = kind.keys === "number" ? String(r.int(10000, 99999)) : kind.keys === "date" ? date(r) : kind.keys === "word" ? r.pick(["online", "store", "partner", "phone"]) : uuid(r);
        if (kind.keys !== "word" && kind.keys !== "date") note(key);
        out[key] = draw(r, kind.of, note);
      }
      return out;
    }
    case "either":
      return draw(r, r.pick(kind.options), note);
    case "object":
      return record(r, kind.fields, note);
  }
}

export function record(r: Rng, fields: readonly Field[], note: Note): JsonObject {
  const out: JsonObject = {};
  for (const f of fields) {
    if (f.optional && r.chance(0.35)) continue;
    const value = f.nullable && r.chance(0.3) ? null : draw(r, f.kind, note);
    // defineProperty: `out["__proto__"] = …` would set the prototype.
    Object.defineProperty(out, f.name, { value, enumerable: true, configurable: true, writable: true });
  }
  return out;
}

const FIELDS: [string, Kind][] = [
  ["created at", { k: "datetime" }],
  ["due date", { k: "date" }],
  ["status", { k: "vocab", words: VOCAB.status! }],
  ["type", { k: "vocab", words: VOCAB.type! }],
  ["currency", { k: "vocab", words: VOCAB.currency! }],
  ["state", { k: "vocab", words: VOCAB.state! }],
  ["priority", { k: "vocab", words: VOCAB.priority! }],
  ["language", { k: "vocab", words: VOCAB.language! }],
  ["total", { k: "float" }],
  ["price", { k: "float" }],
  ["quantity", { k: "int", lo: 0, hi: 40 }],
  ["view count", { k: "int", lo: 0, hi: 90000 }],
  ["is active", { k: "bool" }],
  ["title", { k: "label" }],
  ["name", { k: "label" }],
  ["description", { k: "text" }],
  ["comment", { k: "special" }],
  ["owner", { k: "username" }],
  ["customer name", { k: "person" }],
  ["email", { k: "email" }],
  ["phone", { k: "phone" }],
  ["image url", { k: "url" }],
  ["tags", { k: "list", of: { k: "vocab", words: ["new", "sale", "fragile", "digital"] }, min: 0, max: 3 }],
  ["scores", { k: "list", of: { k: "float" }, min: 0, max: 3 }],
  ["matrix", { k: "list", of: { k: "list", of: { k: "int", lo: 0, hi: 9 }, min: 1, max: 2 }, min: 0, max: 2 }],
  ["external id", { k: "uuid" }],
  ["postal code", { k: "digits", n: 5 }],
  ["version", { k: "version" }],
  ["updated", { k: "epoch" }],
  ["deleted at", { k: "null" }],
  ["value", { k: "either", options: [{ k: "int", lo: 1, hi: 90 }, { k: "text" }, { k: "bool" }] }],
  ["reactions", { k: "map", of: { k: "int", lo: 1, hi: 50 } }],
  ["stock", { k: "map", keys: "number", of: { k: "object", fields: [{ name: "count", kind: { k: "int", lo: 0, hi: 9 } }, { name: "note", kind: { k: "text" }, optional: true }] } }],
  ["daily", { k: "map", keys: "date", of: { k: "float" } }],
  ["channels", { k: "map", keys: "word", of: { k: "bool" } }],
  ["extra", { k: "either", options: [{ k: "const", value: {} }, { k: "const", value: [] }, { k: "null" }, { k: "object", fields: [{ name: "color", kind: { k: "text" } }] }] }],
  ["blocks", { k: "list", min: 0, max: 3, of: { k: "either", options: [{ k: "text" }, { k: "null" }, { k: "object", fields: [{ name: "type", kind: { k: "vocab", words: ["image", "quote"] } }, { name: "size", kind: { k: "int", lo: 1, hi: 9 }, optional: true }] }, { k: "list", min: 0, max: 2, of: { k: "int", lo: 0, hi: 9 } }] } }],
];

/**
 * What another resource can hold under the same name. Not the API's own words: `"email": "open"` would
 * make a status word personal data, and refusing a client that then says `OPEN` would be right.
 */
const SWAPPED: Kind[] = FIELDS.map(([, kind]) => kind).filter((k) => k.k !== "vocab" && !(k.k === "list" && k.of.k === "vocab"));

/** Property names that are legal JSON but awkward in TypeScript, JSON Schema or plain JavaScript. */
const ODD_NAMES = ["$ref", "@type", "content-type", "2fa", "first line", "größe", "constructor", "toString", "class", "default", "a.b", "__typename", "__proto__", "x:y", "'quoted'", "length", ""];

const NESTED: [string, string[]][] = [
  ["address", ["street line", "city", "postal code", "country"]],
  ["price info", ["amount", "currency"]],
  ["settings", ["is active", "language", "visibility"]],
  ["customer", ["customer name", "email", "phone"]],
];

const nestedKind = (word: string): Kind =>
  FIELDS.find(([n]) => n === word)?.[1] ??
  (word === "city" ? { k: "vocab", words: ["Ankara", "Oslo", "Porto"] } : word === "country" ? { k: "vocab", words: ["TR", "NO", "PT"] } : word === "amount" ? { k: "float" } : word === "visibility" ? { k: "vocab", words: VOCAB.visibility! } : { k: "text" });

/** A random record schema: 2–8 fields, sometimes a nested object, a list of objects, or an awkward name. */
export function schema(r: Rng, style: NameStyle, opts: { odd: boolean; depth?: number }): Field[] {
  const depth = opts.depth ?? 0;
  const out: Field[] = r
    .shuffle(FIELDS)
    .slice(0, r.int(2, depth ? 4 : 8))
    // The same name can mean something else in another resource (`total` a number here, an object there).
    .map(([name, kind]) => ({ name: styled(name, style), kind: r.chance(0.15) ? r.pick(SWAPPED) : kind, optional: r.chance(0.2), nullable: r.chance(0.15) }));
  if (r.chance(0.4)) {
    const [name, words] = r.pick(NESTED);
    out.push({ name: styled(name, style), kind: { k: "object", fields: words.map((w) => ({ name: styled(w, style), kind: nestedKind(w), optional: r.chance(0.15) })) }, optional: r.chance(0.2), nullable: r.chance(0.2) });
  }
  if (depth === 0 && r.chance(0.4)) {
    out.push({ name: r.pick(["items", "lines", "entries", "history"]), kind: { k: "list", of: { k: "object", fields: schema(r, style, { ...opts, depth: 1 }) }, min: 0, max: 3 } });
  }
  if (opts.odd && r.chance(0.2)) out.push({ name: r.pick(ODD_NAMES), kind: r.pick<Kind>([{ k: "text" }, { k: "int", lo: 0, hi: 9 }, { k: "bool" }]), optional: r.chance(0.3) });
  const seen = new Set<string>();
  return out.filter((f) => !seen.has(f.name) && seen.add(f.name));
}
