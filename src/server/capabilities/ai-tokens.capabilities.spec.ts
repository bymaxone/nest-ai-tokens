/**
 * @fileoverview The capability contribution of this package, and its drift against the real
 * contract of `@bymax-one/nest-core`, which only the tests depend on.
 * @layer Test
 */

import 'reflect-metadata'

import { BymaxCoreModule } from '@bymax-one/nest-core'
import {
  BYMAX_CAPABILITY_CONTRACT_VERSION,
  BymaxCapabilityContributor
} from '@bymax-one/nest-core/capabilities'
import type { CapabilityContribution } from '@bymax-one/nest-core/capabilities'
import { Injectable, Module } from '@nestjs/common'
import type { DynamicModule, Type } from '@nestjs/common'
import { ModulesContainer } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import type { TestingModule } from '@nestjs/testing'

import { version } from '../../../package.json'
import { defined } from '../../../test/fakes/defined'
import { initForTest } from '../../../test/fakes/booted-modules'
import { makeStore } from '../../../test/fakes/module-fixtures'
import { BymaxAiTokensModule } from '../bymax-ai-tokens.module'
import type { ResolvedAiTokensOptions } from '../config'
import { applyDefaults } from '../config'
import type { BymaxAiTokensModuleOptions } from '../interfaces/module-options.interface'
import {
  AiTokensCapabilitiesContributor,
  BYMAX_AI_TOKENS_CAPABILITIES
} from './ai-tokens.capabilities'
import type { AiTokensCapabilityContribution } from './ai-tokens.capabilities'

/** `true` when the local type is assignable to the real one and both list the same members. */
type Matches<Local, Real> = [Local] extends [Real]
  ? [keyof Local] extends [keyof Real]
    ? [keyof Real] extends [keyof Local]
      ? true
      : false
    : false
  : false

/** Compiles only while the local contribution and its entries match the real ones. */
const SAME_SHAPES: [
  Matches<AiTokensCapabilityContribution, CapabilityContribution>,
  Matches<
    AiTokensCapabilityContribution['capabilities'][number],
    CapabilityContribution['capabilities'][number]
  >
] = [true, true]

const SENTINEL = 'sentinel-7f3a9c'

/** Every metadata entry a class carries, by key. */
function metadataOf(target: object): Map<unknown, unknown> {
  return new Map(
    Reflect.getMetadataKeys(target).map((key) => [key, Reflect.getMetadata(key, target)])
  )
}

/** Boot a testing module from the given imports and run the check; it is closed when the test ends. */
async function withApp(
  imports: (DynamicModule | Type)[],
  check?: (moduleRef: TestingModule) => void
): Promise<void> {
  const moduleRef = await Test.createTestingModule({ imports }).compile()
  await initForTest(moduleRef)
  check?.(moduleRef)
}

/** The contributor instances of every module of the application. */
function contributorsOf(app: TestingModule): AiTokensCapabilitiesContributor[] {
  return [...app.get(ModulesContainer).values()].flatMap((module) =>
    [...module.providers.values()]
      .map(({ instance }) => instance)
      .filter(
        (instance): instance is AiTokensCapabilitiesContributor =>
          instance instanceof AiTokensCapabilitiesContributor
      )
  )
}

/** The flags of a contribution, by name. */
function flagsOf(contribution: AiTokensCapabilityContribution): Record<string, boolean> {
  return Object.fromEntries(contribution.capabilities.map((c) => [c.name, c.isEnabled]))
}

const sink = { recordUsage: (): void => undefined }
const contentStore = { put: () => Promise.resolve(), purge: () => Promise.resolve(0) }
/** The smallest options a module boots from; a fresh store each time. */
const makeBase = (): BymaxAiTokensModuleOptions => ({
  store: makeStore(),
  pricing: { seedFromSnapshot: false },
  scopeResolver: () => ({ tenantId: 't', scope: { type: 'user' as const, id: 'u' }, feature: 'f' })
})

/** Every optional feature switched on. */
const makeAllOn = (): BymaxAiTokensModuleOptions => ({
  ...makeBase(),
  wallets: {},
  budgets: {},
  settlement: { enabled: true },
  ledger: { hashChain: true },
  telemetry: { sink },
  content: { store: contentStore }
})

/** What the options give when none of the optional features is asked for: the sweep is on by default. */
const DEFAULTS = {
  aiTokens: true,
  'aiTokens.wallets': false,
  'aiTokens.budgets': false,
  'aiTokens.settlement': true,
  'aiTokens.hashChain': false,
  'aiTokens.content': false,
  'aiTokens.telemetry': false
}

