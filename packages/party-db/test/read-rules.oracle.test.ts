// This oracle owns the promise that an expression read rule gives one verdict per
// row on both of its lowerings: the in-memory predicate that judges the `?since`
// delta and the fan-out, and the SQLite `WHERE` that judges the snapshot. It owns
// `src/server/read-rules.ts`.
//
// ```ts
// read: (post, v) => or(eq(post.visibility, 'public'), inArray(post.author_id, v.friends))
// compileRead(...).test(row)                 // → true exactly when the row is readable
// SELECT … WHERE ${compileRead(...).where}   // → the same rows
// eq(post.n, viewer.uid)  // → '1' matches the integer 1: a literal takes its column's type
// gt(post.tag, 'a')       // → ReadRuleError when the rule is compiled: no exact SQL lowering
// ```
//
// The two lowerings disagree by default in a handful of places, all of them
// NULL, type conversion, or list edges, and the model is where each decision is
// written down. A row's verdict is SQL's three-valued logic folded to a boolean:
// NULL compared with anything is unknown, `not` keeps unknown unknown, and only
// `true` admits the row. Before comparing, a literal takes the type of the column
// it meets, so a uid claim "1" matches an integer owner 1; a literal that cannot
// convert matches nothing. A NULL in an `inArray` list makes a miss unknown, so
// `not(inArray(x, ['a', null]))` admits no row, and an empty list is false even for
// a NULL column; SQLite and Postgres say both. A
// comparison that names no column is a constant, judged once in JS with strict
// equality, so `eq(viewer.uid, 'admin')` never reaches SQL.
//
// Some rules are refused instead. Each refusal names a place where SQLite's
// affinity rules and JS's `===` answer differently, or where no exact lowering
// exists, so refusing at compile time is the only way to keep one verdict: a range
// comparison on a column that is not a number, or against text; a boolean against a
// column that is not boolean, and the reverse; two columns of different types; a
// column the schema does not declare, a nested path, or a JSON column in a
// comparison; a column compared with an expression; NaN, Infinity or an object as a
// literal; an `inArray` whose left side is not a column or whose right side is not a
// list; any function outside eq, gt, gte, lt, lte, and, or, not, inArray, isNull;
// a rule that returns something that is not an expression; and anything but a
// boolean where a condition is expected, such as a number column alone or a `1`
// inside `and` (SQLite reads a non-zero number as true, TanStack reads anything but
// false and null as true).
//
// Postgres. A read rule plays the part of an RLS policy's `FOR SELECT USING (…)`,
// and the viewer stands in for `current_setting(…)` and the tables a policy would
// subquery. `test/postgres-equivalents.ts` lists which Postgres answer each of the
// decisions above matches, and where it differs on purpose: text ranges, LIKE and
// a boolean against 'true' are refused here and allowed there; a number against a
// text column converts here and is an error there. The Postgres lane
// (`test/pg/postgres-equivalents.test.ts`) checks every Postgres answer the list
// cites. This oracle never runs Postgres.
//
// The authority is issue #33's Stage B notes ("one rule, two lowerings", "a parity
// test runs a grid of rows × rules"), cookbook 6, and architecture §17's rule that
// owner ids compare as text. The model never imports production: it is a separate
// evaluator over the oracle's own rule grammar, and the driver builds each rule
// with the real `@tanstack/db` combinators, as an app would.
//
// Limits: one table of six columns; strings from a small alphabet (SQLite orders
// text by UTF-8 bytes and JS by UTF-16 units, which is why ranges on text are
// refused, not tested); node:sqlite stands in for the DO's SQLite and D1, so an
// engine difference there is out of reach (#18); no Postgres lowering; the wording
// of a refusal is not judged, only that it is a `ReadRuleError`.

import fc from 'fast-check'
import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import { and, eq, gt, gte, IR, inArray, isNull, like, lt, lte, not, or } from '@tanstack/db'
import { z } from 'zod'
import { compileRead } from '../src/server/read-rules.ts'
import { columnsOf } from '../src/server/columns.ts'
import { SqliteAdapter } from '../src/server/sqlite-adapter.ts'
import { definePartyCollection, type RowRefs } from '../src/schema.ts'
import { memoryEngine } from './helpers/sql-engine.ts'

