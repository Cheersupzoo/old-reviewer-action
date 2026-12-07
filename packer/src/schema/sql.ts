/**
 * Tables, columns and enum types from SQL migrations, and the sqlc queries that use them. A
 * tolerant, PostgreSQL-flavoured scan rather than a parser: it understands the statements
 * migrations are made of (CREATE / ALTER / DROP TABLE, CREATE INDEX, CREATE TYPE … AS ENUM, views)
 * and, in queries, which tables a query reads or writes and which of their columns it names.
 * Positions are 0-based lines and UTF-16 columns.
 */

export interface SqlTok {
  t: 'word' | 'qid' | 'str' | 'num' | 'punct' | 'param';
  /** Words are lower-cased (SQL folds unquoted names); quoted names keep their case. */
  v: string;
  line: number;
  col: number;
  endCol: number;
}

export function tokenizeSql(text: string, firstLine = 0): SqlTok[] {
  const out: SqlTok[] = [];
  let line = firstLine;
  let lineStart = 0;
  let i = 0;
  const n = text.length;
  const newline = (j: number) => {
    line++;
    lineStart = j + 1;
  };
  while (i < n) {
    const c = text[i]!;
    if (c === '\n') {
      newline(i);
      i++;
      continue;
    }
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (text.startsWith('--', i)) {
      while (i < n && text[i] !== '\n') i++;
      continue;
    }
    if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      const j = end < 0 ? n : end + 2;
      for (let k = i; k < j; k++) if (text[k] === '\n') newline(k);
      i = j;
      continue;
    }
    const col = i - lineStart;
    if (c === "'" || (c === '$' && /^\$\w*\$/.test(text.slice(i, i + 64)))) {
      // 'string' or $tag$ … $tag$ (function bodies).
      const close = c === "'" ? "'" : /^\$\w*\$/.exec(text.slice(i, i + 64))![0];
      let j = i + close.length;
      for (;;) {
        const k = text.indexOf(close, j);
        if (k < 0) {
          j = n;
          break;
        }
        if (close === "'" && text[k + 1] === "'") {
          j = k + 2;
          continue;
        }
        j = k + close.length;
        break;
      }
      const startLine = line;
      for (let k = i; k < j; k++) if (text[k] === '\n') newline(k);
      out.push({ t: 'str', v: '', line: startLine, col, endCol: line === startLine ? col + j - i : col + 1 });
      i = j;
      continue;
    }
    if (c === '"') {
      const k = text.indexOf('"', i + 1);
      const j = k < 0 ? n : k;
      out.push({ t: 'qid', v: text.slice(i + 1, j), line, col: col + 1, endCol: col + 1 + (j - i - 1) });
      i = j + 1;
      continue;
    }
    if (/[A-Za-z_\u0080-￿]/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w$\u0080-￿]/.test(text[j]!)) j++;
      out.push({ t: 'word', v: text.slice(i, j).toLowerCase(), line, col, endCol: col + j - i });
      i = j;
      continue;
    }
    if (/\d/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w.]/.test(text[j]!)) j++;
      out.push({ t: 'num', v: text.slice(i, j), line, col, endCol: col + j - i });
      i = j;
      continue;
    }
    if ((c === '@' || c === '$') && /[\w]/.test(text[i + 1] ?? '')) {
      let j = i + 1;
      while (j < n && /\w/.test(text[j]!)) j++;
      out.push({ t: 'param', v: text.slice(i, j), line, col, endCol: col + j - i });
      i = j;
      continue;
    }
    if (c === ':' && text[i + 1] === ':') {
      out.push({ t: 'punct', v: '::', line, col, endCol: col + 2 });
      i += 2;
      continue;
    }
    out.push({ t: 'punct', v: c, line, col, endCol: col + 1 });
    i++;
  }
  return out;
}

