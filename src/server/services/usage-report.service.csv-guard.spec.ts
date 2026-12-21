/**
 * @fileoverview Usage reports: a CSV text cell that a spreadsheet would read as a formula is written with a leading apostrophe, a
 * decimal amount keeps its sign, a cell with a carriage return is quoted, and the JSON export is left as it is.
 * @layer server
 */

import { FILTER, appendInput, build, collect } from '../../../test/fakes/usage-report-fixtures'

/** The characters a spreadsheet reads as the start of a formula. */
const LEADERS = ['=', '+', '-', '@', '\t', '\r'] as const

describe('UsageReportService.export formula guard', () => {
  it.each(LEADERS)('prefixes a text cell that starts with %j', async (leader) => {
    const built = build()
    const feature = `${leader}HYPERLINK("https://example.invalid/","open")`
    await built.ledger.append(appendInput({ feature, requestedBy: `${leader}cmd` }), 'a')
    const csv = await collect(await built.service.export(FILTER, 'csv'))
    const quoted = `"'${feature.replaceAll('"', '""')}"`
    expect(csv).toContain(quoted)
    expect(csv).not.toContain(`,${feature}`)
    expect(csv).toContain(`'${leader}cmd`)
  })

  it('keeps the sign of a negative decimal amount', async () => {
    const built = build()
    await built.ledger.append(appendInput({ billedCostNanoUsd: -500n }), 'a')
    const csv = await collect(await built.service.export(FILTER, 'csv'))
    expect(csv).toContain(',-500,')
    expect(csv).not.toContain("'-500")
  })

  it('quotes a cell that holds a carriage return', async () => {
    const built = build()
    await built.ledger.append(appendInput({ tags: ['a\rb'] }), 'a')
    const csv = await collect(await built.service.export(FILTER, 'csv'))
    expect(csv).toContain('"a\rb"')
  })

  it('leaves the JSON export as it is', async () => {
    const built = build()
    await built.ledger.append(appendInput({ feature: '=SUM(A1)' }), 'a')
    const line = (await collect(await built.service.export(FILTER, 'json'))).trim()
    expect((JSON.parse(line) as Record<string, string>).feature).toBe('=SUM(A1)')
  })
})
