/**
 * Leak guard.
 *
 * Before anything is generated, the values the capture recorded are collected
 * into a {@link Taint} set: request and response bodies (JSON, forms, multipart
 * fields, CSV, XML / HTML and JSON in a page's scripts, NDJSON and server-sent
 * events), query strings, request headers, response headers other than the
 * ones that describe the response, cookies, Basic credentials and WebSocket
 * text frames — of the calls generated from and, as evidence only, of the
 * requests the filter drops (trackers, pages, other hosts; not static assets),
 * whose value-like path segments count too. The pipeline consults it while deciding what may become
 * code (a path literal, an enum, a property name, a default header…), and
 * after generation every output — client.ts, openapi.json, the chat prompt,
 * MCP responses, `inspect --json` — is scanned against it.
 *
 * Only values that look like *data* are collected: identifiers with digits,
 * emails, phone numbers, long numbers, free text, URLs with query strings,
 * and anything stored under a personal or secret-sounding key. Plain
 * vocabulary ("shipped", "price_asc", "USD") and version strings are not data:
 * they are what enums and headers are made of.
 */
import type { Exchange } from "./har.js";
import { isObject, NOT_JSON, parseJson } from "./har.js";
import { graphqlLiteralMatches, quotedStrings, replacePercentRuns, trimDotsDashesTildes } from "./linear.js";
import { compoundDataKeys, isCompoundKey, valueForm, type ValueForm } from "./keys.js";
import { dataKeysOf, isContactName, isDataKey, isEmail, isOrderingKey, isPersonalName, isPersonalNameWord, isSecretValue, isSensitiveName, Scrubber } from "./redact.js";
import { singular, words } from "./words.js";

export interface Taint {
  /** Lower-cased recorded values that look like data. */
  values: Set<string>;
  /** Identifier forms ("oguz@kilic.dev" → "oguzkilicdev") of id-like or personal values. */
  aliases: Set<string>;
  /** Hosts and origins the capture talked to: they are meant to appear in the output. */
  allowed: Set<string>;
  /**
   * Values the capture uses to name a person or a tenant — under `login`,
   * `username`, `owner`, `author`, `from`, … or in `x-user` / `x-tenant`
   * headers — whatever they look like ("okilic", "oguzs-clinic").
   */
  identities: Set<string>;
  /** Identifier forms of the identities ("ecekaya" for "ece_kaya"): the same name with other separators. */
  identityForms: Set<string>;
  /**
   * One-word names of things — a category, a plan, a repository — recorded
   * only under a `name`-like key of an object that doesn't describe a person.
   * The generator treats them as data (no enum member, no dictionary key, no
   * path literal where a member id belongs), but finding one in the output is
   * not a leak: "Books" the category and `/api/books` the endpoint are both vocabulary.
   */
  labels: Set<string>;
  /**
   * The words of recorded personal names ("zeynep" and "ak" of "Zeynep Ak" under
   * `fullName`), lower-cased, also without diacritics. Never vocabulary: a word
   * of a person's name is not an enum member and the mock fakes it.
   */
  nameParts: Set<string>;
  /**
   * Values recorded under a secret-carrying key (`token`, `password`, `apiKey`…), lower-cased. A secret is
   * never vocabulary: a property named like one is the secret itself, even if it is the object's only key.
   */
  secrets: Set<string>;
  /**
   * The identities known only from weak evidence (a plain word under `from` / `to` / `by`, a mailbox's local
   * part). They are still identities for the scanner and the mock, but not evidence enough to turn a path
   * segment into a parameter on their own: `{"returnTo":"cart"}` doesn't make `/cart/items` a member path.
   */
  weakIdentities: Set<string>;
  /**
   * Compound keys of the capture's dictionaries that aren't made of naming words (`okilic#euw`, `zkaya/home`,
   * see keys.ts), lower-cased. An object with one of them is a dictionary wherever it is seen.
   */
  dictionaryKeys: Set<string>;
  /** Words of the property names of the generated calls' records: a compound key made of them can be a name. */
  propertyWords: Set<string>;
  /** The paths of the generated calls, lower-cased: a key that is one of the app's own routes is no evidence. */
  routes: string;
  /** The JSON-RPC methods of the generated calls, lower-cased: the client sends them, so neither is a key that is one. */
  methods: Set<string>;
}

export function emptyTaint(): Taint {
  return { values: new Set(), aliases: new Set(), allowed: new Set(), identities: new Set(), identityForms: new Set(), labels: new Set(), nameParts: new Set(), secrets: new Set(), weakIdentities: new Set(), dictionaryKeys: new Set(), propertyWords: new Set(), routes: "", methods: new Set() };
}

const IDENTITY_WORDS = new Set(
  (
    "login username user handle nickname nick owner author by sender from recipient to assignee assignees member members uid screenname account tenant org organization workspace team customer creator reporter " +
    // People in a role: they hold a username as often as an object.
    "reviewer reviewers approver approvers requester submitter editor organizer organiser invitee inviter participant participants attendee attendees follower followers friend friends actor maintainer contributor collaborator commenter uploader buyer seller mention mentions " +
    // The same roles in Turkish, German, Spanish and French (the languages of the personal-key pools).
    "kullanici kullanıcı kullaniciadi kullanıcıadı sahip sahibi yazar gonderen gönderen alici alıcı uye üye hesap " +
    "benutzer benutzername nutzer nutzername anmeldename besitzer eigentuemer eigentümer verfasser absender empfaenger empfänger mitglied konto " +
    "usuario usuarios autor propietario dueno dueño remitente destinatario miembro cuenta apodo " +
    "utilisateur pseudo auteur proprietaire propriétaire expediteur expéditeur destinataire membre compte"
  ).split(" "),
);

/** Identity keys that are as often navigation or ordering as a person: `from`, `to`, `by`. */
const WEAK_IDENTITY_KEYS = new Set(["from", "to", "by"]);

/** Id keys whose value is as often a word as an id: `ref=main`, `number=one`. */
const WEAK_ID_WORDS = new Set(["ref", "reference", "number", "no", "nr", "num"]);

/** Placeholder and role words ("owner", "member", "reviewer"): never a person's name on their own. */
const COMMON = new Set([
  ..."admin root system guest anonymous unknown none null true false default user users public private test demo example".split(" "),
  ...IDENTITY_WORDS,
]);

/** An email local part that names a role or a mailbox, not a person: never an identity on its own. */
const ROLE_MAILBOX = new Set(
  "info support noreply no-reply donotreply do-not-reply help helpdesk contact sales billing hello hi team jobs careers press media abuse security privacy legal postmaster webmaster hostmaster mailer-daemon notifications notification newsletter marketing feedback bugs issues".split(
    " ",
  ),
);

/** Does this key (or header name) hold an identity: a user, an author, a tenant? */
const IDENTITY_KEY_CACHE = new Map<string, boolean>();

export function isIdentityKey(key: string | undefined): boolean {
  if (!key) return false;
  let r = IDENTITY_KEY_CACHE.get(key);
  if (r === undefined) {
    r = identityKey(key);
    if (IDENTITY_KEY_CACHE.size > 5000) IDENTITY_KEY_CACHE.clear();
    IDENTITY_KEY_CACHE.set(key, r);
  }
  return r;
}

function identityKey(key: string): boolean {
  const w = words(key.replace(/^x-/, ""));
  const last = w[w.length - 1] ?? "";
  // sort_by, order_by, group_by name a field to order by, not a person.
  if (isOrderingKey(key)) return false;
  if (IDENTITY_WORDS.has(last)) return true;
  // userName, ownerLogin, tenantSlug, authorHandle, teamSlug, kullaniciAdi
  return w.length >= 2 && IDENTITY_WORDS.has(w[w.length - 2]!) && ["name", "login", "slug", "handle", "key", "adi", "adı", "nombre", "nom"].includes(last);
}

/** Actions done by or to a person: `assignedTo`, `createdBy`, `sentFrom` name one. */
const PERSON_ACTIONS = new Set(
  "assigned created updated modified edited changed sent owned reviewed approved rejected invited shared requested submitted deleted removed posted uploaded added closed opened merged signed written authored published followed liked blocked managed delegated escalated transferred forwarded referred reported resolved verified confirmed cancelled canceled booked paid purchased sold handled checked mentioned replied commented messaged".split(
    " ",
  ),
);

/**
 * A key ending in `from`, `to` or `by` whose value is as often a word of the app as a person: the bare word,
 * or a route, field or source (`returnTo`, `redirect_to`, `sortedBy`, `poweredBy`, `importedFrom`). A key whose
 * first part is an action done by a person (`assignedTo`, `createdBy`) is a strong identity key.
 */
function weakIdentityKey(key: string | undefined): boolean {
  if (!key) return false;
  const w = words(key.replace(/^x-/, ""));
  if (!w.length || !WEAK_IDENTITY_KEYS.has(w[w.length - 1]!)) return false;
  if (w.length === 1) return true;
  const before = w[w.length - 2]!;
  return !PERSON_ACTIONS.has(before) && !IDENTITY_WORDS.has(before);
}

/** A key that is only `ref`, `number`, `no`…: not `reservationRef` or `orderNumber`, which name a record. */
function weakIdKey(key: string | undefined): boolean {
  if (!key) return false;
  const w = words(key);
  return w.length === 1 && WEAK_ID_WORDS.has(w[0]!);
}

/**
 * Shaped like an identifier rather than a word: three or more digits,
 * a prefixed id, an UPPERCASE code with digits, an email or a phone number.
 * "ord-77314", "C07QW9XHK", "usr_8f3k2l9x" yes; "oauth2", "ipv4", "covid19", "v2" no.
 */
export function isIdShaped(value: string): boolean {
  const v = value.trim();
  if (v.length < 4 || VERSIONISH.test(v) || /^v\d+$/i.test(v)) return false;
  if (isEmail(v) || (PHONE.test(v) && digitCount(v) >= 7)) return true;
  // Issue keys: an upper-case project key and a number (PROJ-7, AB-12).
  if (/^[A-Z][A-Z0-9]{1,9}-\d+$/.test(v)) return true;
  if (/^[a-z]+\d{1,2}[a-z]*$/i.test(v) && !/^[A-Z0-9]+$/.test(v)) return false;
  // Digits of any script: "٠٥٣٢١٢٣٤٥٦٧" and "１２３４" are numbers too.
  if (digitCount(v) >= 3) return true;
  if (/^[A-Za-z]{1,6}[_-](?=[A-Za-z0-9]*\d)[A-Za-z0-9]{5,}$/.test(v)) return true;
  if (looksRandom(v)) return true;
  return /^[A-Z0-9]{6,}$/.test(v) && /\d/.test(v) && /[A-Z]/.test(v);
}

/**
 * Letter pairs that are rare inside words: under 1 in 20,000 of the pairs in the
 * identifiers and English of TypeScript's own declaration files (lib.*.d.ts,
 * @types/node), minus pairs common in Turkish, German, Spanish and French
 * words ("ji", "ko", "uk"…). Random letters land on one of them almost half the time.
 */
const RARE_BIGRAMS = new Set(
  (
    "aj aq az bb bd bf bg bh bk bm bn bq bv bw bx bz cf cg cj cn cq cv cw cx cz dc dj dk dm dq dt dv dw dx dz ek " +
    "ez fb fg fh fj fk fm fp fq fv fw fx fz gb gd gf gj gk gp gq gw gx gy gz hb hc hd hf hg hh hj hk hl hn hp hq " +
    "hv hw hx hz iu iw jb jc jd jf jg jh jj jk jl jm jn jo jp jq jr jt ju jv jw jx jy jz kb kc kf kg kh kj kl km " +
    "kq kr kt kv kw kx ky kz lc lh lj lk ln lq lx lz mc md mf mg mh mj mq mr mv mw mx mz nb nj nq nw nx nz oq pb " +
    "pc pf pg pj pm pn pq pw px pz qa qb qc qd qe qf qg qh qi qj qk qm qn qo qp qq qr qs qt qv qw qx qy qz rh rj " +
    "rq rx rz sb sd sg sj sx sz tb tj tk tq tv tz uh uj uo uq uu uv uw vb vc vd vf vg vh vj vk vl vn vp vq vr vs " +
    "vt vu vv vw vx vy vz wb wc wd wf wg wj wk wl wm wp wq wt wu wv wx wy wz xb xd xf xg xh xj xk xl xm xn xo xq " +
    "xr xs xu xv xw xx xz yb yd yf yg yh yj yk yq yr yv yw yx yy yz zb zc zd zf zg zh zj zk zm zn zp zq zr zt zv " +
    "zw zx zy zz"
  ).split(" "),
);

