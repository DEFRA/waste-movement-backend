import { afterEach, beforeEach, describe, expect, it } from '@jest/globals'
import Hapi from '@hapi/hapi'

jest.mock('node-cron', () => ({
  __esModule: true,
  default: { schedule: jest.fn() }
}))

jest.mock('@defra/cdp-metrics', () => ({
  Metrics: jest.fn().mockImplementation(() => ({
    counter: jest.fn(),
    gauge: jest.fn()
  }))
}))

jest.mock('../services/movement-events-relay.js', () => ({
  relayMovementEvents: jest.fn(),
  recordOutboxMetrics: jest.fn()
}))

describe('movementEventsRelay plugin', () => {
  let server
  let cron
  let config
  let relay
  let movementEventsRelay
  let task

  const db = { collection: jest.fn((name) => ({ name })) }
  const locker = { lock: jest.fn() }

  const fakeMongoDb = {
    name: 'mongodb',
    register(hapiServer) {
      hapiServer.decorate('server', 'db', db)
      hapiServer.decorate('server', 'locker', locker)
    }
  }

  const createServer = async () => {
    server = Hapi.server()
    await server.register([fakeMongoDb, movementEventsRelay])
    await server.initialize()
    return server
  }

  const scheduledRun = () => cron.schedule.mock.calls[0][1]

  beforeEach(async () => {
    cron = (await import('node-cron')).default
    ;({ config } = await import('../config.js'))
    relay = await import('../services/movement-events-relay.js')
    ;({ movementEventsRelay } = await import('./movement-events-relay.js'))

    task = { stop: jest.fn() }
    cron.schedule.mockReturnValue(task)
    relay.relayMovementEvents.mockResolvedValue({
      locked: true,
      published: 0,
      failed: 0
    })
    config.set(
      'movementEvents.topicArn',
      'arn:aws:sns:eu-west-2:000000000000:waste_movement_backend_events'
    )
  })

  afterEach(async () => {
    await server?.stop()
    server = undefined
  })

  it('does not run when no topic is configured', async () => {
    config.set('movementEvents.topicArn', null)

    await createServer()

    expect(cron.schedule).not.toHaveBeenCalled()
  })

  it('schedules the relay when the server starts, without overlapping runs', async () => {
    await createServer()
    expect(cron.schedule).not.toHaveBeenCalled()

    await server.start()

    expect(cron.schedule).toHaveBeenCalledWith(
      '*/5 * * * * *',
      expect.any(Function),
      { noOverlap: true, name: 'movement-events-relay' }
    )
  })

  it('relays with the configured topic, batch size and concurrency', async () => {
    await createServer()
    await server.start()

    await scheduledRun()()

    expect(relay.relayMovementEvents).toHaveBeenCalledWith({
      db,
      locker,
      sns: expect.any(Object),
      topicArn:
        'arn:aws:sns:eu-west-2:000000000000:waste_movement_backend_events',
      batchSize: 500,
      concurrency: 10
    })
  })

  it('records the outbox metrics at most once a minute', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000)
    await createServer()
    await server.start()

    await scheduledRun()()
    now.mockReturnValue(1_030_000)
    await scheduledRun()()
    now.mockReturnValue(1_060_000)
    await scheduledRun()()

    expect(relay.recordOutboxMetrics).toHaveBeenCalledTimes(2)
    expect(relay.recordOutboxMetrics).toHaveBeenCalledWith(
      { name: 'movement-events-outbox' },
      expect.any(Object),
      5
    )
    now.mockRestore()
  })

  it('records no metrics when another instance is relaying', async () => {
    relay.relayMovementEvents.mockResolvedValue({
      locked: false,
      published: 0,
      failed: 0
    })
    await createServer()
    await server.start()

    await scheduledRun()()

    expect(relay.recordOutboxMetrics).not.toHaveBeenCalled()
  })

  it('carries on after a run fails, so the next run tries again', async () => {
    relay.relayMovementEvents.mockRejectedValueOnce(new Error('Mongo is down'))
    await createServer()
    await server.start()

    await expect(scheduledRun()()).resolves.toBeUndefined()
    await scheduledRun()()

    expect(relay.relayMovementEvents).toHaveBeenCalledTimes(2)
  })

  it('stops the schedule and waits for a run in progress before the server stops', async () => {
    let finishRun
    relay.relayMovementEvents.mockReturnValueOnce(
      new Promise((resolve) => {
        finishRun = () => resolve({ locked: true, published: 1, failed: 0 })
      })
    )
    await createServer()
    await server.start()

    const run = scheduledRun()()
    let stopped = false
    const stopping = server.stop().then(() => {
      stopped = true
    })
    await new Promise((resolve) => setImmediate(resolve))

    expect(task.stop).toHaveBeenCalled()
    expect(stopped).toBe(false)

    finishRun()
    await Promise.all([run, stopping])
    expect(stopped).toBe(true)
    server = undefined
  })
})
