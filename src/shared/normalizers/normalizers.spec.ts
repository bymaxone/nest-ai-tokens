/**
 * @fileoverview The provider usage normalizers for the OpenAI family and Anthropic: how each raw usage object maps to the normalized
 * token counts.
 * @layer shared
 */

import fc from 'fast-check'
import {
  normalizeAnthropicUsage,
  normalizeOpenAiChatUsage,
  normalizeOpenAiCompatibleUsage,
  normalizeOpenAiResponsesUsage
} from './index'
import {
  expectInputInvariant,
  expectOutputInvariant,
  nat
} from '../../../test/fakes/normalizer-fixtures'

describe('normalizeOpenAiChatUsage', () => {
  /** A realistic non-streaming payload with cache + reasoning + audio details. */
  it('normalizes a full payload and subtracts reasoning and audio from output', () => {
    const usage = normalizeOpenAiChatUsage({
      model: 'gpt-5.2',
      service_tier: 'default',
      usage: {
        prompt_tokens: 130,
        completion_tokens: 90,
        prompt_tokens_details: { cached_tokens: 20, audio_tokens: 10 },
        completion_tokens_details: { reasoning_tokens: 30, audio_tokens: 5 }
      }
    })
    expect(usage).toMatchObject({
      provider: 'openai',
      model: 'gpt-5.2',
      operation: 'chat',
      serviceTier: 'standard',
      inputTokens: 100,
      outputTokens: 55,
      cacheReadTokens: 20,
      reasoningTokens: 30,
      audioInTokens: 10,
      audioOutTokens: 5
    })
  })

  /** The streaming-final chunk carries usage with an empty choices array. */
  it('normalizes a streaming-final chunk (empty choices)', () => {
    const usage = normalizeOpenAiChatUsage({
      model: 'gpt-5.2',
      choices: [],
      usage: { prompt_tokens: 10, completion_tokens: 4 }
    })
    expect(usage.inputTokens).toBe(10)
    expect(usage.outputTokens).toBe(4)
    expect(usage.serviceTier).toBeUndefined()
  })

  /** Both §5.5 invariants hold for any generated payload. */
  it('satisfies both reconciliation invariants', () => {
    fc.assert(
      fc.property(
        nat,
        nat,
        nat,
        nat,
        nat,
        nat,
        (input, cached, audioIn, out, reasoning, audioOut) => {
          // No model field here exercises the empty-model fallback.
          const usage = normalizeOpenAiChatUsage({
            usage: {
              prompt_tokens: input + cached + audioIn,
              completion_tokens: out + reasoning + audioOut,
              prompt_tokens_details: { cached_tokens: cached, audio_tokens: audioIn },
              completion_tokens_details: { reasoning_tokens: reasoning, audio_tokens: audioOut }
            }
          })
          expectInputInvariant(usage, input + cached + audioIn)
          expect(usage.outputTokens).toBe(out)
          expect(usage.outputTokens + usage.reasoningTokens + usage.audioOutTokens).toBe(
            out + reasoning + audioOut
          )
        }
      )
    )
  })

  /** Malformed input throws a plain Error the server layer will wrap. */
  it('throws on malformed usage', () => {
    expect(() => normalizeOpenAiChatUsage({ model: 'm' })).toThrow(Error)
    expect(() => normalizeOpenAiChatUsage({ usage: { prompt_tokens: 1 } })).toThrow(Error)
  })

  /** When the response carries no model field, model defaults to an empty string (not undefined or a placeholder). */
  it('defaults model to empty string when model is absent', () => {
    const usage = normalizeOpenAiChatUsage({ usage: { prompt_tokens: 5, completion_tokens: 3 } })
    expect(usage.model).toBe('')
  })
})

