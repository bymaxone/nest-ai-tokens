/**
 * @fileoverview The provider usage normalizers for Gemini, Bedrock, Mistral, OpenRouter and the Vercel AI SDK: how each raw usage
 * object maps to the normalized token counts.
 * @layer shared
 */

import fc from 'fast-check'
import { floatUsdToNanoUsd } from '../pricing/money'
import {
  normalizeBedrockConverseUsage,
  normalizeGeminiUsage,
  normalizeMistralUsage,
  normalizeOpenRouterUsage,
  normalizeVercelAiSdkUsage
} from './index'
import {
  expectInputInvariant,
  expectOutputInvariant,
  nat
} from '../../../test/fakes/normalizer-fixtures'

describe('normalizeGeminiUsage', () => {
  /** thoughtsTokenCount maps to reasoning; candidatesTokenCount maps directly (no subtraction). */
  it('maps thoughts to reasoning and tool-use prompt into input', () => {
    const usage = normalizeGeminiUsage({
      modelVersion: 'gemini-2.5-flash',
      usageMetadata: {
        promptTokenCount: 100,
        candidatesTokenCount: 40,
        cachedContentTokenCount: 30,
        thoughtsTokenCount: 15,
        toolUsePromptTokenCount: 8
      }
    })
    expect(usage).toMatchObject({
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      inputTokens: 78,
      cacheReadTokens: 30,
      outputTokens: 40,
      reasoningTokens: 15
    })
  })

  /** Both §5.5 invariants hold; providerTotalInput folds in tool-use prompt tokens. */
  it('satisfies both reconciliation invariants', () => {
    fc.assert(
      fc.property(nat, nat, nat, nat, nat, (prompt, cached, candidates, thoughts, toolUse) => {
        const usage = normalizeGeminiUsage({
          usageMetadata: {
            promptTokenCount: prompt + cached,
            candidatesTokenCount: candidates,
            cachedContentTokenCount: cached,
            thoughtsTokenCount: thoughts,
            toolUsePromptTokenCount: toolUse
          }
        })
        expectInputInvariant(usage, prompt + cached + toolUse)
        expectOutputInvariant(usage, candidates + thoughts)
      })
    )
  })

  /** Malformed input throws. */
  it('throws on malformed usageMetadata', () => {
    expect(() => normalizeGeminiUsage({ usageMetadata: {} })).toThrow(Error)
  })

  /** Falls back through modelVersion → model → empty string. */
  it('falls back to model when modelVersion absent, then to empty string when both absent', () => {
    const withModel = normalizeGeminiUsage({
      model: 'gemini-pro',
      usageMetadata: { promptTokenCount: 5 }
    })
    expect(withModel.model).toBe('gemini-pro')

    const noModel = normalizeGeminiUsage({ usageMetadata: { promptTokenCount: 5 } })
    expect(noModel.model).toBe('')
  })
})

