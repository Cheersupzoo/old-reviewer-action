/**
 * Schema analysis: GraphQL schemas (gqlgen) and SQL (sqlc), linked to the Go code generated from
 * them and written for them. Found from the repo's `gqlgen.yml` and `sqlc.yaml` files, it adds
 *   - definitions and references in `.graphql` / `.gql` files (types, fields, enums, directives),
 *   - tables, columns and enum types from migrations, and the sqlc queries that use them,
 *   - links between a schema field and its resolver (generated interface method and the methods
 *     written for it), GraphQL types and Go models and scalars, sqlc queries and their Go methods,
 *     tables and sqlc's model structs,
 *   - call edges GraphQL field → resolver and Go query method → SQL query → tables, so a trace
 *     runs from an API field down to the tables it touches,
 *   - for each generated file, the files it is generated from.
 * It is a scan of text, not a compiler: what it can't place it leaves out.
 */
import { parse as parseYaml } from 'yaml';
import type { Analysis } from '../build.ts';
import { paramTypes, scanGo, type GoDecl, type GoMember } from './go-scan.ts';
import { parseGql, type GqlDef } from '@prv/schema/gql';
import { SqlSchema } from '@prv/schema/sql';

type Target = Analysis['targets'][number];

export interface SchemaAnalysis {
  analysis: Analysis;
  /** Generated file → the files it is generated from (configs' inputs), repo-relative. */
  sources: Record<string, string[]>;
}

const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const baseOf = (p: string) => p.slice(p.lastIndexOf('/') + 1);
const join = (...parts: string[]) => {
  const out: string[] = [];
  for (const seg of parts.join('/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return out.join('/');
};
/** Lower-cased, underscores dropped: compares GraphQL, Go and SQL names (`user_id` ~ `UserID`). */
const norm = (s: string) => s.replace(/_/g, '').toLowerCase();
const list = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x) => typeof x === 'string') : typeof v === 'string' ? [v] : [];

/** A glob (`*.graphql`, `schema/**\/*.gql`, `{a,b}.graphql`) as a regex over repo-relative paths. */
export function globRe(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*' && glob[i + 1] === '*') {
      i++;
      if (glob[i + 1] === '/') {
        i++;
        re += '(?:.*/)?';
      } else re += '.*';
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '{') re += '(?:';
    else if (c === '}') re += ')';
    else if (c === ',' && re.includes('(?:')) re += '|';
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/** Collects targets, occurrences, edges and links into one Analysis. */
class Out {
  readonly targets: Target[] = [];
  private readonly byKey = new Map<string, number>();
  private readonly docs = new Map<string, { path: string; language: string; occurrences: number[] }>();
  readonly functions: Analysis['functions'] = [];
  readonly edges: Analysis['edges'] = [];
  private readonly linkSet = new Set<string>();
  readonly links: NonNullable<Analysis['links']> = [];
  readonly warnings: string[] = [];

  has(key: string) {
    return this.byKey.get(key);
  }

  target(key: string, t: Target): number {
    let i = this.byKey.get(key);
    if (i === undefined) {
      i = this.targets.length;
      this.targets.push(t);
      this.byKey.set(key, i);
    }
    return i;
  }

  /** A Go declaration, matched to scip-go's symbol by its position. */
  go(path: string, d: { name: string; line: number; col: number }, label: string): number {
    return this.target(`go:${path}:${d.line}:${d.col}`, {
      name: label,
      def: { file: path, line: d.line, col: d.col, endCol: d.col + d.name.length },
    });
  }

  occ(
    path: string,
    language: string,
    line: number,
    col: number,
    endCol: number,
    target: number,
    def: boolean,
  ) {
    let d = this.docs.get(path);
    if (!d) this.docs.set(path, (d = { path, language, occurrences: [] }));
    d.occurrences.push(line, col, endCol, target, def ? 1 : 0);
  }

