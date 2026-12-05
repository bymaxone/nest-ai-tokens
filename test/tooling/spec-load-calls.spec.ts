/**
 * @fileoverview Keeps every spec from calling package code while the spec file loads: at module scope, in a `describe` or
 * `describe.each` body, or in the table of an `it.each`.
 * @layer test
 *
 * A call made while the file loads runs once, outside every test. When a mutant makes that call throw, Jest fails the whole file
 * before a test runs, and Stryker counts the mutant as a RuntimeError: detected, but by no assertion. Inside a test or a hook the
 * same throw fails that test, which kills the mutant by assertion. A call counts when its callee is bound by an import of a module
 * that reaches package code (directly or through its own imports), or is a function of the spec whose body names such a binding.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import * as ts from 'typescript'

const ROOT = process.cwd()

/** The directories of the package's subpaths: the code Stryker mutates. Other files under `src/` are test data. */
const PACKAGE_DIRS = ['server', 'shared', 'prices', 'prisma', 'redis'].map(
  (dir) => join(ROOT, 'src', dir) + sep
)

/** The entry files Jest maps the package's subpath imports to (jest.config.ts, moduleNameMapper). */
const PACKAGE_ENTRIES: Readonly<Record<string, string>> = {
  '@bymax-one/nest-ai-tokens': 'src/server/index.ts',
  '@bymax-one/nest-ai-tokens/shared': 'src/shared/index.ts',
  '@bymax-one/nest-ai-tokens/prices': 'src/prices/index.ts',
  '@bymax-one/nest-ai-tokens/prisma': 'src/prisma/index.ts',
  '@bymax-one/nest-ai-tokens/redis': 'src/redis/index.ts'
}

/** The file a module specifier names, or `undefined` for a package outside the repository. */
function resolveSpecifier(from: string, specifier: string): string | undefined {
  const entry = PACKAGE_ENTRIES[specifier]
  if (entry !== undefined) return join(ROOT, entry)
  if (!specifier.startsWith('.')) return undefined
  const base = resolve(dirname(from), specifier)
  return [`${base}.ts`, join(base, 'index.ts'), base].find(
    (candidate) => candidate.endsWith('.ts') && existsSync(candidate)
  )
}

/** The specifiers of the imports and re-exports of `source` that bind a value, not only a type. */
function valueSpecifiers(source: ts.SourceFile): string[] {
  const found: string[] = []
  for (const statement of source.statements) {
    if (
      ts.isImportDeclaration(statement) &&
      statement.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      found.push(statement.moduleSpecifier.text)
    }
    if (
      ts.isExportDeclaration(statement) &&
      !statement.isTypeOnly &&
      statement.moduleSpecifier !== undefined &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      found.push(statement.moduleSpecifier.text)
    }
  }
  return found
}

const reachCache = new Map<string, boolean>()

/** Whether `file` is package code, or imports a value from a module that reaches package code. */
function reachesSrc(file: string): boolean {
  const known = reachCache.get(file)
  if (known !== undefined) return known
  if (PACKAGE_DIRS.some((dir) => file.startsWith(dir)) && !file.endsWith('.spec.ts')) return true
  reachCache.set(file, false)
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
  const reaches = valueSpecifiers(source).some((specifier) => {
    const target = resolveSpecifier(file, specifier)
    return target !== undefined && reachesSrc(target)
  })
  reachCache.set(file, reaches)
  return reaches
}

/** The names a spec binds to values of modules that reach package code. */
function packageBindings(file: string, source: ts.SourceFile): Set<string> {
  const names = new Set<string>()
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue
    const clause = statement.importClause
    const target = resolveSpecifier(file, statement.moduleSpecifier.text)
    if (
      clause === undefined ||
      clause.phaseModifier === ts.SyntaxKind.TypeKeyword ||
      target === undefined ||
      !reachesSrc(target)
    )
      continue
    if (clause.name !== undefined) names.add(clause.name.text)
    const bindings = clause.namedBindings
    if (bindings !== undefined && ts.isNamespaceImport(bindings)) names.add(bindings.name.text)
    if (bindings !== undefined && ts.isNamedImports(bindings))
      for (const element of bindings.elements) if (!element.isTypeOnly) names.add(element.name.text)
  }
  return names
}

/** The identifier an expression is reached from: `a` for `a.b(c).d`. */
function rootName(expression: ts.Expression): string {
  let node = expression
  while (
    ts.isPropertyAccessExpression(node) ||
    ts.isElementAccessExpression(node) ||
    ts.isCallExpression(node)
  )
    node = node.expression
  return ts.isIdentifier(node) ? node.text : ''
}

/** Whether `node` names one of `names` anywhere inside it. */
function mentions(node: ts.Node, names: ReadonlySet<string>): boolean {
  if (ts.isIdentifier(node) && names.has(node.text)) return true
  return ts.forEachChild(node, (child) => (mentions(child, names) ? true : undefined)) === true
}