const ALL_ON = Object.fromEntries(Object.keys(DEFAULTS).map((name) => [name, true]))

/** Registrations: the same options through the sync and the async path. */
const registrations: [string, (options: object) => DynamicModule][] = [
  ['forRoot', (options) => BymaxAiTokensModule.forRoot({ ...makeBase(), ...options })],
  [
    'forRootAsync',
    (options) =>
      BymaxAiTokensModule.forRootAsync({ useFactory: () => ({ ...makeBase(), ...options }) })
  ]
]

describe('the capability contract', () => {
  it('marks the contributor with the metadata the real decorator writes', () => {
    @BymaxCapabilityContributor(BYMAX_AI_TOKENS_CAPABILITIES)
    @Injectable()
    class Twin {
      public readonly marker = true
    }

    const ours = metadataOf(AiTokensCapabilitiesContributor)
    const real = metadataOf(Twin)

    expect([...real.keys()]).toContain('bymax-one:capability-contributor')
    expect(Object.fromEntries([...ours].filter(([key]) => real.has(key)))).toEqual(
      Object.fromEntries(real)
    )
    // The one thing the twin lacks is the injected options parameter.
    expect([...ours.keys()].filter((key) => !real.has(key))).toEqual(['self:paramtypes'])
  })

  it('is written against the contract version of the real package', () => {
    const { contractVersion } = contribute(ALL_ON_OPTIONS())

    expect(contractVersion).toBe(BYMAX_CAPABILITY_CONTRACT_VERSION)
  })

  it('has the types of the real package', () => {
    expect(SAME_SHAPES).toEqual([true, true])
  })
})

/** Contribute from options resolved the way the module resolves them. */
function contribute(options: ResolvedAiTokensOptions): AiTokensCapabilityContribution {
  return new AiTokensCapabilitiesContributor(options).contributeCapabilities()
}

function ALL_ON_OPTIONS(): ResolvedAiTokensOptions {
  return applyDefaults(makeAllOn())
}

describe('the contribution', () => {
  it('lists exactly the names of the exported tuple, always, in order', () => {
    const off = contribute(applyDefaults(makeBase()))

    expect(BYMAX_AI_TOKENS_CAPABILITIES).toEqual([
      'aiTokens',
      'aiTokens.wallets',
      'aiTokens.budgets',
      'aiTokens.settlement',
      'aiTokens.hashChain',
      'aiTokens.content',
      'aiTokens.telemetry'
    ])
    expect(off.capabilities.map((c) => c.name)).toEqual([...BYMAX_AI_TOKENS_CAPABILITIES])
    expect(contribute(ALL_ON_OPTIONS()).capabilities.map((c) => c.name)).toEqual([
      ...BYMAX_AI_TOKENS_CAPABILITIES
    ])
  })

  it('reports the package, its version and the contract revision', () => {
    const contribution = contribute(ALL_ON_OPTIONS())

    expect(contribution.package).toBe('@bymax-one/nest-ai-tokens')
    expect(contribution.version).toBe(version)
    expect(contribution.contractVersion).toBe(1)
  })

  it('reports a disabled feature as switched off, never leaves it out', () => {
    expect(flagsOf(contribute(applyDefaults(makeBase())))).toEqual(DEFAULTS)
    expect(
      flagsOf(contribute(applyDefaults({ ...makeBase(), settlement: { enabled: false } })))
    ).toEqual({ ...DEFAULTS, 'aiTokens.settlement': false })
    expect(flagsOf(contribute(ALL_ON_OPTIONS()))).toEqual(ALL_ON)
  })

  it('makes only the wallet feature public', () => {
    const { capabilities } = contribute(ALL_ON_OPTIONS())

    expect(capabilities.filter((c) => c.isPublic).map((c) => c.name)).toEqual(['aiTokens.wallets'])
  })

  it('is frozen at every level, as the tuple is', () => {
    const contribution = contribute(ALL_ON_OPTIONS())

    expect(
      [
        BYMAX_AI_TOKENS_CAPABILITIES,
        contribution,
        contribution.capabilities,
        contribution.capabilities[0]
      ].map((part) => Object.isFrozen(part))
    ).toEqual([true, true, true, true])
  })

  it.each([
    ['wallets', { wallets: {} }, 'aiTokens.wallets', true],
    ['budgets', { budgets: {} }, 'aiTokens.budgets', true],
    ['settlement', { settlement: { enabled: false } }, 'aiTokens.settlement', false],
    ['hashChain', { ledger: { hashChain: true } }, 'aiTokens.hashChain', true],
    ['content', { content: { store: contentStore } }, 'aiTokens.content', true],
    ['telemetry', { telemetry: { sink } }, 'aiTokens.telemetry', true]
  ])('moves only %s when only that option is given', (_label, option, name, expected) => {
    const flags = flagsOf(contribute(applyDefaults({ ...makeBase(), ...option })))

    expect(flags[name]).toBe(expected)
    expect(
      Object.keys(flags).filter((key) => flags[key] !== DEFAULTS[key as keyof typeof DEFAULTS])
    ).toEqual([name])
  })

  it('reads each flag once', () => {
    const reads: string[] = []
    const options = ALL_ON_OPTIONS()
    const counting = (target: object, key: string, name: string): void => {
      Object.defineProperty(target, key, {
        get: (): boolean => {
          reads.push(name)
          return true
        }
      })
    }
    counting(defined(options.wallets), 'enabled', 'wallets')
    counting(defined(options.budgets), 'enabled', 'budgets')
    counting(options.settlement, 'enabled', 'settlement')
    counting(options.ledger, 'hashChain', 'hashChain')
    counting(defined(options.content), 'enabled', 'content')
    counting(defined(options.telemetry), 'enabled', 'telemetry')

    contribute(options)

    expect([...reads].sort()).toEqual([
      'budgets',
      'content',
      'hashChain',
      'settlement',
      'telemetry',
      'wallets'
    ])
  })

  it('carries no option value, store, identifier or rate', () => {
    const marked = { secret: SENTINEL }
    const text = JSON.stringify(contribute(Object.assign({}, ALL_ON_OPTIONS(), { marked })))

    expect(text).not.toContain(SENTINEL)
    expect(Object.keys(JSON.parse(text) as object).sort()).toEqual([
      'capabilities',
      'contractVersion',
      'package',
      'version'
    ])
  })
})

