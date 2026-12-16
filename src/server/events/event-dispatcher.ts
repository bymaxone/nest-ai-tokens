/**
 * @fileoverview `EventDispatcher` — the typed event fan-out (spec §12). Builds the
 * `AiTokensEvent` envelope (unique id + `occurredAt`) and delivers it on two
 * optional channels: the in-process `@nestjs/event-emitter` (bigints intact) and a
 * programmatic `IEventSink` (bigints serialized to decimal strings via
 * `toJsonSafe`, §15.5). Delivery failures on EITHER channel are logged and NEVER
 * rethrown, so an event failure can never break the metering path (§12.1). No
 * prompt/response text is ever placed on an event. Internal — not part of the
 * public barrel; the module registers it.
 * @layer server
 */

import { randomUUID } from 'node:crypto'
import { Injectable, Logger } from '@nestjs/common'
import type { OnModuleInit } from '@nestjs/common'
import type { ModuleRef } from '@nestjs/core'
import type { AiTokensEvent, AiTokensEventType, AuditEventData, MeteringScope } from '../../shared'
import type { ResolvedAiTokensOptions } from '../config'
import type { IEventSink } from '../interfaces'
import { toJsonSafe } from '../utils/to-json-safe'
import { boundedWait } from '../utils/bounded-wait'
import { settled } from '../utils/host-settled'
import { logEvent } from '../utils/log-event'
import { LOG_EVENTS } from '../utils/log-events'
import { resolveEmitterChannel, type EmitterChannel } from './event-emitter.bridge'
import { ObservabilityTap } from './observability-tap'

/** How long one sink is waited for, in milliseconds. The delivery itself is not cancelled: `IEventSink.deliver` takes no signal. */
export const SINK_DELIVERY_BOUND_MS = 5_000

/**
 * Internal fan-out bridge between the domain event hooks and the optional
 * `@nestjs/event-emitter` peer. Discovers the emitter lazily at startup so
 * the feature degrades gracefully when the peer is absent.
 */
@Injectable()
export class EventDispatcher implements OnModuleInit {
  private readonly logger = new Logger(EventDispatcher.name)
  private emitterChannel: EmitterChannel | null = null

  /**
   * @param moduleRef The DI container, used to resolve the optional emitter peer.
   * @param options The resolved options carrying the events configuration.
   * @param tap The extra sinks attached by the observability subpath; they receive every event next to the configured sink.
   */
  constructor(
    private readonly moduleRef: ModuleRef,
    private readonly options: Pick<ResolvedAiTokensOptions, 'events'>,
    private readonly tap: ObservabilityTap = new ObservabilityTap()
  ) {}

  /** Resolve the optional emitter channel once, at module init. */
  async onModuleInit(): Promise<void> {
    this.emitterChannel = await resolveEmitterChannel(this.moduleRef, this.options.events.emitter)
  }

  /**
   * Build and deliver one event on every configured channel. Never throws. The
   * `data` payload is typed at each call site against the §12.2 catalog.
   *
   * @param type The event type.
   * @param tenantId The owning tenant.
   * @param scope The optional payer scope.
   * @param data The event payload.
   */
  async emit(
    type: AiTokensEventType,
    tenantId: string,
    scope: MeteringScope | undefined,
    data: unknown
  ): Promise<void> {
    const envelope: AiTokensEvent = {
      id: randomUUID(),
      type,
      occurredAt: new Date(),
      tenantId,
      ...(scope !== undefined ? { scope } : {}),
      data
    }
    this.emitViaEmitter(envelope)
    await this.emitViaSink(envelope)
  }

  /**
   * Emit an admin-plane audit event (§14.4). The tenant is read from `details`.
   *
   * @param action The admin action performed.
   * @param details Structured context (never prompt/response text).
   * @param actor Who performed it, from the host's verified auth context; absent from the event when not given.
   */
  audit(action: string, details: Record<string, unknown>, actor?: string): Promise<void> {
    const tenantId = typeof details.tenantId === 'string' ? details.tenantId : ''
    const data: AuditEventData = { action, details, ...(actor !== undefined ? { actor } : {}) }
    return this.emit('ai_tokens.audit', tenantId, undefined, data)
  }

  /** Deliver on the in-process emitter channel (bigints intact); log a listener error. */
  private emitViaEmitter(envelope: AiTokensEvent): void {
    try {
      this.emitterChannel?.emit(envelope.type, envelope)
    } catch {
      logEvent(this.logger, LOG_EVENTS.emitterListenerFailed, 'an event emitter listener failed', {
        eventType: envelope.type,
        eventId: envelope.id
      })
    }
  }

  /** Deliver on the programmatic sink (bigints as decimal strings); log a delivery failure. */
  private async emitViaSink(envelope: AiTokensEvent): Promise<void> {
    const { sink } = this.options.events
    const sinks = sink === undefined ? this.tap.eventSinks() : [sink, ...this.tap.eventSinks()]
    for (const each of sinks) await this.deliverTo(each, envelope)
  }

  /**
   * Deliver on one sink, waiting for it at most {@link SINK_DELIVERY_BOUND_MS}: a sink that has not settled by then is logged once and left
   * running, and the next sink and the caller go on. A failure of the sink is logged and never reaches the next sink or the caller.
   */
  private async deliverTo(sink: IEventSink, envelope: AiTokensEvent): Promise<void> {
    try {
      // The delivery is checked by `settled`; the wait for it is the bounded one.
      const delivery = settled(sink.deliver(toJsonSafe(envelope)))
      const inTime = await boundedWait(delivery, SINK_DELIVERY_BOUND_MS)
      if (!inTime)
        logEvent(
          this.logger,
          LOG_EVENTS.sinkDeliveryTimedOut,
          'an event sink did not settle in time and was left running',
          { eventType: envelope.type, eventId: envelope.id }
        )
    } catch {
      logEvent(this.logger, LOG_EVENTS.sinkDeliveryFailed, 'an event sink delivery failed', {
        eventType: envelope.type,
        eventId: envelope.id
      })
    }
  }
}