// ---- the grammar ----

type Lit = string | number | boolean | null
// `ghost` is not in the schema; `meta` is a JSON column
type Col = 'author' | 'n' | 'flag' | 'tag' | 'meta' | 'ghost'
type Plain = { lit: Lit } | { viewer: 'uid' }
type Operand = { col: Col } | Plain | { odd: 'nan' | 'inf' | 'obj' } | { isNullOf: Col } | { path: 'tag.x' }
type Cmp = 'eq' | 'gt' | 'gte' | 'lt' | 'lte'
type RuleAst =
  | { op: Cmp; left: Operand; right: Operand }
  | { op: 'const'; left: Plain; right: Plain }
  | { op: 'in'; col: Col; list: Lit[] | 'friends' | 'uid'; wrap: boolean }
  | { op: 'isNull'; col: Col }
  | { op: 'like'; left: { col: Col } | { viewer: 'uid' } }
  | { op: 'raw'; value: boolean | null }
  // a column standing alone as a condition
  | { op: 'bare'; col: Col }
  // and(value, isNull(col)): a literal in a condition's place, beside a column
  | { op: 'andWith'; value: 1 | 'a' | boolean | null; col: Col }
  | { op: 'and' | 'or'; args: RuleAst[] }
  | { op: 'not'; arg: RuleAst }
type Row = { id: string; author: string | null; n: number | null; flag: boolean | null; tag: string | null; meta: { a: number } | null }
type Viewer = { uid: string | null; friends: Lit[] }
type History = { rule: RuleAst; viewer: Viewer; rows: Row[] }

type Kind = 'text' | 'number' | 'boolean'
// the declared columns a rule may compare; `meta` is declared but holds JSON
const KIND: Partial<Record<Col, Kind>> = { author: 'text', n: 'number', flag: 'boolean', tag: 'text' }
const DECLARED = new Set<Col>(['author', 'n', 'flag', 'tag', 'meta'])

