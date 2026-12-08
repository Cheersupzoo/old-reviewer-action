/**
 * A line-based scan of the Go declarations code generators write (gqlgen, sqlc) and of the
 * resolver methods people write for them. Positions are 0-based lines and UTF-16 columns of the
 * declared name, which is where scip-go puts the definition, so a declaration found here resolves
 * to its SCIP symbol.
 */

export interface GoMember {
  name: string;
  line: number;
  col: number;
  /** Struct fields: `json:"…"` and `db:"…"` tag names. */
  json?: string;
  db?: string;
  /** Interface methods: the parameter list, without parentheses. */
  params?: string;
}

export interface GoDecl {
  name: string;
  line: number;
  col: number;
  kind: 'struct' | 'interface' | 'type' | 'func' | 'method' | 'const';
  /** Methods: the receiver's type name. */
  recv?: string;
  /** Funcs and methods: the parameter list, without parentheses. */
  params?: string;
  /** Last line of the declaration (its closing brace), inclusive. */
  end: number;
  members?: GoMember[];
}

const TYPE_RE = /^type\s+([A-Za-z_]\w*)(?:\[[^\]]*\])?\s+(struct|interface)?/;
const FUNC_RE =
  /^func\s+(?:\(\s*(?:\w+\s+)?\*?\s*([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*\)\s*)?([A-Za-z_]\w*)(?:\[[^\]]*\])?\(/d;
const CONST_RE = /^const\s+([A-Za-z_]\w*)\b/;
const GROUP_MEMBER_RE = /^\t([A-Za-z_]\w*)\b/;

/** The text from `open` (just past a `(`) to its matching `)`, across lines. */
function balanced(lines: readonly string[], line: number, open: number): { text: string; endLine: number } {
  let depth = 1;
  let out = '';
  for (let l = line; l < lines.length; l++) {
    const s = lines[l]!;
    for (let i = l === line ? open : 0; i < s.length; i++) {
      const c = s[i]!;
      if (c === '(') depth++;
      else if (c === ')' && --depth === 0) return { text: out, endLine: l };
      out += c;
    }
    out += '\n';
  }
  return { text: out, endLine: lines.length - 1 };
}

/** The line of the `}` closing a top-level declaration that starts on `line`. */
function closing(lines: readonly string[], line: number): number {
  // `type x struct{ *Root }`, `func f() { return 1 }`: opened and closed on the line.
  const l = lines[line]!;
  if ((l.match(/\{/g)?.length ?? 0) <= (l.match(/\}/g)?.length ?? 0)) return line;
  for (let l = line + 1; l < lines.length; l++) if (lines[l]!.startsWith('}')) return l;
  return lines.length - 1;
}

const tagOf = (line: string, key: string) => new RegExp(`\\b${key}:"([^",]*)`).exec(line)?.[1] || undefined;

export function scanGo(text: string): GoDecl[] {
  const lines = text.split(/\r?\n/);
  const out: GoDecl[] = [];
  let group: 'type' | 'const' | null = null;
  for (let l = 0; l < lines.length; l++) {
    const s = lines[l]!;
    if (group) {
      if (s.startsWith(')')) {
        group = null;
        continue;
      }
      const m = GROUP_MEMBER_RE.exec(s);
      if (m) out.push({ name: m[1]!, line: l, col: 1, kind: group, end: l });
      continue;
    }
    if (/^type\s*\($/.test(s)) {
      group = 'type';
      continue;
    }
    if (/^const\s*\($/.test(s)) {
      group = 'const';
      continue;
    }
    let m = TYPE_RE.exec(s);
    if (m) {
      const name = m[1]!;
      const col = s.indexOf(name, 4);
      const kind = (m[2] as 'struct' | 'interface' | undefined) ?? 'type';
      const end = kind === 'type' ? l : closing(lines, l);
      const d: GoDecl = { name, line: l, col, kind, end };
      if (kind !== 'type') {
        d.members = [];
        for (let k = l + 1; k < end; k++) {
          const ln = lines[k]!;
          const t = ln.trimStart();
          if (!t || t.startsWith('//')) continue;
          const indent = ln.length - t.length;
          if (kind === 'struct') {
            const f = /^([A-Za-z_]\w*)\s+\S/.exec(t);
            if (!f) continue; // embedded field
            d.members.push({
              name: f[1]!,
              line: k,
              col: indent,
              json: tagOf(ln, 'json'),
              db: tagOf(ln, 'db'),
            });
          } else {
            const f = /^([A-Za-z_]\w*)\(/.exec(t);
            if (!f) continue;
            d.members.push({
              name: f[1]!,
              line: k,
              col: indent,
              params: balanced(lines, k, indent + f[0].length).text,
            });
          }
        }
      }
      out.push(d);
      l = end;
      continue;
    }
    m = FUNC_RE.exec(s);
    if (m) {
      const name = m[2]!;
      const col = m.indices![2]![0];
      const p = balanced(lines, l, m[0].length);
      const end = closing(lines, p.endLine);
      out.push({ name, line: l, col, kind: m[1] ? 'method' : 'func', recv: m[1], params: p.text, end });
      l = end;
      continue;
    }
    m = CONST_RE.exec(s);
    if (m) out.push({ name: m[1]!, line: l, col: s.indexOf(m[1]!, 6), kind: 'const', end: l });
  }
  return out;
}

/** Parameter types, package qualifiers dropped: `ctx context.Context, where *pkg.W` → [Context, *W]. */
export function paramTypes(params: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = '';
  for (const c of params) {
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    if (c === ',' && depth === 0) {
      parts.push(cur);
      cur = '';
    } else cur += c;
  }
  if (cur.trim()) parts.push(cur);
  const types: string[] = [];
  let pending = 0;
  for (const raw of parts) {
    const p = raw.replace(/\s+/g, ' ').trim();
    if (!p) continue;
    const m = /^[A-Za-z_]\w* (.+)$/.exec(p);
    if (!m) {
      pending++;
      continue;
    }
    const t = m[1]!.replace(/\b[A-Za-z_]\w*\./g, '').replace(/\s+/g, '');
    for (; pending > 0; pending--) types.push(t);
    types.push(t);
  }
  return types;
}