/** Statements: tokens between top-level `;`. */
export function statements(toks: SqlTok[]): SqlTok[][] {
  const out: SqlTok[][] = [];
  let cur: SqlTok[] = [];
  let depth = 0;
  for (const t of toks) {
    if (t.t === 'punct' && t.v === '(') depth++;
    else if (t.t === 'punct' && t.v === ')') depth = Math.max(0, depth - 1);
    if (t.t === 'punct' && t.v === ';' && depth === 0) {
      if (cur.length) out.push(cur);
      cur = [];
    } else cur.push(t);
  }
  if (cur.length) out.push(cur);
  return out;
}

const isName = (t: SqlTok | undefined): t is SqlTok => !!t && (t.t === 'word' || t.t === 'qid');
const isW = (t: SqlTok | undefined, ...v: string[]) => !!t && t.t === 'word' && v.includes(t.v);
const isP = (t: SqlTok | undefined, v: string) => !!t && t.t === 'punct' && t.v === v;

/** Words that start a clause or join, so never an alias or a column. */
const CLAUSE = new Set(
  (
    'select from where and or not in is null as on join left right inner outer full cross lateral natural group by order having ' +
    'limit offset fetch insert into values update set delete returning with recursive case when then else end distinct union ' +
    'all except intersect exists between like ilike any some using only default conflict do nothing window over partition ' +
    'filter for of lock nowait skip true false asc desc nulls first last create alter drop add table index unique primary ' +
    'key references constraint check foreign if cascade restrict column rename to type enum view materialized replace ' +
    'concurrently tablesample'
  ).split(' '),
);

/** Elements of a CREATE TABLE that aren't columns. */
const TABLE_CONSTRAINT = new Set(['constraint', 'primary', 'foreign', 'unique', 'check', 'exclude', 'like']);

export interface SqlTable {
  name: string;
  key: string;
  columns: Map<string, string>;
}

export interface SqlQuery {
  name: string;
  /** `:one`, `:many`, `:exec`, … */
  cmd: string;
  line: number;
  col: number;
  /** Last non-blank line of the query. */
  endLine: number;
  /** The query's text, annotation included. */
  text: string;
  /** Tables used, in order, each with its first mention. */
  tables: { table: SqlTable; tok: SqlTok }[];
}

export interface SqlSink {
  /** A definition of `key` at `tok`; `label` is e.g. "school_term.name". */
  def(
    key: string,
    kind: 'table' | 'column' | 'enum' | 'view',
    label: string,
    path: string,
    tok: SqlTok,
    signature?: string,
  ): void;
  ref(key: string, path: string, tok: SqlTok): void;
}

/** The text of lines `from..to` of `lines`, without blank lines at the ends. */
const slice = (lines: readonly string[], from: number, to: number) =>
  lines
    .slice(from, to + 1)
    .join('\n')
    .trim();

/** The schema the migrations build, statement by statement, in file order. */
export class SqlSchema {
  readonly tables = new Map<string, SqlTable>();
  readonly types = new Map<string, string>();
  private readonly sink: SqlSink;
  /** Keeps keys apart between unrelated schemas in one repo. */
  private readonly ns: string;

  constructor(sink: SqlSink, ns: string) {
    this.sink = sink;
    this.ns = ns;
  }

  /** Read one migration file. Down migrations are skipped: they undo, not define. */
  migrate(path: string, text: string): void {
    if (/\.down\.sql$/i.test(path)) return;
    const lines = text.split(/\r?\n/);
    for (const st of statements(tokenizeSql(text))) this.statement(path, lines, st);
  }

  private table(name: string): SqlTable | undefined {
    return this.tables.get(name);
  }

  /** `[schema.]name` at `i`: the name token and the index after it. */
  private qname(st: SqlTok[], i: number): { tok: SqlTok; next: number } | undefined {
    if (!isName(st[i])) return undefined;
    if (isP(st[i + 1], '.') && isName(st[i + 2])) return { tok: st[i + 2]!, next: i + 3 };
    return { tok: st[i]!, next: i + 1 };
  }

  private refTable(path: string, tok: SqlTok): SqlTable | undefined {
    const t = this.table(tok.v);
    if (t) this.sink.ref(t.key, path, tok);
    return t;
  }

