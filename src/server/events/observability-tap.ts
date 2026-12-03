/**
 * @fileoverview `ObservabilityTap` — the internal holder of the extra event sinks and the one operation tracer that the optional
 * `./observability` subpath attaches. A tracer failure never reaches the caller: the operation's own value or error is what returns.
 * @layer server
 */

import type { IEventSink, IObservabilityTap, IOperationTracer, MeteringOperation } from '../interfaces'

/** What an operation produced, kept so that a tracer cannot replace it. */
type Outcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }

/** The sinks and the tracer attached by the observability subpath. */
export class ObservabilityTap implements IObservabilityTap {
  private readonly sinks = new Set<IEventSink>()
  private tracer: IOperationTracer | undefined

  /** @inheritdoc */
  addEventSink(sink: IEventSink): () => void {
    this.sinks.add(sink)
    return (): void => {
      this.sinks.delete(sink)
    }
  }

  /** @inheritdoc */
  useTracer(tracer: IOperationTracer): () => void {
    this.tracer = tracer
    return (): void => {
      if (this.tracer === tracer) this.tracer = undefined
    }
  }

  /** The sinks attached now, in the order they were added. */
  eventSinks(): readonly IEventSink[] {
    return [...this.sinks]
  }

  /**
   * Run one metering operation inside the tracer, when there is one.
   *
   * @param operation The operation's closed name.
   * @param run The operation.
   * @returns What `run` returned.
   * @throws What `run` threw, never an error of the tracer.
   */
  async trace<T>(operation: MeteringOperation, run: () => Promise<T>): Promise<T> {
    const { tracer } = this
    if (tracer === undefined) return run()
    let outcome: Outcome<T> | undefined
    const recorded = async (): Promise<T> => {
      try {
        const value = await run()
        outcome = { ok: true, value }
        return value
      } catch (error) {
        outcome = { ok: false, error }
        throw error
      }
    }
    try {
      await tracer.trace(operation, recorded)
    } catch {
      // Contained: what the operation produced is returned below.
    }
    if (outcome === undefined) return run()
    if (outcome.ok) return outcome.value
    throw outcome.error
  }
}