describe('normalizeOpenAiResponsesUsage', () => {
  /** The Responses API renames the fields but keeps the reasoning subtraction. */
  it('normalizes the input/output-token naming', () => {
    const usage = normalizeOpenAiResponsesUsage({
      model: 'gpt-5.2',
      service_tier: 'priority',
      usage: {
        input_tokens: 120,
        output_tokens: 70,
        input_tokens_details: { cached_tokens: 20 },
        output_tokens_details: { reasoning_tokens: 25 }
      }
    })
    expect(usage).toMatchObject({
      operation: 'responses',
      serviceTier: 'priority',
      inputTokens: 100,
      outputTokens: 45,
      cacheReadTokens: 20,
      reasoningTokens: 25
    })
  })

  /** Both §5.5 invariants hold for any generated payload. */
  it('satisfies both reconciliation invariants', () => {
    fc.assert(
      fc.property(nat, nat, nat, nat, (input, cached, out, reasoning) => {
        const usage = normalizeOpenAiResponsesUsage({
          usage: {
            input_tokens: input + cached,
            output_tokens: out + reasoning,
            input_tokens_details: { cached_tokens: cached },
            output_tokens_details: { reasoning_tokens: reasoning }
          }
        })
        expectInputInvariant(usage, input + cached)
        expectOutputInvariant(usage, out + reasoning)
      })
    )
  })

  /** Malformed input throws. */
  it('throws on malformed usage', () => {
    expect(() => normalizeOpenAiResponsesUsage({ usage: {} })).toThrow(Error)
  })

  /** Provider is always 'openai' regardless of the raw object content. */
  it('sets provider to "openai"', () => {
    const usage = normalizeOpenAiResponsesUsage({
      model: 'm',
      usage: { input_tokens: 10, output_tokens: 5 }
    })
    expect(usage.provider).toBe('openai')
  })

  /** Audio input tokens are SUBTRACTED from the raw total (not added) — a billing correctness invariant. */
  it('subtracts audio input tokens from inputTokens', () => {
    const usage = normalizeOpenAiResponsesUsage({
      usage: {
        input_tokens: 130,
        output_tokens: 50,
        input_tokens_details: { cached_tokens: 20, audio_tokens: 10 }
      }
    })
    // 130 - 20 (cache) - 10 (audio) = 100
    expect(usage.inputTokens).toBe(100)
    expect(usage.audioInTokens).toBe(10)
  })

  /** When the response carries no model field, model defaults to empty string. */
  it('defaults model to empty string when model is absent', () => {
    const usage = normalizeOpenAiResponsesUsage({ usage: { input_tokens: 10, output_tokens: 5 } })
    expect(usage.model).toBe('')
  })
})

describe('normalizeOpenAiCompatibleUsage', () => {
  /** DeepSeek's root-level cache-hit tokens map to cacheRead; provider is left empty. */
  it('reads DeepSeek prompt_cache_hit_tokens', () => {
    const usage = normalizeOpenAiCompatibleUsage({
      model: 'deepseek-chat',
      usage: { prompt_tokens: 100, completion_tokens: 50, prompt_cache_hit_tokens: 40 }
    })
    expect(usage).toMatchObject({
      provider: '',
      inputTokens: 60,
      cacheReadTokens: 40,
      outputTokens: 50
    })
  })

  /** Both §5.5 invariants hold for any generated payload. */
  it('satisfies both reconciliation invariants', () => {
    fc.assert(
      fc.property(nat, nat, nat, nat, (input, cached, out, reasoning) => {
        const usage = normalizeOpenAiCompatibleUsage({
          usage: {
            prompt_tokens: input + cached,
            completion_tokens: out + reasoning,
            prompt_cache_hit_tokens: cached,
            completion_tokens_details: { reasoning_tokens: reasoning }
          }
        })
        expectInputInvariant(usage, input + cached)
        expectOutputInvariant(usage, out + reasoning)
      })
    )
  })

  /** Malformed input throws. */
  it('throws on malformed usage', () => {
    expect(() => normalizeOpenAiCompatibleUsage({ usage: { prompt_tokens: 1 } })).toThrow(Error)
  })

  /** A cache hit that the usage reports at the root and again nested is the same tokens: billed once when the two agree, refused when they differ. */
  it('bills a cache hit reported at the root and nested once, and refuses two that differ', () => {
    const response = (root: number, nested: number): unknown => ({
      usage: {
        prompt_tokens: 100,
        completion_tokens: 50,
        prompt_cache_hit_tokens: root,
        prompt_tokens_details: { cached_tokens: nested }
      }
    })
    const usage = normalizeOpenAiCompatibleUsage(response(20, 20))
    expect(usage.cacheReadTokens).toBe(20)
    expect(usage.inputTokens).toBe(80)
    expect(() => normalizeOpenAiCompatibleUsage(response(20, 15))).toThrow(
      new Error(
        'openai-compatible: "usage.prompt_cache_hit_tokens" is reported twice and the two counts differ'
      )
    )
  })

  /** When model is absent, model defaults to empty string. */
  it('defaults model to empty string when model is absent', () => {
    const usage = normalizeOpenAiCompatibleUsage({
      usage: { prompt_tokens: 5, completion_tokens: 3 }
    })
    expect(usage.model).toBe('')
  })
})