  private refColumns(path: string, t: SqlTable, toks: SqlTok[], skip?: SqlTok) {
    for (let k = 0; k < toks.length; k++) {
      const x = toks[k]!;
      if (
        x === skip ||
        !isName(x) ||
        isP(toks[k + 1], '(') ||
        isP(toks[k - 1], '::') ||
        isP(toks[k - 1], '.')
      )
        continue;
      const c = t.columns.get(x.v);
      if (c) this.sink.ref(c, path, x);
    }
  }

  private defineColumn(path: string, t: SqlTable, tok: SqlTok, signature: string) {
    const existing = t.columns.get(tok.v);
    if (existing) return this.sink.ref(existing, path, tok);
    const key = `${t.key}.${tok.v}`;
    t.columns.set(tok.v, key);
    this.sink.def(key, 'column', `${t.name}.${tok.v}`, path, tok, signature);
  }

  /** `REFERENCES t (cols)` inside `toks`. */
  private references(path: string, toks: SqlTok[]) {
    for (let k = 0; k < toks.length; k++) {
      if (!isW(toks[k], 'references')) continue;
      const q = this.qname(toks, k + 1);
      if (!q) continue;
      const t = this.refTable(path, q.tok);
      if (t && isP(toks[q.next], '(')) {
        const close = toks.findIndex((x, j) => j > q.next && isP(x, ')'));
        this.refColumns(path, t, toks.slice(q.next + 1, close < 0 ? undefined : close));
      }
    }
  }

