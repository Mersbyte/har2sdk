/**
 * When do two GraphQL requests mean the same? har2sdk turns inline values into variables on purpose (a recorded
 * value must not stay in the client), so the document it sends can differ from the recorded one. This reader puts
 * every variable's value back in its place and drops the definitions: two requests are the same operation when
 * the results are equal. It shares no code with har2sdk.
 */

const TOKEN = /"""(?:\\"""|[\s\S])*?"""|"(?:\\.|[^"\\\n])*"|#[^\n]*|\$?[A-Za-z_]\w*|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\.\.\.|[^\s,]/g;

function tokens(doc: string): string[] {
  return (doc.match(TOKEN) ?? []).filter((t) => !t.startsWith("#"));
}

function canonical(token: string): string {
  if (token.startsWith('"""')) return JSON.stringify(token.slice(3, -3).trim());
  if (token.startsWith('"')) return JSON.stringify(JSON.parse(token));
  if (/^-?\d/.test(token)) return String(Number(token));
  return token;
}

/** A variable's JSON value as the tokens of the equal GraphQL literal. */
function literal(value: unknown): string[] {
  if (Array.isArray(value)) return ["[", ...value.flatMap(literal), "]"];
  if (value !== null && typeof value === "object") return ["{", ...Object.entries(value).flatMap(([k, v]) => [k, ":", ...literal(v)]), "}"];
  return [JSON.stringify(value)];
}

export function effectiveOperation(doc: string, variables: Record<string, unknown>): string {
  const all = tokens(doc);
  const out: string[] = [];
  const defaults = new Map<string, string[]>();
  let depth = 0;
  for (let i = 0; i < all.length; i++) {
    const t = all[i]!;
    if (t === "{") depth++;
    if (t === "}") depth--;
    if (t === "(" && depth === 0) {
      // Variable definitions: keep the defaults, drop the rest.
      let open = 0;
      let name = "";
      let into: string[] | undefined;
      for (; i < all.length; i++) {
        const d = all[i]!;
        if (d === "(" || d === "[" || d === "{") open++;
        if (d === ")" || d === "]" || d === "}") open--;
        if (open === 0) break;
        if (d.startsWith("$") && open === 1) {
          name = d.slice(1);
          into = undefined;
        } else if (d === "=" && open === 1) defaults.set(name, (into = []));
        else into?.push(canonical(d));
      }
      continue;
    }
    if (t.startsWith("$")) {
      const name = t.slice(1);
      out.push(...(variables[name] !== undefined ? literal(variables[name]) : (defaults.get(name) ?? ["<not given>"])));
    } else out.push(canonical(t));
  }
  // `query { … }` and `{ … }` are the same document.
  if (out[0] === "{") out.unshift("query");
  return out.join(" ");
}

/** The inline values in a document that aren't plain vocabulary: strings anywhere, or any number. */
export function hasInlineValues(doc: string): boolean {
  return tokens(doc).some((t) => t.startsWith('"') || /^-?\d/.test(t));
}