const text = fc.constantFrom('a', 'b', 'A', '1', '01', '2', ' 1', 'x1')
const num = fc.constantFrom(0, 1, 2, -1, 2.5)
const lit: fc.Arbitrary<Lit> = fc.oneof(text, num, fc.boolean(), fc.constant(null))
const goodCol = fc.constantFrom<Col>('author', 'n', 'flag', 'tag')
const col = fc.oneof({ weight: 8, arbitrary: goodCol }, { weight: 1, arbitrary: fc.constantFrom<Col>('meta', 'ghost') })
const cmpOp = fc.constantFrom<Cmp>('eq', 'gt', 'gte', 'lt', 'lte')
const plain: fc.Arbitrary<Plain> = fc.oneof({ weight: 3, arbitrary: fc.record({ lit }) }, { weight: 1, arbitrary: fc.record({ viewer: fc.constant('uid' as const) }) })
const columnLike: fc.Arbitrary<Operand> = fc.oneof(
  { weight: 12, arbitrary: fc.record({ col }) },
  { weight: 1, arbitrary: fc.record({ isNullOf: goodCol }) },
  { weight: 1, arbitrary: fc.record({ path: fc.constant('tag.x' as const) }) },
)
const operand: fc.Arbitrary<Operand> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ col }) },
  { weight: 4, arbitrary: plain },
  { weight: 1, arbitrary: fc.record({ odd: fc.constantFrom<'nan' | 'inf' | 'obj'>('nan', 'inf', 'obj') }) },
  { weight: 1, arbitrary: fc.record({ isNullOf: goodCol }) },
)
const comparison: fc.Arbitrary<RuleAst> = fc.oneof(
  fc.record({ op: cmpOp, left: columnLike, right: operand }),
  fc.record({ op: cmpOp, left: operand, right: columnLike }),
)
const leaf: fc.Arbitrary<RuleAst> = fc.oneof(
  { weight: 6, arbitrary: comparison },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('const' as const), left: plain, right: plain }) },
  {
    weight: 3,
    arbitrary: fc.record({
      op: fc.constant('in' as const),
      col,
      list: fc.oneof(
        { weight: 4, arbitrary: fc.array(lit, { maxLength: 3 }) },
        { weight: 2, arbitrary: fc.constant('friends' as const) },
        { weight: 1, arbitrary: fc.constant('uid' as const) },
      ),
      wrap: fc.oneof({ weight: 9, arbitrary: fc.constant(false) }, { weight: 1, arbitrary: fc.constant(true) }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('isNull' as const), col }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('raw' as const), value: fc.constantFrom(true, false, null) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('bare' as const), col }) },
  {
    weight: 1,
    arbitrary: fc.record({ op: fc.constant('andWith' as const), value: fc.constantFrom<1 | 'a' | boolean | null>(1, 'a', true, false, null), col: goodCol }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      op: fc.constant('like' as const),
      left: fc.oneof(fc.record({ col: goodCol }), fc.record({ viewer: fc.constant('uid' as const) })),
    }),
  },
)
// Most rules come from the clean leaves, so the parity laws see rules that compile;
// the wild leaves add every refusal branch at a lower rate.
const notBool: fc.Arbitrary<Lit> = fc.oneof(text, num, fc.constant(null))
const cleanLeaf: fc.Arbitrary<RuleAst> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      op: fc.constant('eq' as const),
      left: fc.record({ col: fc.constantFrom<Col>('author', 'tag', 'n') }),
      right: fc.oneof({ weight: 3, arbitrary: fc.record({ lit: notBool }) }, { weight: 1, arbitrary: fc.record({ viewer: fc.constant('uid' as const) }) }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('eq' as const), left: fc.record({ col: fc.constant<Col>('flag') }), right: fc.record({ lit: fc.oneof(fc.boolean(), fc.constant(null)) }) }) },
  {
    weight: 3,
    arbitrary: fc.record({
      op: cmpOp,
      left: fc.record({ col: fc.constant<Col>('n') }),
      right: fc.oneof(
        { weight: 3, arbitrary: fc.record({ lit: fc.oneof(num, fc.constantFrom('1', '01', '2', ' 1'), fc.constant(null)) }) },
        { weight: 1, arbitrary: fc.record({ viewer: fc.constant('uid' as const) }) },
        { weight: 1, arbitrary: fc.record({ col: fc.constant<Col>('n') }) },
      ),
    }),
  },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('eq' as const), left: fc.record({ col: fc.constantFrom<Col>('author', 'tag') }), right: fc.record({ col: fc.constantFrom<Col>('author', 'tag') }) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('const' as const), left: plain, right: plain }) },
  {
    weight: 3,
    arbitrary: fc.record({
      op: fc.constant('in' as const),
      col: fc.constantFrom<Col>('author', 'tag', 'n'),
      list: fc.oneof(fc.array(notBool, { maxLength: 3 }), fc.constant('friends' as const)),
      wrap: fc.constant(false),
    }),
  },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('isNull' as const), col: goodCol }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('bare' as const), col: fc.constant<Col>('flag') }) },
)
const tree = (leafArb: fc.Arbitrary<RuleAst>) =>
  fc.letrec<{ node: RuleAst }>((tie) => ({
    node: fc.oneof(
      { depthSize: 'small', withCrossShrink: true },
      leafArb,
      fc.record({ op: fc.constantFrom<'and' | 'or'>('and', 'or'), args: fc.array(tie('node'), { minLength: 2, maxLength: 3 }) }),
      fc.record({ op: fc.constant('not' as const), arg: tie('node') }),
    ),
  })).node
const rule: fc.Arbitrary<RuleAst> = fc.oneof({ weight: 3, arbitrary: tree(cleanLeaf) }, { weight: 1, arbitrary: tree(leaf) })

const nullable = <T,>(a: fc.Arbitrary<T>) => fc.oneof({ weight: 3, arbitrary: a }, { weight: 1, arbitrary: fc.constant(null) })
const rows: fc.Arbitrary<Row[]> = fc.uniqueArray(
  fc.record({
    id: fc.constantFrom('r0', 'r1', 'r2', 'r3', 'r4', 'r5'),
    author: nullable(text),
    n: nullable(num),
    flag: nullable(fc.boolean()),
    tag: nullable(text),
    meta: nullable(fc.record({ a: fc.constantFrom(1, 2) })),
  }),
  { selector: (r) => r.id, maxLength: 6 },
)
const viewer: fc.Arbitrary<Viewer> = fc.record({ uid: nullable(text), friends: fc.array(lit, { maxLength: 3 }) })
const history: fc.Arbitrary<History> = fc.record({ rule, viewer, rows })