describe('the registration', () => {
  it.each(registrations)(
    'provides one contributor through %s, which reports the options',
    async (_name, register) => {
      await withApp([register(makeAllOn())], (app) => {
        const found = contributorsOf(app)

        expect(found).toHaveLength(1)
        expect(flagsOf(defined(found[0]).contributeCapabilities())).toEqual(ALL_ON)
      })
    }
  )

  it.each(registrations)('reports a switched-off feature through %s', async (_name, register) => {
    await withApp([register({})], (app) => {
      const flags = flagsOf(defined(contributorsOf(app)[0]).contributeCapabilities())

      expect(flags['aiTokens.wallets']).toBe(false)
      expect(flags['aiTokens.telemetry']).toBe(false)
      expect(flags.aiTokens).toBe(true)
    })
  })

  it('is not exported to the host modules', () => {
    const module = BymaxAiTokensModule.forRoot({ ...makeBase() })

    expect(module.exports).not.toContain(AiTokensCapabilitiesContributor)
  })

  it('is collected by the real core, which refuses a second claim of its name', async () => {
    @BymaxCapabilityContributor(['aiTokens'])
    @Injectable()
    class Rival {
      public contributeCapabilities(): CapabilityContribution {
        return {
          contractVersion: BYMAX_CAPABILITY_CONTRACT_VERSION,
          package: 'rival',
          version: '1.0.0',
          capabilities: [{ name: 'aiTokens', isEnabled: true }]
        }
      }
    }
    @Module({ providers: [Rival] })
    class RivalModule {}

    await expect(
      withApp([
        BymaxAiTokensModule.forRoot({ ...makeBase() }),
        RivalModule,
        BymaxCoreModule.forRoot({ capabilities: { enabled: true } })
      ])
    ).rejects.toThrow('two capability contributors claim')
  })

  it('is refused at boot by the real core when the module is registered twice', async () => {
    const boot = withApp([
      BymaxAiTokensModule.forRoot({ ...makeBase() }),
      BymaxAiTokensModule.forRoot({ ...makeBase() }),
      BymaxCoreModule.forRoot({ capabilities: { enabled: true } })
    ])

    await expect(boot).rejects.toThrow(
      '[BymaxCoreModule] two capability contributors claim one capability name'
    )
    await expect(boot).rejects.toMatchObject({ claimed: 'aiTokens' })
  })

  it('is collected by the real core, which accepts it alone', async () => {
    await withApp([
      BymaxAiTokensModule.forRoot({ ...makeBase() }),
      BymaxCoreModule.forRoot({ capabilities: { enabled: true } })
    ])
  })
})
