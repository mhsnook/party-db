// Expression read rules (cookbook 6, issue #33): `read: (row, viewer) => Expression`,
// built from the same `eq` / `and` / `or` / `inArray` combinators a live query uses.
// One rule lowers two ways, and both must give the same verdict for every row:
//
//   - `test(row)`: an in-memory predicate, for the `?since` delta and the fan-out.
//     It is TanStack DB's own single-row evaluator, so its three-valued logic is
//     the one live queries already have: NULL compares as unknown, and unknown
//     excludes the row.
//   - `where`: a parameterized SQLite `WHERE`, for the snapshot.
//
// The two agree only on a normalized expression, so `compileRead` builds one
// first and lowers that. Normalizing does four things, each one a place where
// TanStack's evaluator and SQLite answer differently:
//
//   - Each literal compared with a column is converted to the column's type. A
//     uid claim is a string and an owner column can be an integer; SQLite's column
//     affinity would match "1" to 1, and JS's `===` would not. Converting makes
//     both sides match, which is what owner columns already do (`idOf`).
//   - A NULL in an `inArray` list becomes `OR NULL` beside the list, and an
//     empty list folds to false. SQLite and Postgres answer `x IN (a, NULL)` with
//     unknown when x is not a, where JS says false; and `NULL IN ()` with false,
//     where JS says unknown.
//   - A subtree that names no column folds to a constant, evaluated once in JS.
//     The viewer is baked in, so `eq(viewer.uid, 'admin')` never reaches SQL.
//   - Range comparisons take number columns only, and a column compares only
//     with a column of its own type. SQLite orders text by UTF-8 bytes and JS by
//     UTF-16 code units, and they convert mixed types by different rules.
//
// Every identifier comes from the schema's column allowlist; every value is bound.

import { compileSingleRowExpression, IR } from '@tanstack/db'
import type { ReadRule, RowRefs } from '../schema.ts'
import { assertIdent, encode, ruleKindOf, type ColumnSpec, type RuleKind } from './columns.ts'
import type { Statement } from './statements.ts'

export type CompiledRead = {
  test: (row: unknown) => boolean
  // a parenthesized boolean expression, without the WHERE keyword
  where: Statement
}

type Kind = RuleKind

const COMPARISONS = new Set(['eq', 'gt', 'gte', 'lt', 'lte'])
const SUPPORTED = new Set(['and', 'or', 'not', 'isNull', 'in', ...COMPARISONS])
const RANGES = new Set(['gt', 'gte', 'lt', 'lte'])
const SQL_OPS: Record<string, string> = { eq: '=', gt: '>', gte: '>=', lt: '<', lte: '<=' }

// A rule names a column the schema does not declare, or uses a form the SQL
// lowering cannot match exactly. Thrown when the rule is compiled for a viewer.
export class ReadRuleError extends Error {
  constructor(channel: string, detail: string) {
    super(`collection "${channel}" has a read rule that ${detail}`)
    this.name = 'ReadRuleError'
  }
}

// The row refs handed to a rule: any property read is a column ref, and
// `compileRead` checks each one against the schema.
export function rowRefs<T>(): RowRefs<T> {
  return new Proxy({} as RowRefs<T>, {
    get: (_, prop) => (typeof prop === 'string' ? new IR.PropRef([prop]) : undefined),
  })
}

// Compile `rule` for one viewer. `columns` is the schema's allowlist; a
// schema-less collection cannot have an expression rule (`checkAccess`).
export function compileRead(channel: string, rule: ReadRule, viewer: unknown, columns: ColumnSpec[]): CompiledRead {
  const kinds = new Map(columns.flatMap((c) => {
    const kind = ruleKindOf(c)
    return kind ? [[c.name, kind] as const] : []
  }))
  const named = new Set<string>()
  const fail = (detail: string): never => {
    throw new ReadRuleError(channel, detail)
  }
  const ctx = { columns, kinds, named, fail }
  const normalized = condition(normalize(rule(rowRefs(), viewer), ctx), ctx)
  const evaluate = compileSingleRowExpression(normalized)
  const used = [...named]
  return {
    // A row missing a column reads it as NULL, as SQL does. Postgres hands back
    // BIGINT and NUMERIC as strings, and the literals were converted to numbers.
    test: (row) => {
      const source = (row ?? {}) as Record<string, unknown>
      const filled: Record<string, unknown> = {}
      for (const name of used) filled[name] = kinds.get(name) === 'number' ? asNumber(source[name]) : (source[name] ?? null)
      return evaluate(filled) === true
    },
    where: toSql(normalized),
  }
}

