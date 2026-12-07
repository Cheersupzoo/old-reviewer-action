/**
 * A tolerant GraphQL SDL parser: definitions, fields, enum values and the type and directive
 * names each refers to, with 0-based lines and UTF-16 columns. Anything it doesn't understand is
 * skipped up to the next definition.
 */

export interface GqlTok {
  t: 'name' | 'punct' | 'string' | 'num';
  v: string;
  line: number;
  col: number;
  /** Last line the token covers (block strings span lines). */
  endLine: number;
}

export interface GqlName {
  name: string;
  line: number;
  col: number;
}

export interface GqlField extends GqlName {
  /** Last line of the field (its arguments and directives included). */
  endLine: number;
  doc?: string;
  /** The field's type, e.g. `[SchoolTerm!]!`. */
  type: string;
}

export interface GqlDef extends GqlName {
  kind: 'type' | 'interface' | 'input' | 'enum' | 'union' | 'scalar' | 'directive' | 'schema';
  extend: boolean;
  doc?: string;
  fields: GqlField[];
  values: (GqlName & { doc?: string })[];
  /** Type names used (field and argument types, `implements`, union members, schema roots). */
  typeRefs: GqlName[];
  /** Directive names used (`@auth`), without the `@`. */
  directiveRefs: GqlName[];
  endLine: number;
}

const DEF_KEYWORDS = new Set([
  'type',
  'interface',
  'input',
  'enum',
  'union',
  'scalar',
  'directive',
  'schema',
  'extend',
]);

export function tokenize(text: string): GqlTok[] {
  const out: GqlTok[] = [];
  let line = 0;
  let lineStart = 0;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i]!;
    if (c === '\n') {
      line++;
      lineStart = ++i;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r' || c === ',' || c === '﻿') {
      i++;
      continue;
    }
    if (c === '#') {
      while (i < n && text[i] !== '\n') i++;
      continue;
    }
    const col = i - lineStart;
    if (text.startsWith('"""', i)) {
      const start = line;
      let j = i + 3;
      while (j < n && !(text.startsWith('"""', j) && text[j - 1] !== '\\')) {
        if (text[j] === '\n') {
          line++;
          lineStart = j + 1;
        }
        j++;
      }
      out.push({ t: 'string', v: text.slice(i + 3, j), line: start, col, endLine: line });
      i = j + 3;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"' && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1;
      out.push({ t: 'string', v: text.slice(i + 1, j), line, col, endLine: line });
      i = j + 1;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < n && /\w/.test(text[j]!)) j++;
      out.push({ t: 'name', v: text.slice(i, j), line, col, endLine: line });
      i = j;
      continue;
    }
    if (/[-\d]/.test(c)) {
      const m = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(i, i + 64));
      if (m) {
        out.push({ t: 'num', v: m[0], line, col, endLine: line });
        i += m[0].length;
        continue;
      }
    }
    if (text.startsWith('...', i)) {
      out.push({ t: 'punct', v: '...', line, col, endLine: line });
      i += 3;
      continue;
    }
    out.push({ t: 'punct', v: c, line, col, endLine: line });
    i++;
  }
  return out;
}

/** A description string's text, block-string indentation removed. */
function docText(s: string): string {
  const lines = s.split(/\r?\n/);
  const indent = Math.min(
    ...lines
      .slice(1)
      .filter((l) => l.trim())
      .map((l) => l.length - l.trimStart().length),
    Infinity,
  );
  return lines
    .map((l, i) => (i && indent !== Infinity ? l.slice(indent) : l))
    .join('\n')
    .trim();
}

