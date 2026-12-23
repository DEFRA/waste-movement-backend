import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it
} from '@jest/globals'
import { LockManager } from 'mongo-locks'
import { Collection } from 'mongodb'
import { PublishCommand } from '@aws-sdk/client-sns'
import { createTestMongoDb } from '../test/create-test-mongo-db.js'
import {
  MovementEventType,
  buildMovementEvent
} from '../domain/movement-event.js'
import {
  OUTBOX_COLLECTION,
  createOutboxIndexes
} from './movement-events-outbox.js'
import {
  RELAY_LOCK,
  recordOutboxMetrics,
  relayMovementEvents
} from './movement-events-relay.js'

describe('relayMovementEvents', () => {
  let client
  let db
  let replicaSet
  let outbox
  let locker
  let sns

  const topicArn =
    'arn:aws:sns:eu-west-2:000000000000:waste_movement_backend_events'

  const outboxRow = (subject, revision, createdAt, overrides = {}) => {
    const event = buildMovementEvent(
      {
        wasteTrackingId: subject,
        revision,
        traceId: `trace-${subject}-${revision}`,
        lastUpdatedAt: createdAt,
        receipt: { movement: { yourUniqueReference: `${subject}-${revision}` } }
      },
      revision === 1
        ? MovementEventType.RECEIVED
        : MovementEventType.RECEIPT_CORRECTED,
      createdAt
    )

    return {
      _id: event.id,
      subject,
      revision,
      type: event.type,
      event,
      createdAt,
      publishedAt: null,
      attempts: 0,
      ...overrides
    }
  }

  const at = (seconds) => new Date(Date.UTC(2026, 11, 1, 9, 0, seconds))

  const relay = (overrides = {}) =>
    relayMovementEvents({
      db,
      locker,
      sns,
      topicArn,
      batchSize: 100,
      concurrency: 5,
      ...overrides
    })

  const published = () =>
    sns.send.mock.calls.map(([command]) => {
      const event = JSON.parse(command.input.Message)
      return `${event.subject}@${event.revision}`
    })

  beforeAll(async () => {
    const testMongo = await createTestMongoDb(true)
    client = testMongo.client
    db = testMongo.db
    replicaSet = testMongo.replicaSet

    await createOutboxIndexes(db)
    locker = new LockManager(db.collection('mongo-locks'))
  })

  afterAll(async () => {
    await client.close()
    await replicaSet?.stop()
  })

  beforeEach(async () => {
    outbox = db.collection(OUTBOX_COLLECTION)
    await outbox.deleteMany({})
    await db.collection('mongo-locks').deleteMany({})
    sns = { send: jest.fn().mockResolvedValue({ MessageId: 'message-1' }) }
  })

  it('publishes each unpublished event to the topic, with its attributes, and marks it published', async () => {
    const row = outboxRow('26AAAAAA', 1, at(0))
    await outbox.insertOne(row)

    const result = await relay()

    expect(result).toEqual({ locked: true, published: 1, failed: 0 })
    expect(sns.send).toHaveBeenCalledTimes(1)

    const [command] = sns.send.mock.calls[0]
    expect(command).toBeInstanceOf(PublishCommand)
    expect(command.input).toEqual({
      TopicArn: topicArn,
      Message: JSON.stringify(row.event),
      MessageAttributes: {
        type: { DataType: 'String', StringValue: MovementEventType.RECEIVED },
        source: { DataType: 'String', StringValue: 'waste-movement-backend' },
        subject: { DataType: 'String', StringValue: '26AAAAAA' },
        'x-cdp-request-id': {
          DataType: 'String',
          StringValue: 'trace-26AAAAAA-1'
        }
      }
    })

    expect(await outbox.findOne({ _id: row._id })).toMatchObject({
      publishedAt: expect.any(Date),
      lastAttemptedAt: expect.any(Date),
      attempts: 1
    })
  })

  it('publishes nothing when there is nothing to publish', async () => {
    await outbox.insertOne(
      outboxRow('26AAAAAA', 1, at(0), { publishedAt: at(1), attempts: 1 })
    )

    expect(await relay()).toEqual({ locked: true, published: 0, failed: 0 })
    expect(sns.send).not.toHaveBeenCalled()
  })

  it("publishes a movement's events in revision order", async () => {
    await outbox.insertMany([
      outboxRow('26AAAAAA', 3, at(2)),
      outboxRow('26AAAAAA', 1, at(0)),
      outboxRow('26AAAAAA', 2, at(1))
    ])

    await relay()

    expect(published()).toEqual(['26AAAAAA@1', '26AAAAAA@2', '26AAAAAA@3'])
  })

  it("publishes a movement's earlier revision first even when it was recorded later, such as when clocks differ", async () => {
    await outbox.insertMany([
      outboxRow('26AAAAAA', 2, at(0)),
      outboxRow('26BBBBBB', 1, at(1)),
      outboxRow('26AAAAAA', 1, at(5))
    ])

    await relay({ batchSize: 1, concurrency: 1 })

    expect(published()).toEqual(['26AAAAAA@1', '26AAAAAA@2'])
  })

  it("stops publishing a movement's events at the first that fails, but carries on with other movements", async () => {
    await outbox.insertMany([
      outboxRow('26AAAAAA', 1, at(0)),
      outboxRow('26AAAAAA', 2, at(1)),
      outboxRow('26BBBBBB', 1, at(2))
    ])
    sns.send.mockImplementation(async (command) => {
      if (JSON.parse(command.input.Message).subject === '26AAAAAA') {
        throw new Error('SNS is unavailable')
      }
      return { MessageId: 'message-1' }
    })

    const result = await relay()

    expect(result).toEqual({ locked: true, published: 1, failed: 1 })
    expect(published()).toEqual(['26AAAAAA@1', '26BBBBBB@1'])
    expect(
      await outbox.findOne({ subject: '26AAAAAA', revision: 1 })
    ).toMatchObject({
      publishedAt: null,
      attempts: 1,
      lastError: 'SNS is unavailable'
    })
    expect(
      await outbox.findOne({ subject: '26AAAAAA', revision: 2 })
    ).toMatchObject({ publishedAt: null, attempts: 0 })
  })

  it('records the code of an error that has no message, such as a refused connection', async () => {
    await outbox.insertOne(outboxRow('26AAAAAA', 1, at(0)))
    sns.send.mockRejectedValueOnce(
      Object.assign(new AggregateError([]), { code: 'ECONNREFUSED' })
    )

    await relay()

    expect(await outbox.findOne({ subject: '26AAAAAA' })).toMatchObject({
      lastError: 'ECONNREFUSED'
    })
  })

  it('tries a failed event again on the next run, before the later revisions', async () => {
    await outbox.insertMany([
      outboxRow('26AAAAAA', 1, at(0)),
      outboxRow('26AAAAAA', 2, at(1))
    ])
    sns.send.mockRejectedValueOnce(new Error('SNS is unavailable'))

    await relay()
    await relay()

    expect(published()).toEqual(['26AAAAAA@1', '26AAAAAA@1', '26AAAAAA@2'])
    const rows = await outbox.find({}, { sort: { revision: 1 } }).toArray()
    expect(rows).toEqual([
      expect.objectContaining({ publishedAt: expect.any(Date), attempts: 2 }),
      expect.objectContaining({ publishedAt: expect.any(Date), attempts: 1 })
    ])
    expect(rows[0]).not.toHaveProperty('lastError')
  })

  it('publishes for the movements with the oldest events first, up to the batch size', async () => {
    await outbox.insertMany([
      outboxRow('26CCCCCC', 1, at(2)),
      outboxRow('26AAAAAA', 1, at(0)),
      outboxRow('26BBBBBB', 1, at(1))
    ])

    await relay({ batchSize: 2, concurrency: 1 })

    expect(published()).toEqual(['26AAAAAA@1', '26BBBBBB@1'])
  })

  it('publishes nothing when another instance is relaying', async () => {
    await outbox.insertOne(outboxRow('26AAAAAA', 1, at(0)))
    const otherInstancesLock = await locker.lock(RELAY_LOCK)

    try {
      expect(await relay()).toEqual({ locked: false, published: 0, failed: 0 })
      expect(sns.send).not.toHaveBeenCalled()
    } finally {
      await otherInstancesLock.free()
    }
  })

  it('frees the lock when it finishes, even when it fails', async () => {
    await outbox.insertOne(outboxRow('26AAAAAA', 1, at(0)))
    const failingDb = {
      collection: () => ({
        find: () => ({
          toArray: () => Promise.reject(new Error('Mongo is unavailable'))
        })
      })
    }

    await expect(relay({ db: failingDb })).rejects.toThrow(
      'Mongo is unavailable'
    )

    expect(await relay()).toMatchObject({ locked: true, published: 1 })
  })

  it("keeps the lock until every movement's publishing has finished, even when one fails", async () => {
    const failing = outboxRow('26AAAAAA', 1, at(0))
    await outbox.insertMany([failing, outboxRow('26BBBBBB', 1, at(1))])
    const updateOne = Collection.prototype.updateOne
    const updateSpy = jest
      .spyOn(Collection.prototype, 'updateOne')
      .mockImplementation(function (filter, ...args) {
        if (filter._id === failing._id) {
          return Promise.reject(new Error('Mongo is unavailable'))
        }
        return updateOne.call(this, filter, ...args)
      })
    let lockFreeWhilePublishing
    sns.send.mockImplementation(async (command) => {
      if (JSON.parse(command.input.Message).subject === '26BBBBBB') {
        // After the other movement has failed
        await new Promise((resolve) => setTimeout(resolve, 50))
        const otherInstancesLock = await locker.lock(RELAY_LOCK)
        lockFreeWhilePublishing = otherInstancesLock !== null
        await otherInstancesLock?.free()
      }
      return { MessageId: 'message-1' }
    })

    try {
      await expect(relay()).rejects.toThrow('Mongo is unavailable')
    } finally {
      updateSpy.mockRestore()
    }

    expect(lockFreeWhilePublishing).toBe(false)
    expect(await outbox.findOne({ subject: '26BBBBBB' })).toMatchObject({
      publishedAt: expect.any(Date)
    })
    const nextLock = await locker.lock(RELAY_LOCK)
    expect(nextLock).not.toBeNull()
    await nextLock.free()
  })

  it('stops publishing when it loses the lock, as another instance may then have it', async () => {
    await outbox.insertMany([
      outboxRow('26AAAAAA', 1, at(0)),
      outboxRow('26AAAAAA', 2, at(1))
    ])
    const takeLock = locker.lock.bind(locker)
    jest.spyOn(locker, 'lock').mockImplementationOnce(async (key) => {
      const lock = await takeLock(key)
      sns.send.mockImplementationOnce(async () => {
        // As when refreshing the lock fails
        lock.locked = false
        return { MessageId: 'message-1' }
      })
      return lock
    })

    const result = await relay()

    expect(result).toEqual({ locked: true, published: 1, failed: 0 })
    expect(published()).toEqual(['26AAAAAA@1'])
  })
})