  private statement(path: string, lines: readonly string[], st: SqlTok[]) {
    let i = 0;
    const words = (...ws: string[]) => {
      let k = i;
      for (const w of ws) {
        if (!isW(st[k], w)) return false;
        k++;
      }
      i = k;
      return true;
    };
    const optional = (...ws: string[]) => void words(...ws);
    const signature = () => slice(lines, st[0]!.line, st.at(-1)!.line);

    if (words('create')) {
      optional('or', 'replace');
      while (isW(st[i], 'temp', 'temporary', 'unlogged', 'global', 'local')) i++;
      if (words('table')) {
        optional('if', 'not', 'exists');
        const q = this.qname(st, i);
        if (!q) return;
        const name = q.tok.v;
        let t = this.table(name);
        if (t) this.sink.ref(t.key, path, q.tok);
        else {
          t = { name, key: `sql:${this.ns}:${name}`, columns: new Map() };
          this.tables.set(name, t);
          this.sink.def(t.key, 'table', name, path, q.tok, signature());
        }
        if (!isP(st[q.next], '(')) return;
        // Elements: top-level comma-separated parts of ( … ).
        const elements: SqlTok[][] = [];
        let cur: SqlTok[] = [];
        let depth = 0;
        let k = q.next + 1;
        for (; k < st.length; k++) {
          const x = st[k]!;
          if (isP(x, '(')) depth++;
          else if (isP(x, ')')) {
            if (depth === 0) break;
            depth--;
          }
          if (depth === 0 && isP(x, ',')) {
            elements.push(cur);
            cur = [];
          } else cur.push(x);
        }
        if (cur.length) elements.push(cur);
        const defs = new Set<SqlTok>();
        for (const el of elements) {
          const first = el[0];
          if (!isName(first) || (first.t === 'word' && TABLE_CONSTRAINT.has(first.v))) continue;
          defs.add(first);
          this.defineColumn(path, t, first, slice(lines, first.line, el.at(-1)!.line).replace(/,$/, ''));
        }
        for (const el of elements) {
          this.references(path, el);
          // Columns named in constraints and checks.
          const first = el[0];
          this.refColumns(path, t, defs.has(first!) ? el.slice(1) : el);
        }
        return;
      }
      if (words('materialized', 'view') || words('view')) {
        optional('if', 'not', 'exists');
        const q = this.qname(st, i);
        if (!q) return;
        let t = this.table(q.tok.v);
        if (!t) {
          t = { name: q.tok.v, key: `sql:${this.ns}:${q.tok.v}`, columns: new Map() };
          this.tables.set(t.name, t);
          this.sink.def(t.key, 'view', t.name, path, q.tok, signature());
        } else this.sink.ref(t.key, path, q.tok);
        this.uses(path, st.slice(q.next));
        return;
      }
      if (words('type')) {
        const q = this.qname(st, i);
        if (!q || !isW(st[q.next], 'as') || !isW(st[q.next + 1], 'enum')) return;
        const key = `sql:${this.ns}:type:${q.tok.v}`;
        if (this.types.has(q.tok.v)) this.sink.ref(key, path, q.tok);
        else {
          this.types.set(q.tok.v, key);
          this.sink.def(key, 'enum', q.tok.v, path, q.tok, signature());
        }
        return;
      }
      optional('unique');
      if (words('index')) {
        optional('concurrently');
        optional('if', 'not', 'exists');
        // The index's own name, then ON [ONLY] table.
        while (i < st.length && !isW(st[i], 'on')) i++;
        i++;
        optional('only');
        const q = this.qname(st, i);
        if (!q) return;
        const t = this.refTable(path, q.tok);
        if (t) this.refColumns(path, t, st.slice(q.next));
        return;
      }
      return;
    }
    if (words('alter', 'table')) {
      optional('if', 'exists');
      optional('only');
      const q = this.qname(st, i);
      if (!q) return;
      const t = this.refTable(path, q.tok);
      if (!t) return;
      // Actions, comma-separated.
      let k = q.next;
      while (k < st.length) {
        let end = k;
        let depth = 0;
        for (; end < st.length; end++) {
          if (isP(st[end], '(')) depth++;
          else if (isP(st[end], ')')) depth--;
          else if (depth === 0 && isP(st[end], ',')) break;
        }
        const act = st.slice(k, end);
        k = end + 1;
        let a = 0;
        if (isW(act[a], 'add')) {
          a++;
          if (isW(act[a], 'constraint', 'primary', 'foreign', 'unique', 'check', 'exclude')) {
            this.references(path, act);
            this.refColumns(path, t, act);
            continue;
          }
          if (isW(act[a], 'column')) a++;
          if (isW(act[a], 'if') && isW(act[a + 1], 'not') && isW(act[a + 2], 'exists')) a += 3;
          const col = act[a];
          if (!isName(col)) continue;
          this.defineColumn(path, t, col, slice(lines, act[0]!.line, act.at(-1)!.line).replace(/,$/, ''));
          this.references(path, act.slice(a + 1));
          continue;
        }
        if (isW(act[a], 'rename')) {
          a++;
          if (isW(act[a], 'to') && isName(act[a + 1])) {
            // The table's new name: the same table.
            const to = act[a + 1]!;
            this.tables.set(to.v, t);
            this.sink.def(t.key, 'table', t.name, path, to);
            continue;
          }
          if (isW(act[a], 'column')) a++;
          const from = act[a];
          const to = act[a + 2];
          if (isName(from) && isW(act[a + 1], 'to') && isName(to)) {
            const c = t.columns.get(from.v);
            if (c) {
              this.sink.ref(c, path, from);
              t.columns.set(to.v, c);
              this.sink.def(c, 'column', `${t.name}.${from.v}`, path, to);
            }
          }
          continue;
        }
        // DROP / ALTER [COLUMN] col …, and anything else naming columns.
        this.references(path, act);
        this.refColumns(path, t, act);
      }
      return;
    }
    if (words('alter', 'type')) {
      const q = this.qname(st, i);
      const key = q && this.types.get(q.tok.v);
      if (key) this.sink.ref(key, path, q.tok);
      return;
    }
    if (words('drop', 'table') || words('drop', 'view') || words('drop', 'materialized', 'view')) {
      optional('if', 'exists');
      for (let k = i; k < st.length; k++)
        if (isName(st[k]) && !CLAUSE.has(st[k]!.v)) this.refTable(path, st[k]!);
      return;
    }
    if (words('comment', 'on')) {
      if (words('table')) {
        const q = this.qname(st, i);
        if (q) this.refTable(path, q.tok);
      } else if (words('column') && isName(st[i]) && isP(st[i + 1], '.') && isName(st[i + 2])) {
        const t = this.refTable(path, st[i]!);
        const c = t?.columns.get(st[i + 2]!.v);
        if (c) this.sink.ref(c, path, st[i + 2]!);
      }
      return;
    }
    // INSERT / UPDATE / DELETE in data migrations, and anything else.
    this.uses(path, st);
  }