export function parseGql(text: string): GqlDef[] {
  const toks = tokenize(text);
  const defs: GqlDef[] = [];
  let i = 0;
  const at = (k = 0) => toks[i + k];
  const isP = (v: string, k = 0) => at(k)?.t === 'punct' && at(k)!.v === v;
  const isN = (v?: string, k = 0) => at(k)?.t === 'name' && (v === undefined || at(k)!.v === v);
  const nameOf = (t: GqlTok): GqlName => ({ name: t.v, line: t.line, col: t.col });

  /** Skip a balanced (…), […] or {…} starting at the current token. */
  const skipBalanced = () => {
    const open = at()!.v;
    const close = open === '(' ? ')' : open === '[' ? ']' : '}';
    let depth = 0;
    for (; i < toks.length; i++) {
      if (isP(open)) depth++;
      else if (isP(close) && --depth === 0) {
        i++;
        return;
      }
    }
  };
  const directives = (d: GqlDef) => {
    while (isP('@') && isN(undefined, 1)) {
      d.directiveRefs.push(nameOf(at(1)!));
      i += 2;
      if (isP('(')) skipBalanced();
    }
  };
  /** `[Name!]!` → its text; the named type is recorded as a reference. */
  const typeRef = (d: GqlDef): string => {
    let s = '';
    for (; isP('['); i++) s += '[';
    if (isN()) {
      d.typeRefs.push(nameOf(at()!));
      s += at()!.v;
      i++;
    }
    for (; isP('!') || isP(']'); i++) s += at()!.v;
    return s;
  };
  const value = () => {
    if (isP('[') || isP('{') || isP('(')) skipBalanced();
    else if (isP('$')) i += 2;
    else i++;
  };
  const args = (d: GqlDef) => {
    if (!isP('(')) return;
    i++;
    while (i < toks.length && !isP(')')) {
      if (at()!.t === 'string') i++;
      if (!isN()) {
        i++;
        continue;
      }
      i++;
      if (isP(':')) {
        i++;
        typeRef(d);
      }
      if (isP('=')) {
        i++;
        value();
      }
      directives(d);
    }
    i++;
  };
  /** Up to the start of the next definition. */
  const recover = () => {
    const startsDef = (k: number) =>
      isN(undefined, k) && DEF_KEYWORDS.has(at(k)!.v) && (isN(undefined, k + 1) || isP('{', k + 1));
    // A definition, or the description before one.
    while (i < toks.length && !startsDef(0) && !(at()!.t === 'string' && startsDef(1))) i++;
  };

  while (i < toks.length) {
    let doc: string | undefined;
    if (at()!.t === 'string') {
      doc = docText(at()!.v);
      i++;
    }
    const extend = isN('extend');
    if (extend) i++;
    const kw = at();
    if (!kw || kw.t !== 'name' || !DEF_KEYWORDS.has(kw.v) || kw.v === 'extend') {
      i++;
      recover();
      continue;
    }
    i++;
    const kind = kw.v as GqlDef['kind'];
    if (kind === 'directive' && isP('@')) i++;
    const nameTok = kind === 'schema' ? kw : at();
    if (!nameTok || nameTok.t !== 'name') {
      recover();
      continue;
    }
    if (kind !== 'schema') i++;
    const d: GqlDef = {
      ...nameOf(nameTok),
      kind,
      extend,
      ...(doc ? { doc } : {}),
      fields: [],
      values: [],
      typeRefs: [],
      directiveRefs: [],
      endLine: nameTok.line,
    };
    defs.push(d);
    if (kind === 'directive') {
      args(d);
      d.endLine = toks[i - 1]?.endLine ?? d.line;
      recover();
      d.endLine = Math.max(d.endLine, toks[i - 1]?.endLine ?? d.line);
      continue;
    }
    if (isN('implements')) {
      i++;
      if (isP('&')) i++;
      while (isN() && !DEF_KEYWORDS.has(at()!.v)) {
        d.typeRefs.push(nameOf(at()!));
        i++;
        if (isP('&')) i++;
        else break;
      }
    }
    directives(d);
    if (kind === 'union') {
      if (isP('=')) {
        i++;
        if (isP('|')) i++;
        while (isN()) {
          d.typeRefs.push(nameOf(at()!));
          i++;
          if (isP('|')) i++;
          else break;
        }
      }
      d.endLine = toks[i - 1]?.endLine ?? d.line;
      continue;
    }
    if (!isP('{')) {
      d.endLine = toks[i - 1]?.endLine ?? d.line;
      continue;
    }
    i++;
    while (i < toks.length && !isP('}')) {
      let fdoc: string | undefined;
      if (at()!.t === 'string') {
        fdoc = docText(at()!.v);
        i++;
      }
      if (!isN()) {
        // A stray token, or a missing `}` before the next definition.
        if (isP('}')) break;
        i++;
        continue;
      }
      const ft = at()!;
      if (DEF_KEYWORDS.has(ft.v) && isN(undefined, 1) && (isP('{', 2) || isN(undefined, 2) || isP('@', 2)))
        break;
      i++;
      if (kind === 'schema') {
        // query: Query
        if (isP(':')) {
          i++;
          typeRef(d);
        }
        continue;
      }
      if (kind === 'enum') {
        d.values.push({ ...nameOf(ft), ...(fdoc ? { doc: fdoc } : {}) });
        directives(d);
        continue;
      }
      args(d);
      let type = '';
      if (isP(':')) {
        i++;
        type = typeRef(d);
      }
      if (isP('=')) {
        i++;
        value();
      }
      directives(d);
      d.fields.push({ ...nameOf(ft), endLine: toks[i - 1]!.endLine, type, ...(fdoc ? { doc: fdoc } : {}) });
    }
    d.endLine = at()?.line ?? toks.at(-1)?.endLine ?? d.line;
    if (isP('}')) i++;
  }
  return defs;
}
