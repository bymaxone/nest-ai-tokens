/**
 * @fileoverview The log events of the `./observability` subpath. The subpath cannot import the server's catalog (entry points are
 * separate bundles), so it keeps its own closed codes here; a spec holds them equal to the server catalog and the README table.
 * @layer observability
 */

import type { Logger } from '@nestjs/common'

/** The closed code and text tag of an observability log event. */
export interface ObservabilityLogEvent {
  readonly event: string
  readonly tag: string
}

/** The store has no `countActiveHolds`, so no holds gauge is registered. */
export const HOLDS_GAUGE_UNSUPPORTED: ObservabilityLogEvent = {
  event: 'AI_TOKENS_OBS_HOLDS_GAUGE_UNSUPPORTED',
  tag: 'ai_tokens.observability.holds_gauge_unsupported'
}

/** Counting the active holds failed or timed out; the gauge reports nothing for that scrape. */
export const HOLDS_COUNT_FAILED: ObservabilityLogEvent = {
  event: 'AI_TOKENS_OBS_HOLDS_COUNT_FAILED',
  tag: 'ai_tokens.observability.holds_count_failed'
}

/** Recording a metric from an event failed; the operation that emitted the event is not affected. */
export const METRIC_RECORD_FAILED: ObservabilityLogEvent = {
  event: 'AI_TOKENS_OBS_METRIC_RECORD_FAILED',
  tag: 'ai_tokens.observability.metric_record_failed'
}

/** Every observability event, for the spec that holds them in step with the catalog. */
export const OBSERVABILITY_LOG_EVENTS: readonly ObservabilityLogEvent[] = [
  HOLDS_GAUGE_UNSUPPORTED,
  HOLDS_COUNT_FAILED,
  METRIC_RECORD_FAILED
]

/**
 * Write one observability event as a warn object message: closed code, library text, no host string. The logger is the host's and can
 * throw; a line that cannot be written is dropped, so a failed log never fails a scrape or an event.
 *
 * @param logger The logger that writes the event.
 * @param def The event.
 * @param message The library's own text.
 */
export function warnEvent(logger: Logger, def: ObservabilityLogEvent, message: string): void {
  try {
    logger.warn({ event: def.event, message: `${def.tag} ${message}` })
  } catch {
    // The line is dropped.
  }
}