  /**
   * The tables and columns a query or other DML statement uses. Tables follow FROM, JOIN, INTO,
   * UPDATE and USING (aliases noted); columns are `alias.col`, or bare names that only one of the
   * statement's tables has.
   */
  uses(path: string, st: SqlTok[]): SqlQuery['tables'] {
    const ctes = new Set<string>();
    const aliases = new Map<string, SqlTable>();
    const used: SqlQuery['tables'] = [];
    const seen = new Set<SqlTable>();
    const tableToks = new Set<SqlTok>();
    for (let k = 0; k < st.length; k++) {
      const x = st[k]!;
      // WITH name AS ( … ), name2 AS ( … )
      if (
        isName(x) &&
        isW(st[k + 1], 'as') &&
        (isP(st[k + 2], '(') || isW(st[k + 2], 'materialized', 'not'))
      ) {
        if (isW(st[k - 1], 'with', 'recursive') || isP(st[k - 1], ',')) ctes.add(x.v);
      }
      if (!isW(x, 'from', 'join', 'into', 'update', 'using')) continue;
      let j = k + 1;
      for (;;) {
        while (isW(st[j], 'only', 'lateral')) j++;
        const q = this.qname(st, j);
        if (!q || (q.tok.t === 'word' && CLAUSE.has(q.tok.v)) || isP(st[q.next], '(') || ctes.has(q.tok.v))
          break;
        const t = this.refTable(path, q.tok);
        j = q.next;
        if (!t) break;
        tableToks.add(q.tok);
        if (!seen.has(t)) {
          seen.add(t);
          used.push({ table: t, tok: q.tok });
        }
        aliases.set(t.name, t);
        if (isW(st[j], 'as')) j++;
        if (isName(st[j]) && !(st[j]!.t === 'word' && CLAUSE.has(st[j]!.v))) {
          aliases.set(st[j]!.v, t);
          j++;
        }
        // FROM a, b
        if (isW(x, 'from') && isP(st[j], ',')) {
          j++;
          continue;
        }
        break;
      }
    }
    const tables = [...seen];
    for (let k = 0; k < st.length; k++) {
      const x = st[k]!;
      if (!isName(x) || tableToks.has(x)) continue;
      if (isP(st[k + 1], '.') && isName(st[k + 2])) {
        // alias.col
        const t = aliases.get(x.v);
        if (!t) continue;
        const c = t.columns.get(st[k + 2]!.v);
        if (c) this.sink.ref(c, path, st[k + 2]!);
        k += 2;
        continue;
      }
      if (x.t === 'word' && CLAUSE.has(x.v)) continue;
      const prev = st[k - 1];
      if (isP(prev, '::') || isP(prev, '.') || isW(prev, 'as') || isP(st[k + 1], '(')) continue;
      const owners = tables.filter((t) => t.columns.has(x.v));
      if (owners.length === 1) this.sink.ref(owners[0]!.columns.get(x.v)!, path, x);
    }
    return used;
  }

  /** The sqlc queries in a query file (`-- name: GetUser :one`), with what they use. */
  queries(path: string, text: string): SqlQuery[] {
    const lines = text.split(/\r?\n/);
    const heads: { name: string; cmd: string; line: number; col: number }[] = [];
    lines.forEach((l, k) => {
      const m = /^\s*--\s*name:\s*([A-Za-z_]\w*)\s*:(\w+)/d.exec(l);
      if (m) heads.push({ name: m[1]!, cmd: m[2]!, line: k, col: m.indices![1]![0] });
    });
    return heads.map((h, n) => {
      const next = heads[n + 1]?.line ?? lines.length;
      let endLine = next - 1;
      while (endLine > h.line && !lines[endLine]!.trim()) endLine--;
      const body = lines.slice(h.line + 1, endLine + 1).join('\n');
      const st = tokenizeSql(body, h.line + 1);
      return { ...h, endLine, text: slice(lines, h.line, endLine), tables: this.uses(path, st) };
    });
  }
}