// ---- the model: what is refused, then SQL's three-valued logic with the conversion law ----

type Verdict = boolean | null
type Expected = { refused: true } | { refused: false; visible: string[]; unknown: boolean }

const plainValue = (o: Plain, viewer: Viewer): Lit => ('lit' in o ? o.lit : viewer.uid)

function convertible(value: Lit, kind: Kind): boolean {
  if (value === null) return true
  return (kind === 'boolean') === (typeof value === 'boolean')
}

// a literal in the type of the column it meets; one that cannot convert keeps its type
function toKind(value: Lit, kind: Kind): Lit {
  if (kind === 'text' && typeof value === 'number') return String(value)
  if (kind === 'number' && typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value)
  return value
}

const isRange = (op: Cmp) => op !== 'eq'

function refused(ast: RuleAst, viewer: Viewer, top: boolean): boolean {
  switch (ast.op) {
    case 'raw':
      return top
    case 'and':
    case 'or':
      return ast.args.some((a) => refused(a, viewer, false))
    case 'not':
      return refused(ast.arg, viewer, false)
    case 'like':
      return true
    case 'bare':
      return KIND[ast.col] !== 'boolean'
    case 'andWith':
      return ast.value !== null && typeof ast.value !== 'boolean'
    case 'const':
      return false
    case 'isNull':
      return !DECLARED.has(ast.col)
    case 'in': {
      const kind = KIND[ast.col]
      if (ast.wrap || ast.list === 'uid' || !kind) return true
      const list = ast.list === 'friends' ? viewer.friends : ast.list
      return list.some((v) => !convertible(v, kind))
    }
    default: {
      const sides = [ast.left, ast.right]
      if (sides.some((s) => 'path' in s || 'isNullOf' in s)) return true
      const cols = sides.filter((s): s is { col: Col } => 'col' in s).map((s) => s.col)
      if (cols.some((c) => !KIND[c])) return true
      const kind = KIND[cols[0]!]!
      if (isRange(ast.op) && kind !== 'number') return true
      if (cols.length === 2) return KIND[cols[1]!] !== kind
      const other = sides.find((s) => !('col' in s))!
      if ('odd' in other) return true
      const value = plainValue(other as Plain, viewer)
      if (!convertible(value, kind)) return true
      return isRange(ast.op) && typeof toKind(value, kind) === 'string'
    }
  }
}

function compare(op: Cmp, a: Lit, b: Lit): Verdict {
  if (a === null || b === null) return null
  if (op === 'eq') return a === b
  const [x, y] = [a as number, b as number]
  return op === 'gt' ? x > y : op === 'gte' ? x >= y : op === 'lt' ? x < y : x <= y
}

// the verdict of a rule the model has already accepted
function judge(ast: RuleAst, row: Row, viewer: Viewer): Verdict {
  switch (ast.op) {
    case 'raw':
      return ast.value
    case 'and': {
      const vs = ast.args.map((a) => judge(a, row, viewer))
      return vs.includes(false) ? false : vs.includes(null) ? null : true
    }
    case 'or': {
      const vs = ast.args.map((a) => judge(a, row, viewer))
      return vs.includes(true) ? true : vs.includes(null) ? null : false
    }
    case 'not': {
      const v = judge(ast.arg, row, viewer)
      return v === null ? null : !v
    }
    case 'isNull':
      return row[ast.col as keyof Row] === null
    case 'const':
      return compare('eq', plainValue(ast.left, viewer), plainValue(ast.right, viewer))
    case 'in': {
      const kind = KIND[ast.col]!
      const listed = ast.list === 'friends' ? viewer.friends : (ast.list as Lit[])
      const list = listed.filter((v) => v !== null).map((v) => toKind(v, kind))
      const value = row[ast.col as keyof Row] as Lit
      const hit = !list.length ? false : value === null ? null : list.includes(value)
      // x IN (a, NULL) is x = a OR NULL
      return list.length < listed.length && hit !== true ? null : hit
    }
    case 'like':
      throw new Error('like is always refused')
    case 'bare':
      return row[ast.col as keyof Row] as boolean | null
    case 'andWith': {
      const vs = [ast.value as Verdict, row[ast.col as keyof Row] === null]
      return vs.includes(false) ? false : vs.includes(null) ? null : true
    }
    default: {
      const { left, right } = ast
      const column = ('col' in left ? left.col : (right as { col: Col }).col) as Col
      const kind = KIND[column]!
      const valueOf = (o: Operand): Lit => ('col' in o ? (row[o.col as keyof Row] as Lit) : toKind(plainValue(o as Plain, viewer), kind))
      return compare(ast.op, valueOf(left), valueOf(right))
    }
  }
}

