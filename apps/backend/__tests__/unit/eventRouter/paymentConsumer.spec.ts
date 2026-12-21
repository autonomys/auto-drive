import { jest, describe, it, expect, beforeEach, afterAll } from '@jest/globals'

/**
 * Starts each server entry point with its subsystems stubbed, and checks which
 * of them consume the payment queue.
 */

const SERVICES = '../../../src/infrastructure/services'

let started: string[] = []
const starts = (name: string) => () => {
  started.push(name)
}

jest.unstable_mockModule(
  '../../../src/infrastructure/eventRouter/index.js',
  () => ({
    EventRouter: {
      listenFrontendEvents: starts('task-manager'),
      listenDownloadEvents: starts('download-manager'),
      listenPublishEvents: starts('publish-manager'),
      listenPaymentEvents: starts('payment-manager'),
      listenTaskErrors: () => undefined,
    },
  }),
)
jest.unstable_mockModule(`${SERVICES}/paymentManager/index.js`, () => ({
  paymentManager: { start: starts('payment watchers') },
}))
jest.unstable_mockModule(
  `${SERVICES}/dsn/objectMappingListener/index.js`,
  () => ({ objectMappingArchiver: {} }),
)
for (const api of ['worker', 'frontend', 'download']) {
  jest.unstable_mockModule(`../../../src/app/apis/${api}.js`, () => ({}))
}
for (const job of [
  'migrationRecoveryJob',
  'usdcGatesJob',
  'creditExpiryJob',
  'deletionAnonymisationJob',
  'completedUploadsPruneJob',
]) {
  jest.unstable_mockModule(`${SERVICES}/${job}.js`, () => ({
    [job]: { start: () => undefined },
  }))
}

const FLAGS = [
  'TASK_MANAGER_ACTIVE',
  'BUY_CREDITS_ACTIVE',
  'ALL_SERVICES_ACTIVE',
  'BUY_CREDITS_STAFF_ONLY',
  'TASK_MANAGER_DISABLED',
  'OBJECT_MAPPING_ARCHIVER_ACTIVE',
] as const
type Flag = (typeof FLAGS)[number]

const serve = async (server: string, flags: Flag[]) => {
  for (const flag of FLAGS) {
    process.env[flag] = String(flags.includes(flag))
  }
  jest.resetModules()
  await import(`../../../src/app/servers/${server}.js`)
  // The entry points do not export their startup, so wait for it to go quiet.
  let seen = -1
  while (seen !== started.length || started.length === 0) {
    seen = started.length
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  return started
}

describe('Payment queue consumer', () => {
  const originalFlags = FLAGS.map((flag) => [flag, process.env[flag]] as const)
  const signals = ['SIGTERM', 'SIGINT'] as const
  const originalListeners = signals.map(
    (signal) => [signal, process.listeners(signal)] as const,
  )

  beforeEach(() => {
    started = []
  })

  afterAll(() => {
    for (const [flag, value] of originalFlags) {
      if (value === undefined) delete process.env[flag]
      else process.env[flag] = value
    }
    for (const [signal, listeners] of originalListeners) {
      process
        .listeners(signal)
        .filter((listener) => !listeners.includes(listener))
        .forEach((listener) => process.off(signal, listener))
    }
  })

  it.each<[string, Flag[], string[]]>([
    [
      'frontendWorker',
      ['TASK_MANAGER_ACTIVE', 'BUY_CREDITS_ACTIVE'],
      ['task-manager', 'payment watchers', 'payment-manager'],
    ],
    [
      'frontendWorker',
      ['BUY_CREDITS_ACTIVE'],
      ['payment watchers', 'payment-manager'],
    ],
    [
      'frontendWorker',
      ['TASK_MANAGER_ACTIVE'],
      ['task-manager', 'payment-manager'],
    ],
    [
      'frontend',
      ['BUY_CREDITS_ACTIVE'],
      [
        'task-manager',
        'publish-manager',
        'payment-manager',
        'payment watchers',
      ],
    ],
    ['frontend', [], ['task-manager', 'publish-manager', 'payment-manager']],
    [
      'publishWorker',
      ['TASK_MANAGER_ACTIVE', 'BUY_CREDITS_ACTIVE'],
      ['publish-manager'],
    ],
    [
      'downloadWorker',
      ['TASK_MANAGER_ACTIVE', 'BUY_CREDITS_ACTIVE'],
      ['download-manager'],
    ],
  ])('%s with %j starts %j', async (server, flags, expected) => {
    expect(await serve(server, flags)).toEqual(expected)
  })
})
