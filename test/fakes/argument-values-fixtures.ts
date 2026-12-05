/**
 * @fileoverview Helpers shared by the argument-values specs: they read a call from the call registry, plant a value at a path of its
 * arguments and report the typed refusal the call raises.
 * @layer test
 */

import { rig } from './call-registry'
import { AiTokensException } from '../../src/server/errors'
import { defined } from './defined'

export function at(args: unknown[], path: (string | number)[]): Record<string | number, unknown> {
  let target: unknown = args
  for (const step of path) target = (target as Record<string | number, unknown>)[step]
  return target as Record<string | number, unknown>
}

export function setAt(args: unknown[], path: (string | number)[], value: unknown): void {
  at(args, path.slice(0, -1))[defined(path.at(-1))] = value
}

/** The reason of the typed refusal `run` raises, or `undefined` when it is accepted; any other failure is rethrown. */
export async function reasonOf(run: () => unknown): Promise<string | undefined> {
  try {
    await run()
  } catch (error) {
    if (!(error instanceof AiTokensException)) throw error
    const { error: body } = error.getResponse() as {
      error: { code: string; details?: { reason?: string } }
    }
    return `${body.code} ${body.details?.reason ?? ''}`
  }
  return undefined
}

export async function callOf(
  name: string
): Promise<{ run: (args: unknown[]) => unknown; args: unknown[] }> {
  const def = (await rig()).calls[name]
  if (def === undefined) throw new Error(`no call named ${name}`)
  return { run: def.run, args: await def.base() }
}