describe('normalizeAnthropicUsage', () => {
  /** The unsplit total and the split are the same tokens: an empty split bills the total, and a split that disagrees with its total is refused. */
  it('bills a total next to an empty cache_creation, and refuses a total that differs from the split', () => {
    const response = (creation: unknown, total?: number): unknown => ({
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        cache_creation: creation,
        ...(total === undefined ? {} : { cache_creation_input_tokens: total })
      }
    })
    expect(normalizeAnthropicUsage(response({}, 500))).toMatchObject({
      cacheWrite5mTokens: 500,
      cacheWrite1hTokens: 0
    })
    expect(
      normalizeAnthropicUsage(
        response({ ephemeral_5m_input_tokens: 300, ephemeral_1h_input_tokens: 200 }, 500)
      )
    ).toMatchObject({ cacheWrite5mTokens: 300, cacheWrite1hTokens: 200 })
    expect(() =>
      normalizeAnthropicUsage(
        response({ ephemeral_5m_input_tokens: 300, ephemeral_1h_input_tokens: 200 }, 600)
      )
    ).toThrow(
      new Error(
        'anthropic: "usage.cache_creation_input_tokens" and the parts of "usage.cache_creation" differ'
      )
    )
  })

  /** Which cache-write counts a response reports: a part that is absent or null is not reported, a part that is there is, and a total that is absent or null names nothing to agree with. */
  it.each([
    [
      'only the 5-minute part, and a total that agrees',
      { ephemeral_5m_input_tokens: 300 },
      300,
      { cacheWrite5mTokens: 300, cacheWrite1hTokens: 0 }
    ],
    [
      'only the 1-hour part, and a total that agrees',
      { ephemeral_1h_input_tokens: 200 },
      200,
      { cacheWrite5mTokens: 0, cacheWrite1hTokens: 200 }
    ],
    [
      'a null 1-hour part next to the 5-minute part',
      { ephemeral_5m_input_tokens: 300, ephemeral_1h_input_tokens: null },
      300,
      { cacheWrite5mTokens: 300, cacheWrite1hTokens: 0 }
    ],
    [
      'a null 5-minute part next to the 1-hour part',
      { ephemeral_5m_input_tokens: null, ephemeral_1h_input_tokens: 200 },
      200,
      { cacheWrite5mTokens: 0, cacheWrite1hTokens: 200 }
    ],
    [
      'two null parts, which report nothing, and a total',
      { ephemeral_5m_input_tokens: null, ephemeral_1h_input_tokens: null },
      500,
      { cacheWrite5mTokens: 500, cacheWrite1hTokens: 0 }
    ],
    [
      'only the 5-minute part and no total',
      { ephemeral_5m_input_tokens: 300 },
      undefined,
      { cacheWrite5mTokens: 300, cacheWrite1hTokens: 0 }
    ],
    [
      'only the 1-hour part and no total',
      { ephemeral_1h_input_tokens: 200 },
      undefined,
      { cacheWrite5mTokens: 0, cacheWrite1hTokens: 200 }
    ],
    [
      'both parts and no total',
      { ephemeral_5m_input_tokens: 300, ephemeral_1h_input_tokens: 200 },
      undefined,
      { cacheWrite5mTokens: 300, cacheWrite1hTokens: 200 }
    ],
    [
      'both parts and a null total',
      { ephemeral_5m_input_tokens: 300, ephemeral_1h_input_tokens: 200 },
      null,
      { cacheWrite5mTokens: 300, cacheWrite1hTokens: 200 }
    ]
  ])('reads the cache writes of %s', (_name, creation, total, expected) => {
    const usage = {
      input_tokens: 1,
      output_tokens: 1,
      cache_creation: creation,
      ...(total === undefined ? {} : { cache_creation_input_tokens: total })
    }
    expect(normalizeAnthropicUsage({ usage })).toMatchObject(expected)
  })

  /** A split cache_creation payload maps 5m/1h writes and reads the service tier and tool use. */
  it('normalizes split cache writes, service tier, and server tool use', () => {
    const usage = normalizeAnthropicUsage({
      model: 'claude-opus',
      usage: {
        input_tokens: 100,
        output_tokens: 60,
        cache_read_input_tokens: 25,
        cache_creation_input_tokens: 15,
        cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 5 },
        service_tier: 'batch',
        server_tool_use: { web_search_requests: 3 }
      }
    })
    expect(usage).toMatchObject({
      provider: 'anthropic',
      inputTokens: 100,
      outputTokens: 60,
      reasoningTokens: 0,
      cacheReadTokens: 25,
      cacheWrite5mTokens: 10,
      cacheWrite1hTokens: 5,
      serviceTier: 'batch',
      serverToolUse: { web_search_requests: 3 }
    })
  })

  /** An unsplit cache_creation total (message_delta streaming shape) defaults to the 5m category. */
  it('normalizes an unsplit cache total (streaming-final shape)', () => {
    const usage = normalizeAnthropicUsage({
      model: 'claude-sonnet',
      usage: { input_tokens: 50, output_tokens: 20, cache_creation_input_tokens: 12 }
    })
    expect(usage.cacheWrite5mTokens).toBe(12)
    expect(usage.cacheWrite1hTokens).toBe(0)
    expect(usage.serviceTier).toBeUndefined()
    expect(usage.serverToolUse).toBeUndefined()
  })

  /** Both §5.5 invariants hold (reasoning is always 0 for Anthropic). */
  it('satisfies both reconciliation invariants', () => {
    fc.assert(
      fc.property(nat, nat, nat, nat, nat, (input, output, cacheRead, write5m, write1h) => {
        const usage = normalizeAnthropicUsage({
          usage: {
            input_tokens: input,
            output_tokens: output,
            cache_read_input_tokens: cacheRead,
            cache_creation: {
              ephemeral_5m_input_tokens: write5m,
              ephemeral_1h_input_tokens: write1h
            }
          }
        })
        expectInputInvariant(usage, input + cacheRead + write5m + write1h)
        expectOutputInvariant(usage, output)
      })
    )
  })

  /** Malformed input throws. */
  it('throws on malformed usage', () => {
    expect(() => normalizeAnthropicUsage({ usage: { input_tokens: 1 } })).toThrow(Error)
  })

  /** When model is absent, model defaults to empty string. */
  it('defaults model to empty string when model is absent', () => {
    const usage = normalizeAnthropicUsage({ usage: { input_tokens: 10, output_tokens: 5 } })
    expect(usage.model).toBe('')
  })
})
