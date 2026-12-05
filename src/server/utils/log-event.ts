/**
 * @fileoverview The one way the library writes an operational log event: an object message through the host's Nest logger,
 * `{ event, message, ...fields }`, so a JSON logger writes each field as a column and the plain console logger still prints it.
 * `event` is a closed code, `message` is library text only, and every field is a number, a boolean or a string the library
 * made (an id, a count, a described error name) — never a host error's message and never prompt or completion text.
 * @layer server
 */

import type { Logger } from '@nestjs/common'
import type { LogEventDef } from './log-events'

/** The value of one field of a log event: a closed or numeric value, never a free host string. */
export type LogFieldValue = string | number | boolean

/** The fields of a log event beside `event` and `message`. */
export type LogFields = Readonly<Record<string, LogFieldValue>>

/**
 * Write one log event as an object message. `event` and `message` are set after the fields, so a field can never replace them.
 * The logger is the host's (a Nest `LoggerService` can throw), so a line that cannot be written is dropped: the event it reports has
 * already happened, and nothing else may fail on its account.
 *
 * @param logger The logger that writes the event.
 * @param def The catalog entry of the event: its code, its level and its optional text tag.
 * @param message The library's own text; the tag of the entry, when it has one, is put in front of it.
 * @param fields The closed or numeric fields of the event.
 */
export function logEvent(
  logger: Logger,
  def: LogEventDef,
  message: string,
  fields: LogFields = {}
): void {
  try {
    logger[def.level]({
      ...fields,
      event: def.event,
      message: def.tag === undefined ? message : `${def.tag} ${message}`
    })
  } catch {
    // The line is dropped.
  }
}