/**
 * Letters only, but random rather than words: a token that happens to have no
 * digit ("KfTqLmZxRwPbNvYc", "dQwUvXyZaBc"), or a code without vowels
 * ("qzxkvbtrplmw", "xkq-bvzt-rmn"). Judged by rare letter pairs and, for mixed
 * case, by how often the case flips. Words, acronyms and camel-case names
 * ("strengths", "XMLHttpRequest", "iOSAppID", "siparisler") are not.
 */
export function looksRandom(value: string): boolean {
  const v = value.trim();
  if (!/^[A-Za-z]+(?:[-_][A-Za-z]+)*$/.test(v)) return false;
  const letters = v.replace(/[-_]/g, "");
  if (letters.length < 8) return false;
  const lower = letters.toLowerCase();
  if (!/[aeiouy]/.test(lower)) return true;
  let pairs = 0;
  let rare = 0;
  for (const part of v.toLowerCase().split(/[-_]/)) {
    for (let i = 1; i < part.length; i++) {
      pairs++;
      if (RARE_BIGRAMS.has(part[i - 1]! + part[i]!)) rare++;
    }
  }
  const share = rare / pairs;
  if (letters === lower || letters === letters.toUpperCase()) return pairs >= 7 && share >= 0.4;
  let flips = 0;
  for (let i = 1; i < letters.length; i++) if (/[A-Z]/.test(letters[i]!) !== /[A-Z]/.test(letters[i - 1]!)) flips++;
  const flipRate = flips / (letters.length - 1);
  const upper = (letters.match(/[A-Z]/g) ?? []).length / letters.length;
  return (
    share >= (letters.length >= 16 ? 0.2 : 0.3) ||
    (flipRate >= 0.4 && share >= 0.15) ||
    // Long, about half upper case, flipping all the time: no camel-case name does that.
    (letters.length >= 20 && flipRate >= 0.3 && upper >= 0.3 && upper <= 0.7)
  );
}

const VERSIONISH = /^v?\d+(\.\d+){1,3}([-+][0-9A-Za-z.-]+)?$/i;
/** Decimal digits of any script (\p{Nd}): Arabic-Indic, Devanagari, full-width… as well as 0-9. */
const PHONE = /^\+?[\p{Nd}\s().-]{7,20}$/u;

/** How many decimal digits, of any script, the value has. */
export function digitCount(v: string): number {
  return (v.match(/\p{Nd}/gu) ?? []).length;
}


const UNCASED_LETTER = /^\p{Lo}$/u;

/**
 * Length for the "long enough to be data" thresholds. A letter without case
 * (\p{Lo}: a logogram, a syllable, a consonant of an abjad) counts twice: in
 * those scripts two or three letters are a whole name ("李娜", "김민준", "علي"),
 * where two or three letters of a cased alphabet are not ("Li", "Ali", "Лев").
 * Judged by Unicode category, so no script is listed; ASCII counts as before.
 */
export function dataLength(v: string): number {
  if (/^[\x00-\x7f]*$/.test(v)) return v.length;
  let n = 0;
  for (const ch of v) n += UNCASED_LETTER.test(ch) ? 2 : 1;
  return n;
}

