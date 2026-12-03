/**
 * @fileoverview The attach point of the optional `./observability` subpath: an extra event sink that runs next to the host's own
 * sink, and one operation tracer around the metering operations. Neither carries a payload the tracer could read.
 * @layer server
 */

import type { IEventSink } from './event-sink.interface'

/** The metering operations a tracer wraps. */
export type MeteringOperation = 'consume' | 'hold' | 'settle'

/** Wraps one metering operation. It sees the operation name and the outcome, never the usage, the context or any text. */
export interface IOperationTracer {
  /** Run `run` inside the tracer's own unit of work and return what it returns; a rejection of `run` must reach the caller unchanged. */
  trace<T>(operation: MeteringOperation, run: () => Promise<T>): Promise<T>
}

/** What the library hands to the observability subpath. */
export interface IObservabilityTap {
  /** Add a sink that receives every event next to the configured sink; the returned function removes it. */
  addEventSink(sink: IEventSink): () => void
  /** Set the tracer around the metering operations, replacing the one before it; the returned function removes it. */
  useTracer(tracer: IOperationTracer): () => void
}
