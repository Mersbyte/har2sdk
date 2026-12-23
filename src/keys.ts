/**
 * Compound object keys: are they a dictionary's entries (`okilic#EUW`, `zkaya/home`, `05|32`) or property
 * names (`user.name`, `application/json`, `items[0]`)?
 *
 * A single key can't tell: `o.kilic` and `user.name` look alike. The evidence is in the object and in the rest of
 * the capture. Sibling keys joined in the same way that hold values of the same shape are the entries of a
 * dictionary, unless every word in them is a word that names things: one of the usual words of property names, or
 * a word this capture uses as a property name of its own.
 */
import { ascii, singular, words } from "./words.js";

/** What a value looks like from outside: its JSON kinds and, for an object, its fields. No kinds: only null seen. */
export interface ValueForm {
  kinds: ReadonlySet<string>;
  fields: readonly string[];
}

export function valueForm(v: unknown): ValueForm {
  if (v === null || v === undefined) return { kinds: new Set(), fields: [] };
  if (Array.isArray(v)) return { kinds: new Set(["list"]), fields: [] };
  if (typeof v === "object") return { kinds: new Set(["object"]), fields: Object.keys(v).slice(0, 200) };
  return { kinds: new Set([typeof v]), fields: [] };
}

/** Everything that joins words, except what joins the words of one name (`due_date`, `content-type`, `O'Brien`) and white space. */
const JOINT = /[^\p{L}\p{M}\p{Nd}_\-\s'’]/u;
const JOINTS = /[^\p{L}\p{M}\p{Nd}_\-\s'’]+/gu;

/** Joints that property names have too: namespaces (`user.name`, `xs:type`), annotations (`total@odata.count`, `$ref`), form fields. */
const NAME_JOINTS = /^[.:@$[\]]*$/;

/**
 * How a key is put together: its joints, each once (`okilic#EUW` → `#`, `items[3][qty]` → `[]`, `@okilic` → `@`).
 * A dot beside another joint belongs to a part (`o.kilic#EUW`), and a `[]` at the end marks a form's list.
 * Undefined for a key that is one plain name.
 */
function jointsOf(key: string): string | undefined {
  if (!JOINT.test(key) || !/[\p{L}\p{Nd}]/u.test(key)) return undefined;
  const all = new Set((key.replace(/\[\]$/, "").match(JOINTS) ?? []).join(""));
  if (!all.size) return undefined;
  if (all.size > 1) all.delete(".");
  return [...all].sort().join("");
}

export function isCompoundKey(key: string): boolean {
  return jointsOf(key) !== undefined;
}

/**
 * The usual words of property names, namespaces and media types. A word that is missing here costs a dictionary
 * type instead of named properties; a person's name that is here could end up in the output. So: no names.
 */
const NAMING_WORDS = new Set(
  (
    // Things and people in their roles.
    "account action activity actor address admin agent alert amount answer api app application area article asset attachment attribute audience audit author avatar balance bank banner basket batch billing block board body booking bool boolean brand browser bucket budget build button cache calendar call campaign card cart catalog category cell change channel charge chart chat check checkout city class client cloud cluster code collection color colour column comment commit company component condition config configuration connection contact container content context contract cookie count counter country coupon course creator credit currency custom customer dashboard data database date day db default delivery department description design detail device dialog dimension discount display document domain draft duration edit editor element email end endpoint entity entry env environment error event example expense export extension feature feed feedback field file filter flag folder font footer form format frame frequency function gateway gender geo gift goal graph grid group guest header health height hidden history home hook host hour http https icon id image import inbox index info input integration interval inventory invoice issue item job key keyboard keyword kind label lang language last lat latency layout lead left legal length level license limit line link list lng loading locale location lock log login logo logout mail margin marketing media member menu merchant message meta metadata method metric middle min minute mobile mode model module money month name nav navigation network next node note notice notification number object odata offer office offset operation option order organization origin os output owner package padding page pagination panel parameter parent partner password path payload payment percent performance period permission phone photo pipeline plan platform player plugin point policy popup port position post postal prefix preference preview previous price primary priority privacy process product profile progress project promo promotion property protocol provider proxy public publisher push quantity query question queue quota quote range rank rate rating ratio reason receipt recipient record redirect reference referrer refund region release remote report repository request resource response result retry return review reward right role room root route row rule runtime sale sample schedule schema scope score screen script search second secondary secret section security seller sender server service session setting settings shape share shipment shipping shop sidebar signature site size sku slot sms snapshot social sort source space span speed stack stage start state statistic stats status step stock storage store stream street string style subject subscription subtitle subtotal success suffix summary supplier support surname symbol sync system tab table tag target task tax team telemetry template tenant term test text theme thread threshold thumbnail ticket tile time timeout timestamp timezone title toggle token tool tooltip top topic total trace tracking traffic transaction transfer transition translation transport trial trigger type ui unit update upload uri url usage user username validation value variable variant vendor version video view visibility visitor volume warehouse warning web webhook website week weight widget width window workflow workspace year zip zone zoom " +
    "accent accuracy adapter advert affiliate allergen allocation altitude arch arrival assignee assignment auction backup badge baggage barcode baseline beneficiary bid biography birth bitrate block blog bonus bounce breadcrumb broker bundle bus cabin caption carrier cart case certificate chapter checksum checkpoint child choice claim clip clock cluster codec cohort commission compiler complaint compression concurrency consent consumer controller conversion core cost course cpu crop cursor customization cycle datasource deadline debit debug decimal definition density deposit depth descriptor destination diagnostic diff digest director disk distance district donation door dose download driver email embed emoji employee employer encoding engine episode epoch estimate exam exception executable execution exit experience experiment expiration expiry export fee fingerprint firmware flight font foreground formatter forward fps freight fuel fulfillment gas gauge generation git greeting handler hardware hash heading headline heap hint holiday hotel hub identifier identity impression incident increment indicator ingredient init inspection instance institution instruction insurance interest interface invitation ip itinerary journal journey kernel label lane launch leaderboard lease lesson library line listing load loan locator logger lot loyalty machine maintenance manager manifest manufacturer map mapping marker market match material measure memory menu merge migration milestone mission mount movie music mutation namespace nationality neighborhood nutrition occupation offline onboarding operator origin outcome outlet output packet parcel parent parser participant passenger patient payout payroll peer persona phase pickup pid pin pixel placeholder playlist poll pool portfolio power precision prescription presence preset principal printer probe procedure proof property provision purchase purpose quality quantile quiz radius ram reaction reader rebate recipe recommendation recovery redis referral regex register registry relation reminder renderer renewal rent reply reporter reservation reset resolution restaurant retention revenue revision rewrite ride rollout rotation router routing safety salary satellite schedule scheduler school scroll sdk season seat segment semester sensor sentiment sequence serial series serving severity shade shadow shard shift shopper signal signup skill socket solution song speaker speech split sponsor sport spring stock stop story strategy streak student submission substitute suggestion survey switch symptom syntax taxonomy teacher telephone temperature tenure terminal terrain tier tip tone torque tour touch tracker train transcript transit travel treatment trend trip truck tuition turnover tutorial typography undo upgrade upstream usage utility vaccine vat vehicle velocity venue verification vision visit vital voice void voltage wallet warranty watch wave wear weather webcam wind wire wizard workbench worker workout zoom " +
    // What is said about them.
    "accepted active actual added all allow allowed any archived auto available average autosave avg base begin best blocked bold bottom cancelled closed complete completed compact confirm confirmed connected copy create created current dark deep delete deleted denied disabled done down dry empty enable enabled estimated exact expired external failed fast final first fixed free full global hash head high inactive inline internal invalid is kilobytes known large latest light local locked long low main manual max maximum mean median medium minimum missing monthly net new no none off old on online only open opened optional order out paid pending per pinned private raw read ready real received recent remaining removed required resolved restricted safe save saved selected sent short shown simple single small special standard static sum total unique unknown unread up updated urgent used valid verified visible void voided wrap write yearly yes " +
    // Joining words of names.
    "a an and as at by for from has in of or per the to with " +
    // Query operators and list positions.
    "after asc before between contains desc eq equals exists expand orderby select skiptoken gt gte like lt lte ne nin not qty where " +
    // Namespaces of XML turned into JSON, linked data and telemetry.
    "atom aws dc dcterms envelope fault foaf gcp hal href html iam io itunes k8s kubernetes ld ns og org owl php rdf rdfs rel rss rpc self skos soap soapenv sql ssl svc svg tcp tls twitter udp wsa wsdl wsse www xhtml xlink xml xmlns xs xsd xsi " +
    // Media types.
    "aac audio cdata comment avi avif basic bmp bzip bzip2 cbor css csv docx encoded epub flac gif gzip heic jpe jpeg jpg js json jsonapi jsonl ld markdown mixed mp mpeg msgpack msword multipart ndjson octet ogg otf patch pdf plain png problem protobuf related rtf seq svg tar tiff ttf urlencoded vnd wasm wav webm webp woff x xls xlsx yaml yml zstd"
  ).split(/\s+/),
);

/**
 * Compound names a specification defines, whole: a dictionary's keys can share the sigil or prefix (`$okilic`,
 * `xs:okilic`), but not the name.
 */
const STANDARD_NAMES = new Set([
  // JSON Schema (all drafts), JSON-LD 1.1
  ..."schema id ref anchor dynamicRef dynamicAnchor recursiveRef recursiveAnchor defs comment vocabulary".split(" ").map((w) => "$" + w),
  ..."base container context direction graph id import included index json language list nest none prefix propagate protected reverse set type value version vocab".split(" ").map((w) => "@" + w),
  // XML Schema: built-in types, elements and facets, under its two usual prefixes
  ...(
    "anyType anySimpleType anyAtomicType anyURI base64Binary boolean byte date dateTime dateTimeStamp dayTimeDuration decimal double duration ENTITIES ENTITY error float gDay gMonth gMonthDay gYear gYearMonth hexBinary ID IDREF IDREFS int integer language long Name NCName negativeInteger NMTOKEN NMTOKENS nonNegativeInteger nonPositiveInteger normalizedString NOTATION positiveInteger QName short string time token unsignedByte unsignedInt unsignedLong unsignedShort yearMonthDuration " +
    "all alternative annotation any anyAttribute appinfo assert assertion attribute attributeGroup choice complexContent complexType defaultOpenContent documentation element enumeration explicitTimezone extension field fractionDigits group import include key keyref length list maxExclusive maxInclusive maxLength minExclusive minInclusive minLength notation openContent override pattern redefine restriction schema selector sequence simpleContent simpleType totalDigits union unique whiteSpace"
  )
    .split(" ")
    .flatMap((w) => ["xs:" + w, "xsd:" + w]),
  // Registered media types with a digit, which would otherwise read as ids
  ..."application/mp4 application/x-7z-compressed application/x-bzip2 application/x-amz-json-1.0 application/x-amz-json-1.1 audio/3gpp audio/3gpp2 audio/ac3 audio/eac3 audio/mp3 audio/mp4 font/woff2 image/jp2 video/3gpp video/3gpp2 video/AV1 video/H264 video/H265 video/mp2t video/mp4 video/VP8 video/VP9".split(" "),
]);

/** Is a key, as a whole, a name that a specification defines (`$ref`, `xs:int`, `video/mp4`)? */
export function isStandardName(key: string): boolean {
  return STANDARD_NAMES.has(key);
}

/** `application/vnd.acme.order+json`, `application/x-ndjson`: a media type whose subtype is a vendor's or unregistered. */
const VENDOR_MEDIA_TYPE = /^(application|audio|font|image|message|model|multipart|text|video)\/(vnd\.|x-)[\w.+-]+$/i;

/** Is a word a property name of this capture? */
export type KnownWord = (word: string) => boolean;

const POSITION = /^\p{Nd}{1,2}$/u;

/** Is this part of a key a name, by its words? */
function isNaming(part: string, known?: KnownWord): boolean {
  if (part.length > 64) return false;
  // Property names are mostly written in Latin letters, so a word in another script has to be known itself.
  if (/[^\x00-\x7f]/.test(ascii(part))) return !!known?.(part.toLowerCase());
  return words(part).every((word) => {
    const w = word.replace(/\d+/g, "");
    return w.length === 1 || NAMING_WORDS.has(word) || (w !== "" && (NAMING_WORDS.has(w) || NAMING_WORDS.has(singular(w)) || !!known?.(w)));
  });
}

/**
 * Is every part of a compound key a name, so that the key can be a property's? A number of one or two digits
 * beside a name is a position (`items[0]`); a longer one is an id, and numbers alone name nothing (`05|32`).
 */
export function namesThings(key: string, known?: KnownWord): boolean {
  if (isStandardName(key) || VENDOR_MEDIA_TYPE.test(key)) return true;
  const parts = key.split(JOINT).filter(Boolean);
  const names = parts.filter((p) => !POSITION.test(p));
  return names.length > 0 && names.every((p) => isNaming(p, known));
}

/** Has a compound key no word at all that names things (`o.kilic`, `okilic[1]`)? Single letters are no words. */
function namesNothing(key: string, known?: KnownWord): boolean {
  return key.split(JOINT).every((p) => !/\p{L}.*\p{L}/u.test(p) || !isNaming(p, known));
}

/** Rewrite the parts of a dictionary's key that are data; names, short numbers beside them and the joints stay. */
export function mapDataParts(key: string, fake: (part: string) => string, known?: KnownWord): string {
  if (isStandardName(key)) return key;
  const numbers = !key.split(JOINT).some((p) => p && !/^\p{Nd}+$/u.test(p));
  return key.replace(/[\p{L}\p{M}\p{Nd}_\-\s'’]+/gu, (p) => ((POSITION.test(p) && !numbers) || (!/^\p{Nd}+$/u.test(p) && isNaming(p, known)) ? p : fake(p)));
}

/**
 * Do at least two of these values share a shape: two lists, two values of one scalar type, or two objects with a
 * field in common (entries of a dictionary may have optional fields)? A null fits every shape.
 */
function shareShape(forms: readonly ValueForm[]): boolean {
  const seen = new Set<string>();
  for (const f of forms) {
    if (!f.kinds.size) {
      if (forms.length > 1) return true;
      continue;
    }
    const marks = [...f.kinds].filter((k) => k !== "object");
    if (f.kinds.has("object")) marks.push(...(f.fields.length ? f.fields.map((x) => "." + x) : ["{}"]));
    if (marks.some((m) => seen.has(m))) return true;
    for (const m of marks) seen.add(m);
  }
  return false;
}

/** Do all these values have one scalar type in common (nulls aside)? */
function oneScalarType(forms: readonly ValueForm[]): boolean {
  const some = forms.filter((f) => f.kinds.size);
  return some.length === 0 || [...some[0]!.kinds].some((k) => k !== "object" && k !== "list" && some.every((f) => f.kinds.has(k)));
}

const structured = (f: ValueForm): boolean => f.kinds.has("object") || f.kinds.has("list");

/**
 * The compound keys of an object that are data, so that the object is a dictionary. Among the keys joined in the
 * same way (`#`, `/`, `.`…), two or more and at least one not made of naming words:
 * - joined by something property names don't use (`#`, `|`, `/`…), or numbers only: always;
 * - holding records or lists: when two of them share a shape;
 * - holding scalars: when all values of the object have the same type and at least half of its keys are compound.
 *   Beside other values the object can be a record (`{"id": 7, "parcel.weight": 2, "parcel.height": 3}`), so it takes
 *   two keys with values of the same type that have no naming word in them at all (`o.kilic`, `z.kaya`).
 * An object's only key is data when it holds a record or a list and isn't a dotted or namespaced name.
 */
export function compoundDataKeys(entries: readonly (readonly [key: string, form: ValueForm])[], known?: KnownWord): string[] {
  const groups = new Map<string, (readonly [string, ValueForm])[]>();
  for (const e of entries) {
    const joints = jointsOf(e[0]);
    if (joints === undefined) continue;
    const g = groups.get(joints);
    if (g) g.push(e);
    else groups.set(joints, [e]);
  }
  const out: string[] = [];
  for (const [joints, group] of groups) {
    const unnamed = group.filter(([k]) => !namesThings(k, known));
    if (!unnamed.length) continue;
    const forms = group.map(([, f]) => f);
    const isDictionary = (): boolean => {
      if (group.length === 1) return entries.length === 1 && structured(forms[0]!) && !/^[.:@$]*$/.test(joints);
      if (!NAME_JOINTS.test(joints) || group.every(([k]) => !/\p{L}/u.test(k))) return true;
      if (forms.some(structured)) return shareShape(forms);
      if (group.length * 2 >= entries.length && oneScalarType(entries.map(([, f]) => f))) return true;
      const nameless = unnamed.filter(([k]) => namesNothing(k, known)).map(([, f]) => f);
      return nameless.length >= 2 && oneScalarType(nameless);
    };
    if (isDictionary()) out.push(...unnamed.map(([k]) => k));
  }
  return out;
}