function model(h: History): Expected {
  if (refused(h.rule, h.viewer, true)) return { refused: true }
  const verdicts = h.rows.map((r) => [r.id, judge(h.rule, r, h.viewer)] as const)
  return {
    refused: false,
    visible: verdicts.filter(([, v]) => v === true).map(([id]) => id).sort(),
    unknown: verdicts.some(([, v]) => v === null),
  }
}

// ---- the driver: the real combinators, the real compiler, a real SQLite ----

const schema = z.object({
  id: z.string(),
  author: z.string().nullable(),
  n: z.number().nullable(),
  flag: z.boolean().nullable(),
  tag: z.string().nullable(),
  meta: z.object({ a: z.number() }).nullable(),
})
const posts = definePartyCollection({ name: 'posts', key: 'id', schema })
const columns = columnsOf(schema)!
const ODD = { nan: Number.NaN, inf: Number.POSITIVE_INFINITY, obj: { k: 1 } }

function build(ast: RuleAst, row: RowRefs<Row>, viewer: Viewer): any {
  const ref = (c: Col): any => (row as Record<string, unknown>)[c]
  const side = (o: Operand): any => {
    if ('col' in o) return ref(o.col)
    if ('lit' in o) return o.lit
    if ('viewer' in o) return viewer.uid
    if ('odd' in o) return ODD[o.odd]
    if ('isNullOf' in o) return isNull(ref(o.isNullOf))
    return new IR.PropRef(['tag', 'x'])
  }
  const cmp: Record<Cmp, (a: any, b: any) => any> = { eq, gt, gte, lt, lte }
  switch (ast.op) {
    case 'raw':
      return ast.value
    case 'and':
      return (and as any)(...ast.args.map((a) => build(a, row, viewer)))
    case 'or':
      return (or as any)(...ast.args.map((a) => build(a, row, viewer)))
    case 'not':
      return not(build(ast.arg, row, viewer))
    case 'isNull':
      return isNull(ref(ast.col))
    case 'like':
      return like(side(ast.left), 'a%')
    case 'bare':
      return ref(ast.col)
    case 'andWith':
      return and(ast.value as any, isNull(ref(ast.col)))
    case 'const':
      return eq(side(ast.left), side(ast.right))
    case 'in': {
      const list = ast.list === 'friends' ? viewer.friends : ast.list === 'uid' ? viewer.uid : ast.list
      return inArray(ast.wrap ? isNull(ref(ast.col)) : ref(ast.col), list as any)
    }
    default:
      return cmp[ast.op](side(ast.left), side(ast.right))
  }
}

const errorName = (e: unknown) => (e instanceof Error ? e.name : String(e))

