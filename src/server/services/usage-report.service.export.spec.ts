/**
 * @fileoverview Usage reports: the streamed exports, their columns, quoting, row cap and converted currency.
 * @layer server
 */

import { InMemoryLedgerStore } from '../../../test/fakes/in-memory-ledger-store'
import { InMemoryPricingStore } from '../../../test/fakes/in-memory-pricing-store'
import { UsageReportService } from './usage-report.service'
import { defined } from '../../../test/fakes/defined'
import {
  FILTER,
  appendInput,
  build,
  codeOf,
  collect,
  everyColumnRow,
  everyFieldInput
} from '../../../test/fakes/usage-report-fixtures'

describe('UsageReportService.export', () => {
  /** CSV export streams the §13.2 field set with bigints as decimal strings + audit. */
  it('streams a CSV export and emits an audit event', async () => {
    const built = build()
    await built.ledger.append(appendInput({ tags: ['a', 'b'], correlationId: 'corr-1' }), 'a')
    const csv = await collect(await built.service.export(FILTER, 'csv'))
    const [header, row] = csv.trim().split('\n')
    expect(header).toContain('billedCostNanoUsd')
    expect(header).toContain('occurredAt')
    expect(row).toContain('6250000')
    expect(row).toContain('a;b')
    expect(built.audits[0]?.action).toBe('ai_tokens.audit')
    expect(built.audits[0]?.details).toEqual(
      expect.objectContaining({ action: 'export', format: 'csv' })
    )
  })

  /** The CSV header lists every §13.2 column name in exact declaration order. */
  it('emits all §13.2 columns in declaration order', async () => {
    const built = build()
    await built.ledger.append(appendInput(), 'a')
    const csv = await collect(await built.service.export(FILTER, 'csv'))
    const headers = defined(csv.trim().split('\n')[0]).split(',')
    expect(headers).toEqual([
      'tenantId',
      'scopeType',
      'scopeId',
      'beneficiaryType',
      'beneficiaryId',
      'requestedBy',
      'feature',
      'tags',
      'provider',
      'model',
      'requestedModel',
      'operation',
      'serviceTier',
      'inputTokens',
      'outputTokens',
      'cacheReadTokens',
      'cacheWrite5mTokens',
      'cacheWrite1hTokens',
      'reasoningTokens',
      'audioInTokens',
      'audioOutTokens',
      'imageInTokens',
      'imageOutTokens',
      'totalTokens',
      'extraUnits',
      'rawCostNanoUsd',
      'surchargeNanoUsd',
      'billedCostNanoUsd',
      'markupMultiplier',
      'currency',
      'priceMissing',
      'occurredAt',
      'idempotencyKey',
      'correlationId',
      'requestId',
      'isSystemCost',
      'systemCostCategory',
      'enforced',
      'status'
    ])
  })

  /** Each column carries its own record field: the values differ, apart from the three flags, which the next test tells apart. */
  it('fills every column from its own record field', async () => {
    const built = build()
    await built.ledger.append(everyFieldInput(), 'key-1')
    const [stored] = await built.ledger.query({ tenantId: 'tenant-1' })
    const row: unknown = JSON.parse(
      (await collect(await built.service.export(FILTER, 'json'))).trim()
    )
    expect(row).toEqual(everyColumnRow(stored))
  })

  /** Two records give each flag column its own pair of values, so no flag column can be filled from another flag. */
  it('fills each flag column from its own flag', async () => {
    const built = build()
    await built.ledger.append(
      appendInput({
        priceMissing: true,
        enforced: false,
        isSystemCost: true,
        systemCostCategory: 'cat'
      }),
      'first'
    )
    await built.ledger.append(
      appendInput({
        priceMissing: false,
        enforced: true,
        isSystemCost: true,
        systemCostCategory: 'cat'
      }),
      'second'
    )
    const lines = (await collect(await built.service.export(FILTER, 'json'))).trim().split('\n')
    const rows = lines.map((line): unknown => JSON.parse(line))
    expect(rows).toEqual([
      expect.objectContaining({ priceMissing: 'true', enforced: 'false', isSystemCost: 'true' }),
      expect.objectContaining({ priceMissing: 'false', enforced: 'true', isSystemCost: 'true' })
    ])
  })

  /** Every optional record field renders in the export row. */
  it('renders all optional record fields', async () => {
    const built = build()
    await built.ledger.append(
      appendInput({
        beneficiary: { type: 'user', id: 'client-1' },
        requestedBy: 'actor-1',
        requestedModel: 'gpt-5',
        extraUnits: { web_search_requests: 2 },
        correlationId: 'corr-1',
        requestId: 'req-1',
        systemCostCategory: 'cat',
        isSystemCost: true
      }),
      'a'
    )
    const ndjson = (await collect(await built.service.export(FILTER, 'json'))).trim().split('\n')
    const row = JSON.parse(defined(ndjson[0])) as Record<string, string>
    expect(row.beneficiaryId).toBe('client-1')
    expect(row.requestedBy).toBe('actor-1')
    expect(row.requestedModel).toBe('gpt-5')
    expect(row.extraUnits).toBe('{"web_search_requests":2}')
    expect(row.correlationId).toBe('corr-1')
    expect(row.requestId).toBe('req-1')
    expect(row.systemCostCategory).toBe('cat')
  })

  /**
   * Absent optional string fields (beneficiaryType, beneficiaryId, requestedBy, requestedModel,
   * correlationId, requestId, systemCostCategory) render as empty string in the export.
   * Kills StringLiteral mutations that change the `''` fallback to "Stryker was here!".
   * Also kills SL on extraUnits '' sentinel (when extraUnits is undefined → renders '').
   */
  it('renders absent optional fields as empty string', async () => {
    const built = build()
    // appendInput defaults: no beneficiary, no requestedBy/requestedModel/correlationId/requestId/systemCostCategory/extraUnits
    // (Omit optional fields entirely — exactOptionalPropertyTypes disallows passing `undefined`)
    await built.ledger.append(appendInput(), 'a')
    const ndjson = (await collect(await built.service.export(FILTER, 'json'))).trim().split('\n')
    const row = JSON.parse(defined(ndjson[0])) as Record<string, string>
    expect(row.beneficiaryType).toBe('')
    expect(row.beneficiaryId).toBe('')
    expect(row.requestedBy).toBe('')
    expect(row.requestedModel).toBe('')
    expect(row.correlationId).toBe('')
    expect(row.requestId).toBe('')
    expect(row.systemCostCategory).toBe('')
    expect(row.extraUnits).toBe('')
  })

  /** JSON export is line-delimited with decimal-string bigints. */
  it('streams line-delimited JSON', async () => {
    const built = build()
    await built.ledger.append(appendInput(), 'a')
    await built.ledger.append(appendInput({ billedCostNanoUsd: 1_000_000n }), 'b')
    const ndjson = (await collect(await built.service.export(FILTER, 'json'))).trim().split('\n')
    expect(ndjson).toHaveLength(2)
    const first = JSON.parse(defined(ndjson[0])) as Record<string, string>
    expect(first.billedCostNanoUsd).toBe('6250000')
  })

  /** A field containing a comma is CSV-quoted. */
  it('quotes CSV cells containing a comma', async () => {
    const built = build()
    await built.ledger.append(appendInput({ tags: ['a,b'] }), 'a')
    const csv = await collect(await built.service.export(FILTER, 'csv'))
    expect(csv).toContain('"a,b"')
  })

  /**
   * A cell containing a double-quote is RFC-4180-escaped by doubling the embedded quote
   * (a"b → "a""b"). Kills the StringLiteral mutation that replaces the `'""'` escape
   * replacement with `''` (which would delete embedded quotes, corrupting the CSV).
   */
  it('escapes embedded double-quotes by doubling them', async () => {
    const built = build()
    await built.ledger.append(appendInput({ tags: ['a"b'] }), 'a')
    const csv = await collect(await built.service.export(FILTER, 'csv'))
    // Original: a"b → "a""b"; mutant ('' replacement): a"b → "ab" (quote deleted, no doubling).
    expect(csv).toContain('a""b')
    expect(csv).not.toContain('"ab"')
  })

  /** An export exceeding maxExportRows throws. */
  it('enforces maxExportRows', async () => {
    const built = build({ maxExportRows: 1 })
    await built.ledger.append(appendInput(), 'a')
    await built.ledger.append(appendInput(), 'b')
    const error = await built.service.export(FILTER, 'csv').catch((e: unknown) => e)
    expect(codeOf(error)).toBe('AI_TOKENS_INVALID_CONFIG')
  })

  /** A non-USD currency adds fx-converted presentation columns. */
  it('adds fx-converted columns for a non-USD currency', async () => {
    const built = build({ currency: 'BRL', fx: () => 5_000_000_000n })
    await built.ledger.append(appendInput(), 'a')
    const csv = (await collect(await built.service.export(FILTER, 'csv'))).trim().split('\n')
    // All four fx header names must appear in the CSV header (kills SL mutations on each name in headers()):
    expect(csv[0]).toContain('billedCostConverted')
    expect(csv[0]).toContain('presentationCurrency')
    expect(csv[0]).toContain('rawCostConverted')
    expect(csv[0]).toContain('surchargeConverted')
    // 6_250_000 × 5_000_000_000 / 1_000_000_000 = 31_250_000
    expect(csv[1]).toContain('31250000')
    expect(csv[1]).toContain('BRL')
  })

  /** FX conversion: (nanoUsd × rate) ÷ NANO_PER_USD — exact value, not substring — kills ArithmeticOperator mutations. */
  it('applies the exact FX formula (multiply then divide)', async () => {
    const built = build({ currency: 'BRL', fx: () => 5_000_000_000n })
    await built.ledger.append(appendInput(), 'a')
    const lines = (await collect(await built.service.export(FILTER, 'json'))).trim().split('\n')
    const row = JSON.parse(defined(lines[0])) as Record<string, string>
    // 6_250_000n × 5_000_000_000n / 1_000_000_000n = 31_250_000 (exact)
    // Check all four converted JSON keys (kills SL mutations in rowOf — 'presentationCurrency', 'rawCostConverted', 'surchargeConverted', 'billedCostConverted'):
    expect(row.billedCostConverted).toBe('31250000')
    expect(row.rawCostConverted).toBe('31250000')
    expect(row.surchargeConverted).toBe('0')
    expect(row.presentationCurrency).toBe('BRL')
  })

  /** A plain cell with no comma, quote, or newline is NOT quoted in CSV — kills the Regex mutation. */
  it('does not quote plain cells', async () => {
    const built = build()
    await built.ledger.append(appendInput({ tags: [] }), 'a')
    const csv = await collect(await built.service.export(FILTER, 'csv'))
    const row = defined(csv.trim().split('\n')[1])
    // 'tenant-1' has no special chars — must not be wrapped in quotes
    expect(row).toContain('tenant-1')
    expect(row).not.toContain('"tenant-1"')
  })

  /** A USD currency emits no converted columns. */
  it('omits converted columns for USD', async () => {
    const built = build()
    await built.ledger.append(appendInput(), 'a')
    const csv = await collect(await built.service.export(FILTER, 'csv'))
    expect(csv).not.toContain('billedCostConverted')
  })

  /**
   * When currency is USD but an fx function is provided, the `&&` condition ensures
   * we do NOT convert (currency is already USD — no conversion needed).
   * Kills CE→true on `currency !== 'USD'` and StringLiteral `""` on 'USD':
   * both would cause FX conversion even for USD, adding unwanted converted columns.
   */
  it('omits converted columns for USD even when an fx function is provided', async () => {
    const built = build({ currency: 'USD', fx: () => 5_000_000_000n })
    await built.ledger.append(appendInput(), 'a')
    const csv = await collect(await built.service.export(FILTER, 'csv'))
    expect(csv).not.toContain('billedCostConverted')
    expect(csv).not.toContain('presentationCurrency')
  })

  /**
   * A non-USD currency WITHOUT an fx function must NOT emit converted columns: the
   * `converting` flag requires BOTH a non-USD currency AND a defined fx. This kills the
   * L136 ConditionalExpression `this.options.fx !== undefined → true`, which would set
   * `converting` true for BRL even with fx undefined, adding the fx header names while
   * `rowOf` (guarded by `this.options.fx === undefined`) emits no fx values. (The `→ false`
   * variant is already killed by 'adds fx-converted columns for a non-USD currency'.)
   */
  it('omits converted columns for a non-USD currency when no fx function is provided', async () => {
    const built = build({ currency: 'BRL' }) // non-USD, but no fx supplied
    await built.ledger.append(appendInput(), 'a')
    const csv = await collect(await built.service.export(FILTER, 'csv'))
    expect(csv).not.toContain('billedCostConverted')
    expect(csv).not.toContain('presentationCurrency')
  })

  /** The default no-op audit hook is used when none is wired. */
  it('runs without an audit hook', async () => {
    const service = new UsageReportService(new InMemoryLedgerStore(), new InMemoryPricingStore(), {
      currency: 'USD',
      reporting: { maxExportRows: 10 }
    })
    await expect(collect(await service.export(FILTER, 'json'))).resolves.toBe('')
  })
})