describe('recordOutboxMetrics', () => {
  let client
  let db
  let replicaSet
  let outbox

  beforeAll(async () => {
    const testMongo = await createTestMongoDb(true)
    client = testMongo.client
    db = testMongo.db
    replicaSet = testMongo.replicaSet
    outbox = db.collection(OUTBOX_COLLECTION)
  })

  afterAll(async () => {
    await client.close()
    await replicaSet?.stop()
  })

  beforeEach(async () => {
    await outbox.deleteMany({})
  })

  it('records how many events are unpublished, how old the oldest is, and how many are over the attempt limit', async () => {
    const now = Date.now()
    await outbox.insertMany([
      {
        subject: 'A',
        revision: 1,
        createdAt: new Date(now - 90_000),
        publishedAt: null,
        attempts: 5
      },
      {
        subject: 'A',
        revision: 2,
        createdAt: new Date(now - 30_000),
        publishedAt: null,
        attempts: 0
      },
      {
        subject: 'B',
        revision: 1,
        createdAt: new Date(now - 600_000),
        publishedAt: new Date(),
        attempts: 1
      }
    ])
    const metrics = { gauge: jest.fn() }

    await recordOutboxMetrics(outbox, metrics, 5)

    expect(metrics.gauge).toHaveBeenCalledWith('movementEventsUnpublished', 2)
    const [, oldestAgeSeconds] = metrics.gauge.mock.calls.find(
      ([name]) => name === 'movementEventsOldestUnpublishedAgeSeconds'
    )
    expect(oldestAgeSeconds).toBeGreaterThanOrEqual(90)
    expect(oldestAgeSeconds).toBeLessThan(95)
    expect(metrics.gauge).toHaveBeenCalledWith(
      'movementEventsOverAttemptLimit',
      1
    )
  })

  it('records zeros when everything is published', async () => {
    const metrics = { gauge: jest.fn() }

    await recordOutboxMetrics(outbox, metrics, 5)

    expect(metrics.gauge.mock.calls).toEqual([
      ['movementEventsUnpublished', 0],
      ['movementEventsOldestUnpublishedAgeSeconds', 0],
      ['movementEventsOverAttemptLimit', 0]
    ])
  })
})