/** Does this string look like a recorded datum rather than vocabulary? */
export function isDataLike(value: string): boolean {
  const v = value.trim();
  if (dataLength(v) < 4 || v.length > 4000) return false;
  if (VERSIONISH.test(v)) return false;
  if (isEmail(v)) return true;
  if (PHONE.test(v) && digitCount(v) >= 7) return true;
  if (/^https?:\/\//i.test(v)) return /[?#]/.test(v) || /\d{4,}|@/.test(v);
  // A relative path ("/v1/customers") is the API's own structure, unless it carries an id or a query.
  if (/^\/[^\s]*$/.test(v)) return /[?#@]/.test(v) || v.split("/").some((s) => isIdShaped(s) || /\d{4,}/.test(s) || (s.length >= 16 && /\d/.test(s)));
  if (/\s/.test(v)) return v.split(/\s+/).filter(Boolean).length >= 2 && /[\p{L}\p{N}]/u.test(v);
  if (/^-?\p{Nd}{6,}$/u.test(v) || /^-?\p{Nd}+\.\p{Nd}{4,}$/u.test(v)) return true;
  if (dataLength(v) >= 5 && /\p{Nd}/u.test(v) && /\p{L}/u.test(v)) return true;
  if (looksRandom(v)) return true;
  if (isSecretValue(v)) return true;
  return false;
}

/** "oguz@kilic.dev" → "oguzkilicdev", "ord-77314" → "ord77314". */
export function aliasOf(value: string): string {
  return words(value).join("");
}

/** Keys whose values are identifiers: `id`, `orderNumber`, `channelId`, `sourceRef`. */
const KEY_CACHE = new Map<string, number>();

/** 1 = personal key, 2 = id key, 0 = neither (memoised: keys repeat a lot). */
function keyKind(key: string | undefined): number {
  if (!key) return 0;
  let k = KEY_CACHE.get(key);
  if (k === undefined) {
    k = personalKey(key) ? 1 : isIdKey(key) ? 2 : 0;
    if (KEY_CACHE.size > 5000) KEY_CACHE.clear();
    KEY_CACHE.set(key, k);
  }
  return k;
}

export function isIdKey(key: string | undefined): boolean {
  if (!key) return false;
  const w = words(key);
  return ["id", "ids", "uuid", "guid", "number", "no", "nr", "num", "ref", "reference", "sku", "serial"].includes(w[w.length - 1] ?? "");
}

/** Keys whose values are personal no matter what they look like. */
function personalKey(key: string | undefined): boolean {
  return !!key && (isContactName(key) || isPersonalName(key) || isSensitiveName(key) || /birth|national|passport|patient|diagnos/i.test(key));
}

/** `name`, `productName`, `repo_name`: personal only because of the word "name". */
function nameOnlyKey(key: string | undefined): boolean {
  if (!key) return false;
  const w = words(key);
  if (!["name", "names", "title"].includes(w[w.length - 1] ?? "")) return false;
  const rest = w.slice(0, -1).join(" ");
  return !rest || !(isContactName(key) || isPersonalName(rest) || isIdentityKey(key) || isSensitiveName(key) || /birth|national|passport|patient|diagnos/i.test(key));
}

/** A key that holds (part of) a person's name, not their email, phone or address: `firstName`, `familyName`, `nachname`. */
function nameFieldKey(k: string): boolean {
  return (isContactName(k) || isPersonalName(k)) && !nameOnlyKey(k) && !isIdentityKey(k) && !isEmail(k) && isPersonalNameWord(k);
}

/** Keys and collections that hold people: an object under them describes a person. */
export function personWord(word: string | undefined): boolean {
  if (!word) return false;
  const w = singular(word.toLowerCase());
  return isIdentityKey(w) || isPersonalName(w) || /^(people|person|users?|me|self|whoami|viewer|current|profile|account|session|contact|patient|employee|staff|student|friend|follower|participant|attendee|guest)$/.test(w);
}

const PERSON_FIELD = new Map<string, boolean>();

/** A field that says its object is a person: an email, a phone, a login, a birth date (memoised: keys repeat). */
function personField(k: string): boolean {
  let r = PERSON_FIELD.get(k);
  if (r === undefined) {
    r = !nameOnlyKey(k) && (isContactName(k) || isIdentityKey(k) || /birth|national|passport|patient/i.test(k));
    if (PERSON_FIELD.size > 5000) PERSON_FIELD.clear();
    PERSON_FIELD.set(k, r);
  }
  return r;
}

/** Does this object describe a person? A scalar field says so. */
function personObject(obj: Record<string, unknown>): boolean {
  for (const k in obj) {
    const v = obj[k];
    if ((typeof v === "string" || typeof v === "number") && personField(k)) return true;
  }
  return false;
}

/** JWT claims whose value names the token's user. */
const JWT_USER_CLAIMS = new Set(["preferred_username", "username", "user_name", "nickname", "upn", "unique_name", "cognito:username", "login", "email", "name", "given_name", "family_name"]);

export class TaintCollector {
  readonly taint: Taint = emptyTaint();

  /** @param person false when the value sits in an object known not to describe a person. */
  /** @param bare a string with no key at all inside a response the path says describes people. */
  add(value: string, key?: string, person = true, bare = false): void {
    const v = value.trim();
    if (!v || v.length > 4000) return;
    // A JWT (in `Authorization`, a cookie, a body) carries claims about its user in its payload:
    // `preferred_username`, `email`, `name`… are evidence like the same keys in a response.
    if (!this.inJwt && v.includes("eyJ")) this.jwtClaims(v);
    const lower = v.toLowerCase();
    const len = dataLength(v);
    const usable = len >= 3 && !COMMON.has(lower) && !VERSIONISH.test(v);
    if (usable && len >= 4 && key && isSensitiveName(key)) this.taint.secrets.add(lower);
    // Identities: user/tenant names, and string ids ("ACPVVW" under `id`) — whatever they look like, in any script.
    // A route ("/orders", "src/main.ts") is never a name, and a plain word under `ref` or `number` is the
    // app's vocabulary (`ref=main`, `?ref=search`).
    if (usable && (isIdentityKey(key) || keyKind(key) === 2) && !/\s/.test(v) && /\p{L}/u.test(v) && !/^\d{4}-\d{2}/.test(v) && !(!isIdentityKey(key) && /^[A-Z]{2,4}$/.test(v)) && !v.includes("/")) {
      // `from`, `to`, `by` are weak evidence: kept only while the capture doesn't use the word as one of its
      // top-level endpoints, however often it is seen that way.
      if (!(!isIdentityKey(key) && weakIdKey(key) && !/\p{Nd}/u.test(v) && !isDataLike(v))) this.identity(lower, weakIdentityKey(key));
    }
    // An email's local part is often reused as a username elsewhere in the same app
    // ("okilic@corp.example" → "/people/okilic/…"), whatever key the email sat under.
    if (isEmail(v)) {
      const local = lower.slice(0, lower.indexOf("@")).replace(/\+.*$/, "");
      if (local.length >= 3 && !COMMON.has(local) && !ROLE_MAILBOX.has(local) && /[a-z]/.test(local)) {
        this.identity(local, true);
      }
    }
    // An email inside a sentence ("Could not deliver to mehmet.yilmaz@corp.example, mailbox full") is as much
    // evidence as one on its own: each is taken as if recorded alone. Splitting on separators keeps this linear.
    // `mailto:ece@corp.example` passes as one email whose local part is "mailto:ece": it is split too.
    if (v.includes("@")) {
      let n = 0;
      for (const piece of v.split(/[\s,;:()<>[\]{}"'`|=]+/)) {
        const e = piece.replace(/^[.!?*_~-]+|[.!?*_~-]+$/g, "");
        if (e !== v && e.includes("@") && isEmail(e) && ++n <= 32) this.add(e, undefined, person);
      }
    }
    // A bare string in a people collection's response (GET /api/users → ["ece.kaya", "zkaya"]) names a person.
    if (bare && usable && !/\s/.test(v) && v.length <= 64) {
      this.identity(lower);
      if (len >= 4) this.taint.values.add(lower);
      return;
    }
    // A plain word under `ref` or `number` (`?ref=search`, `ref=main`) is the app's vocabulary, not an id.
    // Under `from`, `to` or `by` a plain word is tracked as a weak identity below, not as personal data, so
    // that the capture's own endpoints can rule it out.
    const plainWord = !/\p{Nd}/u.test(v) && !isDataLike(v);
    const wordUnderWeakId = !isIdentityKey(key) && weakIdKey(key) && plainWord;
    const personal = len >= 4 && usable && keyKind(key) !== 0 && !wordUnderWeakId && !(weakIdentityKey(key) && plainWord);
    // A thing's one-word name (a category "Books", a repository "dotfiles"): a label, not personal data.
    if (personal && !person && nameOnlyKey(key) && !/\s/.test(v) && !isDataLike(v)) {
      this.taint.labels.add(lower);
      return;
    }
    if (!personal && !isDataLike(v)) return;
    this.taint.values.add(lower);
    if (personal && (person || !nameOnlyKey(key)) && (isPersonalName(key!) || isContactName(key!))) this.nameParts_(v);
    // Identifier forms catch a value that became a type or method name.
    // Only distinctive values: emails, ids with 3+ digits, personal multi-word names.
    // (Recorded before under a neutral key, ?q=Kerem Okafor, doesn't make it less personal now.)
    if (this.aliased.has(lower)) return;
    const distinctive = isEmail(v) || digitCount(v) >= 3 || (personal && (/\s/.test(v) || isIdentityKey(key)));
    if (!distinctive) return;
    this.aliased.add(lower);
    const a = aliasOf(v);
    if (a.length >= 8) this.taint.aliases.add(a);
  }

  /**
   * A name recorded in parts: sibling fields under personal-name keys
   * (`firstName` + `lastName`, `vorname` + `nachname`…), each one word. An app
   * builds slugs from the parts ("zeynep-kaya", "zeynep_kaya", "zeynepkaya"),
   * so their joins are identities, as the words of a multi-word name are.
   */
  private joinedNames(obj: Record<string, unknown>): void {
    const parts: string[] = [];
    for (const k in obj) {
      const v = obj[k];
      if (typeof v !== "string" || !nameFieldKey(k)) continue;
      const w = v.trim().toLowerCase();
      if (/^\p{L}[\p{L}\p{M}'’]*$/u.test(w) && dataLength(w) >= 2 && !COMMON.has(w)) parts.push(w);
      if (parts.length > 4) return;
    }
    for (let i = 0; i < parts.length; i++)
      for (let j = 0; j < parts.length; j++) {
        if (i === j || parts[i] === parts[j]) continue;
        for (const sep of NAME_JOINS) this.identity(parts[i] + sep + parts[j]);
        const a = aliasOf(parts[i]! + " " + parts[j]!);
        if (a.length >= 8) this.taint.aliases.add(a);
      }
  }

  /** Values whose identifier form was already decided. */
  private aliased = new Set<string>();

  /** The words of a personal name of two to four words ("Zeynep Ak", "Gülşen Öztürk"). */
  private nameParts_(v: string): void {
    const parts = v.split(/\s+/).filter(Boolean);
    if (parts.length < 2 || parts.length > 4 || !parts.every((p) => /^\p{L}[\p{L}'’.-]*$/u.test(p))) return;
    for (const p of parts) {
      const w = p.toLowerCase().replace(/[.'’]+$/, "");
      if (dataLength(w) < 3 || COMMON.has(w)) continue;
      this.taint.nameParts.add(w);
      this.taint.nameParts.add(fold(w));
    }
    // An app builds slugs from the whole name ("ece-kaya", "li_wei", "ayse.oz", "ecekaya"), however
    // short its words: the joins are identities, as for a name recorded in parts (joinedNames).
    const ws = parts.map((p) => p.toLowerCase().replace(/[.'’]+$/, "")).filter((w) => dataLength(w) >= 2);
    if (ws.length !== parts.length || ws.every((w) => COMMON.has(w))) return;
    for (const list of [ws, ws.map(fold)]) {
      for (const sep of NAME_JOINS) {
        this.identity(list.join(sep));
        if (list.length > 2) this.identity(list[0]! + sep + list[list.length - 1]!);
      }
    }
  }

  /**
   * Identities known only from weak evidence: an email's local part (cart@supplier.example) or a value under
   * `from`, `to` or `by` ({"from":"search"}). See the end of collectTaint.
   */
  readonly weakOnly = new Set<string>();
  /** Identities seen at least once from strong evidence: weak evidence never demotes them. */
  private readonly strong = new Set<string>();

  /** @param weak the evidence is weak (see weakOnly); repeating it keeps it weak, strong evidence wins. */
  private identity(lower: string, weak = false): void {
    if (!weak) {
      this.strong.add(lower);
      this.weakOnly.delete(lower);
    } else if (!this.strong.has(lower)) this.weakOnly.add(lower);
    if (this.taint.identities.has(lower)) return;
    this.taint.identities.add(lower);
    const form = aliasOf(lower);
    if (form.length >= 5 && /[._\-]/.test(lower)) this.taint.identityForms.add(form);
  }

  /** Always data, whatever it looks like (inline GraphQL values, identity headers). */
  addAlways(value: string, identity = false, weak = false): void {
    const v = value.trim();
    const lower = v.toLowerCase();
    if (dataLength(v) < 3 || COMMON.has(lower) || VERSIONISH.test(v)) return;
    if (identity) this.identity(lower, weak);
    // A plain word under `from` / `to` / `by` is a weak identity only, as in a REST body: the capture's own
    // endpoints can rule it out.
    if (weak && !/\p{Nd}/u.test(v) && !isDataLike(v)) return;
    if (dataLength(v) >= 4) this.taint.values.add(lower);
  }

  addNumber(n: number, key?: string): void {
    if (Number.isInteger(n) && Math.abs(n) < 1000 && !key) return;
    const s = String(n);
    const digits = s.replace(/[-.]/g, "").length;
    // Under an id key (`id`, `userId`, `orderNumber`…) an integer of three or more digits is a record's id.
    const idValue = keyKind(key) === 2 && Number.isInteger(n) && digits >= 3;
    if (digits >= 6 || idValue || (s.length >= 4 && keyKind(key) === 1)) this.taint.values.add(s);
  }

  private inJwt = false;

  /** Where the JSON now being read comes from: one endpoint's request or response. */
  site = "";
  /** Is it part of a call the client is generated from? Only those give {@link Taint.propertyWords}. */
  generated = false;

  /** superjson annotations: their keys are paths, not names (see {@link noteKeys}). */
  private readonly paths = new WeakSet<object>();

  /** Objects with compound keys, by the place they were seen in: the keys of all samples together are the evidence. */
  private readonly compound = new Map<string, Map<string, { kinds: Set<string>; fields: Set<string> }>>();

  /** An object's keys, as evidence for {@link compoundKeys}. */
  private noteKeys(value: object, key: string | undefined, depth: number, dataKeys: ReadonlySet<string>): void {
    // superjson's `{ json: { stats: { since } }, meta: { values: { "stats.since": ["Date"] } } }`: paths into `json`, whose own keys are noted.
    const { json, meta } = value as { json?: unknown; meta?: unknown };
    if (isObject(json) && isObject(meta) && isObject(meta.values) && Object.keys(meta.values).every((p) => leadsInto(json, p))) this.paths.add(meta.values);
    if (this.paths.has(value)) return;
    const entries = Object.entries(value);
    if (entries.some(([k]) => isCompoundKey(k))) {
      const at = `${this.site}\n${depth}\n${key ?? ""}`;
      let seen = this.compound.get(at);
      if (!seen) this.compound.set(at, (seen = new Map()));
      for (const [k, v] of entries) {
        const f = valueForm(v);
        const old = seen.get(k);
        if (old) {
          for (const x of f.kinds) old.kinds.add(x);
          for (const x of f.fields) old.fields.add(x);
        } else if (seen.size < 5000) seen.set(k, { kinds: new Set(f.kinds), fields: new Set(f.fields) });
      }
    }
    // A record's fields differ in type; an object whose values are all alike may be a dictionary, whose keys name nothing.
    if (!this.generated || this.inJwt || dataKeys.size || new Set(entries.flatMap(([, v]) => [...valueForm(v).kinds])).size < 2) return;
    for (const [k] of entries) if (k.length <= 64 && !isCompoundKey(k)) for (const w of words(k)) this.taint.propertyWords.add(w).add(singular(w));
  }

  /** Once everything is read: which compound keys are data (keys.ts)? */
  compoundKeys(): void {
    for (const seen of this.compound.values()) addDictionaryKeys(this.taint, [...seen].map(([k, f]) => [k, { kinds: f.kinds, fields: [...f.fields] }]));
  }

  /** The payload of a JWT (`eyJ….eyJ….sig`, alone or after an auth scheme), read as a person's JSON. */
  private jwtClaims(v: string): void {
    const m = /^(?:[A-Za-z][\w-]{0,20}\s+)?eyJ[\w-]{2,4000}\.(eyJ[\w-]{2,4000})\.[\w-]{0,4000}$/.exec(v);
    if (!m) return;
    let payload: unknown;
    try {
      payload = JSON.parse(Buffer.from(m[1]!.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
    } catch {
      return;
    }
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return;
    this.inJwt = true;
    try {
      // Registered claims that name the user (OIDC, Azure AD, Cognito): identities whatever they look like.
      for (const [k, val] of Object.entries(payload)) {
        if (typeof val === "string" && JWT_USER_CLAIMS.has(k.toLowerCase())) this.addAlways(val, true);
      }
      this.json(payload, undefined, 0, undefined, true);
    } finally {
      this.inJwt = false;
    }
  }

  /**
   * Walk a JSON value: leaves are values, and keys that look like data (emails, ids) are values too.
   * @param person whether this value describes a person (from its container or the request path).
   */
  json(value: unknown, key?: string, depth = 0, skip?: (key: string, depth: number, owner: object) => boolean, person = false): void {
    if (depth > 64) return;
    if (typeof value === "string") {
      this.add(value, key, person, key === undefined && person);
      // JSON inside a string field ({"payload":"{\"login\":\"okilic\"}"}): its keys are evidence too.
      const inner = embeddedJson(value);
      if (inner !== undefined) this.json(inner, key, depth + 1, skip, person);
    } else if (typeof value === "number") this.addNumber(value, key);
    else if (Array.isArray(value)) for (const item of value.slice(0, 2000)) this.json(item, key, depth + 1, skip, person);
    else if (isObject(value)) {
      const here = person || personObject(value);
      this.joinedNames(value);
      const dataKeys = new Set(dataKeysOf(Object.keys(value), (k) => typeof (value as Record<string, unknown>)[k] === "object" && (value as Record<string, unknown>)[k] !== null));
      this.noteKeys(value, key, depth, dataKeys);
      for (const [k, v] of Object.entries(value)) {
        if (skip?.(k, depth, value)) continue;
        if (dataKeys.has(k)) this.add(k, "key");
        this.json(v, k, depth + 1, skip, here || (typeof v === "object" && v !== null && personWord(k)));
      }
    }
  }
}

/** A string that is itself a JSON object or array (up to 200 KB), parsed; undefined for anything else. */
function embeddedJson(s: string): object | undefined {
  if (s.length < 2 || s.length > 200_000) return undefined;
  const first = s.charCodeAt(0);
  const last = s.charCodeAt(s.length - 1);
  if (!((first === 123 && last === 125) || (first === 91 && last === 93))) return undefined;
  try {
    const v: unknown = JSON.parse(s);
    return typeof v === "object" && v !== null ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Headers whose values are about the browser, not the user or the app. */
const BROWSER_VALUE_HEADERS = /^(accept|accept-encoding|accept-language|cache-control|connection|content-type|content-length|pragma|priority|te|upgrade-insecure-requests|user-agent|sec-.*|:.*|host|origin|referer|dnt)$/;

/** A GraphQL document ("query { … }", "{ viewer { id } }"), as opposed to a search term sent under the key `query`. */
function isGraphqlDocument(v: unknown): boolean {
  return typeof v === "string" && /^\s*(?:\{|(?:query|mutation|subscription|fragment)\b)/.test(v);
}

/**
 * GraphQL documents, persisted-query hashes and RPC method names are code, not data, but only in the
 * envelope that makes them so. A REST body with a `query` (a search term), `extensions` (a metadata
 * object) or `method` of its own is data like any other: the key alone proves nothing, the keys
 * beside it do.
 */
function skipProtocolKeys(k: string, depth: number, owner: object): boolean {
  if (depth !== 0) return false;
  const o = owner as Record<string, unknown>;
  const graphql = isGraphqlDocument(o.query) || typeof o.operationName === "string" || isObjectLike(o.variables) || (isObjectLike(o.extensions) && "persistedQuery" in (o.extensions as object));
  switch (k) {
    case "query":
      return isGraphqlDocument(o.query);
    case "operationName":
    case "extensions":
      return graphql;
    case "jsonrpc":
      return true;
    case "method":
      return "jsonrpc" in o;
    default:
      return false;
  }
}

function isObjectLike(v: unknown): boolean {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * @param exchanges the calls the SDK is generated from.
 * @param evidence the rest of the capture (trackers, pages, other hosts): never generated from, but a
 *   value it shows to be data (an analytics `userId`, a page's bootstrap `login`) is data everywhere.
 */
/** How apps join the words of a name into a slug or handle. */
const NAME_JOINS = ["-", "_", ".", ""];

/** Without diacritics, dotless i as i ("Ayşe Öz" → "ayse oz"): how slugs spell a name. */
function fold(w: string): string {
  return w.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/ı/g, "i");
}

/** Does a superjson path ("items.0.since", a dot inside a key as "\\.") lead to a value of `json`? */
function leadsInto(json: unknown, path: string): boolean {
  let at = json;
  for (const seg of path.split(/(?<!\\)\./)) {
    const key = seg.replace(/\\(.)/g, "$1");
    if (typeof at !== "object" || at === null || !Object.hasOwn(at, key)) return false;
    at = (at as Record<string, unknown>)[key];
  }
  return true;
}

/** The methods of a JSON-RPC 2.0 request: the API's words, which the client sends as they are. */
function rpcMethods(ex: Exchange): string[] {
  const body = ex.requestBody?.kind === "json" ? ex.requestBody.value : undefined;
  return (Array.isArray(body) ? body : [body]).flatMap((c) => (isObject(c) && c.jsonrpc === "2.0" && typeof c.method === "string" ? [c.method.toLowerCase()] : []));
}

/** An endpoint's place in the capture: its path with the ids in it left open. */
function siteOf(ex: Exchange): string {
  return `${ex.method} ${ex.origin}${ex.pathname.split("/").map((s) => (/\p{Nd}/u.test(s) || isDataLike(s) ? "*" : s)).join("/")}`;
}

/**
 * Judge the keys of one object (or of all samples of it) and record the compound ones that are data. Each is also a
 * value for the scanner to look for, unless it is a number or version (`1.0`), too short, or one of the app's routes.
 * @returns whether there are any, i.e. whether the object is a dictionary.
 */
export function addDictionaryKeys(taint: Taint, entries: readonly (readonly [string, ValueForm])[]): boolean {
  const keys = compoundDataKeys(entries, (w) => isPropertyWord(taint, w));
  for (const k of keys) {
    const lower = k.trim().toLowerCase();
    taint.dictionaryKeys.add(lower);
    if (dataLength(lower) >= 5 && !/^[\p{Nd}.]+$/u.test(lower) && !VERSIONISH.test(lower) && !taint.routes.includes(lower) && !taint.methods.has(lower)) taint.values.add(lower);
  }
  return keys.length > 0;
}

/** A word this capture uses in its property names, and nowhere as data or as a part of a person's name. */
export function isPropertyWord(taint: Taint | undefined, word: string): boolean {
  return !!taint && taint.propertyWords.has(word) && !isTainted(taint, word) && !isNamePart(taint, word);
}

/** A compound key of one of the capture's dictionaries (see {@link Taint.dictionaryKeys}). */
export function isDictionaryKey(taint: Taint | undefined, key: string): boolean {
  return !!taint && taint.dictionaryKeys.has(key.trim().toLowerCase());
}

export function collectTaint(exchanges: Exchange[], evidence: Exchange[] = []): Taint {
  const c = new TaintCollector();
  c.taint.routes = [...new Set(exchanges.map((ex) => ex.pathname.toLowerCase()))].join("\n");
  for (const ex of exchanges) for (const m of rpcMethods(ex)) c.taint.methods.add(m);
  const generated = new Set(exchanges);
  for (const ex of exchanges) {
    c.taint.allowed.add(ex.origin.toLowerCase());
    c.taint.allowed.add(ex.url.hostname.toLowerCase());
  }
  for (const ex of evidence) {
    // A dropped request's path is never generated, so its value-like segments (an id, an email) are
    // values to look for elsewhere (warnings, the prompt).
    for (const seg of ex.pathname.split("/").slice(1, 32)) {
      let v = seg;
      try {
        v = decodeURIComponent(seg);
      } catch {
        /* keep */
      }
      if (isDataLike(v)) c.add(v, "path");
    }
  }
  for (const ex of [...exchanges, ...evidence]) {
    c.site = `evidence ${siteOf(ex)}`;
    c.generated = false;
    // GraphQL over GET: the variables under the arguments they feed, as for a POST body.
    const getQuery = ex.query.find(([k]) => k === "query")?.[1];
    const getVars = ex.query.find(([k]) => k === "variables")?.[1];
    if (getQuery && getVars && isGraphqlDocument(getQuery)) {
      const vars = parseJson(getVars.slice(0, 2_000_000));
      if (isObject(vars)) graphqlVariableArgs({ query: getQuery, variables: vars }, c);
    }
    for (const [k, v] of ex.query) {
      // GraphQL over GET: the document is code, its inline literals are data.
      if (k === "query") graphqlLiterals(v, c);
      // A GraphQL-over-GET envelope is code; a `query` or `extensions` parameter of a REST call is data.
      if ((k === "query" && isGraphqlDocument(v)) || k === "operationName" || (k === "extensions" && v.includes("persistedQuery"))) continue;
      // Names can carry data too: ?role[oguz@kilic.dev]=admin
      for (const part of k.split(/[[\]]+/)) if (part && (isDataKey(part) || isDataLike(part))) c.add(part, "key");
      c.add(v, k);
      if (/^[[{]/.test(v)) {
        try {
          c.json(JSON.parse(v), k, 0, skipProtocolKeys, true);
        } catch {
          /* not JSON */
        }
      }
    }
    for (const [name, value] of ex.requestHeaders) {
      if (BROWSER_VALUE_HEADERS.test(name)) continue;
      if (name === "cookie") {
        for (const part of value.split(";")) {
          const i = part.indexOf("=");
          if (i > 0) addCookie(c, part.slice(0, i), part.slice(i + 1));
        }
        continue;
      }
      c.add(value, name);
      if (isIdentityKey(name)) c.addAlways(value, true);
      const token = value.match(/^\S+\s+(\S{8,})$/)?.[1];
      if (token) c.add(token, name);
      // Basic credentials: the user part is an identity, the password a secret.
      const basic = value.match(/^basic\s+([A-Za-z0-9+/=_-]{4,})$/i)?.[1];
      if (basic) {
        const pair = Buffer.from(basic.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
        const i = pair.indexOf(":");
        if (i > 0 && !/[\u0000-\u001f]/.test(pair)) {
          c.addAlways(pair.slice(0, i), true);
          c.add(pair.slice(i + 1), "password");
        }
      }
    }
    for (const body of [ex.requestBody, ex.responseBody]) {
      if (!body) continue;
      c.site = `${body === ex.requestBody ? "request" : "response"} ${siteOf(ex)}`;
      c.generated = generated.has(ex);
      if (body.kind === "json") {
        const v = body.value;
        // A batch (GraphQL, JSON-RPC) is a list of requests: each has its own protocol keys.
        // Responses of a people collection (/api/users, /api/me) describe people.
        const person = personPath(ex.pathname);
        if (Array.isArray(v)) for (const item of v.slice(0, 2000)) c.json(item, undefined, 0, skipProtocolKeys, person);
        else c.json(v, undefined, 0, skipProtocolKeys, person);
        // Inline literals in GraphQL documents are data too, and so is each variable under the argument it feeds.
        for (const doc of graphqlDocs(v)) graphqlLiterals(doc, c);
        graphqlVariableArgs(v, c);
      } else if (body.kind === "form" || (body.kind === "multipart" && body.fields)) {
        for (const [k, v] of body.fields ?? []) {
          for (const part of k.split(/[[\]]+/)) if (part && (isDataKey(part) || isDataLike(part))) c.add(part, "key");
          c.add(v, k);
          // JSON in a field (Slack's `payload`, a GraphQL multipart upload's `operations`), as for a query parameter.
          if (/^\s*[[{]/.test(v)) {
            const doc = parseJson(v.slice(0, 2_000_000));
            if (doc !== NOT_JSON) {
              c.json(doc, k, 0, skipProtocolKeys, true);
              for (const d of graphqlDocs(doc)) graphqlLiterals(d, c);
              graphqlVariableArgs(doc, c);
            }
          }
        }
      } else if ((body.kind === "text" || body.kind === "unparsed") && csvRows(body.raw)) {
        // CSV: cells under personal columns are data whatever they look like.
        const rows = csvRows(body.raw)!;
        const head = rows[0]!;
        for (const row of rows.slice(1, 5000)) row.forEach((cell, i) => c.add(cell, head[i]));
      } else if (body.kind === "text" || body.kind === "unparsed") {
        // XML / HTML / truncated JSON: values under their element, attribute or key name.
        const person = personPath(ex.pathname);
        // A script is code, not a record: only the JSON written into it (a page's bootstrap state,
        // window.__STATE__ = {…}, __NEXT_DATA__) is evidence, its other literals and names are not.
        // Script and style contents are raw text up to their end tag ("a < b" doesn't open a tag), so they
        // are cut out before the markup is read.
        const { prose, scripts } = splitScripts(body.raw.slice(0, 200_000));
        for (const script of scripts) for (const doc of scriptJson(script)) c.json(doc, undefined, 0, skipProtocolKeys, person);
        mapTextFields(prose, (v, k) => {
          if (typeof v === "string") {
            c.add(v, k);
            // JSON in an attribute (data-props="{&quot;viewer&quot;:…}", already unescaped here).
            if (/^\s*[[{]/.test(v)) {
              const doc = parseJson(v);
              if (doc !== NOT_JSON) c.json(doc, undefined, 0, skipProtocolKeys, person);
            }
          } else if (typeof v === "number") c.addNumber(v, k);
          return v;
        });
        // <meta name="user-login" content="…">, <input name="username" value="…">: the value under the name.
        for (const [k, v] of namedValues(prose)) {
          c.add(v, k);
          if (isIdentityKey(k)) c.addAlways(v, true);
        }
        for (const w of prose.match(/[^\s"'<>,;()[\]{}]{5,}/g) ?? []) if (isDataLike(w)) c.add(w);
        // Server-sent events and JSON lines: each `data:` line or line is a JSON document.
        for (const doc of jsonLines(body.raw)) c.json(doc, undefined, 0, skipProtocolKeys, person);
      }
    }
    // WebSocket frames, NDJSON bodies: the same documents, read as evidence only.
    c.site = `frames ${siteOf(ex)}`;
    c.generated = false;
    for (const text of ex.evidence ?? []) {
      const { docs, pairs } = frameContents(text);
      for (const doc of docs) c.json(doc, undefined, 0, skipProtocolKeys, personPath(ex.pathname));
      for (const [k, v] of pairs) {
        c.add(v, k);
        if (isIdentityKey(k)) c.addAlways(v, true);
      }
    }
    for (const [name, value] of ex.responseHeaders) {
      if (name === "set-cookie") {
        const i = value.indexOf("=");
        if (i > 0) addCookie(c, value.slice(0, i), value.slice(i + 1).split(";")[0] ?? "");
        continue;
      }
      if (name === "location" || name === "content-location") {
        // A redirect's query parameters are values under their names; its path has no names.
        try {
          new URL(value, ex.url).searchParams.forEach((v, k) => c.add(v, k));
        } catch {
          /* not a URL */
        }
        continue;
      }
      if (RESPONSE_STRUCTURE_HEADERS.test(name)) continue;
      if (aboutPerson(name)) {
        // x-user: okilic, x-account-email: … — the same rules as request headers.
        c.add(value, name);
        if (isIdentityKey(name)) c.addAlways(value, true);
      } else if (isDataLike(value)) {
        // x-service-name: catalog, x-powered-by: Express describe the server, not a person: only a value
        // that is data whatever its name (an id, an email) counts.
        c.add(value);
      }
    }
  }
  // An identity known only from weak evidence (a mailbox cart@supplier.example, {"from":"search"}, `to=orders`)
  // that the capture uses as one of its own top-level endpoints (GET /api/v1/cart, GET /search) is that
  // endpoint's word, not the user's name. Only a top-level endpoint establishes that: the word right after the
  // API root or version, ending the path. A word under another one (/inbox/parker, /people/okilic) is a member,
  // and stays an identity.
  // Since review 20 the same holds for a collection there, a word followed by an id (GET /api/v1/orders/48213),
  // and the API root or version may be v1beta, a dated version (2024-01), a locale (en-us), with a .json suffix.
  // A word followed by another word (/api/v1/okilic/projects) is not enough: a username sits there too.
  if (c.weakOnly.size) {
    const root = /^(api|rest|graphql|admin|v\d+(?:\.\d+)*(?:[a-z]+\d*)?|\d+(?:\.\d+)?|\d{4}-\d{2}(?:-\d{2})?|[a-z]{2}-[a-z]{2})$/;
    for (const ex of exchanges) {
      const segs = ex.pathname.toLowerCase().split("/").filter(Boolean);
      for (let j = 0; j < segs.length; j++) {
        const word = segs[j]!.replace(/\.(json|xml)$/, "");
        if (!c.weakOnly.has(word) || !/^\p{L}+$/u.test(word)) continue;
        if (!segs.slice(0, j).every((p) => root.test(p))) continue;
        if (j < segs.length - 1 && !(j === segs.length - 2 && (isIdShaped(segs[j + 1]!) || /^\p{Nd}+$/u.test(segs[j + 1]!)))) continue;
        c.taint.identities.delete(word);
        c.weakOnly.delete(word);
      }
    }
  }
  for (const w of c.weakOnly) c.taint.weakIdentities.add(w);
  c.compoundKeys();
  return c.taint;
}

/** A response header named after a person or account (x-user, x-account-id, x-login-email), by its words. */
function aboutPerson(header: string): boolean {
  return words(header).some((w) => PERSON_HEADER_WORD.test(w.toLowerCase()));
}

const PERSON_HEADER_WORD = /^(user|users|username|userid|uid|login|account|email|mail|member|customer|actor|viewer|subject|principal|owner|person|profile|employee|tenant|identity)$/;

/** Response headers that describe the response, not the user (their values are never data). */
const RESPONSE_STRUCTURE_HEADERS =
  /^(date|expires|last-modified|age|etag|vary|server|via|alt-svc|content-.*|cache-control|pragma|connection|keep-alive|transfer-encoding|strict-transport-security|access-control-.*|x-content-type-options|x-frame-options|x-xss-protection|referrer-policy|permissions-policy|cross-origin-.*|report-to|nel|timing-allow-origin|accept-ranges|link|upgrade|:.*)$/;

const MAX_DOCS = 5000;

/** A cookie: its value as sent, decoded once and unquoted (Segment's ajs_user_id=%22okilic%22), under its name too. */
function addCookie(c: TaintCollector, rawName: string, rawValue: string): void {
  const name = rawName.trim();
  const raw = rawValue.trim();
  c.add(raw, "cookie");
  let v = raw;
  if (/%[0-9A-Fa-f]{2}/.test(v)) {
    try {
      v = decodeURIComponent(v);
    } catch {
      /* keep */
    }
  }
  v = v.replace(/^"(.*)"$/s, "$1");
  // Express (cookie-parser): `j:` before a JSON value, `s:` before a signed value ("s:okilic.<signature>").
  if (/^j:[[{]/.test(v)) v = v.slice(2);
  else if (/^s:./.test(v)) {
    const signed = v.slice(2);
    const dot = signed.lastIndexOf(".");
    v = dot > 0 ? signed.slice(0, dot) : signed;
  }
  if (v !== raw) c.add(v, "cookie");
  if (name) {
    c.add(v, name);
    if (isIdentityKey(name)) c.addAlways(v, true);
  }
  if (/^[[{]/.test(v)) {
    const doc = parseJson(v);
    if (doc !== NOT_JSON) c.json(doc, name, 0, skipProtocolKeys, true);
  }
}

/**
 * The documents and header pairs in a WebSocket frame or an evidence text, under the framings apps use:
 * SignalR's record separator (\u001e, anywhere), SockJS (`a["…"]`, a list of messages as strings),
 * Engine.IO / Socket.IO packet prefixes (`42["event",{…}]`, `42/chat,7[…]`), STOMP-style frames (a command,
 * `key:value` header lines, a blank line, a body), plain JSON and JSON lines.
 */
function frameContents(text: string, depth = 0): { docs: unknown[]; pairs: [string, string][] } {
  const docs: unknown[] = [];
  const pairs: [string, string][] = [];
  const pieces = text.slice(0, 2_000_000).split("\u001e");
  for (const piece of pieces.slice(0, MAX_DOCS)) {
    let t = piece.replace(/\u0000+$/, "").trim();
    if (!t) continue;
    const sockjs = /^a(\[[\s\S]*\])$/.exec(t);
    if (sockjs && depth < 2) {
      const list = parseJson(sockjs[1]!);
      if (Array.isArray(list)) {
        for (const m of list.slice(0, MAX_DOCS)) {
          if (typeof m !== "string") continue;
          const inner = frameContents(m, depth + 1);
          docs.push(...inner.docs);
          pairs.push(...inner.pairs);
        }
        continue;
      }
    }
    const engine = /^\d{1,3}(?:\/[^,[{]{0,200},)?\d{0,12}(?=[[{])/.exec(t);
    if (engine) t = t.slice(engine[0].length);
    if (/^[[{]/.test(t)) {
      const doc = parseJson(t);
      if (doc !== NOT_JSON) {
        docs.push(doc);
        continue;
      }
    }
    const lines = jsonLines(t);
    if (lines.length) {
      docs.push(...lines);
      continue;
    }
    // A STOMP-style frame: header lines up to the first blank line, then a body (JSON or not).
    const all = t.split(/\r?\n/);
    let k = 0;
    for (; k < all.length && k < 256; k++) {
      const line = all[k]!;
      if (!line) break;
      const h = /^([A-Za-z][\w.-]{0,63}):(.{1,4000})$/.exec(line);
      if (h) pairs.push([h[1]!, h[2]!.trim()]);
    }
    const body = all.slice(k + 1).join("\n").trim();
    if (/^[[{]/.test(body)) {
      const doc = parseJson(body);
      if (doc !== NOT_JSON) docs.push(doc);
    }
  }
  return { docs, pairs };
}

/**
 * The JSON in a script: objects and arrays written into it (jsonIn), and JSON held in its string
 * literals: `JSON.parse("{\"viewer\":…}")`, Next.js flight chunks (`self.__next_f.push([1,"3:{…}\n"])`,
 * one `id:` prefixed row per line).
 */
function scriptJson(script: string): unknown[] {
  const out = jsonIn(script);
  for (const s of stringLiterals(script)) {
    for (const row of s.split("\n").slice(0, MAX_DOCS)) {
      const t = row.replace(/^[0-9a-f]{1,8}:(?=[[{])/i, "").trim();
      if (!/^[[{]/.test(t)) continue;
      const doc = parseJson(t);
      if (doc !== NOT_JSON && doc !== null && typeof doc === "object") out.push(doc);
      else for (const d of jsonIn(t)) out.push(d);
      if (out.length >= 200) return out;
    }
  }
  return out;
}

/**
 * The contents of a script's quoted string literals that may hold JSON (they contain "{" or "["),
 * unescaped. One pass; at most 200 literals.
 */
function stringLiterals(script: string): string[] {
  const out: string[] = [];
  const t = script.length > 1_000_000 ? script.slice(0, 1_000_000) : script;
  for (let i = 0; i < t.length && out.length < 200; i++) {
    const q = t[i];
    if (q !== '"' && q !== "'") continue;
    let j = i + 1;
    let interesting = false;
    for (; j < t.length && t[j] !== q && t[j] !== "\n"; j++) {
      if (t[j] === "\\") j++;
      else if (t[j] === "{" || t[j] === "[") interesting = true;
    }
    if (interesting && t[j] === q) out.push(unescapeJs(t.slice(i + 1, j)));
    i = j;
  }
  return out;
}

/** A JavaScript string literal's body, unescaped in one forward pass (\n, \', \", \xNN, \uNNNN, \u{…}). */
function unescapeJs(body: string): string {
  let out = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch !== "\\" || i + 1 >= body.length) {
      out += ch;
      continue;
    }
    const n = body[++i]!;
    if (n === "n") out += "\n";
    else if (n === "t") out += "\t";
    else if (n === "r") out += "\r";
    else if (n === "b") out += "\b";
    else if (n === "f") out += "\f";
    else if (n === "v") out += "\v";
    else if (n === "0" && !/[0-9]/.test(body[i + 1] ?? "")) out += "\0";
    else if (n === "x" && /^[0-9A-Fa-f]{2}$/.test(body.slice(i + 1, i + 3))) {
      out += String.fromCharCode(parseInt(body.slice(i + 1, i + 3), 16));
      i += 2;
    } else if (n === "u" && body[i + 1] === "{") {
      const end = body.indexOf("}", i + 2);
      const cp = end > 0 ? parseInt(body.slice(i + 2, end), 16) : NaN;
      if (Number.isFinite(cp) && cp <= 0x10ffff) {
        out += String.fromCodePoint(cp);
        i = end;
      } else out += n;
    } else if (n === "u" && /^[0-9A-Fa-f]{4}$/.test(body.slice(i + 1, i + 5))) {
      out += String.fromCharCode(parseInt(body.slice(i + 1, i + 5), 16));
      i += 4;
    } else if (n === "\r" || n === "\n") {
      // A line continuation.
      if (n === "\r" && body[i + 1] === "\n") i++;
    } else out += n; // \\ \' \" and any other escaped character
  }
  return out;
}

/** The head of a tag that names a value. Its end is found with indexOf: `[^>]*>` from every unclosed head was quadratic. */
const NAMED_VALUE_TAG = /<(?:meta|input|param|data|option|button|textarea|output|select)\b/gi;
// Anchored at the start of a name (nothing of its own kind before it): a long name without "=" is tried once,
// not again from each of its characters.
const TAG_ATTRIBUTE = /(?<![\w:.-])([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;

/** `<meta name="user-login" content="okilic">`, `<input name="username" value="okilic">`: [name, value] pairs. */
export function namedValues(markup: string): [string, string][] {
  const out: [string, string][] = [];
  const head = new RegExp(NAMED_VALUE_TAG.source, "gi");
  for (let m = head.exec(markup); m; m = head.exec(markup)) {
    if (out.length >= 5000) break;
    // The same tags as /<head\b[^>]*>/: up to the next ">". With none left, no later tag can close either.
    const end = markup.indexOf(">", m.index);
    if (end < 0) break;
    const tag = markup.slice(m.index, end + 1);
    head.lastIndex = end + 1;
    const attrs = new Map<string, string>();
    for (const a of tag.matchAll(TAG_ATTRIBUTE)) attrs.set(a[1]!.toLowerCase(), decodeEntities(a[2] ?? a[3] ?? a[4] ?? ""));
    const name = attrs.get("name") ?? attrs.get("property") ?? attrs.get("itemprop");
    const value = attrs.get("content") ?? attrs.get("value");
    if (name && value) out.push([name, value]);
  }
  return out;
}

/**
 * Markup without its <script> and <style> elements, and the contents of the scripts. Their contents are
 * raw text that ends only at the end tag (an unclosed one runs to the end of the text). One pass.
 * Text that isn't markup is returned as it is.
 */
function splitScripts(text: string): { prose: string; scripts: string[] } {
  if (!text.trimStart().startsWith("<")) return { prose: text, scripts: [] };
  const lower = text.toLowerCase();
  const open = /<(script|style)\b/g;
  const scripts: string[] = [];
  let prose = "";
  let at = 0;
  let m: RegExpExecArray | null;
  while ((m = open.exec(lower))) {
    prose += text.slice(at, m.index) + " ";
    const tagEnd = lower.indexOf(">", m.index + m[0].length);
    const close = tagEnd < 0 ? -1 : lower.indexOf("</" + m[1], tagEnd + 1);
    if (m[1] === "script" && tagEnd >= 0) scripts.push(text.slice(tagEnd + 1, close < 0 ? text.length : close));
    if (close < 0) return { prose, scripts };
    // Skip the end tag itself.
    const closeEnd = lower.indexOf(">", close);
    at = closeEnd < 0 ? text.length : closeEnd + 1;
    open.lastIndex = at;
  }
  return { prose: prose + text.slice(at), scripts };
}

/**
 * JSON documents one per line (NDJSON, JSON Lines, JSON text sequences), and the events of a server-sent
 * event stream, whose `data:` lines are joined with newlines up to the blank line that ends the event.
 */
function jsonLines(text: string): unknown[] {
  const out: unknown[] = [];
  let at = 0;
  const end = Math.min(text.length, 2_000_000);
  let data: string[] = [];
  let dataChars = 0;
  const parse = (doc: string) => {
    const t = doc.trim();
    if (!/^[[{]/.test(t)) return;
    const v = parseJson(t);
    if (v !== NOT_JSON) out.push(v);
  };
  const flush = () => {
    if (data.length) parse(data.join("\n"));
    data = [];
    dataChars = 0;
  };
  while (at < end && out.length < MAX_DOCS) {
    let nl = text.indexOf("\n", at);
    if (nl < 0 || nl > end) nl = end;
    const line = text.slice(at, nl).replace(/\r$/, "");
    at = nl + 1;
    if (line.startsWith("data:")) {
      // One event's data: bounded like a text body.
      if (dataChars < 200_000) data.push(line.slice(line.startsWith("data: ") ? 6 : 5));
      dataChars += line.length;
      continue;
    }
    flush();
    // Other SSE fields (event:, id:, retry:, comments) carry no JSON; any other line is a JSON line.
    if (/^(event|id|retry):|^:/.test(line)) continue;
    parse(line.replace(/^\u001e/, ""));
  }
  flush();
  return out;
}

/**
 * The JSON objects and arrays written into a script (`window.__STATE__ = {…}`, `push({…})`) or that a
 * value is (`<script type="application/json">`). One pass: a candidate starts after `=`, `(`, `:` or `,`
 * (or at the start) and ends at its balancing bracket; candidates that don't parse are skipped.
 */
function jsonIn(text: string): unknown[] {
  const out: unknown[] = [];
  const t = text.length > 1_000_000 ? text.slice(0, 1_000_000) : text;
  let depth = 0;
  let start = -1;
  let quote = 0;
  let prev = 0; // last non-space character outside strings, at depth 0
  for (let i = 0; i < t.length && out.length < 50; i++) {
    const ch = t.charCodeAt(i);
    if (quote) {
      if (ch === 92) i++;
      else if (ch === quote) quote = 0;
      continue;
    }
    if (ch === 34 || ch === 39 || ch === 96) {
      quote = ch;
      continue;
    }
    if (ch === 123 || ch === 91) {
      if (depth === 0) start = prev === 0 || prev === 61 || prev === 40 || prev === 58 || prev === 44 ? i : -1;
      depth++;
    } else if (ch === 125 || ch === 93) {
      if (depth > 0 && --depth === 0 && start >= 0) {
        const v = parseJson(t.slice(start, i + 1));
        if (v !== NOT_JSON && v !== null && typeof v === "object") out.push(v);
        start = -1;
      }
    }
    if (depth === 0 && ch > 32) prev = ch;
  }
  return out;
}

/** Parse simple CSV (header row + rows, no quoted newlines); undefined if it isn't CSV. */
export function csvRows(text: string): string[][] | undefined {
  const lines = text.split(/\r?\n/).filter((l) => l.length);
  if (lines.length < 2) return undefined;
  const sep = [",", ";", "\t"].find((d) => lines[0]!.split(d).length >= 2 && lines[0]!.split(d).every((h) => /^[\w .-]{1,40}$/.test(h.trim().replace(/^"|"$/g, ""))));
  if (!sep) return undefined;
  return lines.map((l) => l.split(sep).map((c) => c.trim().replace(/^"|"$/g, "")));
}

/**
 * Rewrite the values of a structured text body — XML / HTML (element text and
 * attribute values, keyed by their tag or attribute name) or JSON that didn't
 * parse (string and number literals, keyed by the nearest preceding key) —
 * and keep everything else: tags, attribute names, keys, punctuation.
 * Returns undefined for text that is neither (plain text).
 */
export function mapTextFields(text: string, fn: (value: string | number, key: string | undefined) => unknown, structure?: MarkupStructure): string | undefined {
  const t = text.trimStart();
  if (t.startsWith("<") && t.includes(">")) return mapMarkup(text, fn, structure);
  if (t.startsWith("{") || t.startsWith("[")) return !structure || isJsonPrefix(t) ? mapJsonish(text, fn) : undefined;
  return undefined;
}

/**
 * How a rewriter treats markup structure. Without it (evidence collection) names and declarations are kept;
 * the mock passes it so that a tag or attribute name holding recorded data (`<zkaya77>`) is faked like a JSON
 * dictionary key, and a `<?…?>` / `<!…>` body is scrubbed as free text. With it, text that starts with "[" or
 * "{" is read as truncated JSON only when it is a JSON prefix: an INI section or a log line (`[user]`,
 * `[2026-11-02] INFO …`) is plain text and goes line by line.
 */
export interface MarkupStructure {
  name(name: string): string;
  text(text: string): string;
}

/**
 * Is this text JSON cut off somewhere (or whole)? Strings, numbers and true / false / null with JSON
 * punctuation, and at the end at most a cut-off literal. Linear: one pass of a regex without nested repeats.
 */
export function isJsonPrefix(text: string): boolean {
  const rest = text.replace(/"(?:[^"\\]|\\.)*"?|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\b(?:true|false|null)\b/g, " ");
  return /^[\s{}[\]:,]*(?:t|tr|tru|f|fa|fal|fals|n|nu|nul|-)?$/.test(rest);
}

const MARKUP_TOKEN = /<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<!--[\s\S]*?(?:-->|$)|<[!?][^>]*>?|<\/?[A-Za-z][^>]*>?|[^<]+|</g;

/** An XML name made from a faked one: characters a name can't hold become "_", and it starts with a letter. */
function xmlName(s: string): string {
  const out = s.replace(/[^\w:.-]/g, "_");
  return /^[A-Za-z_]/.test(out) ? out : "x" + out;
}

function mapMarkup(text: string, fn: (value: string | number, key: string | undefined) => unknown, structure?: MarkupStructure): string {
  const stack: string[] = [];
  const str = (v: unknown) => (typeof v === "string" ? v : String(v));
  const rename = (n: string) => {
    if (!structure) return n;
    const out = structure.name(n);
    return out === n ? n : xmlName(out);
  };
  return text.replace(MARKUP_TOKEN, (tok) => {
    if (tok.startsWith("<![CDATA[")) {
      const inner = tok.slice(9).replace(/\]\]>$/, "");
      return `<![CDATA[${inner.trim() ? str(fn(inner, stack[stack.length - 1])) : inner}]]>`;
    }
    if (tok.startsWith("<!--")) return "<!-- -->";
    if (tok.startsWith("<!") || tok.startsWith("<?")) {
      if (!structure) return tok;
      // The XML declaration and a bare doctype are structure; any other declaration or processing
      // instruction body (<!ENTITY u "…">, <?user …?>) is free text.
      if (/^<\?xml(?:\s+(?:version|encoding|standalone)\s*=\s*(?:"[\w.-]*"|'[\w.-]*'))*\s*\?>$/.test(tok)) return tok;
      const doctype = tok.match(/^<!DOCTYPE\s+([A-Za-z][\w:.-]*)\s*>$/i);
      if (doctype) return `<!DOCTYPE ${rename(doctype[1]!)}>`;
      const open = tok.slice(0, 2);
      const close = tok.endsWith("?>") && open === "<?" ? "?>" : tok.endsWith(">") ? ">" : "";
      const inner = tok.slice(2, tok.length - close.length);
      return open + structure.text(inner).replace(/[<>]/g, "") + close;
    }
    const tag = tok.match(/^<(\/?)([A-Za-z][\w:.-]*)/);
    if (tag) {
      const name = tag[2]!.replace(/^.*:/, "");
      if (tag[1]) {
        const at = stack.lastIndexOf(name);
        if (at >= 0) stack.length = at;
        return structure ? `</${rename(tag[2]!)}${tok.slice(2 + tag[2]!.length)}` : tok;
      }
      if (!/\/>$/.test(tok) && !/^(br|hr|img|input|meta|link|area|base|col|embed|source|track|wbr)$/i.test(name)) stack.push(name);
      if (structure) {
        const renamed = rename(tag[2]!);
        if (renamed !== tag[2]) tok = `<${renamed}${tok.slice(1 + tag[2]!.length)}`;
      }
      // Attribute values; namespace declarations are structure.
      // An attribute starts after white space: anchoring there keeps this linear on a
      // tag with a huge run of name characters (no backtracking from every position).
      // An unquoted value (value=okilic) runs to the next white space or the end of the tag.
      return tok.replace(/(\s)([\w:.-]+)(\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+?)(?=\s|\/?>|$))/g, (m, lead: string, attr: string, eq: string, dq?: string, sq?: string, bare?: string) => {
        if (/^xmlns(:|$)/.test(attr)) return m;
        const out = str(fn(decodeEntities(dq ?? sq ?? bare ?? ""), attr.replace(/^.*:/, ""))).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
        return `${lead}${rename(attr)}${eq}"${out}"`;
      });
    }
    if (tok === "<" || !tok.trim()) return tok;
    // Text between tags: keep the surrounding whitespace.
    const lead = tok.match(/^\s*/)![0];
    const trail = tok.match(/\s*$/)![0];
    const out = str(fn(decodeEntities(tok.trim()), stack[stack.length - 1]));
    return lead + out.replace(/&/g, "&amp;").replace(/</g, "&lt;") + trail;
  });
}

function decodeEntities(s: string): string {
  return s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (m, e: string) => {
    const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
    if (named[e.toLowerCase()]) return named[e.toLowerCase()]!;
    const code = e[1] === "x" || e[1] === "X" ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
  });
}

function mapJsonish(text: string, fn: (value: string | number, key: string | undefined) => unknown): string {
  let key: string | undefined;
  return text.replace(/"((?:[^"\\]|\\.)*)("?)(\s*:)?|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, (m, inner?: string, close?: string, colon?: string) => {
    if (inner === undefined) {
      const n = Number(m);
      const out = fn(Number.isFinite(n) ? n : m, key);
      return typeof out === "number" ? String(out) : JSON.stringify(out);
    }
    let value: string;
    try {
      value = JSON.parse(`"${inner}"`);
    } catch {
      value = inner;
    }
    if (colon) {
      key = value;
      return m;
    }
    const v = fn(value, key);
    const out = JSON.stringify(typeof v === "string" ? v : String(v));
    // A truncated body ends inside a string: leave it unterminated.
    return close ? out : out.slice(0, -1);
  });
}

/** String literals (block strings too) and long numbers inside a GraphQL document. */
function graphqlLiterals(doc: string, c: TaintCollector): void {
  for (const m of graphqlLiteralMatches(doc)) {
    // `login: "mdemir"`: the argument name says what the value is.
    const identity = !!m[1] && (isIdentityKey(m[1]) || isIdKey(m[1]));
    const weak = identity && weakIdentityKey(m[1]);
    if (m[0].startsWith("#")) {
      // Comments stay in the document: anything data-like in them is data.
      for (const [start, end] of quotedStrings(m[0])) c.addAlways(m[0].slice(start + 1, end - 1));
      for (const w of m[0].match(/[^\s"'<>,;()[\]{}]{4,}/g) ?? []) if (isDataLike(w)) c.add(w);
    } else if (m[2] !== undefined) c.addAlways(m[2].trim(), identity, weak);
    else if (m[3] !== undefined) c.addAlways(m[3], identity, weak);
    else if (m[4] !== undefined && isGraphqlDataNumber(m[1], Number(m[4])) && digitCount(m[4]) >= 4) c.taint.values.add(m[4].toLowerCase());
  }
}

/**
 * GraphQL variables under the argument they are passed to: `up(owner: $o)` with `{"o":"okilic"}` is
 * `owner: "okilic"`, an identity whatever the variable is called. Batches too.
 */
function graphqlVariableArgs(body: unknown, c: TaintCollector): void {
  for (const op of (Array.isArray(body) ? body : [body]).slice(0, 200)) {
    if (!isObject(op) || typeof op.query !== "string" || !isObject(op.variables)) continue;
    const vars = op.variables as Record<string, unknown>;
    for (const m of graphqlCode(op.query.slice(0, 200_000)).matchAll(/([A-Za-z_]\w{0,63})\s*:\s*\$([A-Za-z_]\w{0,63})/g)) {
      const arg = m[1]!;
      const value = Object.prototype.hasOwnProperty.call(vars, m[2]!) ? vars[m[2]!] : undefined;
      for (const x of Array.isArray(value) ? value.slice(0, 200) : [value]) {
        if (typeof x !== "string") continue;
        c.add(x, arg);
        if (isIdentityKey(arg)) c.addAlways(x, true, weakIdentityKey(arg));
      }
    }
  }
}

/** A GraphQL document with its comments and string contents blanked out: what is left is syntax. One pass. */
function graphqlCode(doc: string): string {
  let out = "";
  let i = 0;
  while (i < doc.length) {
    const ch = doc[i]!;
    if (ch === "#") {
      const nl = doc.indexOf("\n", i);
      i = nl < 0 ? doc.length : nl;
      out += " ";
    } else if (ch === '"') {
      let j: number;
      if (doc.startsWith('"""', i)) {
        j = i + 3;
        while (j < doc.length && !doc.startsWith('"""', j)) j += doc[j] === "\\" && doc.startsWith('"""', j + 1) ? 4 : 1;
        j = Math.min(doc.length, j + 3);
      } else {
        j = i + 1;
        while (j < doc.length && doc[j] !== '"' && doc[j] !== "\n") j += doc[j] === "\\" ? 2 : 1;
        j = Math.min(doc.length, j + 1);
      }
      out += '""';
      i = j;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

/** A GraphQL argument that names a thing by id (`id`, `userId`, `orderNumber`). */
export function isGraphqlIdArg(arg: string): boolean {
  return /^(id|ids)$|(Id|_id|Ids|_ids)$/.test(arg) || isIdKey(arg);
}

/**
 * Is this inline number in a GraphQL document data (lifted into a variable,
 * and recorded by the leak guard) rather than query logic (`first: 20`)?
 * Under an id argument always; under an identity argument (`customer`,
 * `account`, `owner`) with three digits or more; elsewhere an integer of six
 * digits or more, or a decimal of five digits or more or under a location or
 * contact argument (`lat: 41.0123`).
 */
export function isGraphqlDataNumber(arg: string | undefined, n: number): boolean {
  if (!Number.isFinite(n)) return false;
  const digits = String(Math.abs(n)).replace(/[.e+-]/g, "").length;
  if (arg && isGraphqlIdArg(arg)) return true;
  if (arg && isIdentityKey(arg) && digits >= 3) return true;
  if (Number.isInteger(n)) return digits >= 6;
  return digits >= 5 || (!!arg && isContactName(arg));
}

function graphqlDocs(v: unknown): string[] {
  const list = Array.isArray(v) ? v : [v];
  return list.filter(isObject).map((o) => o.query).filter((q): q is string => typeof q === "string");
}

/** The last word of a path that names a collection of people: /api/users, /api/team/members, /api/me. */
function personPath(pathname: string): boolean {
  const segs = pathname.split("/").filter((s) => /^[A-Za-z][A-Za-z_-]*$/.test(s));
  return personWord(segs[segs.length - 1]);
}

/** Is this exact string a recorded datum? */
export function isTainted(taint: Taint | undefined, value: string): boolean {
  if (!taint) return false;
  const lower = value.trim().toLowerCase();
  if (taint.allowed.has(lower)) return false;
  return taint.values.has(lower) || isIdentity(taint, lower) || taint.labels.has(lower) || (lower.length >= 8 && taint.aliases.has(aliasOf(lower)) && /\d|@/.test(value));
}

/** Is this slug the identifier form of a distinctive recorded value ("oguz-kilic" for "Oguz Kilic")? */
export function isAliasRecorded(taint: Taint | undefined, value: string): boolean {
  if (!taint) return false;
  const a = aliasOf(value);
  return a.length >= 8 && taint.aliases.has(a);
}

/** A word of a recorded personal name (see {@link Taint.nameParts}). */
export function isNamePart(taint: Taint | undefined, value: string): boolean {
  return !!taint && taint.nameParts.has(value.trim().toLowerCase());
}

/** Recorded only as the one-word name of a thing (see {@link Taint.labels}). */
export function isLabelOnly(taint: Taint | undefined, value: string): boolean {
  const l = value.trim().toLowerCase();
  return !!taint && taint.labels.has(l) && !taint.values.has(l) && !taint.identities.has(l);
}

/** Is this string used to name a person or tenant somewhere in the capture (with these or other separators)? */
export function isIdentity(taint: Taint | undefined, value: string): boolean {
  if (!taint) return false;
  const l = value.trim().toLowerCase();
  return taint.identities.has(l) || (/[._\-]/.test(l) && taint.identityForms.has(aliasOf(l)));
}

function* recordedValues(taint: Taint): Iterable<string> {
  yield* taint.values;
  for (const v of taint.identities) if (dataLength(v) >= 4 && !taint.values.has(v)) yield v;
}

export interface LeakFinding {
  /** Where it was found, e.g. "client.ts". */
  where: string;
  /** A masked preview ("ta…ev", 18 chars) — the value itself is never repeated. */
  preview: string;
  kind: "value" | "identifier";
}

/** Masked description of a value that is safe to print (and to show an LLM). */
export function maskPreview(value: string): string {
  const v = value.trim();
  const kind = isEmail(v) ? "email" : /^\+?[\d\s().-]+$/.test(v) ? "number" : /\s/.test(v) ? "text" : "value";
  const head = v.length > 8 ? v.slice(0, 2) + "…" + v.slice(-2) : v[0] + "…";
  return `${head} (${kind}, ${v.length} chars)`;
}

const TOKEN_SPLIT = /[^\p{L}\p{N}@._+\-~%]+/u;
/** Where a compound token ("remember_ece_ak", "2.0.0+mdemir") breaks into pieces. */
const PIECE_SEP = /[._+\-~%@]+/;
/** How many pieces of one token, and how many in a row, are joined to look for an identity. */
const MAX_PIECES = 32;
const MAX_SPAN = 4;
/** How many words a recorded identifier form may span, and how many words of one token are searched. */
const MAX_GRAM = 12;
const MAX_GRAM_WORDS = 256;

/**
 * The text plus its percent-decoded form (a path literal is written encoded: "y%C4%B1lmaz") and its
 * backslash-unescaped form (a property key is written escaped: "synthetic\\"secret" for synthetic"secret).
 */
function withDecoded(text: string): string {
  let out = text;
  if (/%[0-9A-Fa-f]{2}/.test(text)) {
    out +=
      "\n" +
      text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (m) => {
        try {
          return decodeURIComponent(m);
        } catch {
          return m;
        }
      });
  }
  if (text.includes("\\")) out += "\n" + unescapeBackslashes(text);
  return out;
}

/** JSON and TypeScript string escapes: \" \\ \n \t \uXXXX \u{X} \xXX; any other "\c" is "c". Linear. */
function unescapeBackslashes(text: string): string {
  const simple: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0" };
  return text.replace(/\\(?:u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([\s\S]))/g, (m, brace?: string, u4?: string, x2?: string, ch?: string) => {
    const hex = brace ?? u4 ?? x2;
    if (hex !== undefined) {
      const code = Number.parseInt(hex, 16);
      return code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return simple[ch!] ?? ch!;
  });
}

/**
 * All lower-cased tokens of a text, the camel-case word runs of every
 * identifier in it, and the pieces of compound tokens ("remember_mdemir",
 * "2.0.0+mdemir") — except the API's own host names, which are meant to appear.
 */
function index(text: string, taint: Taint): { tokens: Set<string>; grams: Set<string>; pieces: Set<string>; spans: Set<string> } {
  const tokens = new Set<string>();
  const grams = new Set<string>();
  const pieces = new Set<string>();
  const spans = new Set<string>();
  for (const raw of text.split(TOKEN_SPLIT)) {
    if (!raw) continue;
    const t = trimDotsDashesTildes(raw).toLowerCase();
    if (!t || tokens.has(t)) continue;
    tokens.add(t);
    if (!taint.allowed.has(t) && !hostLabels(taint).has(t)) {
      const ps = t.split(PIECE_SEP).filter(Boolean);
      for (const p of ps) if (dataLength(p) >= 3 && p !== t) pieces.add(p);
      // Runs of up to MAX_SPAN pieces joined without separators ("remember_ece_ak" → "eceak"): where a
      // short or multi-part identity hides inside a compound token.
      if (ps.length > 1) {
        const n = Math.min(ps.length, MAX_PIECES);
        for (let i = 0; i < n; i++) {
          let run = "";
          for (let j = i; j < n && j < i + MAX_SPAN; j++) {
            run += ps[j];
            spans.add(run);
          }
        }
      }
    }
    // Runs of up to MAX_GRAM words from any of the first MAX_GRAM_WORDS words (not only from the first
    // twelve: a value after a long run of short pieces is found too), so the work is linear in the token.
    const w = words(raw).slice(0, MAX_GRAM_WORDS);
    for (let i = 0; i < w.length; i++) {
      let s = "";
      for (let j = i; j < w.length && j < i + MAX_GRAM; j++) {
        s += w[j];
        if (s.length >= 8) grams.add(s);
      }
    }
  }
  return { tokens, grams, pieces, spans };
}

const LABELS = new WeakMap<Taint, Set<string>>();

/** Labels of the hosts the capture talked to ("mdemir" for mdemir.myshop.test): the base URL shows them anyway. */
function hostLabels(taint: Taint): Set<string> {
  let out = LABELS.get(taint);
  if (!out) {
    out = new Set();
    for (const a of taint.allowed) for (const l of a.replace(/^[a-z]+:\/\//, "").split(/[.:]/)) if (l) out.add(l);
    LABELS.set(taint, out);
  }
  return out;
}

/**
 * Identifier forms of recorded values that occur in the text, with the form
 * found: whole, or with the "s" a singularised name lost ("OguzDemirtaSetting"
 * from the path segment "oguz-demirtas" followed by "settings").
 */
function aliasesIn(taint: Taint, grams: Set<string>): [alias: string, forms: string[]][] {
  const out: [string, string[]][] = [];
  for (const a of taint.aliases) {
    const forms = [a, ...(a.length >= 9 && a.endsWith("s") ? [a.slice(0, -1)] : [])].filter((f) => grams.has(f));
    if (forms.length) out.push([a, forms]);
  }
  return out;
}

/** An identity found inside a compound token, unless it is a label of the API's own host. */
function inPieces(taint: Taint, pieces: Set<string>, v: string): boolean {
  return taint.identities.has(v) && pieces.has(v) && !hostLabels(taint).has(v);
}

/** An identity as its pieces joined without separators: "ece_ak" → "eceak", "Lee" → "lee". */
function joinedForm(identity: string): string {
  return identity.split(PIECE_SEP).filter(Boolean).join("").toLowerCase();
}

const IDENTITY_FORMS = new WeakMap<Taint, string[]>();

/** The recorded identities (three or more characters) as their pieces joined: "ece_ak" → "eceak". */
const IDENTITY_FORM_SETS = new WeakMap<Taint, Set<string>>();

function identityJoinedFormSet(taint: Taint): Set<string> {
  let set = IDENTITY_FORM_SETS.get(taint);
  if (!set) IDENTITY_FORM_SETS.set(taint, (set = new Set(identityJoinedForms(taint))));
  return set;
}

function identityJoinedForms(taint: Taint): string[] {
  let out = IDENTITY_FORMS.get(taint);
  if (!out) {
    const set = new Set<string>();
    for (const v of taint.identities) {
      if (taint.allowed.has(v) || hostLabels(taint).has(v)) continue;
      const f = aliasOf(v);
      if (f.length >= 3) set.add(f);
    }
    out = [...set];
    IDENTITY_FORMS.set(taint, out);
  }
  return out;
}

/**
 * Recorded identities (any length from three) that occur as a token or as a run of pieces of a compound
 * token, unless the capture's own host names or boilerplate account for them.
 */
function hiddenIdentities(taint: Taint, tokens: Set<string>, spans: Set<string>): string[] {
  const out: string[] = [];
  for (const v of taint.identities) {
    if (taint.allowed.has(v) || hostLabels(taint).has(v)) continue;
    const j = joinedForm(v);
    if (dataLength(j) < 3) continue;
    if (spans.has(j) || tokens.has(trimDotsDashesTildes(v))) out.push(v);
  }
  return out;
}

/**
 * Find recorded values in an output. Returns one finding per distinct value;
 * whitespace-free values match whole tokens, longer values must occur verbatim.
 */
export function scanText(input: string, taint: Taint | undefined, where: string, ignore?: Set<string>): LeakFinding[] {
  if (!taint || (!taint.values.size && !taint.aliases.size && !taint.identities.size)) return [];
  const text = withDecoded(input);
  const lower = text.toLowerCase();
  const { tokens, grams, pieces, spans } = index(text, taint);
  const found: LeakFinding[] = [];
  const hit = new Set<string>();
  for (const v of recordedValues(taint)) {
    if (taint.allowed.has(v) || ignore?.has(v)) continue;
    const parts = v.split(TOKEN_SPLIT).filter(Boolean);
    if (!parts.length) continue;
    // A value that is itself one of the text's tokens is in the text: no search needed (searching the whole
    // text once per recorded value was values × text).
    const direct = parts.length === 1 && parts[0] === v && tokens.has(v);
    if (
      direct ||
      (parts.length === 1
        ? (tokens.has(trimDotsDashesTildes(parts[0]!)) || inPieces(taint, pieces, v)) && lower.includes(v)
        : parts.every((p) => tokens.has(trimDotsDashesTildes(p))) && lower.includes(v))
    ) {
      found.push({ where, preview: maskPreview(v), kind: "value" });
      hit.add(aliasOf(v));
    }
  }
  // An identity of three characters, or of several parts, inside a compound token or as a token of its
  // own ("remember_lee", "remember_ece_ak"): the checks above need four characters, or whole parts.
  for (const v of hiddenIdentities(taint, tokens, spans)) {
    if (ignore?.has(v) || hit.has(aliasOf(v))) continue;
    hit.add(aliasOf(v));
    found.push({ where, preview: maskPreview(v), kind: "value" });
  }
  for (const [a, forms] of aliasesIn(taint, grams)) {
    if (hit.has(a) || ignore?.has(a)) continue;
    found.push({ where, preview: maskPreview(forms[0]!), kind: "identifier" });
  }
  // An identity with other separators: "ece.kaya" for "ece_kaya".
  for (const t of tokens) {
    if (!/[._\-]/.test(t) || taint.allowed.has(t) || hostLabels(taint).has(t) || taint.identities.has(t)) continue;
    const form = aliasOf(t);
    if (taint.identityForms.has(form) && !hit.has(form)) {
      hit.add(form);
      found.push({ where, preview: maskPreview(t), kind: "identifier" });
    }
  }
  return found;
}

/**
 * Replace recorded values in text meant for reading (prompts, MCP responses,
 * `inspect --json`). Code is never rewritten this way — see {@link scanText}.
 * Everything {@link scanText} would report is replaced: values, identities
 * inside longer tokens, identifier forms in names, slugs and host names
 * ("zeynep-ak.s3…" for "Zeynep Ak"), and percent-encoded forms of all of them.
 */
export function scrubText(text: string, taint: Taint | undefined): string {
  if (!taint) return text;
  const decoded = withDecoded(text);
  const findings = new Set<string>();
  const lower = decoded.toLowerCase();
  const { tokens, grams, pieces, spans } = index(decoded, taint);
  for (const v of recordedValues(taint)) {
    if (taint.allowed.has(v)) continue;
    const parts = v.split(TOKEN_SPLIT).filter(Boolean);
    if (parts.length === 1 && parts[0] === v && tokens.has(v)) findings.add(v);
    else if (parts.length && (parts.every((p) => tokens.has(trimDotsDashesTildes(p))) || (parts.length === 1 && inPieces(taint, pieces, v))) && lower.includes(v)) findings.add(v);
  }
  for (const t of tokens) if (/[._\-]/.test(t) && !taint.allowed.has(t) && !hostLabels(taint).has(t) && taint.identityForms.has(aliasOf(t))) findings.add(t);
  // A value is also redacted as it is written escaped (a property key: synthetic\"secret).
  for (const v of [...findings]) {
    const escaped = JSON.stringify(v).slice(1, -1);
    if (escaped !== v) findings.add(escaped);
  }
  // Longest first, so "a b c" is replaced before "a b".
  const values = [...findings].sort((a, b) => b.length - a.length).map((v) => new RegExp(escapeRe(v), "gi"));
  // Identities of three characters or of several parts, as a token or a run of pieces: replaced where
  // they stand alone between non-letters, never inside a longer word ("sleeve" for "lee").
  const hidden = hiddenIdentities(taint, tokens, spans)
    .sort((a, b) => b.length - a.length)
    .map((v) => new RegExp(`(?<![\\p{L}\\p{N}])${v.split(PIECE_SEP).filter(Boolean).map(escapeRe).join("[._+\\-~%@]*")}(?![\\p{L}\\p{N}])`, "giu"));
  // Identifier forms ("getRememberLee") of any recorded identity, not only of those whose compound path
  // is in this very text: a prompt is scrubbed in parts (the endpoint table, then the types).
  // One pass over the text's identifiers: the runs of their words that could be a form, looked up in a set
  // (not one search of the whole text per identity, which was identities × text).
  const formSet = identityJoinedFormSet(taint);
  const hiddenForms = new Set<string>();
  if (formSet.size) {
    for (const id of decoded.match(/[A-Za-z_$][A-Za-z0-9_$]*/g) ?? []) {
      const ws = words(id);
      const n = Math.min(ws.length, MAX_PIECES);
      for (let i = 0; i < n; i++) {
        let run = "";
        for (let j = i; j < n && j < i + MAX_SPAN; j++) {
          run += ws[j];
          if (formSet.has(run)) hiddenForms.add(run);
        }
      }
    }
  }
  const aliasHits = aliasesIn(taint, grams).flatMap(([, forms]) => forms);
  if (!values.length && !aliasHits.length && !hidden.length && !hiddenForms.size) return text;
  const redact = (s: string): string => {
    let out = s;
    for (const re of values) out = out.replace(re, "<redacted>");
    for (const re of hidden) out = out.replace(re, "<redacted>");
    if (aliasHits.length) {
      // Slugs and host names: the shortest run of pieces that spells the value.
      // A match can only start where a run starts (nothing of its own kind precedes it), so the
      // lookbehind only rules out restarts the engine would have rejected anyway; it stops it from
      // retrying every position inside one long unseparated run, which was quadratic.
      out = out.replace(/(?<![\p{L}\p{N}])[\p{L}\p{N}]+(?:[._+\-~@][\p{L}\p{N}]+)+/gu, (tok) => redactRuns(tok, aliasHits));
      // Identifier forms (a type named after an email) become a neutral name.
      out = out.replace(/[A-Za-z_$][A-Za-z0-9_$]*/g, (id) => {
        const flat = words(id).join("");
        return aliasHits.some((a) => flat.includes(a)) ? "Redacted" : id;
      });
    }
    if (hiddenForms.size) {
      // The same for a short or multi-part identity, which has to be a whole run of the identifier's words
      // ("getRememberLee" for "lee", never "sleeve").
      out = out.replace(/[A-Za-z_$][A-Za-z0-9_$]*/g, (id) => {
        const ws = words(id);
        if (ws.length < 2 && !hiddenForms.has(ws[0] ?? "")) return id;
        const n = Math.min(ws.length, MAX_PIECES);
        for (let i = 0; i < n; i++) {
          let run = "";
          for (let j = i; j < n && j < i + MAX_SPAN; j++) {
            run += ws[j];
            if (hiddenForms.has(run)) return "Redacted";
          }
        }
        return id;
      });
    }
    return out;
  };
  // Percent-encoded tokens are matched in their decoded form ("G%C3%BCl%C5%9Fen").
  return replacePercentRuns(redact(text), (tok) => {
    let d: string;
    try {
      d = decodeURIComponent(tok);
    } catch {
      return tok;
    }
    const r = redact(d);
    return r === d ? tok : r;
  });
}

/**
 * Replace, inside "zeynep-ak.s3.amazonaws.com", the pieces that spell a recorded value: the pieces from
 * the one an occurrence of the value starts in to the one it ends in. The pieces are flattened once and
 * each alias is looked up in the flat text, so the work is linear in the token (it used to rebuild and
 * re-split every run of pieces: cubic on a long property name made of short pieces).
 */
function redactRuns(tok: string, aliases: string[]): string {
  const parts = tok.split(/([._+\-~@])/);
  const n = (parts.length + 1) >> 1;
  let flat = "";
  const start: number[] = [];
  for (let i = 0; i < n; i++) {
    start.push(flat.length);
    flat += words(parts[i * 2]!).join("");
  }
  // The piece a flat offset belongs to (binary search over `start`).
  const pieceAt = (off: number): number => {
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (start[mid]! <= off) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const diff = new Int32Array(n + 1);
  let any = false;
  for (const a of aliases) {
    if (!a) continue;
    for (let k = flat.indexOf(a); k >= 0; k = flat.indexOf(a, k + 1)) {
      diff[pieceAt(k)]!++;
      diff[pieceAt(k + a.length - 1) + 1]!--;
      any = true;
    }
  }
  if (!any) return tok;
  const out: string[] = [];
  let cover = 0;
  for (let i = 0; i < n; i++) {
    cover += diff[i]!;
    if (cover > 0) {
      // One marker for a whole run of covered pieces; the separator after the run's last piece stays.
      let end = i;
      let c = cover;
      while (end + 1 < n && c + diff[end + 1]! > 0) {
        end++;
        c += diff[end]!;
      }
      out.push("<redacted>", parts[end * 2 + 1] ?? "");
      cover = c;
      i = end;
    } else {
      out.push(parts[i * 2]!, parts[i * 2 + 1] ?? "");
    }
  }
  return out.join("");
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A scrubber that knows what the capture recorded: the one behind the mock and `--examples`. */
export function scrubberFor(taint: Taint): Scrubber {
  return new Scrubber({
    recorded: (s) => isTainted(taint, s) || isNamePart(taint, s),
    identity: (s) => isIdentity(taint, s),
    alias: (s) => isAliasRecorded(taint, s),
    keptHost: (h) => taint.allowed.has(h),
    label: (s) => isLabelOnly(taint, s),
    value: (s) => taint.secrets.has(s.trim().toLowerCase()),
    dictionaryKey: (k) => isDictionaryKey(taint, k),
    word: (w) => isPropertyWord(taint, w),
  });
}