describe('normalizeBedrockConverseUsage', () => {
  /** cacheDetails TTL entries split writes into 5m/1h; a non-object entry is skipped. */
  it('refuses a null entry of the cache details, and a total that differs from its entries, and bills a total next to an empty split', () => {
    const response = (details: unknown[], total?: number): unknown => ({
      usage: {
        inputTokens: 1,
        outputTokens: 1,
        cacheDetails: details,
        ...(total === undefined ? {} : { cacheWriteInputTokens: total })
      }
    })
    expect(() =>
      normalizeBedrockConverseUsage(response([{ ttl: '5m', cacheWriteInputTokens: 8 }, null]))
    ).toThrow(new Error('bedrock-converse: "usage.cacheDetails[]" must be an object'))
    expect(() =>
      normalizeBedrockConverseUsage(response([{ ttl: '5m', cacheWriteInputTokens: 8 }], 9))
    ).toThrow(
      new Error(
        'bedrock-converse: "usage.cacheWriteInputTokens" and the entries of "usage.cacheDetails" differ'
      )
    )
    expect(
      normalizeBedrockConverseUsage(
        response(
          [
            { ttl: '5m', cacheWriteInputTokens: 8 },
            { ttl: '1h', cacheWriteInputTokens: 2 }
          ],
          10
        )
      )
    ).toMatchObject({ cacheWrite5mTokens: 8, cacheWrite1hTokens: 2 })
    expect(normalizeBedrockConverseUsage(response([], 500))).toMatchObject({
      cacheWrite5mTokens: 500,
      cacheWrite1hTokens: 0
    })
    expect(
      normalizeBedrockConverseUsage({
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          cacheDetails: [{ ttl: '5m', cacheWriteInputTokens: 8 }],
          cacheWriteInputTokens: null
        }
      })
    ).toMatchObject({ cacheWrite5mTokens: 8, cacheWrite1hTokens: 0 })
  })

  /** A split that lists entries is billed by its entries. */
  it('splits cacheDetails TTL entries', () => {
    const usage = normalizeBedrockConverseUsage({
      model: 'us.anthropic.claude',
      usage: {
        inputTokens: 100,
        outputTokens: 50,
        cacheReadInputTokens: 20,
        cacheDetails: [
          { ttl: '5m', cacheWriteInputTokens: 8 },
          { ttl: '1h', cacheWriteInputTokens: 6 }
        ]
      }
    })
    expect(usage).toMatchObject({
      provider: 'bedrock',
      inputTokens: 100,
      cacheReadTokens: 20,
      cacheWrite5mTokens: 8,
      cacheWrite1hTokens: 6
    })
  })

  /** An unsplit cacheWriteInputTokens total defaults to the 5m category. */
  it('defaults an unsplit cache write to 5m', () => {
    const usage = normalizeBedrockConverseUsage({
      usage: { inputTokens: 10, outputTokens: 4, cacheWriteInputTokens: 7 }
    })
    expect(usage.cacheWrite5mTokens).toBe(7)
    expect(usage.cacheWrite1hTokens).toBe(0)
  })

  /** Both §5.5 invariants hold for the unsplit shape. */
  it('satisfies both reconciliation invariants', () => {
    fc.assert(
      fc.property(nat, nat, nat, nat, (input, output, cacheRead, cacheWrite) => {
        const usage = normalizeBedrockConverseUsage({
          usage: {
            inputTokens: input,
            outputTokens: output,
            cacheReadInputTokens: cacheRead,
            cacheWriteInputTokens: cacheWrite
          }
        })
        expectInputInvariant(usage, input + cacheRead + cacheWrite)
        expectOutputInvariant(usage, output)
      })
    )
  })

  /** Malformed input throws. */
  it('throws on malformed usage', () => {
    expect(() => normalizeBedrockConverseUsage({ usage: { inputTokens: 1 } })).toThrow(Error)
  })

  /** When model is absent, model defaults to empty string. */
  it('defaults model to empty string when model is absent', () => {
    const usage = normalizeBedrockConverseUsage({ usage: { inputTokens: 10, outputTokens: 5 } })
    expect(usage.model).toBe('')
  })
})

describe('normalizeMistralUsage', () => {
  /** Only prompt/completion are mapped; extra fields land in raw. */
  it('maps prompt and completion and preserves extras in raw', () => {
    const usage = normalizeMistralUsage({
      model: 'mistral-large',
      usage: { prompt_tokens: 80, completion_tokens: 30, some_future_field: 9 }
    })
    expect(usage).toMatchObject({ provider: 'mistral', inputTokens: 80, outputTokens: 30 })
    expect(usage.raw).toMatchObject({ some_future_field: 9 })
  })

  /** Both §5.5 invariants hold trivially (no cache, no reasoning). */
  it('satisfies both reconciliation invariants', () => {
    fc.assert(
      fc.property(nat, nat, (prompt, completion) => {
        const usage = normalizeMistralUsage({
          usage: { prompt_tokens: prompt, completion_tokens: completion }
        })
        expectInputInvariant(usage, prompt)
        expectOutputInvariant(usage, completion)
      })
    )
  })

  /** Malformed input throws. */
  it('throws on malformed usage', () => {
    expect(() => normalizeMistralUsage({ usage: { prompt_tokens: 1 } })).toThrow(Error)
  })

  /** When model is absent, model defaults to empty string. */
  it('defaults model to empty string when model is absent', () => {
    const usage = normalizeMistralUsage({ usage: { prompt_tokens: 5, completion_tokens: 3 } })
    expect(usage.model).toBe('')
  })
})

describe('normalizeOpenRouterUsage', () => {
  /** usage.cost converts to provider-reported nano-USD; reasoning is subtracted. */
  it('converts cost to provider-reported nano-USD', () => {
    const usage = normalizeOpenRouterUsage({
      model: 'gpt-5.2',
      usage: {
        prompt_tokens: 100,
        completion_tokens: 50,
        cost: 0.0123,
        prompt_tokens_details: { cached_tokens: 20, cache_write_tokens: 10 },
        completion_tokens_details: { reasoning_tokens: 15 }
      }
    })
    expect(usage).toMatchObject({
      provider: 'openrouter',
      inputTokens: 70,
      outputTokens: 35,
      cacheReadTokens: 20,
      cacheWrite5mTokens: 10,
      reasoningTokens: 15,
      providerReportedCostNanoUsd: floatUsdToNanoUsd(0.0123)
    })
  })

  /** When cost is absent, providerReportedCostNanoUsd is omitted. */
  it('omits provider cost when absent', () => {
    const usage = normalizeOpenRouterUsage({ usage: { prompt_tokens: 10, completion_tokens: 4 } })
    expect(usage.providerReportedCostNanoUsd).toBeUndefined()
  })

  /** Both §5.5 invariants hold for any generated payload. */
  it('satisfies both reconciliation invariants', () => {
    fc.assert(
      fc.property(nat, nat, nat, nat, nat, (input, cached, write, out, reasoning) => {
        const usage = normalizeOpenRouterUsage({
          usage: {
            prompt_tokens: input + cached + write,
            completion_tokens: out + reasoning,
            prompt_tokens_details: { cached_tokens: cached, cache_write_tokens: write },
            completion_tokens_details: { reasoning_tokens: reasoning }
          }
        })
        expectInputInvariant(usage, input + cached + write)
        expectOutputInvariant(usage, out + reasoning)
      })
    )
  })

  /** Malformed input throws. */
  it('throws on malformed usage', () => {
    expect(() => normalizeOpenRouterUsage({ usage: { prompt_tokens: 1 } })).toThrow(Error)
  })

  /** When model is absent, model defaults to empty string. */
  it('defaults model to empty string when model is absent', () => {
    const usage = normalizeOpenRouterUsage({ usage: { prompt_tokens: 5, completion_tokens: 3 } })
    expect(usage.model).toBe('')
  })
})

