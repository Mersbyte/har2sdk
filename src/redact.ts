/**
 * Secret & PII redaction.
 *
 * har2sdk only ever needs the *shape* of traffic. Anything that leaves the
 * engine (examples in OpenAPI, text handed to an LLM, the chat prompt) goes
 * through these functions first.
 */
import { compoundDataKeys, isCompoundKey, isStandardName, mapDataParts, valueForm } from "./keys.js";
import { replaceEmails, stripUrlQueries, withoutQueryOrHash } from "./linear.js";
import { setOwn, words } from "./words.js";

/** The last word of an id key (`id`, `userId`, `orderNumber`, `sku`): the same list as the leak guard's. */
const ID_KEY_WORDS = new Set(["id", "ids", "uuid", "guid", "number", "no", "nr", "num", "ref", "reference", "sku", "serial"]);

export const REDACTED = "<redacted>";

const SENSITIVE_WORDS = new Set([
  "password",
  "passwd",
  "pwd",
  "pass",
  "passphrase",
  "passcode",
  "secret",
  "token",
  "tokens",
  "authorization",
  "auth",
  "cookie",
  "cookies",
  "session",
  "sessionid",
  "sid",
  "csrf",
  "xsrf",
  "signature",
  "sig",
  "credential",
  "credentials",
  "otp",
  "totp",
  "mfa",
  "pin",
  "cvv",
  "cvc",
  "ssn",
  "apikey",
  "jwt",
  "bearer",
  "nonce",
  "privatekey",
  "key",
  "appid",
  "appkey",
  "tckn",
  "passport",
]);

const SENSITIVE_PAIRS: [string, string][] = [
  ["api", "key"],
  ["private", "key"],
  ["access", "key"],
  ["secret", "key"],
  ["client", "secret"],
  ["card", "number"],
  ["account", "number"],
  ["security", "code"],
];

/** Does this header / query / JSON key name look like it carries a secret? */
export function isSensitiveName(name: string): boolean {
  const w = words(name);
  if (w.some((x) => SENSITIVE_WORDS.has(x))) return true;
  for (let i = 0; i < w.length - 1; i++) {
    for (const [a, b] of SENSITIVE_PAIRS) if (w[i] === a && w[i + 1] === b) return true;
  }
  const joined = w.join("");
  return joined === "cardnumber" || joined === "creditcard" || joined === "apikey" || joined === "xapikey";
}

const JWT = /^eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*$/;
const BEARER = /^(bearer|basic|token|digest)\s+\S+/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX = /^[0-9a-f]+$/i;
const KNOWN_KEY_PREFIX = /^(sk|rk|pk)_(live|test)_|^gh[pousr]_[A-Za-z0-9]{20,}|^xox[abprs]-|^AKIA[0-9A-Z]{16}$|^AIza[0-9A-Za-z_-]{30,}/;

/** Does this value look like a secret regardless of its key name? */
export function isSecretValue(value: string): boolean {
  const v = value.trim();
  if (v.length < 8) return false;
  if (JWT.test(v) || BEARER.test(v) || KNOWN_KEY_PREFIX.test(v)) return true;
  if (looksLikeCardNumber(v)) return true;
  // Long, high-entropy opaque strings are probably tokens. UUIDs and hex ids
  // are kept: they are identifiers and make examples far more useful.
  if (v.length >= 32 && /^[A-Za-z0-9_\-+/=.~]+$/.test(v) && !UUID.test(v) && !HEX.test(v)) {
    if (/[0-9]/.test(v) && /[A-Za-z]/.test(v) && entropy(v) >= 4) return true;
  }
  return false;
}

export function isEmail(value: string): boolean {
  return EMAIL.test(value.trim());
}

function looksLikeCardNumber(v: string): boolean {
  const digits = v.replace(/[\s-]/g, "");
  if (!/^\d{13,19}$/.test(digits) || !/^[\d\s-]+$/.test(v)) return false;
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const c of counts.values()) {
    const p = c / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/** Redact a single scalar given (optionally) the key it was found under. */
export function redactScalar(value: string, keyName?: string): string {
  if (keyName && isSensitiveName(keyName)) return REDACTED;
  if (isSecretValue(value)) return REDACTED;
  if (isEmail(value)) return "user@example.com";
  if (isPhone(value)) return REDACTED;
  return value;
}

/** "+90 216 000 00 00", "(555) 123-4567" — but not dates, versions or prices. */
function isPhone(value: string): boolean {
  const v = value.trim();
  const digits = v.replace(/\D/g, "").length;
  if (digits < 7 || digits > 15) return false;
  return /^\+\d[\d\s().-]{6,}$/.test(v) || /^\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}$/.test(v);
}

export interface RedactOptions {
  /** Truncate strings longer than this (default 200). */
  maxString?: number;
  /** Keep at most this many array items (default 3). */
  maxArray?: number;
  /** Max depth before replacing with "…" (default 8). */
  maxDepth?: number;
}

