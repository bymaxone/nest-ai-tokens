/**
 * @fileoverview The seam through which `MeteringService` hands its consume, hold and settle operations to the tracer of the
 * optional `./observability` subpath. The default runs the operation as it is.
 * @layer server
 */

import type { MeteringOperation } from '../interfaces'

/** Wraps one metering operation and returns what it returns. */
export interface OperationTrace {
  trace<T>(operation: MeteringOperation, run: () => Promise<T>): Promise<T>
}

/** The default: no tracing. */
export const UNTRACED: OperationTrace = {
  trace: <T>(_operation: MeteringOperation, run: () => Promise<T>): Promise<T> => run(),
}