async function drive(h: History, observe: (checkpoint: string, value: unknown) => void, lowering = compileRead) {
  const { engine, db } = memoryEngine()
  db.exec(`CREATE TABLE posts (id TEXT PRIMARY KEY, author TEXT, n INTEGER, flag INTEGER, tag TEXT, meta TEXT)`)
  try {
    const adapter = new SqliteAdapter(engine, [posts])
    adapter.init()
    // the predicate judges the rows the adapter resolved, exactly as the fan-out does
    const written = h.rows.length ? await adapter.write([{ channel: 'posts', ops: h.rows.map((value) => ({ type: 'insert' as const, value })) }]) : []
    const resolved = written.flatMap((b) => b.ops.map((op) => op.value as Row))
    let compiled
    try {
      compiled = lowering('posts', (r: RowRefs<Row>, v: Viewer) => build(h.rule, r, v), h.viewer, columns)
    } catch (e) {
      observe('compile', { refused: true, error: errorName(e) })
      return
    }
    observe('compile', { refused: false })
    try {
      observe('predicate', resolved.filter((r) => compiled.test(r)).map((r) => r.id).sort())
    } catch (e) {
      observe('predicate', { error: errorName(e) })
    }
    try {
      const sql = db.prepare(`SELECT id FROM posts WHERE ${compiled.where.sql} ORDER BY id`).all(...(compiled.where.binds as any[])) as { id: string }[]
      observe('sql', sql.map((r) => r.id))
    } catch (e) {
      observe('sql', { error: errorName(e) })
    }
  } finally {
    db.close()
  }
}

function check(_h: History, trace: ReadonlyArray<Observation>, expected: Expected) {
  const at = (name: string) => trace.find((o) => o.checkpoint === name)?.value
  if (expected.refused) {
    return differs('compile', 'refusal', at('compile'), { refused: true, error: 'ReadRuleError' }) ?? pass
  }
  return (
    differs('compile', 'refusal', at('compile'), { refused: false }) ??
    differs('predicate', 'predicate agrees', at('predicate'), expected.visible) ??
    differs('sql', 'sql agrees', at('sql'), expected.visible) ??
    pass
  )
}

const friendsRule: RuleAst = {
  op: 'or',
  args: [
    { op: 'eq', left: { col: 'tag' }, right: { lit: 'a' } },
    { op: 'eq', left: { col: 'author' }, right: { viewer: 'uid' } },
    { op: 'in', col: 'author', list: 'friends', wrap: false },
  ],
}
const row = (id: string, r: Partial<Row>): Row => ({ id, author: null, n: null, flag: null, tag: null, meta: null, ...r })