/** Deep-redact a JSON value for display / examples. Never mutates input. */
export function redactJson(value: unknown, opts: RedactOptions = {}, key?: string, depth = 0, inContact = false): unknown {
  const maxString = opts.maxString ?? 200;
  const maxArray = opts.maxArray ?? 3;
  const maxDepth = opts.maxDepth ?? 8;
  if (key && isSensitiveName(key) && value !== null && typeof value !== "object") {
    return typeof value === "string" ? REDACTED : typeof value === "number" ? 0 : value;
  }
  // Contact details (an address object, a phone field) are masked whole.
  const contact = inContact || (!!key && isContactName(key));
  if (contact && typeof value === "string") return REDACTED;
  if (typeof value === "string") {
    const r = redactScalar(value);
    return r.length > maxString ? r.slice(0, maxString) + "…" : r;
  }
  if (value === null || typeof value !== "object") return value;
  if (depth >= maxDepth) return "…";
  if (Array.isArray(value)) {
    return value.slice(0, maxArray).map((v) => redactJson(v, opts, key, depth + 1, contact));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    setOwn(out, k, key && isSensitiveName(key) && typeof v !== "object" ? REDACTED : redactJson(v, opts, k, depth + 1, contact));
  }
  return out;
}

const CONTACT_WORDS = new Set([
  "email",
  "mail",
  "phone",
  "mobile",
  "tel",
  "telephone",
  "fax",
  "address",
  "street",
  "zip",
  "postal",
  "postcode",
  "iban",
  "birthday",
  "birthdate",
  "birth",
  "dob",
  "ip",
  "username",
  "nickname",
  "location",
  "lat",
  "lng",
  "lon",
  "latitude",
  "longitude",
  "geo",
  "coords",
  "coordinates",
  "passport",
  "tckn",
  "ssn",
  "diagnosis",
  "diagnoses",
  // tr, de, es, fr
  "dogum",
  "telefon",
  "adres",
  "adresse",
  "eposta",
  "kimlik",
  "tc",
  "gsm",
  "geburt",
  "geburtsdatum",
  "nacimiento",
  "naissance",
  "direccion",
  "correo",
  "telefono",
]);

/** Keys whose values identify or locate a person: masked in every example we show. */
export function isContactName(name: string): boolean {
  const w = words(name);
  if (w.some((x) => CONTACT_WORDS.has(x))) return true;
  for (let i = 0; i < w.length - 1; i++) {
    if (["first", "last", "full", "display", "middle", "given", "family", "real", "legal"].includes(w[i]!) && w[i + 1] === "name") return true;
    if (w[i] === "national" && ["id", "number", "no"].includes(w[i + 1]!)) return true;
  }
  return false;
}

const PERSONAL_WORDS = new Set([
  "name",
  "names",
  "surname",
  "username",
  "user",
  "login",
  "email",
  "mail",
  "phone",
  "mobile",
  "address",
  "street",
  "city",
  "zip",
  "postal",
  "postcode",
  "author",
  "owner",
  "first",
  "last",
  "display",
  "nick",
  "nickname",
  "handle",
  "ip",
  "birthday",
  "dob",
  "iban",
  "customer",
  "by",
  "assignee",
  "assignees",
  "reporter",
  "sender",
  "recipient",
  "member",
  "contact",
  "person",
  "patient",
  "employee",
  "birth",
  "location",
  "national",
  "passport",
  "isim",
  "ad",
  "soyad",
  "soyadi",
  "vorname",
  "nachname",
  "nombre",
  "apellido",
  "prenom",
  "nom",
  "hasta",
]);

/**
 * Keys that usually hold personal data. Their literal values are never
 * collected as enum candidates (so a list of orders by two customers doesn't
 * turn `customerName` into `"Ayse" | "Mehmet"`).
 */
export function isPersonalName(name: string): boolean {
  if (isOrderingKey(name)) return false;
  return words(name).some((w) => PERSONAL_WORDS.has(w));
}

/** `sort_by`, `orderBy`, `group_by`: the name of a field to order or group by, never a person. */
export function isOrderingKey(name: string): boolean {
  // Exactly two words: `last_order_by` (who placed the last order) is an actor, not an ordering control.
  const w = words(name);
  return w.length === 2 && w[1] === "by" && /^(sort|order|group|filter|split|partition|index|search|rank|pivot|aggregate)$/.test(w[0]!);
}

/** Words of a key that holds (part of) a person's name rather than their contact details. */
const NAME_WORDS = new Set("name names surname first last middle given family display nick nickname isim ad soyad soyadi vorname nachname nombre apellido prenom nom".split(" "));

/** `firstName`, `family_name`, `soyad`, `nachname`: the key names a name. */
export function isPersonalNameWord(name: string): boolean {
  return words(name).some((w) => NAME_WORDS.has(w));
}

/**
 * Mask personal data inside free text (CSV, HTML, plain text, messages):
 * emails, URL query strings (signed URLs carry credentials), IBANs, phone
 * numbers, long digit runs (national ids, card and account numbers) and
 * token-looking words.
 */
export function redactFreeText(text: string): string {
  return stripUrlQueries(replaceEmails(text, "user@example.com"))
    .replace(/\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){3,7}(?:[ ]?[A-Z0-9]{1,3})?\b/g, REDACTED)
    .replace(/\+?\d[\d ().-]{8,}\d/g, (m) => (m.replace(/\D/g, "").length >= 7 ? REDACTED : m))
    .replace(/\b\d{6,}\b/g, REDACTED)
    .replace(/[A-Za-z0-9_\-+/=.~]{20,}/g, (w) => (isSecretValue(w) || /AKIA[0-9A-Z]{12,}/.test(w) ? REDACTED : w));
}

