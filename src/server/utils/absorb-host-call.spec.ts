/**
 * @fileoverview What the wait on a host callback does with a promise that tries to decide its own outcome.
 * @layer server
 */

import type { Logger } from '@nestjs/common'
import { absorbHostCallAndWait } from './absorb-host-call'

describe('absorbHostCallAndWait', () => {
  /** A callback promise that carries a `then` of its own is refused before it is awaited: its `then` never runs and the refusal is logged once. */
  it('refuses a promise with a then of its own and logs the refusal', async () => {
    const warn = jest.fn()
    const forged = jest.fn()
    await expect(absorbHostCallAndWait({ warn } as unknown as Logger, 'k', () => Object.assign(Promise.resolve(), { then: forged }))).resolves.toBeUndefined()
    expect(forged).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith('k name=AiTokensException code=AI_TOKENS_INVALID_CONFIG')
  })

  /** A callback that resolves, or returns no promise at all, is waited for and logs nothing. */
  it('waits for a plain promise and a plain value without a line', async () => {
    const warn = jest.fn()
    await absorbHostCallAndWait({ warn } as unknown as Logger, 'k', () => Promise.resolve(1))
    await absorbHostCallAndWait({ warn } as unknown as Logger, 'k', () => 1)
    expect(warn).not.toHaveBeenCalled()
  })
})
