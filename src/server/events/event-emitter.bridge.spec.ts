/**
 * @fileoverview The optional EventEmitter2 bridge: when a channel is resolved and when there is none.
 * @layer server
 */

import type { ModuleRef } from '@nestjs/core'
import { EventEmitter2 } from '@nestjs/event-emitter'
import { resolveEmitterChannel } from './event-emitter.bridge'

describe('resolveEmitterChannel', () => {
  /** Disabled: no DI lookup, no channel. */
  it('returns null when the channel is disabled', async () => {
    const get = jest.fn()
    const moduleRef = { get } as unknown as ModuleRef
    expect(await resolveEmitterChannel(moduleRef, false)).toBeNull()
    expect(get).not.toHaveBeenCalled()
  })

  /** Enabled + emitter present: the channel forwards to the host's EventEmitter2. */
  it('forwards to the resolved EventEmitter2 instance', async () => {
    const emitter = { emit: jest.fn() }
    const moduleRef = { get: jest.fn().mockReturnValue(emitter) } as unknown as ModuleRef
    const channel = await resolveEmitterChannel(moduleRef, true)
    channel?.emit('ai_tokens.usage.recorded', { id: 'e1' })
    expect(emitter.emit).toHaveBeenCalledWith('ai_tokens.usage.recorded', { id: 'e1' })
  })

  /** The emitter is the application's global one, so the lookup is not limited to the library's own module. */
  it('looks EventEmitter2 up across the whole application', async () => {
    const get = jest.fn().mockReturnValue({ emit: jest.fn() })
    await resolveEmitterChannel({ get } as unknown as ModuleRef, true)
    expect(get).toHaveBeenCalledWith(EventEmitter2, { strict: false })
  })

  /** Enabled but the peer/instance is not provided: silently disabled. */
  it('returns null when EventEmitter2 is not provided', async () => {
    const moduleRef = {
      get: jest.fn(() => {
        throw new Error('EventEmitter2 not found')
      }),
    } as unknown as ModuleRef
    expect(await resolveEmitterChannel(moduleRef, true)).toBeNull()
  })
})