// --- Data keys ------------------------------------------------------------------

/** "usr_8f3k2l9x", "cus_9s6XKzkN": prefixed ids with at least one digit. */
const PREFIXED_KEY = /^[A-Za-z]{1,6}_(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{6,}$/;
const ID_KEY = /^(\p{Nd}+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{24})$/iu;

const PROPERTYISH = /^([a-z]+\d{0,3}([A-Z][a-z]+\d{0,3})*|([A-Z][a-z]+\d{0,3})+|[a-z]+\d{0,3}([_-][a-z]+\d{0,3})*|[A-Z]+\d{0,3}(_[A-Z]+\d{0,3})*)$/;

/** `items[0]`, `lines[12][qty]`, `filter[price][]`: a form field's path; what is in the brackets is judged where it is read. */
const FORM_PATH = /^[A-Za-z_][\w.-]*(\[[A-Za-z_-]*\]|\[\d{1,2}\])+$/;

/** A key that is a datum by its shape alone: an id, an email, a phone number, words with spaces. */
export function isStrongDataKey(k: string): boolean {
  if (ID_KEY.test(k) || PREFIXED_KEY.test(k) || isEmail(k)) return true;
  if (/^\+?[\p{Nd}\s().-]{7,}$/u.test(k) && (k.match(/\p{Nd}/gu) ?? []).length >= 7) return true;
  return /\s/.test(k.trim());
}

/**
 * Do an object's keys that merely mix letters and digits (`thumb_200`, `fy2025`, `zk1234x`) make it a
 * dictionary? Only when they are most of its keys, two or more, or its only key: one such key among
 * ordinary property names (`id`, `title`, `thumb_200`, `price`) is a property name too.
 */
export function weakDataKeysMakeDictionary(keys: string[]): boolean {
  let weak = 0;
  for (const k of keys) if (isDataKey(k) && !isStrongDataKey(k)) weak++;
  return weak > 0 && weak * 2 >= keys.length && (weak >= 2 || keys.length === 1);
}

/**
 * The keys of an object that are data: strong ones always; a key that only mixes letters and digits when such
 * keys make the object a dictionary, or when its value is an object or a list. An entry keyed by something
 * (`"parker2026": {"online": true}`) holds a record; a property (`"thumb_200": "https://…"`) holds a value.
 * @param structured is the value under this key an object or a list?
 */
export function dataKeysOf(keys: string[], structured?: (key: string) => boolean): string[] {
  const weak = weakDataKeysMakeDictionary(keys);
  return keys.filter((k) => isStrongDataKey(k) || (isDataKey(k) && (weak || !!structured?.(k))));
}

/** A key that is a datum (an email, a phone number, an id), not a property name. */
export function isDataKey(k: string): boolean {
  if (ID_KEY.test(k) || PREFIXED_KEY.test(k) || isEmail(k)) return true;
  if (/^\+?[\p{Nd}\s().-]{7,}$/u.test(k) && (k.match(/\p{Nd}/gu) ?? []).length >= 7) return true;
  if (/\s/.test(k.trim())) return true;
  // Digits and letters of any script ("דוד-12", "李娜12"); a letter without case counts twice, as in dataLength.
  const len = k.length + (k.match(/\p{Lo}/gu) ?? []).length;
  // Any punctuation between them (`photo#2.png`, `plan+7/a`), but not a form's list position (`items[0]`, `lines[12][qty]`).
  return len >= 5 && /\p{Nd}/u.test(k) && /\p{L}/u.test(k) && !PROPERTYISH.test(k) && !FORM_PATH.test(k) && !isStandardName(k);
}

// --- Scrubbing: realistic but fake data for mocks and examples ----------------

const VOCAB = /^([a-z][a-z_.-]{0,31}|[A-Z][A-Z_.-]{0,31}|[a-z]{2}(-[A-Z]{2})?)$/;
const DATEISH = /^\d{4}-\d{2}-\d{2}([T ][\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;
const IDISH = /^[A-Za-z0-9][A-Za-z0-9_.:~-]{0,63}$/;

/**
 * Turns recorded JSON into shape-preserving fake data. Vocabulary (enum-like
 * strings), dates, numbers and booleans are kept; identifiers are replaced
 * with consistent fakes of the same shape (`ord-77314` → `ord-40196`, the same
 * fake every time within one scrubber, so lists and details still line up);
 * everything else — names, free text, emails, URLs' query strings — is masked.
 */
/** How many pieces of a file name one recorded value may span. */
const MAX_STEM_PIECES = 12;

export class Scrubber {
  private fakes = new Map<string, string>();
  private salt: Uint8Array<ArrayBuffer>;
  private recorded: ((s: string) => boolean) | undefined;
  private identity: ((s: string) => boolean) | undefined;
  private alias: ((s: string) => boolean) | undefined;
  private keptHost: ((host: string) => boolean) | undefined;
  private label: ((s: string) => boolean) | undefined;
  private value: ((s: string) => boolean) | undefined;
  private word: ((w: string) => boolean) | undefined;
  private dictionaryKey: ((k: string) => boolean) | undefined;

  /**
   * @param opts.recorded tells whether a string was recorded as data anywhere
   *   in the capture (see leak.ts); such strings are never kept verbatim.
   * @param opts.identity tells whether a string names a user or tenant in the capture.
   * @param opts.alias tells whether a slug is the identifier form of a recorded value ("oguz-kilic" for "Oguz Kilic").
   * @param opts.keptHost tells whether a host is one the capture talked to (kept in URLs).
   * @param opts.label tells whether a string is recorded only as the name of a thing (not a dictionary key).
   * @param opts.value tells whether a string is a recorded secret.
   * @param opts.word tells whether a word is part of the capture's property names (keys.ts).
   * @param opts.dictionaryKey tells whether a compound key belongs to one of the capture's dictionaries (keys.ts).
   */
  constructor(
    opts: { seed?: number; recorded?: (s: string) => boolean; identity?: (s: string) => boolean; alias?: (s: string) => boolean; keptHost?: (host: string) => boolean; label?: (s: string) => boolean; value?: (s: string) => boolean; word?: (w: string) => boolean; dictionaryKey?: (k: string) => boolean } = {},
  ) {
    // A random salt per scrubber: fakes can't be reversed by hashing guesses.
    this.salt = new Uint8Array(new ArrayBuffer(16));
    if (opts.seed === undefined) globalThis.crypto.getRandomValues(this.salt);
    else for (let i = 0; i < 16; i++) this.salt[i] = (opts.seed * (i + 7) * 2654435761) >>> 24;
    this.recorded = opts.recorded;
    this.identity = opts.identity;
    this.alias = opts.alias;
    this.keptHost = opts.keptHost;
    this.label = opts.label;
    this.value = opts.value;
    this.word = opts.word;
    this.dictionaryKey = opts.dictionaryKey;
  }

  /** Recorded as data, used as a user/tenant name, or the slug form of a recorded name. */
  private known(s: string): boolean {
    return !!(this.recorded?.(s) || this.identity?.(s) || this.alias?.(s));
  }

  /**
   * A superjson `meta.values` path ("okilic.since"): the segments that are keys of a dictionary keyed by
   * data are faked exactly like the payload's keys, so the paths still point at the same members.
   * Segments are separated by "." ("\\." is a dot in a key).
   */
  metaPath(path: string): string {
    const segs = path.split(/(?<!\\)\./);
    return segs
      .map((seg) => {
        const raw = seg.replace(/\\(.)/g, "$1");
        const data = isEmail(raw) || isDataKey(raw) || this.identity?.(raw) || this.alias?.(raw) || this.value?.(raw) || (this.recorded?.(raw) && !this.label?.(raw));
        // The same renaming as the payload's keys: a whole data key is faked, a compound one in its parts.
        const renamed = data ? (isEmail(raw) ? this.fakeEmail(raw) : this.fake(raw)) : this.dictionaryKey?.(raw) ? this.joinedKey(raw) : this.compoundKey(raw);
        return renamed === raw ? seg : renamed.replace(/[\\.]/g, "\\$&");
      })
      .join(".");
  }

  /**
   * A recorded number, faked consistently (the same number gives the same fake everywhere) with the same
   * number of digits and decimals: an integer of three or more digits under an id key (`id`, `userId`,
   * `orderNumber`), any other integer of four or more digits (an account number, a salary) and any decimal
   * (a balance, a price). Small integers (counts, pages, flags, quantities) stay, so the mock still pages
   * and counts like the API.
   */
  private number(value: number, key?: string): number {
    if (!Number.isFinite(value)) return value;
    const abs = Math.abs(value);
    const text = String(abs);
    if (/e/i.test(text)) return value;
    const [int = "", frac = ""] = text.split(".");
    const idKey = !!key && ID_KEY_WORDS.has(words(key).at(-1) ?? "");
    if (!frac && int.length < (idKey ? 3 : 4)) return value;
    const fakeDigits = (d: string) => (d ? this.fake(d).replace(/\D/g, "0").padStart(d.length, "0").slice(0, d.length) : d);
    // Keep the first digit non-zero so the fake has the recorded magnitude.
    let fi = fakeDigits(int);
    if (int.length > 1 && fi[0] === "0") fi = String((Number(int[0]) % 9) + 1) + fi.slice(1);
    let out = Number(frac ? `${fi}.${fakeDigits(frac)}` : fi);
    // A decimal put together from two fakes can still be another recorded number: draw its fraction again.
    for (let k = 1; frac && this.known(String(out)) && k < 32; k++) out = Number(`${fi}.${fakeDigits(frac + "x" + k).slice(0, frac.length)}`);
    return Number.isFinite(out) && !this.known(String(out)) ? out * Math.sign(value) : 0;
  }

  /** @param inRecord the value is a field of a person's record (an object with contact fields). */
  json(value: unknown, key?: string, depth = 0, inPersonal = false, inRecord = false): unknown {
    if (depth > 64) return null;
    // A calendar date in a person's record (born, joined, visit day) is personal; timestamps stay.
    if (inRecord && typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) return "1970-01-01";
    const personal = inPersonal || (!!key && (isContactName(key) || isPersonalName(key)));
    if (key && isSensitiveName(key) && (value === null || typeof value !== "object")) return typeof value === "string" ? REDACTED : typeof value === "number" ? 0 : value;
    if (typeof value === "string") return idKeyName(key) && !DATEISH.test(value) && !isEmail(value) && value.length >= 3 ? this.fake(value) : this.string(value, personal, key);
    if (typeof value === "number") {
      if (personal) return 0;
      return this.number(value, key);
    }
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map((v) => this.json(v, key, depth + 1, personal, inRecord));
    const out: Record<string, unknown> = {};
    const entries = Object.entries(value);
    const record = entries.some(([k, v]) => (typeof v === "string" || typeof v === "number") && isContactName(k));
    // A dictionary keyed by data (any key an email, id or username, or every key of
    // same-shaped entries recorded as data): every key is data.
    const sig = (v: unknown) => (isObject(v) ? Object.keys(v as object).sort().join(",") : Array.isArray(v) ? "[]" : typeof v);
    const keys = entries.map(([k]) => k);
    const structured = new Set(entries.filter(([, v]) => typeof v === "object" && v !== null).map(([k]) => k));
    const dict =
      dataKeysOf(keys, (k) => structured.has(k)).length > 0 ||
      entries.some(([k]) => isEmail(k) || this.identity?.(k) || this.alias?.(k) || this.value?.(k) || (isDataKey(k) && !!this.recorded?.(k))) ||
      (entries.length >= 2 && entries.every(([k, v]) => this.recorded?.(k) && !this.label?.(k) && sig(v) === sig(entries[0]![1])));
    // A dictionary by its compound keys (`okilic#EUW`, `user:zkaya`): their parts that name things stay.
    const joined = !dict && keys.some(isCompoundKey) && (keys.some((k) => this.dictionaryKey?.(k)) || compoundDataKeys(entries.map(([k, v]) => [k, valueForm(v)] as const), this.word).length > 0);
    for (const [k, v] of entries) setOwn(out, dict ? (isEmail(k) ? this.fakeEmail(k) : this.fake(k)) : joined ? this.joinedKey(k) : this.compoundKey(k), this.json(v, k, depth + 1, personal && isObject(v), record));
    return out;
  }

  /**
   * A property name that holds a recorded identity or email as one of its parts (`user:mdemir`,
   * `oguz.kilic@corp.example:prefs`, `mdemir/dotfiles`, `draft:ece_kaya`): those parts are faked, the rest
   * of the key stays. Other keys are returned unchanged.
   */
  compoundKey(k: string): string {
    if (!this.identity || k.length > 200) return k;
    let out = k.replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, (e) => (isEmail(e) ? this.fakeEmail(e) : e));
    const parts = out.split(/([:/|#=@+~,;]|[._-])/);
    // Runs of up to four word pieces with their separators: ece_kaya as well as mdemir.
    for (let i = 0; i < parts.length; i += 2) {
      for (let n = 4; n >= 1; n--) {
        const end = i + 2 * (n - 1);
        if (end >= parts.length) continue;
        const run = parts.slice(i, end + 1).join("");
        if (!run || run.length < 3 || !this.identity(run)) continue;
        parts[i] = this.fake(run);
        for (let j = i + 1; j <= end; j++) parts[j] = "";
        i = end;
        break;
      }
    }
    out = parts.join("");
    return out;
  }

  /** A key of a dictionary with compound keys: the identities in it and every part that doesn't name a thing are faked. */
  private joinedKey(k: string): string {
    const kept = new Set<string>();
    const named = this.compoundKey(k);
    // What compoundKey just made up is no word either, but needs no second fake.
    if (named !== k) for (const p of named.split(/[^\p{L}\p{M}\p{Nd}_\-\s'’]+/u)) if (!k.includes(p)) kept.add(p);
    return mapDataParts(named, (p) => (kept.has(p) ? p : this.fake(p)), this.word);
  }

  /**
   * Property names are never changed — the mock must keep the JSON shape.
   * Only keys that are themselves data (an email, an id, a username used as
   * a dictionary key) are replaced.
   */
  key(k: string): string {
    if (isEmail(k)) return this.fakeEmail(k);
    if (isDataKey(k) || this.identity?.(k) || this.alias?.(k)) return this.fake(k);
    return k;
  }

  string(v: string, personal = false, key?: string): string {
    if (isSecretValue(v)) return REDACTED;
    if (DATEISH.test(v)) return personal ? v.replace(/^\d{4}-\d{2}-\d{2}/, "1970-01-01") : v;
    if (isEmail(v)) return this.fakeEmail(v);
    if (/^https?:\/\//i.test(v)) {
      if (personal) return REDACTED;
      try {
        const u = new URL(v);
        u.search = "";
        u.hash = "";
        u.username = "";
        u.password = "";
        // A host named after a user (mdemir.github.io, oguz-kilic.dev): fake that label.
        if (!this.keptHost?.(u.hostname.toLowerCase())) {
          const labels = u.hostname.split(".");
          u.hostname = labels.map((l, i) => (i < labels.length - 1 && l.length >= 3 && this.known(l) ? this.fake(l).toLowerCase() : l)).join(".");
        }
        u.pathname = this.path(u.pathname);
        return u.toString();
      } catch {
        return REDACTED;
      }
    }
    // The API's own relative links ("/v1/customers?page=2"): the same rules as a URL's path.
    if (/^\/[^\s]*$/.test(v) && !v.startsWith("//")) return personal ? REDACTED : this.path(withoutQueryOrHash(v));
    // IP addresses become documentation addresses (RFC 5737 / 3849).
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v)) return `192.0.2.${(Number.parseInt(this.fake(v).replace(/\D/g, "").slice(0, 3) || "1", 10) % 254) + 1}`;
    if (/^[0-9a-f]{0,4}(:[0-9a-f]{0,4}){2,7}$/i.test(v) && v.includes("::") || /^[0-9a-f]{1,4}(:[0-9a-f]{1,4}){7}$/i.test(v)) return "2001:db8::" + (this.fakes.size + 1).toString(16);
    const idLike = IDISH.test(v) && /\d/.test(v);
    const identity = this.identity?.(v) ?? false;
    // A username is personal whatever it looks like ("chiara50" too); other recorded values unless they are ids.
    if (!personal && (identity || (!idLike && this.recorded?.(v)))) personal = true;
    if (personal) {
      if (isPhone(v) || /\d{4,}/.test(v)) return REDACTED;
      // One word (a username, a first name): a distinct fake, so list items stay distinct.
      return /\s/.test(v.trim()) ? lorem(v) : this.fake(v);
    }
    if (v === "") return v;
    // Vocabulary stays only under technical keys (status, type, currency, brand,
    // protocol…): a lone word under "category" or "tag" can be a diagnosis.
    // A bare string (a top-level array item, a lone JSON string) has no key to vouch for it.
    const technical = key !== undefined && TECHNICAL_KEY.test(words(key).pop() ?? "");
    if (VOCAB.test(v) || /^[a-z]{2,8}\d{1,3}$|^[A-Z]{2,6}\d{1,3}$/.test(v)) return technical ? v : this.fake(v);
    // Type names under a discriminator ("__typename": "Product", "type": "OrganizationMember").
    if (key !== undefined && DISCRIMINATOR_KEY.test(words(key).pop() ?? "") && /^[A-Z][a-z]+(?:[A-Z][a-z0-9]*)*$/.test(v)) return v;
    // Times, opening hours, decimal amounts sent as strings: "09:00-18:00", "19.99".
    if (/^\d{1,2}:\d{2}(:\d{2})?(\s*[-–]\s*\d{1,2}:\d{2}(:\d{2})?)?$/.test(v) || /^-?\d{1,6}\.\d{1,2}$/.test(v)) return v;
    if (isPhone(v)) return REDACTED;
    if (IDISH.test(v) && (/\d/.test(v) || /^[0-9a-f-]{8,}$/i.test(v))) return this.fake(v);
    if (/\d{6,}/.test(v) || /AKIA|[?&](sig|signature|token|key)=/i.test(v)) return REDACTED;
    return lorem(v);
  }

  /** URL path: ids and anything recorded as data (a username in /in/oguz-c) are faked; versions stay. */
  private path(pathname: string): string {
    return pathname
      .split("/")
      .map((s) => {
        let d = s;
        try {
          d = decodeURIComponent(s);
        } catch {
          /* keep */
        }
        if (/^v\d+(\.\d+)*$/i.test(d)) return s;
        // Keep the file extension: a fake avatar is still a .jpg.
        const ext = d.match(/\.[A-Za-z0-9]{1,5}$/)?.[0] ?? "";
        if ((/\d/.test(d) && IDISH.test(d)) || this.known(d) || /@|\s/.test(d)) return this.fake(d.slice(0, d.length - ext.length).replace(/[^A-Za-z0-9._-]/g, "")) + ext;
        // A recorded name inside a file name: avatars/mehmet.yilmaz.png, mehmet.yilmaz_avatar.jpg.
        const named = this.fileStem(d.slice(0, d.length - ext.length));
        return named === undefined ? s : named + ext;
      })
      .join("/");
  }

  /**
   * The file stem with the runs of pieces that spell a recorded value faked
   * ("mehmet.yilmaz_avatar" → "xkqrtb.pmnvcz_avatar"), or undefined if none does.
   */
  private fileStem(stem: string): string | undefined {
    if (stem.length >= 3 && this.known(stem)) return this.fake(stem);
    const parts = stem.split(/([._-]+)/);
    if (parts.length < 3) return undefined;
    let changed = false;
    const out: string[] = [];
    for (let i = 0; i < parts.length; i += 2) {
      // The longest run starting here that is a recorded value.
      let end = -1;
      // (A recorded value spans a few pieces, not hundreds: bounded, so a long run of short pieces
      // costs linear time, not cubic.)
      for (let j = Math.min(parts.length - 1, i + 2 * (MAX_STEM_PIECES - 1)); j >= i && end < 0; j -= 2) {
        const run = parts.slice(i, j + 1).join("");
        if (run.length >= 3 && this.known(run)) end = j;
      }
      if (end < 0) {
        out.push(parts[i]!, parts[i + 1] ?? "");
        continue;
      }
      out.push(this.fake(parts.slice(i, end + 1).join("")), parts[end + 1] ?? "");
      changed = true;
      i = end;
    }
    return changed ? out.join("") : undefined;
  }

  /** A path parameter's value is an identifier by definition: always a fake (small numbers and dates stay). */
  id(v: string): string {
    // A path parameter is an id: three or more digits are a record's id (as under an id key), so faked.
    if (DATEISH.test(v) || /^\d{1,2}$/.test(v)) return v;
    if (isEmail(v) || /\s/.test(v)) return this.string(v);
    return this.fake(v);
  }

  /** Same-shape fake: letters stay letters, digits stay digits, separators and a short alphabetic prefix stay. */
  fake(v: string): string {
    let f = this.fakes.get(v);
    if (f !== undefined) return f;
    // Keep a short type prefix ("usr_", "ord-") only when an id follows it, never a name ("ingrid_…").
    // Stripe-style base62 ids (cus_NffrFeUfNV2Hib) may have a single digit or none: mixed case says "id".
    let prefix = v.match(/^[a-z]{1,4}[_-](?=(?:[A-Za-z]*\d){2}|(?=[A-Za-z0-9]*[A-Z])(?=[A-Za-z0-9]*[a-z])[A-Za-z0-9]{10,}$)|^[A-Za-z]{1,4}[_-](?=(?:[A-Za-z]*\d){2})/)?.[0] ?? "";
    // ...unless the prefix is itself recorded (a Jira project key: PROJ-12 for project PROJ).
    if (prefix && this.known(prefix.slice(0, -1))) prefix = "";
    let h = 2166136261;
    for (const b of this.salt) h = Math.imul(h ^ b, 16777619);
    for (let i = 0; i < v.length; i++) h = Math.imul(h ^ v.charCodeAt(i), 16777619);
    const next = () => {
      h ^= h << 13;
      h ^= h >>> 17;
      h ^= h << 5;
      return h >>> 0;
    };
    const rest = v.slice(prefix.length);
    // Tested once: inside the loop it rescanned the whole value for every character (quadratic).
    const hex = /^[0-9a-f-]+$/i.test(v);
    const draw = () =>
      [...rest]
        .map((ch, i) => {
          if (/[0-9]/.test(ch)) return String((next() % 9) + (i === 0 ? 1 : 0));
          if (/[a-f]/.test(ch) && hex) return "abcdef"[next() % 6]!;
          if (/[a-z]/.test(ch)) return String.fromCharCode(97 + (next() % 26));
          if (/[A-Z]/.test(ch)) return String.fromCharCode(65 + (next() % 26));
          // Outside ASCII: letters, marks and digits of every script ("Ölçü", "王小明", "٤٢").
          return ch.charCodeAt(0) < 0x80 ? ch : fakeChar(ch, i === 0, next);
        })
        .join("");
    // Drew the recorded value itself: draw again from the same stream. Never derive the
    // fake from the recorded value (reversing it kept it readable and broke its shape).
    // Nor another recorded value: a short fake (`482` for `105`) can land on a different recorded id by chance,
    // and the leak guard would then report it (and the mock would serve a real value as a fake).
    let body = draw();
    for (let tries = 0; (body === rest || this.known(prefix + body)) && tries < 32; tries++) body = draw();
    // Still the recorded value (only separators, or a very unlucky run): bump the first digit or letter.
    // This bump is still derived from the recorded value, but it only runs after 9 draws in a row
    // all returned it, which is next to impossible for any value with a digit or letter in it.
    if (body === rest) body = body.replace(/[0-9a-zA-Z]/, (c) => (/\d/.test(c) ? String((Number(c) + 1) % 10) : c === "z" ? "a" : c === "Z" ? "A" : String.fromCharCode(c.charCodeAt(0) + 1)));
    f = prefix + body;
    this.fakes.set(v, f);
    return f;
  }

  private fakeEmail(v: string): string {
    return `user.${this.fake(v.toLowerCase()).replace(/[^a-z0-9]/gi, "").slice(0, 6).toLowerCase()}@example.com`;
  }
}

/**
 * Unicode general categories a fake replaces outside ASCII: letters, marks
 * (vowel signs, combining accents) and numbers. Punctuation, symbols and
 * spaces are structure and stay.
 */
const FAKED_CATEGORIES = ["Nd", "Lu", "Ll", "Lt", "Lm", "Lo", "Mn", "Mc", "Me", "Nl", "No"].map((c) => [c, new RegExp(`^\\p{${c}}$`, "u")] as const);

/**
 * A character other than `ch` of the same Unicode category, for a character
 * outside ASCII; `ch` itself if it is not a letter, mark or number. A decimal
 * digit becomes another digit of its own set (٤ → ٧, never ٤; never a leading
 * zero). A letter or mark becomes one drawn uniformly from the run of code
 * points of its category around it (Lo → Lo, Ll → Ll). The fake keeps its
 * shape, and usually its script: a run is mostly one script's letters, but it
 * can cross a block edge ("И" may become Greek "Ͽ"). A uniform draw says
 * nothing about which character was recorded (a draw from near neighbours
 * would narrow a surname down to a handful). Judged by category, not by a
 * list of scripts.
 */
function fakeChar(ch: string, first: boolean, next: () => number): string {
  const re = FAKED_CATEGORIES.find(([, r]) => r.test(ch))?.[1];
  if (!re) return ch;
  const cp = ch.codePointAt(0)!;
  if (re === FAKED_CATEGORIES[0]![1]) {
    // Decimal digits come in runs of ten (0–9), and runs can be adjacent: count back to the first.
    let start = cp;
    while (cp - start < 10 * 64 && re.test(String.fromCodePoint(start - 1))) start--;
    const value = (cp - start) % 10;
    const choices = [...Array(10).keys()].filter((d) => d !== value && !(first && d === 0));
    return String.fromCodePoint(cp - value + choices[next() % choices.length]!);
  }
  const [lo, hi] = categoryRun(cp, re);
  if (hi > lo) {
    const c = lo + (next() % (hi - lo));
    return String.fromCodePoint(c >= cp ? c + 1 : c);
  }
  // Alone in its run (cased alphabets alternate Ş ş Š š; modifier letters stand alone): one of
  // the nearest characters of its category.
  const near = nearest(cp, re);
  if (near.length) return String.fromCodePoint(near[next() % near.length]!);
  // None within reach (a lone fraction or modifier sign): ASCII of the same kind, still never `ch`.
  if (/^\p{N}$/u.test(ch)) return String((next() % 9) + 1);
  return String.fromCharCode((/^\p{Lu}$/u.test(ch) ? 65 : 97) + (next() % 26));
}

const NEAREST = new Map<number, number[]>();

/** Up to 32 code points of `re`'s category nearest to `cp` (outside ASCII, at most 1,024 away), memoised. */
function nearest(cp: number, re: RegExp): number[] {
  let out = NEAREST.get(cp);
  if (out) return out;
  out = [];
  for (let d = 1; d <= 1024 && out.length < 32; d++) {
    for (const c of [cp - d, cp + d]) if (c >= 0x80 && c <= 0x10ffff && !(c >= 0xd800 && c <= 0xdfff) && re.test(String.fromCodePoint(c))) out.push(c);
  }
  if (NEAREST.size > 5000) NEAREST.clear();
  NEAREST.set(cp, out);
  return out;
}

/** Runs found so far: a long text in one script reads its block once, not once per character. */
const RUNS: [lo: number, hi: number, re: RegExp][] = [];
const MAX_RUN_REACH = 4096;

/** The contiguous code points around `cp` (outside ASCII, at most 4,096 each way) that `re` matches. */
function categoryRun(cp: number, re: RegExp): [number, number] {
  for (const [lo, hi, r] of RUNS) if (r === re && cp >= lo && cp <= hi) return [lo, hi];
  let lo = cp;
  let hi = cp;
  while (cp - lo < MAX_RUN_REACH && lo - 1 >= 0x80 && re.test(String.fromCodePoint(lo - 1))) lo--;
  while (hi - cp < MAX_RUN_REACH && hi + 1 <= 0x10ffff && re.test(String.fromCodePoint(hi + 1))) hi++;
  if (RUNS.length < 512) RUNS.push([lo, hi, re]);
  return [lo, hi];
}

/** Keys whose value names a type: "__typename": "Product", "kind": "OrganizationMember". */
const DISCRIMINATOR_KEY = /^(type|typename|kind|object|class|entity|resource|model)$/;

// Not here: keys whose value is as often a person as a word (target, source, result, event,
// operation, outcome, op): {"target": "oguz.kilic"}, a JSON-RPC {"result": "zkaya"}.
const TECHNICAL_KEY =
  /^(status|state|type|kind|role|level|tier|mode|stage|phase|priority|severity|method|currency|unit|format|variant|plan|visibility|sort|order|direction|channel|platform|action|locale|lang|language|country|size|interval|period|frequency|permission|access|strategy|availability|environment|env|brand|network|scheme|protocol|proto|mime|encoding|algorithm|algo|codec|version|provider|color|colour|theme|icon|align|position|layout|style|rel|lifecycle|code|error|err|errcode|object|typename)$/;

function idKeyName(key: string | undefined): boolean {
  if (!key) return false;
  const w = words(key);
  return ["id", "ids", "uuid", "guid", "number", "no", "nr", "num", "ref", "reference", "sku", "serial"].includes(w[w.length - 1] ?? "");
}

const LOREM = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua".split(" ");

/** Placeholder text with the same number of words and the same capitalisation: "Trail Pro" → "Lorem Ipsum". */
export function lorem(v: string): string {
  const parts = v.trim().split(/\s+/).slice(0, 40);
  const out = parts.map((w, i) => {
    const word = LOREM[i % LOREM.length]!;
    const tail = w.match(/[.,;:!?)]+$/)?.[0] ?? "";
    const letters = w.replace(/[^A-Za-z]/g, "");
    if (letters.length > 1 && letters === letters.toUpperCase()) return word.toUpperCase() + tail;
    return (/^[A-ZÀ-Þ]/.test(w) ? word[0]!.toUpperCase() + word.slice(1) : word) + tail;
  });
  return out.join(" ") + (v.trim().split(/\s+/).length > 40 ? " …" : "");
}

function isObject(v: unknown): boolean {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Header names that are always stripped from anything we output. */
export function isSensitiveHeader(name: string): boolean {
  const n = name.toLowerCase();
  return n === "cookie" || n === "set-cookie" || n === "authorization" || n === "proxy-authorization" || isSensitiveName(n);
}