type Context = {
  columns: ColumnSpec[]
  kinds: Map<string, Kind>
  named: Set<string>
  fail: (detail: string) => never
}

function asNumber(value: unknown): unknown {
  if (typeof value === 'bigint') return Number(value)
  return isNumeric(value) ? Number(value) : (value ?? null)
}

// a string that reads as one finite number, the way Postgres reads ' 1' as 1
function isNumeric(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))
}

// `expr` where a condition is expected: the whole rule, or an argument of and, or
// or not. SQLite reads any non-zero number as true there, and TanStack's
// evaluator reads anything but false and null as true, so only a boolean may stand
// in a condition's place.
function condition(expr: IR.BasicExpression, ctx: Context): IR.BasicExpression {
  if (expr instanceof IR.Value && expr.value !== null && typeof expr.value !== 'boolean') {
    return ctx.fail(`uses ${describe(expr.value)} where a condition is expected`)
  }
  if (expr instanceof IR.PropRef && ctx.kinds.get(expr.path[0]!) !== 'boolean') {
    return ctx.fail(`uses the column "${expr.path[0]}" where a condition is expected; only a boolean column can stand alone`)
  }
  return expr
}

function normalize(expr: unknown, ctx: Context): IR.BasicExpression {
  if (!(expr instanceof IR.Func || expr instanceof IR.PropRef || expr instanceof IR.Value)) {
    return ctx.fail(`returns ${describe(expr)}, not an expression built from eq, and, or, not, inArray or isNull`)
  }
  if (!refersToColumn(expr)) return new IR.Value(foldConstant(expr, ctx))
  // a Value names no column, so the fold above returned it
  if (!(expr instanceof IR.Func)) return columnRef(expr as IR.PropRef, ctx)
  const name = expr.name
  if (name === 'and' || name === 'or' || name === 'not') return new IR.Func(name, expr.args.map((arg) => condition(normalize(arg, ctx), ctx)))
  if (name === 'isNull') return new IR.Func(name, [normalize(expr.args[0], ctx)])
  if (name === 'in') return normalizeIn(expr, ctx)
  if (COMPARISONS.has(name)) return normalizeComparison(expr, ctx)
  return ctx.fail(`uses ${name}(), which has no exact SQL lowering. Use eq, gt, gte, lt, lte, and, or, not, inArray or isNull.`)
}

function refersToColumn(expr: unknown): boolean {
  if (expr instanceof IR.PropRef) return true
  if (expr instanceof IR.Func) return expr.args.some(refersToColumn)
  return false
}

// A subtree with no column ref is the same for every row: evaluate it once.
function foldConstant(expr: IR.BasicExpression, ctx: Context): unknown {
  if (expr instanceof IR.Value) return expr.value
  checkFuncs(expr, ctx)
  const value: unknown = compileSingleRowExpression(expr)({})
  return value === undefined ? null : value
}

function checkFuncs(expr: unknown, ctx: Context): void {
  if (!(expr instanceof IR.Func)) return
  if (!SUPPORTED.has(expr.name)) {
    ctx.fail(`uses ${expr.name}(), which has no exact SQL lowering`)
  }
  expr.args.forEach((arg) => checkFuncs(arg, ctx))
}

function columnRef(ref: IR.PropRef, ctx: Context): IR.PropRef {
  const [name, ...rest] = ref.path
  if (name === undefined || rest.length) ctx.fail(`reads ${ref.path.join('.')}, which is not one of the row's columns`)
  if (!ctx.columns.some((c) => c.name === name)) ctx.fail(`reads "${name}", which its schema does not declare`)
  ctx.named.add(assertIdent(name!))
  return new IR.PropRef([name!])
}

function columnKind(ref: IR.PropRef, ctx: Context): Kind {
  const name = ref.path[0]!
  const kind = ctx.kinds.get(name)
  if (!kind) {
    const tag = ctx.columns.find((c) => c.name === name)?.tag
    return ctx.fail(`compares "${name}", typed ${tag ?? 'unknown'}. A rule compares string, number and boolean columns only.`)
  }
  return kind
}