oracleProperty<History, Expected>({
  id: 'read-rules-parity',
  law: {
    statement:
      'For every rule in the grammar, every viewer and every stored row: a rule outside the exact subset is refused with a ReadRuleError when it is compiled; otherwise the compiled predicate admits the row exactly when SQL three-valued logic with the conversion law says true, and the SQLite WHERE returns exactly those rows.',
    authority: 'Issue #33 Stage B ("one rule, two lowerings", parity test); cookbook 6; docs/architecture.md §17 (owner ids compare as text; expression read rules).',
    limits:
      'One six-column table; a small string alphabet, so text ordering is untested (ranges on text are refused); node:sqlite, not workerd SQLite or D1; no Postgres lowering; the viewer is plain data, never a loader; the wording of a refusal is not judged.',
  },
  owns: ['src/server/read-rules.ts'],
  histories: {
    arbitrary: history,
    runs: 400,
    fixedSeeds: [1, 2],
    states: ['row-visible', 'row-hidden', 'row-unknown', 'refused', 'converted-uid', 'constant'],
    measured: ['empty-table'],
    constructed: [
      {
        name: 'uid claim "1" against integer owner 1',
        enters: ['converted-uid', 'row-visible', 'row-hidden'],
        build: () => ({
          rule: { op: 'eq', left: { col: 'n' }, right: { viewer: 'uid' } },
          viewer: { uid: '1', friends: [] },
          rows: [row('r0', { n: 1 }), row('r1', { n: 2 })],
        }),
      },
      {
        name: 'not-in with a NULL in the list admits no row',
        enters: ['row-hidden', 'row-unknown'],
        build: () => ({
          rule: { op: 'not', arg: { op: 'in', col: 'tag', list: ['a', null], wrap: false } },
          viewer: { uid: null, friends: [] },
          rows: [row('r0', { tag: 'b' }), row('r1', { tag: 'a' })],
        }),
      },
      {
        name: 'not-in an empty list, on a NULL column',
        enters: ['row-unknown', 'row-visible'],
        build: () => ({
          rule: {
            op: 'and',
            args: [
              { op: 'not', arg: { op: 'in', col: 'tag', list: [], wrap: false } },
              { op: 'eq', left: { col: 'author' }, right: { lit: 'a' } },
            ],
          },
          viewer: { uid: null, friends: [] },
          rows: [row('r0', { tag: null, author: 'a' }), row('r1', { tag: 'x1', author: null })],
        }),
      },
      {
        name: "cookbook 6's friends rule",
        enters: ['row-visible', 'row-hidden'],
        build: () => ({
          rule: friendsRule,
          viewer: { uid: 'b', friends: ['A', null, 1] },
          rows: [row('r0', { tag: 'a' }), row('r1', { author: 'b' }), row('r2', { author: 'A' }), row('r3', { author: '1' }), row('r4', { author: 'x1', tag: 'b' })],
        }),
      },
      {
        name: 'an admin check on the viewer, folded to a constant',
        enters: ['constant', 'row-visible'],
        build: () => ({
          rule: {
            op: 'or',
            args: [
              { op: 'const', left: { viewer: 'uid' }, right: { lit: 'a' } },
              { op: 'and', args: [{ op: 'raw', value: true }, { op: 'isNull', col: 'meta' }] },
            ],
          },
          viewer: { uid: 'a', friends: [] },
          rows: [row('r0', { meta: { a: 1 } }), row('r1', {})],
        }),
      },
      {
        name: 'a number column where a condition is expected',
        enters: ['refused'],
        build: () => ({ rule: { op: 'or', args: [{ op: 'bare', col: 'n' }, { op: 'bare', col: 'flag' }] }, viewer: { uid: null, friends: [] }, rows: [row('r0', { n: 2 })] }),
      },
      {
        name: 'a range comparison on a text column',
        enters: ['refused'],
        build: () => ({ rule: { op: 'gt', left: { col: 'tag' }, right: { lit: 'a' } }, viewer: { uid: null, friends: [] }, rows: [row('r0', { tag: 'b' })] }),
      },
    ],
  },
  model,
  reached: (h, _trace, expected) => {
    if (expected.refused) return ['refused']
    const states: string[] = []
    if (expected.visible.length) states.push('row-visible')
    if (expected.visible.length < h.rows.length) states.push('row-hidden')
    if (expected.unknown) states.push('row-unknown')
    if (!h.rows.length) states.push('empty-table')
    if (expected.visible.length && mentionsUidOnNumber(h.rule) && /^\d+$/.test(h.viewer.uid ?? '')) states.push('converted-uid')
    if (hasConstant(h.rule)) states.push('constant')
    return states
  },
  driver: (h, observe) => drive(h, observe),
  check,
  calibrations: [
    {
      name: 'the SQL lowering drops a row',
      law: 'sql agrees',
      history: { constructed: "cookbook 6's friends rule" },
      corrupt: (trace) => trace.map((o) => (o.checkpoint === 'sql' ? { ...o, value: (o.value as string[]).slice(1) } : o)),
    },
    {
      name: 'the predicate skips the conversion law',
      law: 'predicate agrees',
      history: { constructed: 'uid claim "1" against integer owner 1' },
      driver: (h, observe) =>
        drive(h, observe, (channel, r, v, cols) => {
          const real = compileRead(channel, r, v, cols)
          return { ...real, test: (x: unknown) => (x as Row).n === (h.viewer.uid as unknown) }
        }),
    },
    {
      name: 'a refused rule compiles',
      law: 'refusal',
      history: { constructed: 'a range comparison on a text column' },
      corrupt: (trace) => trace.map((o) => (o.checkpoint === 'compile' ? { ...o, value: { refused: false } } : o)),
    },
  ],
})

function mentionsUidOnNumber(ast: RuleAst): boolean {
  switch (ast.op) {
    case 'and':
    case 'or':
      return ast.args.some(mentionsUidOnNumber)
    case 'not':
      return mentionsUidOnNumber(ast.arg)
    case 'eq':
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const sides: Operand[] = [ast.left, ast.right]
      return sides.some((side) => 'viewer' in side) && sides.some((side) => 'col' in side && KIND[side.col] === 'number')
    }
    default:
      return false
  }
}

function hasConstant(ast: RuleAst): boolean {
  switch (ast.op) {
    case 'and':
    case 'or':
      return ast.args.some(hasConstant)
    case 'not':
      return hasConstant(ast.arg)
    case 'const':
    case 'raw':
      return true
    default:
      return false
  }
}