/** Adds to `names` each module-scope function of the spec whose body names one of them, until no more are added. */
function addTaintedFunctions(source: ts.SourceFile, names: Set<string>): void {
  const functions = new Map<string, ts.Node>()
  for (const statement of source.statements) {
    if (
      ts.isFunctionDeclaration(statement) &&
      statement.name !== undefined &&
      statement.body !== undefined
    )
      functions.set(statement.name.text, statement.body)
    if (!ts.isVariableStatement(statement)) continue
    for (const declaration of statement.declarationList.declarations) {
      const init = declaration.initializer
      if (
        ts.isIdentifier(declaration.name) &&
        init !== undefined &&
        (ts.isArrowFunction(init) || ts.isFunctionExpression(init))
      )
        functions.set(declaration.name.text, init.body)
    }
  }
  for (let grew = true; grew;) {
    grew = false
    for (const [name, body] of functions) {
      if (!names.has(name) && mentions(body, names)) {
        names.add(name)
        grew = true
      }
    }
  }
}

/** Every call or `new` of a binding in `names` that runs while the file loads, as `line: text`. */
function loadTimeCalls(source: ts.SourceFile, names: ReadonlySet<string>): string[] {
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    if (
      (ts.isCallExpression(node) || ts.isNewExpression(node)) &&
      names.has(rootName(node.expression))
    ) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
      found.push(`${String(line + 1)}: ${node.getText(source).replace(/\s+/g, ' ').slice(0, 100)}`)
    }
    if (ts.isCallExpression(node)) {
      visit(node.expression)
      const callee = rootName(node.expression)
      for (const argument of node.arguments) {
        if (!ts.isArrowFunction(argument) && !ts.isFunctionExpression(argument)) visit(argument)
        else if (callee === 'describe') visit(argument.body)
      }
      return
    }
    if (ts.isClassLike(node)) {
      for (const member of node.members) {
        const isStatic =
          ts.canHaveModifiers(member) &&
          ts
            .getModifiers(member)
            ?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword) === true
        if (ts.isPropertyDeclaration(member) && isStatic && member.initializer !== undefined)
          visit(member.initializer)
      }
      return
    }
    if (ts.isFunctionLike(node)) return
    ts.forEachChild(node, visit)
  }
  for (const statement of source.statements)
    if (!ts.isImportDeclaration(statement)) visit(statement)
  return found
}

/** The load-time calls of package code in the spec at `file`, whose text is `text`. */
function scanSpec(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const names = packageBindings(file, source)
  addTaintedFunctions(source, names)
  return loadTimeCalls(source, names)
}

/** Every spec file Jest runs (jest.config.ts, roots and testMatch). */
function specFiles(): string[] {
  return ['src', join('test', 'tooling')].flatMap((dir) =>
    readdirSync(join(ROOT, dir), { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.spec.ts'))
      .map((name) => join(ROOT, dir, name))
  )
}

describe('specs call no package code while the file loads', () => {
  /*
   * Given every spec file Jest runs
   * When each is scanned for calls of package code outside a test or a hook
   * Then none is found
   */
  it('finds no call of package code at module scope, in a describe body or in an it.each table', () => {
    const found = specFiles().flatMap((file) =>
      scanSpec(file, readFileSync(file, 'utf8')).map((call) => `${relative(ROOT, file)}:${call}`)
    )
    expect(found).toEqual([])
  })

  const here = join(ROOT, 'test', 'tooling', 'fixture.spec.ts')
  const header =
    "import { readShape } from '../../src/server/utils/date-guards'\nimport { makeFullStore } from '../fakes/full-store'\nimport { defined } from '../fakes/defined'\n"

  /*
   * Given a spec text that calls package code in each place that runs while the file loads
   * When it is scanned
   * Then each of those calls is found
   */
  it.each([
    ['module scope', 'const CLEAN = readShape(1, 2, 3)'],
    ['a describe body', "describe('d', () => { const x = readShape(1, 2, 3) })"],
    ['a describe.each body', "describe.each([1])('d %s', () => { const x = readShape(1, 2, 3) })"],
    ['an it.each table', "it.each([[readShape(1, 2, 3)]])('t', () => undefined)"],
    ['a helper module that reaches package code', 'const store = makeFullStore()'],
    [
      'a function of the spec that calls package code',
      'const build = () => readShape(1, 2, 3)\nconst built = build()'
    ],
    ['a static field', 'class Fixture { static value = readShape(1, 2, 3) }']
  ])('finds a call in %s', (_place, body) => {
    expect(scanSpec(here, header + body)).toHaveLength(1)
  })

  /*
   * Given a spec text that calls package code only inside tests and hooks, and a helper that reaches no package code at load
   * When it is scanned
   * Then nothing is found
   */
  it('finds nothing in a test, a hook or a helper that reaches no package code', () => {
    const body = [
      "describe('d', () => {",
      '  beforeAll(() => { readShape(1, 2, 3) })',
      "  it('t', () => { makeFullStore() })",
      "  it.each([[1]])('t %s', () => { readShape(1, 2, 3) })",
      '  const kept = defined(1)',
      '})'
    ].join('\n')
    expect(scanSpec(here, header + body)).toEqual([])
  })
})