function normalizeComparison(expr: IR.Func, ctx: Context): IR.BasicExpression {
  const [left, right] = expr.args.map((arg) => normalize(arg, ctx)) as [IR.BasicExpression, IR.BasicExpression]
  const column = left instanceof IR.PropRef ? left : right instanceof IR.PropRef ? right : undefined
  if (!column) return ctx.fail(`compares two expressions with ${expr.name}(); compare a column with a column or a value`)
  const kind = columnKind(column, ctx)
  if (RANGES.has(expr.name) && kind !== 'number') {
    return ctx.fail(`uses ${expr.name}() on "${column.path[0]}". Range comparisons take number columns only.`)
  }
  const other = column === left ? right : left
  if (other instanceof IR.PropRef && columnKind(other, ctx) !== kind) {
    return ctx.fail(`compares "${column.path[0]}" with "${other.path[0]}", which hold different types`)
  }
  if (other instanceof IR.Func) return ctx.fail(`compares "${column.path[0]}" with an expression; compare it with a column or a value`)
  let converted = other
  if (other instanceof IR.Value) {
    const value = convert(other.value, kind, column.path[0]!, ctx)
    // SQLite orders a number column below every text value; JS compares a
    // number with a non-numeric string as false both ways
    if (RANGES.has(expr.name) && typeof value === 'string') {
      return ctx.fail(`compares "${column.path[0]}" with the text "${value}" using ${expr.name}()`)
    }
    converted = new IR.Value(value)
  }
  return new IR.Func(expr.name, column === left ? [column, converted] : [converted, column])
}

function normalizeIn(expr: IR.Func, ctx: Context): IR.BasicExpression {
  const [needle, list] = expr.args
  if (!(needle instanceof IR.PropRef)) return ctx.fail('uses inArray() with something other than a column on the left')
  if (!(list instanceof IR.Value) || !Array.isArray(list.value)) return ctx.fail('uses inArray() without a list of values on the right')
  const column = columnRef(needle, ctx)
  const kind = columnKind(column, ctx)
  const listed = list.value as unknown[]
  const values = listed.filter((v) => v !== null && v !== undefined).map((v) => convert(v, kind, column.path[0]!, ctx))
  const found = values.length ? new IR.Func('in', [column, new IR.Value(values)]) : new IR.Value(false)
  return values.length < listed.length ? new IR.Func('or', [found, new IR.Value(null)]) : found
}

// A literal in the column's own type. A non-numeric string against a number
// column keeps its type: `=` is false on both sides. A boolean has to meet a
// boolean column, because SQLite stores it as 0/1 and would match it to a number.
function convert(value: unknown, kind: Kind, column: string, ctx: Context): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'number' && !Number.isFinite(value)) return ctx.fail(`compares with ${value}, which SQL cannot bind`)
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
    return ctx.fail(`compares with ${describe(value)}. A rule compares with strings, numbers and booleans.`)
  }
  if ((kind === 'boolean') !== (typeof value === 'boolean')) {
    return ctx.fail(`compares the ${kind} column "${column}" with ${describe(value)}`)
  }
  if (kind === 'text' && typeof value === 'number') return String(value)
  if (kind === 'number' && isNumeric(value)) return Number(value)
  return value
}

function describe(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'a list'
  return typeof value === 'object' ? 'an object' : `a ${typeof value}`
}

// The SQLite text of a normalized expression. A list is one JSON bind read back
// with `json_each`, so a rule's list has no bind-count ceiling.
function toSql(expr: IR.BasicExpression): Statement {
  if (expr instanceof IR.PropRef) return { sql: `"${expr.path[0]}"`, binds: [] }
  if (expr instanceof IR.Value) {
    if (expr.value === true) return { sql: '1', binds: [] }
    if (expr.value === false) return { sql: '0', binds: [] }
    if (expr.value === null) return { sql: 'NULL', binds: [] }
    return { sql: '?', binds: [encode(expr.value)] }
  }
  const func = expr as IR.Func
  const args = func.args.map(toSql)
  const binds = args.flatMap((a) => a.binds)
  switch (func.name) {
    case 'and':
    case 'or':
      return { sql: `(${args.map((a) => a.sql).join(` ${func.name.toUpperCase()} `)})`, binds }
    case 'not':
      return { sql: `(NOT ${args[0]!.sql})`, binds }
    case 'isNull':
      return { sql: `(${args[0]!.sql} IS NULL)`, binds }
    case 'in': {
      const list = (func.args[1] as IR.Value).value as unknown[]
      return { sql: `(${args[0]!.sql} IN (SELECT value FROM json_each(?)))`, binds: [JSON.stringify(list)] }
    }
    default:
      return { sql: `(${args[0]!.sql} ${SQL_OPS[func.name]} ${args[1]!.sql})`, binds }
  }
}
