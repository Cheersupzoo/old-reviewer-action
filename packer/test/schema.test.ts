import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PackReader,
  bufferSource,
  type CallsBucket,
  type DocShard,
  type SymBucket,
  type SymTab,
} from '@prv/pack-format';
import { buildPack, type Analysis } from '../src/build.ts';
import { analyzeSchemas, globRe } from '../src/schema/index.ts';
import { paramTypes, scanGo } from '../src/schema/go-scan.ts';
import { parseGql } from '../src/schema/gql.ts';
import { SqlSchema } from '../src/schema/sql.ts';

const repoRoot = join(import.meta.dirname, '../../..');
const fx = (n: string) => join(import.meta.dirname, 'fixtures', n);
const SAMPLE = 'fixtures/schema-sample';
const read = (p: string) => {
  try {
    return readFileSync(join(repoRoot, p), 'utf8');
  } catch {
    return undefined;
  }
};
function walk(dir: string): string[] {
  return readdirSync(join(repoRoot, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(`${dir}/${e.name}`) : [`${dir}/${e.name}`],
  );
}

describe('parseGql', () => {
  const defs = parseGql(readFileSync(join(repoRoot, SAMPLE, 'graph/schema.graphql'), 'utf8'));
  const byName = (n: string) => defs.find((d) => d.name === n)!;

  it('finds definitions, fields with their arguments, enum values and descriptions', () => {
    expect(defs.map((d) => `${d.kind} ${d.name}`)).toEqual([
      'scalar Time',
      'directive auth',
      'type User',
      'type Order',
      'enum OrderStatus',
      'type Query',
    ]);
    const user = byName('User');
    expect(user.doc).toBe('A customer.');
    expect(user.fields.map((f) => [f.name, f.type])).toEqual([
      ['id', 'ID!'],
      ['name', 'String!'],
      ['createdAt', 'Time!'],
      ['orders', '[Order!]!'],
    ]);
    expect(user.fields[1]!.doc).toBe('Shown in the app.');
    expect(byName('OrderStatus').values.map((v) => v.name)).toEqual(['PENDING', 'SHIPPED']);
    // `user(id: ID!): User @auth(role: "admin")` on line 24
    const q = byName('Query');
    expect(q.fields[0]).toMatchObject({ name: 'user', line: 24, col: 2, endLine: 24 });
    expect(q.directiveRefs.map((r) => r.name)).toEqual(['auth']);
    expect(q.typeRefs.map((r) => r.name)).toEqual(['ID', 'User']);
  });

  it('reads extensions, inputs, unions and multi-line fields', () => {
    const d = parseGql(
      [
        'extend type Query {',
        '  search(',
        '    "What to look for."',
        '    text: String! = "x"',
        '  ): [Result!]! @deprecated',
        '}',
        'union Result = | User | Order',
        'input In @one { a: [[Int!]] = [[1]] }',
      ].join('\n'),
    );
    expect(d.map((x) => `${x.extend ? 'extend ' : ''}${x.kind} ${x.name}`)).toEqual([
      'extend type Query',
      'union Result',
      'input In',
    ]);
    expect(d[0]!.fields[0]).toMatchObject({ name: 'search', line: 1, endLine: 4, type: '[Result!]!' });
    expect(d[1]!.typeRefs.map((r) => r.name)).toEqual(['User', 'Order']);
    expect(d[2]!.fields[0]).toMatchObject({ name: 'a', type: '[[Int!]]' });
  });
});

describe('scanGo', () => {
  it('finds declarations at the name, as scip-go does', () => {
    const decls = scanGo(
      [
        'package x', //                                                       0
        'type Q interface {', //                                              1
        '\tGet(ctx context.Context, id string) (*T, error)', //               2
        '}', //                                                               3
        'type T struct {', //                                                 4
        '\tID   string `json:"id" db:"id"`', //                                5
        '\t*Embedded', //                                                     6
        '}', //                                                               7
        'func (r *res) Get(ctx context.Context, id string) (*T, error) {', // 8
        '\treturn nil, nil', //                                               9
        '}', //                                                               10
        'func Get[T any](', //                                                11
        '\ta T,', //                                                          12
        ') {}', //                                                            13
        'const (', //                                                         14
        '\tA T = "a"', //                                                     15
        ')', //                                                               16
      ].join('\n'),
    );
    expect(decls.map((d) => [d.kind, d.name, d.line, d.col, d.end])).toEqual([
      ['interface', 'Q', 1, 5, 3],
      ['struct', 'T', 4, 5, 7],
      ['method', 'Get', 8, 14, 10],
      ['func', 'Get', 11, 5, 13],
      ['const', 'A', 15, 1, 15],
    ]);
    expect(decls[0]!.members).toEqual([
      { name: 'Get', line: 2, col: 1, params: 'ctx context.Context, id string' },
    ]);
    expect(decls[1]!.members).toEqual([{ name: 'ID', line: 5, col: 1, json: 'id', db: 'id' }]);
    expect(decls[2]!.recv).toBe('res');
  });

  it('compares parameter lists by type, without package names', () => {
    expect(paramTypes('ctx context.Context, obj *graph.User, a, b *int32')).toEqual([
      'Context',
      '*User',
      '*int32',
      '*int32',
    ]);
    expect(paramTypes('ctx context.Context, f func(a, b int) error')).toEqual([
      'Context',
      'func(a,bint)error',
    ]);
  });
});

describe('SqlSchema', () => {
  type Ev = [string, string, number, number];
  function run(migrations: string[], query?: string) {
    const ev: Ev[] = [];
    const s = new SqlSchema(
      {
        def: (key, kind, _label, _p, tok) =>
          ev.push([`def ${kind}`, key.replace('sql:0:', ''), tok.line, tok.col]),
        ref: (key, _p, tok) => ev.push(['ref', key.replace('sql:0:', ''), tok.line, tok.col]),
      },
      '0',
    );
    migrations.forEach((m, i) => s.migrate(`m${i}.up.sql`, m));
    const queries = query ? s.queries('q.sql', query) : [];
    return { ev, queries, s };
  }

  it('defines tables, columns and enums, and follows ALTER TABLE', () => {
    const { ev, s } = run([
      "CREATE TYPE mood AS ENUM ('ok');\nCREATE TABLE IF NOT EXISTS public.\"users\" (\n  id text PRIMARY KEY,\n  m mood,\n  CONSTRAINT c CHECK (id <> '')\n);",
      'ALTER TABLE users ADD COLUMN email text, RENAME COLUMN m TO feeling;\nCREATE INDEX ON users (lower(email));',
    ]);
    expect(ev).toEqual([
      ['def enum', 'type:mood', 0, 12],
      ['def table', 'users', 1, 35],
      ['def column', 'users.id', 2, 2],
      ['def column', 'users.m', 3, 2],
      ['ref', 'users.id', 4, 22],
      ['ref', 'users', 0, 12],
      ['def column', 'users.email', 0, 29],
      ['ref', 'users.m', 0, 55],
      ['def column', 'users.m', 0, 60],
      ['ref', 'users', 1, 16],
      ['ref', 'users.email', 1, 29],
    ]);
    expect([...s.tables.get('users')!.columns.keys()]).toEqual(['id', 'm', 'email', 'feeling']);
  });

  it('finds the tables a query uses, through aliases, and the columns it names', () => {
    const { ev, queries } = run(
      ['CREATE TABLE a (id int, name text);\nCREATE TABLE b (id int, a_id int);'],
      '-- name: Q :many\nSELECT x.name, a_id\nFROM a x JOIN b ON b.a_id = x.id\nWHERE name = @name;',
    );
    expect(queries).toMatchObject([{ name: 'Q', cmd: 'many', line: 0, col: 9, endLine: 3 }]);
    expect(queries[0]!.tables.map((t) => t.table.name)).toEqual(['a', 'b']);
    expect(ev.filter((e) => e[0] === 'ref')).toEqual([
      ['ref', 'a', 2, 5],
      ['ref', 'b', 2, 14],
      ['ref', 'a.name', 1, 9],
      // a_id: only b has it
      ['ref', 'b.a_id', 1, 15],
      ['ref', 'b.a_id', 2, 21],
      ['ref', 'a.id', 2, 30],
      ['ref', 'a.name', 3, 6],
    ]);
  });
});

describe('globRe', () => {
  it('matches gqlgen schema globs', () => {
    expect(globRe('graph/*.graphql').test('graph/a.graphql')).toBe(true);
    expect(globRe('graph/*.graphql').test('graph/x/a.graphql')).toBe(false);
    expect(globRe('**/*.{gql,graphqls}').test('a/b/c.gql')).toBe(true);
    expect(globRe('**/*.{gql,graphqls}').test('c.graphqls')).toBe(true);
  });
});

describe('schema analysis on fixtures/schema-sample', () => {
  const files = walk(SAMPLE);

  it('maps generated files to their sources', () => {
    const { sources } = analyzeSchemas(files, read)!;
    const g = `${SAMPLE}/graph`;
    const d = `${SAMPLE}/db`;
    expect(sources).toEqual({
      [`${g}/generated.go`]: [`${g}/mutation.graphql`, `${g}/schema.graphql`],
      [`${g}/models_gen.go`]: [`${g}/mutation.graphql`, `${g}/schema.graphql`],
      [`${d}/gen/users.sql.go`]: [`${d}/queries/users.sql`],
      [`${d}/gen/models.go`]: [
        `${d}/migrations/001_init.down.sql`,
        `${d}/migrations/001_init.up.sql`,
        `${d}/migrations/002_email.up.sql`,
      ],
      [`${d}/gen/db.go`]: [`${d}/queries/users.sql`],
      [`${d}/gen/querier.go`]: [`${d}/queries/users.sql`],
    });
  });

  async function pack() {
    const schema = analyzeSchemas(files, read)!;
    const { pack } = buildPack({
      repo: 'acme/shop',
      headSha: 'h',
      baseSha: 'b',
      mergeBaseSha: 'm',
      scip: [{ data: readFileSync(fx('schema-sample.scip')), root: SAMPLE }],
      analyses: [
        JSON.parse(readFileSync(fx('schema-sample.analysis.json'), 'utf8')) as Analysis,
        schema.analysis,
      ],
      tools: {},
      sources: schema.sources,
      readFile: read,
    });
    const r = await PackReader.open(bufferSource(pack));
    const symtab = (await r.get('symtab')) as SymTab;
    const sym = (await r.get('sym:0')) as SymBucket;
    const calls = (await r.get('calls:0')) as CallsBucket;
    const find = (label: string, kindName?: string) => {
      const i = symtab.label.findIndex((l, k) => l === label && (!kindName || sym[k]!.kindName === kindName));
      if (i < 0) throw new Error(`no symbol ${label}`);
      return i;
    };
    const related = (label: string, kindName?: string) =>
      (sym[find(label, kindName)]!.related ?? []).map((x) => `${x.rel}: ${symtab.label[x.s]}`).sort();
    const callees = (s: number) =>
      calls[s]?.callees.map((e) => symtab.label[e.s] + (e.approx ? ' ~' : '')) ?? [];
    return { r, symtab, sym, find, related, callees };
  }

  it('links GraphQL fields to resolvers and models, and scalars and enums to Go', async () => {
    const { related, sym, find } = await pack();
    expect(related('Query.user')).toEqual([
      'Resolver interface: QueryResolver.User',
      'Resolver: userResolver.User',
    ]);
    // Declared in `extend type Query` in another file.
    expect(related('Query.users')).toEqual([
      'Resolver interface: QueryResolver.Users',
      'Resolver: userResolver.Users',
    ]);
    expect(related('Mutation.renameUser')).toEqual([
      'Resolver interface: MutationResolver.RenameUser',
      'Resolver: mutationResolver.RenameUser',
    ]);
    expect(related('User.orders')).toEqual([
      'Resolver interface: UserResolver.Orders',
      'Resolver: userFieldResolver.Orders',
    ]);
    expect(related('User.name')).toEqual(['Go field: User.Name']);
    expect(related('RenameUserInput.name')).toEqual(['Go field: RenameUserInput.Name']);
    expect(related('User', 'type')).toEqual(['Go type: graph.User']);
    expect(related('OrderStatus.SHIPPED')).toEqual(['Go constant: graph.OrderStatusShipped']);
    expect(related('Time', 'scalar')).toEqual(['Go type: scalar.Time']);
    // And back.
    expect(related('userResolver.User')).toEqual(['GraphQL field: Query.user']);
    const f = sym[find('Query.user')]!;
    expect(f.kindName).toBe('query');
    expect(f.signature).toBe('user(id: ID!): User @auth(role: "admin")');
    expect(f.signatureLang).toBe('graphql');
  });

  it('links sqlc queries to their Go methods, and tables and columns to models', async () => {
    const { related, sym, find } = await pack();
    expect(related('GetUser')).toEqual([
      'Go interface method: Querier.GetUser',
      'Go method: Queries.GetUser',
    ]);
    expect(related('Queries.GetUser')).toEqual(['SQL query: GetUser']);
    expect(related('Querier.RenameUser')).toEqual(['SQL query: RenameUser']);
    expect(related('gen.RenameUserParams')).toEqual(['SQL query: RenameUser']);
    expect(related('users', 'table')).toEqual(['Go model: gen.User']);
    expect(related('orders', 'table')).toEqual(['Go model: gen.Order']);
    expect(related('users.email')).toEqual(['Go field: User.Email']);
    expect(related('order_status')).toEqual(['Go type: gen.OrderStatus']);
    const q = sym[find('GetUser')]!;
    expect(q.kindName).toBe('query :one');
    expect(q.signature).toMatch(/^-- name: GetUser :one\nSELECT u\.id/);
    // users.email is defined by the second migration and used by the query.
    expect(q.defs[0]).toBeDefined();
    expect(sym[find('users.email')]!.refCount).toBe(1);
  });

  it('traces a GraphQL field down to the tables', async () => {
    const { find, callees } = await pack();
    expect(callees(find('Query.user'))).toEqual(['userResolver.User']);
    expect(callees(find('userResolver.User'))).toContain('Querier.GetUser');
    expect(callees(find('Querier.GetUser'))).toEqual(['GetUser']);
    expect(callees(find('Queries.GetUser'))).toContain('GetUser');
    expect(callees(find('GetUser'))).toEqual(['users']);
    // The CTE is not a table; both real tables are.
    expect(callees(find('ListOrders'))).toEqual(['orders', 'users']);
  });

  it('indexes .graphql and .sql files and stores the sources', async () => {
    const { r, find } = await pack();
    const files = r.manifest.files;
    expect(r.manifest.languages).toEqual(['go', 'graphql', 'sql']);
    const shard = (await r.get(`doc:${files.indexOf(`${SAMPLE}/graph/mutation.graphql`)}`)) as DocShard;
    expect(shard.language).toBe('graphql');
    // `users: [User!]!` in `extend type Query`, line 6: the field is defined and User is referenced.
    const occ = [];
    for (let i = 0; i < shard.occ.length; i += 6) occ.push(shard.occ.slice(i, i + 6));
    expect(occ.filter((o) => o[0] === 6)).toEqual([
      [6, 2, 6, 7, find('Query.users'), 1],
      [6, 10, 6, 14, find('User', 'type'), 0],
    ]);
    expect(await r.get('sources')).toMatchObject({
      [`${SAMPLE}/db/gen/users.sql.go`]: [`${SAMPLE}/db/queries/users.sql`],
    });
  });

  it('leaves out files without configs', () => {
    expect(analyzeSchemas(['a.go', 'b.sql'], () => '')).toBeUndefined();
  });
});