describe('normalizeVercelAiSdkUsage', () => {
  /** The v5 shape reads cachedInputTokens and reasoningTokens at the usage root. */
  it('normalizes the v5 shape', () => {
    const usage = normalizeVercelAiSdkUsage({
      usage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 20, reasoningTokens: 15 }
    })
    expect(usage).toMatchObject({
      provider: '',
      inputTokens: 80,
      outputTokens: 35,
      cacheReadTokens: 20,
      reasoningTokens: 15
    })
  })

  /** The v6 shape reads the detail sub-objects for cache and reasoning. */
  it('normalizes the v6 shape', () => {
    const usage = normalizeVercelAiSdkUsage({
      usage: {
        inputTokens: 100,
        outputTokens: 50,
        inputTokenDetails: { cacheReadTokens: 20, cacheWriteTokens: 10 },
        outputTokenDetails: { reasoningTokens: 15 }
      }
    })
    expect(usage).toMatchObject({
      inputTokens: 70,
      outputTokens: 35,
      cacheReadTokens: 20,
      cacheWrite5mTokens: 10,
      reasoningTokens: 15
    })
  })

  /** The AI SDK reports reasoning and cache reads at the root and in the details: the same tokens, billed once when the two agree and refused when they differ. */
  it('bills a count reported at the root and in the details once, and refuses two that differ', () => {
    const response = (root: number, nested: number): unknown => ({
      usage: {
        inputTokens: 100,
        outputTokens: 50,
        cachedInputTokens: root,
        reasoningTokens: root,
        inputTokenDetails: { cacheReadTokens: nested },
        outputTokenDetails: { reasoningTokens: nested }
      }
    })
    expect(normalizeVercelAiSdkUsage(response(20, 20))).toMatchObject({
      inputTokens: 80,
      outputTokens: 30,
      cacheReadTokens: 20,
      reasoningTokens: 20
    })
    expect(() => normalizeVercelAiSdkUsage(response(20, 15))).toThrow(
      new Error(
        'vercel-ai-sdk: "usage.cachedInputTokens" is reported twice and the two counts differ'
      )
    )
    expect(() =>
      normalizeVercelAiSdkUsage({
        usage: {
          inputTokens: 100,
          outputTokens: 50,
          reasoningTokens: 5,
          outputTokenDetails: { reasoningTokens: 4 }
        }
      })
    ).toThrow(
      new Error(
        'vercel-ai-sdk: "usage.reasoningTokens" is reported twice and the two counts differ'
      )
    )
  })

  /** Both §5.5 invariants hold across the combined v5+v6 read. */
  it('satisfies both reconciliation invariants', () => {
    fc.assert(
      fc.property(nat, nat, nat, nat, (input, cacheRead, cacheWrite, reasoning) => {
        const output = 30
        const usage = normalizeVercelAiSdkUsage({
          usage: {
            inputTokens: input + cacheRead + cacheWrite,
            outputTokens: output + reasoning,
            inputTokenDetails: { cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite },
            outputTokenDetails: { reasoningTokens: reasoning }
          }
        })
        expectInputInvariant(usage, input + cacheRead + cacheWrite)
        expectOutputInvariant(usage, output + reasoning)
      })
    )
  })

  /** Malformed input throws. */
  it('throws on malformed usage', () => {
    expect(() => normalizeVercelAiSdkUsage({ usage: { inputTokens: 1 } })).toThrow(Error)
  })

  /** When model is absent, model defaults to empty string. */
  it('defaults model to empty string when model is absent', () => {
    const usage = normalizeVercelAiSdkUsage({ usage: { inputTokens: 5, outputTokens: 3 } })
    expect(usage.model).toBe('')
  })
})