  link(from: number, to: number, rel: string, back?: string) {
    const add = (a: number, b: number, r: string) => {
      const k = `${a}>${b}:${r}`;
      if (a === b || this.linkSet.has(k)) return;
      this.linkSet.add(k);
      this.links.push({ from: a, to: b, rel: r });
    };
    add(from, to, rel);
    if (back) add(to, from, back);
  }

  edge(
    caller: number,
    callee: number,
    at: { file: string; line: number; col: number },
    endCol: number,
    abstract = false,
  ) {
    this.edges.push({ caller, callee, at, endCol, ...(abstract ? { abstract: true } : {}) });
  }

  analysis(): Analysis {
    return {
      tool: 'schema',
      positionEncoding: 'utf16',
      targets: this.targets,
      functions: this.functions,
      edges: this.edges,
      externals: [],
      documents: [...this.docs.values()],
      links: this.links,
      warnings: this.warnings,
    };
  }
}

/** Go source files of a package directory (tests excluded). */
function goFilesIn(files: readonly string[], dir: string): string[] {
  return files.filter((f) => dirOf(f) === dir && f.endsWith('.go') && !f.endsWith('_test.go'));
}

export function analyzeSchemas(
  files: readonly string[],
  read: (path: string) => string | undefined,
): SchemaAnalysis | undefined {
  const gqlConfigs = files.filter((f) => /(?:^|\/)\.?gqlgen\.ya?ml$/.test(f));
  const sqlcConfigs = files.filter((f) => /(?:^|\/)sqlc\.(?:ya?ml|json)$/.test(f));
  if (!gqlConfigs.length && !sqlcConfigs.length) return undefined;

  const out = new Out();
  const sources: Record<string, string[]> = {};
  const fileSet = new Set(files);
  const addSources = (gen: string, from: string[]) => {
    if (!fileSet.has(gen) || !from.length) return;
    sources[gen] = [...new Set([...(sources[gen] ?? []), ...from])].sort();
  };

  // Parsed Go files, each read once.
  const goCache = new Map<string, GoDecl[]>();
  const goDecls = (path: string): GoDecl[] => {
    let d = goCache.get(path);
    if (!d) goCache.set(path, (d = scanGo(read(path) ?? '')));
    return d;
  };

  // Go modules, for `models:` bindings to import paths.
  const modules = files
    .filter((f) => /(?:^|\/)go\.mod$/.test(f))
    .flatMap((f) => {
      const m = /^module\s+(\S+)/m.exec(read(f) ?? '');
      return m ? [{ path: m[1]!, dir: dirOf(f) }] : [];
    })
    .sort((a, b) => b.path.length - a.path.length);
  const pkgDir = (importPath: string): string | undefined => {
    for (const m of modules) {
      if (importPath === m.path) return m.dir;
      if (importPath.startsWith(m.path + '/')) return join(m.dir, importPath.slice(m.path.length + 1));
    }
    return undefined;
  };
  /** `example.com/m/pkg.Name` → the declaration of Name in the repo. */
  const goByImport = (ref: string): { path: string; decl: GoDecl } | undefined => {
    const dot = ref.lastIndexOf('.');
    if (dot < 0) return undefined;
    const dir = pkgDir(ref.slice(0, dot));
    if (dir === undefined) return undefined;
    const name = ref.slice(dot + 1);
    for (const p of goFilesIn(files, dir)) {
      const decl = goDecls(p).find((d) => d.name === name && d.kind !== 'method');
      if (decl) return { path: p, decl };
    }
    return undefined;
  };

  for (const cfgPath of gqlConfigs) {
    try {
      gqlgen(cfgPath, parseYaml(read(cfgPath) ?? '') ?? {});
    } catch (e) {
      out.warnings.push(`${cfgPath}: ${(e as Error).message}`);
    }
  }
  for (const cfgPath of sqlcConfigs) {
    try {
      const text = read(cfgPath) ?? '';
      sqlc(cfgPath, cfgPath.endsWith('.json') ? JSON.parse(text) : (parseYaml(text) ?? {}));
    } catch (e) {
      out.warnings.push(`${cfgPath}: ${(e as Error).message}`);
    }
  }
  return { analysis: out.analysis(), sources };

  // ---- GraphQL (gqlgen) ----------------------------------------------------------------------

  function gqlgen(cfgPath: string, cfg: Record<string, any>) {
    const dir = dirOf(cfgPath);
    const rel = (p: string) => (dir ? (p.startsWith(dir + '/') ? p.slice(dir.length + 1) : undefined) : p);
    const globs = (list(cfg.schema).length ? list(cfg.schema) : ['schema.graphql']).map((g) =>
      globRe(join(g)),
    );
    const schemaFiles = files.filter((f) => {
      const r = rel(f);
      return r !== undefined && /\.(?:graphqls?|gql)$/.test(f) && globs.some((g) => g.test(r));
    });
    if (!schemaFiles.length) return;
    const ns = dir || '.';

    // Generated Go: the executable schema (resolver interfaces) and the models.
    const exec = cfg.exec ?? {};
    const execFiles =
      exec.layout === 'follow-schema'
        ? goFilesIn(files, join(dir, exec.dir ?? '.'))
        : [join(dir, exec.filename ?? 'generated.go')].filter((f) => fileSet.has(f));
    const modelFile = join(dir, cfg.model?.filename ?? 'models_gen.go');
    const federation = cfg.federation?.filename ? join(dir, cfg.federation.filename) : undefined;
    for (const g of [...execFiles, modelFile, ...(federation ? [federation] : [])])
      addSources(g, schemaFiles);

    const ifaces = new Map<string, { path: string; decl: GoDecl }>();
    for (const p of execFiles)
      for (const d of goDecls(p))
        if (d.kind === 'interface' && d.name.endsWith('Resolver')) ifaces.set(d.name, { path: p, decl: d });
    const models = new Map<string, { path: string; decl: GoDecl }>();
    if (fileSet.has(modelFile))
      for (const d of goDecls(modelFile))
        if (d.kind !== 'method' && d.kind !== 'func') models.set(d.name, { path: modelFile, decl: d });

    // Methods people write for the resolver interfaces: in the configured resolver package, or
    // wherever code returns a QueryResolver / MutationResolver.
    const resolverDirs = new Set<string>();
    if (cfg.resolver?.dir) resolverDirs.add(join(dir, cfg.resolver.dir));
    else if (cfg.resolver?.filename) resolverDirs.add(dirOf(join(dir, cfg.resolver.filename)));
    const generated = new Set([...execFiles, modelFile]);
    for (const f of files) {
      if (!f.endsWith('.go') || f.endsWith('_test.go') || generated.has(f)) continue;
      const d = dirOf(f);
      if (resolverDirs.has(d)) continue;
      const t = read(f);
      if (
        t &&
        /\)\s*(?:Query|Mutation|Subscription)\(\)\s+\*?(?:\w+\.)?(?:Query|Mutation|Subscription)Resolver\b/.test(
          t,
        )
      )
        resolverDirs.add(d);
    }
    const resolverMethods = [...resolverDirs].flatMap((d) =>
      goFilesIn(files, d).flatMap((p) =>
        goDecls(p)
          .filter((x) => x.kind === 'method')
          .map((decl) => ({ path: p, decl })),
      ),
    );

    const parsed = schemaFiles.map((path) => {
      const text = read(path) ?? '';
      return { path, lines: text.split(/\r?\n/), defs: parseGql(text) };
    });

    // Root operation types: `schema { query: Q }`, else Query / Mutation / Subscription.
    const roots = new Map([
      ['Query', 'query'],
      ['Mutation', 'mutation'],
      ['Subscription', 'subscription'],
    ]);
    for (const { defs } of parsed)
      for (const d of defs)
        if (d.kind === 'schema') {
          roots.clear();
          // typeRefs are in order: query, mutation, subscription as written.
          for (const r of d.typeRefs) roots.set(r.name, 'operation');
        }

    const typeKey = (name: string) => `gql:${ns}:${name}`;
    const KIND: Record<GqlDef['kind'], [kind: string, kindName: string]> = {
      type: ['struct', 'type'],
      interface: ['interface', 'interface'],
      input: ['struct', 'input'],
      enum: ['enum', 'enum'],
      union: ['type', 'union'],
      scalar: ['type', 'scalar'],
      directive: ['function', 'directive'],
      schema: ['type', 'schema'],
    };
    const dedent = (ls: string[]) => {
      const indent = Math.min(...ls.filter((l) => l.trim()).map((l) => l.length - l.trimStart().length));
      return ls
        .map((l) => l.slice(Number.isFinite(indent) ? indent : 0))
        .join('\n')
        .trim();
    };
    const occ = (path: string, line: number, col: number, len: number, t: number, def: boolean) =>
      out.occ(path, 'graphql', line, col, col + len, t, def);

    // Definitions: base definitions first, so `extend type Query` in another file refers to them.
    const types = new Map<string, { t: number; kind: GqlDef['kind']; fields: Map<string, number> }>();
    const fieldsAt: {
      type: string;
      kind: GqlDef['kind'];
      field: GqlDef['fields'][number];
      t: number;
      path: string;
    }[] = [];
    const valuesAt: { type: string; name: string; t: number }[] = [];
    for (const pass of [false, true]) {
      for (const { path, lines, defs } of parsed) {
        for (const d of defs) {
          if (d.kind === 'schema' || d.extend !== pass) continue;
          const isDirective = d.kind === 'directive';
          const key = isDirective ? `gql:${ns}:@${d.name}` : typeKey(d.name);
          let info = types.get(key);
          if (!info) {
            const [kind, kindName] = KIND[d.kind];
            const t = out.target(key, {
              name: isDirective ? `@${d.name}` : d.name,
              def: { file: path, line: d.line, col: d.col, endCol: d.col + d.name.length },
              kind,
              kindName,
              signature: dedent(
                lines.slice(d.line, (d.fields.length || d.values.length ? d.line : d.endLine) + 1),
              ).replace(/\s*\{$/, ''),
              signatureLang: 'graphql',
              ...(d.doc ? { doc: d.doc } : {}),
            });
            info = { t, kind: d.kind, fields: new Map() };
            types.set(key, info);
            occ(path, d.line, d.col, d.name.length, t, true);
          } else occ(path, d.line, d.col, d.name.length, info.t, false);
          const op = roots.get(d.name);
          for (const f of d.fields) {
            const t = out.target(`${key}.${f.name}`, {
              name: `${d.name}.${f.name}`,
              def: { file: path, line: f.line, col: f.col, endCol: f.col + f.name.length },
              kind: 'field',
              kindName: op ?? (d.kind === 'input' ? 'input field' : 'field'),
              signature: dedent(lines.slice(f.line, f.endLine + 1)),
              signatureLang: 'graphql',
              ...(f.doc ? { doc: f.doc } : {}),
            });
            info.fields.set(f.name, t);
            occ(path, f.line, f.col, f.name.length, t, true);
            fieldsAt.push({ type: d.name, kind: d.kind, field: f, t, path });
            // API operations read like functions: they show among changed functions and start traces.
            if (op) out.functions.push({ target: t, file: path, startLine: f.line, endLine: f.endLine });
          }
          for (const v of d.values) {
            const t = out.target(`${key}.${v.name}`, {
              name: `${d.name}.${v.name}`,
              def: { file: path, line: v.line, col: v.col, endCol: v.col + v.name.length },
              kind: 'constant',
              kindName: 'enum value',
              ...(v.doc ? { doc: v.doc } : {}),
            });
            occ(path, v.line, v.col, v.name.length, t, true);
            valuesAt.push({ type: d.name, name: v.name, t });
          }
        }
      }
    }
    // References.
    for (const { path, defs } of parsed) {
      for (const d of defs) {
        for (const r of d.typeRefs) {
          const t = types.get(typeKey(r.name));
          if (t) occ(path, r.line, r.col, r.name.length, t.t, false);
        }
        for (const r of d.directiveRefs) {
          const t = types.get(`gql:${ns}:@${r.name}`);
          if (t) occ(path, r.line, r.col, r.name.length, t.t, false);
        }
      }
    }

    // ---- links to Go ----
    const bindings = (cfg.models ?? {}) as Record<
      string,
      { model?: string | string[]; fields?: Record<string, { fieldName?: string }> }
    >;
    const goTypeOf = (name: string): { path: string; decl: GoDecl } | undefined => {
      for (const ref of list(bindings[name]?.model)) {
        const found = goByImport(ref);
        if (found) return found;
      }
      return models.get(name) ?? [...models.values()].find((m) => norm(m.decl.name) === norm(name));
    };
    for (const [key, info] of types) {
      const name = key.slice(typeKey('').length);
      if (name.startsWith('@')) continue;
      if (info.kind === 'scalar') {
        // A scalar maps to a type, or to MarshalX / UnmarshalX functions.
        for (const ref of list(bindings[name]?.model)) {
          const found = goByImport(ref);
          if (found) {
            out.link(info.t, out.go(found.path, found.decl, found.decl.name), 'Go type', 'GraphQL scalar');
            continue;
          }
          const dot = ref.lastIndexOf('.');
          const pdir = dot < 0 ? undefined : pkgDir(ref.slice(0, dot));
          if (pdir === undefined) continue;
          const base = ref.slice(dot + 1);
          for (const p of goFilesIn(files, pdir))
            for (const d of goDecls(p))
              if (d.kind === 'func' && (d.name === `Marshal${base}` || d.name === `Unmarshal${base}`))
                out.link(
                  info.t,
                  out.go(p, d, d.name),
                  d.name.startsWith('Un') ? 'Go unmarshal' : 'Go marshal',
                  'GraphQL scalar',
                );
        }
        continue;
      }
      const go = goTypeOf(name);
      if (!go) continue;
      const goT = out.go(go.path, go.decl, go.decl.name);
      out.link(info.t, goT, 'Go type', 'GraphQL type');
      if (info.kind === 'enum') {
        for (const v of valuesAt.filter((x) => x.type === name)) {
          const c = goDecls(go.path).find(
            (d) => d.kind === 'const' && norm(d.name) === norm(go.decl.name + v.name),
          );
          if (c) out.link(v.t, out.go(go.path, c, c.name), 'Go constant', 'GraphQL enum value');
        }
      }
    }

    for (const { type, field, t, path, kind } of fieldsAt) {
      // gqlgen has no resolvers for interface fields.
      if (kind === 'interface') continue;
      const at = { file: path, line: field.line, col: field.col };
      const endCol = field.col + field.name.length;
      const iface = ifaces.get(`${goTypeName(type)}Resolver`);
      const m = iface?.decl.members?.find((x) => x.params !== undefined && norm(x.name) === norm(field.name));
      if (iface && m) {
        const im = out.go(iface.path, m, `${iface.decl.name}.${m.name}`);
        out.link(t, im, 'Resolver interface', 'GraphQL field');
        const want = paramTypes(m.params!).slice(1).join(',');
        const impls = resolverMethods.filter(
          (r) =>
            r.decl.name === m.name &&
            paramTypes(r.decl.params ?? '')
              .slice(1)
              .join(',') === want,
        );
        for (const r of impls) {
          const rt = out.go(r.path, r.decl, `${r.decl.recv}.${r.decl.name}`);
          out.link(t, rt, 'Resolver', 'GraphQL field');
          out.edge(t, rt, at, endCol);
        }
        out.edge(t, im, at, endCol, true);
        continue;
      }
      // A plain field: the model's struct field.
      const go = goTypeOf(type);
      if (!go || go.decl.kind !== 'struct') continue;
      const goName = bindings[type]?.fields?.[field.name]?.fieldName;
      const f = go.decl.members?.find((x: GoMember) =>
        goName ? x.name === goName : x.json === field.name || norm(x.name) === norm(field.name),
      );
      if (f) out.link(t, out.go(go.path, f, `${go.decl.name}.${f.name}`), 'Go field', 'GraphQL field');
    }
  }

  // ---- SQL (sqlc) ----------------------------------------------------------------------------

  function sqlc(cfgPath: string, cfg: Record<string, any>) {
    const dir = dirOf(cfgPath);
    const entries: { schema: string[]; queries: string[]; out?: string }[] =
      String(cfg.version) === '1'
        ? (cfg.packages ?? []).map((p: any) => ({
            schema: list(p.schema),
            queries: list(p.queries),
            out: p.path,
          }))
        : (cfg.sql ?? []).map((s: any) => ({
            schema: list(s.schema),
            queries: list(s.queries),
            out: s.gen?.go?.out,
          }));
    /** Paths in a config: a file, or the `.sql` files directly in a directory. */
    const sqlFiles = (paths: string[]) =>
      [
        ...new Set(
          paths.flatMap((p) => {
            const full = join(dir, p);
            if (fileSet.has(full)) return [full];
            return files.filter((f) => dirOf(f) === full && /\.sql$/i.test(f));
          }),
        ),
      ].sort();
    const schemas = new Map<string, SqlSchema>();
    for (const e of entries) {
      const schemaFiles = sqlFiles(e.schema);
      const queryFiles = sqlFiles(e.queries);
      const ns = schemaFiles.join(',');
      let schema = schemas.get(ns);
      if (!schema) {
        const s = new SqlSchema(
          {
            def(key, kind, label, path, tok, signature) {
              const t = out.target(key, {
                name: label,
                def: { file: path, line: tok.line, col: tok.col, endCol: tok.endCol },
                kind: kind === 'column' ? 'field' : kind === 'enum' ? 'enum' : 'struct',
                kindName: kind,
                ...(signature ? { signature: clip(signature), signatureLang: 'sql' } : {}),
              });
              out.occ(path, 'sql', tok.line, tok.col, tok.endCol, t, true);
            },
            ref(key, path, tok) {
              const t = out.has(key);
              if (t !== undefined) out.occ(path, 'sql', tok.line, tok.col, tok.endCol, t, false);
            },
          },
          String(schemas.size),
        );
        schemas.set(ns, (schema = s));
        for (const p of schemaFiles) schema.migrate(p, read(p) ?? '');
      }
      const queries = new Map<string, number>();
      for (const p of queryFiles) {
        for (const q of schema.queries(p, read(p) ?? '')) {
          const t = out.target(`sqlq:${p}:${q.name}`, {
            name: q.name,
            def: { file: p, line: q.line, col: q.col, endCol: q.col + q.name.length },
            kind: 'function',
            kindName: `query :${q.cmd}`,
            signature: clip(q.text),
            signatureLang: 'sql',
          });
          out.occ(p, 'sql', q.line, q.col, q.col + q.name.length, t, true);
          out.functions.push({ target: t, file: p, startLine: q.line, endLine: q.endLine });
          queries.set(q.name, t);
          for (const { table, tok } of q.tables) {
            const tt = out.has(table.key);
            if (tt !== undefined) out.edge(t, tt, { file: p, line: tok.line, col: tok.col }, tok.endCol);
          }
        }
      }
      if (!e.out) continue;
      const genDir = join(dir, e.out);
      const genFiles = goFilesIn(files, genDir);
      for (const g of genFiles) {
        const b = baseOf(g);
        if (b.endsWith('.sql.go'))
          addSources(
            g,
            queryFiles.filter((q) => baseOf(q) === b.slice(0, -3)),
          );
        else if (b === 'models.go') addSources(g, schemaFiles);
        else addSources(g, queryFiles);
      }
      linkSqlcGo(genFiles, queries, schema);
    }
  }

  /** sqlc's Go: query methods, the Querier interface, params and row structs, models. */
  function linkSqlcGo(genFiles: string[], queries: Map<string, number>, schema: SqlSchema) {
    for (const g of genFiles) {
      const text = read(g) ?? '';
      const lines = text.split(/\r?\n/);
      // const listUsers = `-- name: ListUsers :many
      const consts = new Map<string, string>();
      for (const m of text.matchAll(/^const (\w+) = `-- name: (\w+) :/gm)) consts.set(m[2]!, m[1]!);
      for (const d of goDecls(g)) {
        if (d.kind === 'method' && d.recv === 'Queries') {
          const q = queries.get(d.name);
          if (q === undefined) continue;
          const mt = out.go(g, d, `Queries.${d.name}`);
          out.link(mt, q, 'SQL query', 'Go method');
          // Where the method runs the query: its use of the query's constant.
          const c = consts.get(d.name);
          let at = { file: g, line: d.line, col: d.col };
          let endCol = d.col + d.name.length;
          if (c) {
            const re = new RegExp(`\\b${c}\\b`);
            for (let l = d.line + 1; l <= d.end; l++) {
              const m = re.exec(lines[l]!);
              if (m) {
                at = { file: g, line: l, col: m.index };
                endCol = m.index + c.length;
                break;
              }
            }
          }
          out.edge(mt, q, at, endCol);
        } else if (d.kind === 'interface' && d.name === 'Querier') {
          for (const m of d.members ?? []) {
            const q = queries.get(m.name);
            if (q === undefined) continue;
            const mt = out.go(g, m, `Querier.${m.name}`);
            out.link(mt, q, 'SQL query', 'Go interface method');
            out.edge(mt, q, { file: g, line: m.line, col: m.col }, m.col + m.name.length);
          }
        } else if (d.kind === 'const' && [...consts].some(([, c]) => c === d.name)) {
          const name = [...consts].find(([, c]) => c === d.name)![0];
          const q = queries.get(name);
          if (q !== undefined) out.link(out.go(g, d, d.name), q, 'SQL query');
        } else if (d.kind === 'struct') {
          const m = /^(\w+?)(Params|Row)$/.exec(d.name);
          const q = m ? queries.get(m[1]!) : undefined;
          if (q !== undefined) {
            out.link(out.go(g, d, d.name), q, 'SQL query');
            continue;
          }
          if (baseOf(g) !== 'models.go') continue;
          const table = [...schema.tables.values()].find(
            (t) => norm(d.name) === norm(t.name) || norm(d.name) === norm(singular(t.name)),
          );
          const tt = table && out.has(table.key);
          if (!table || tt === undefined) continue;
          const st = out.go(g, d, d.name);
          out.link(tt, st, 'Go model', 'Table');
          for (const f of d.members ?? []) {
            const col = f.db ?? f.json;
            const ck = col
              ? table.columns.get(col)
              : [...table.columns].find(([c]) => norm(c) === norm(f.name))?.[1];
            const ct = ck ? out.has(ck) : undefined;
            if (ct !== undefined) out.link(ct, out.go(g, f, `${d.name}.${f.name}`), 'Go field', 'Column');
          }
        } else if (d.kind === 'type' && baseOf(g) === 'models.go') {
          for (const [name, key] of schema.types) {
            const tt = out.has(key);
            if (tt !== undefined && norm(name) === norm(d.name))
              out.link(tt, out.go(g, d, d.name), 'Go type', 'SQL enum');
          }
        }
      }
    }
  }
}

/** gqlgen's Go name for a GraphQL type: as written, first letter upper-cased. */
const goTypeName = (n: string) => n[0]!.toUpperCase() + n.slice(1);

/** English singular, as sqlc names model structs after tables (`users` → `User`). */
function singular(name: string): string {
  const i = name.lastIndexOf('_') + 1;
  const head = name.slice(0, i);
  const w = name.slice(i);
  if (/ies$/.test(w)) return head + w.slice(0, -3) + 'y';
  if (/(?:ss|us|is)$/.test(w)) return name;
  if (/(?:s|x|z|ch|sh)es$/.test(w)) return head + w.slice(0, -2);
  if (/s$/.test(w)) return head + w.slice(0, -1);
  return name;
}

/** Hover text: at most 40 lines. */
function clip(s: string): string {
  const lines = s.split('\n');
  return lines.length > 40 ? [...lines.slice(0, 40), '…'].join('\n') : s;
}
