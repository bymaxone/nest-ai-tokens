/**
 * @fileoverview The tracing seam of MeteringService: consume, hold and settle each run once inside the tracer, an observe-only record
 * runs outside it, and what the tracer sees carries no usage, context or text.
 * @layer test
 */

import type { NormalizedUsage } from '../../shared'
import { AiTokensException } from '../errors'
import type { MeteringContext } from '../interfaces'
import type { MeteringOperation } from '../interfaces'
import { build, grant, seedGpt5 } from '../../../test/fakes/metering-harness'
import type { OperationTrace } from './operation-trace'

/** The names a tracer saw, and the arguments it was given. */
function recordingTrace(): { tracing: OperationTrace; seen: string[]; args: unknown[][] } {
  const seen: string[] = []
  const args: unknown[][] = []
  const tracing: OperationTrace = {
    trace: <T>(
      operation: MeteringOperation,
      run: () => Promise<T>,
      ...rest: unknown[]
    ): Promise<T> => {
      seen.push(operation)
      args.push([operation, ...rest])
      return run()
    }
  }
  return { tracing, seen, args }
}

/** The metering context of the cases. */
const CONTEXT: MeteringContext = {
  tenantId: 'tenant-1',
  scope: { type: 'user', id: 'u1' },
  feature: 'chat.reply'
}

/** A normalized usage. */
const USAGE: NormalizedUsage = {
  provider: 'openai',
  model: 'gpt-5',
  operation: 'chat',
  inputTokens: 100,
  outputTokens: 50,
  cacheReadTokens: 0,
  cacheWrite5mTokens: 0,
  cacheWrite1hTokens: 0,
  reasoningTokens: 0,
  audioInTokens: 0,
  audioOutTokens: 0,
  imageInTokens: 0,
  imageOutTokens: 0
}

describe('MeteringService tracing', () => {
  /** hold() and capture() each run once inside the tracer, as hold and settle. */
  it('traces hold and settle', async () => {
    const { tracing, seen, args } = recordingTrace()
    const built = build({ wallets: true, tracing })
    await seedGpt5(built.pricingStore)
    await grant(built, 1_000_000_000n)
    const hold = await built.service.hold(CONTEXT, {
      provider: 'openai',
      model: 'gpt-5',
      operation: 'chat',
      inputTokens: 100,
      maxOutputTokens: 50
    })
    await built.service.capture(
      hold,
      { tenantId: 'tenant-1', scope: { type: 'user', id: 'u1' } },
      USAGE
    )
    expect(seen).toEqual(['hold', 'settle'])
    expect(args.every((each) => each.length === 1)).toBe(true)
  })

  /** An enforcing record is the consume operation. */
  it('traces an enforcing record as consume', async () => {
    const { tracing, seen } = recordingTrace()
    const built = build({ wallets: true, tracing })
    await seedGpt5(built.pricingStore)
    await grant(built, 1_000_000_000n)
    await built.service.record({ context: { ...CONTEXT, enforce: true }, usage: USAGE })
    expect(seen).toEqual(['consume'])
  })

  /** An observe-only record consumes nothing and is not traced. */
  it('does not trace an observe-only record', async () => {
    const { tracing, seen } = recordingTrace()
    const built = build({ tracing })
    await seedGpt5(built.pricingStore)
    await built.service.record({ context: CONTEXT, usage: USAGE })
    expect(seen).toEqual([])
  })

  /** A refusal inside the operation reaches the caller as it is. */
  it('lets the error of a traced operation through', async () => {
    const { tracing } = recordingTrace()
    const built = build({ wallets: true, tracing })
    await seedGpt5(built.pricingStore)
    const refused = await built.service
      .record({ context: { ...CONTEXT, enforce: true }, usage: USAGE })
      .catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(AiTokensException)
    expect((refused as AiTokensException).getResponse()).toMatchObject({
      error: { code: 'AI_TOKENS_INSUFFICIENT_CREDITS' }
    })
  })
})
