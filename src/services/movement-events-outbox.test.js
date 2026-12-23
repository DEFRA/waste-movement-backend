import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it
} from '@jest/globals'
import { Collection, MongoServerError } from 'mongodb'
import { createTestMongoDb } from '../test/create-test-mongo-db.js'
import {
  apiCode1,
  apiCode2,
  base64EncodedOrgApiCodes,
  orgId1
} from '../test/data/apiCodes.js'
import { config } from '../config.js'
import {
  MAX_MESSAGE_BYTES,
  MovementEventTooLargeError,
  MovementEventType
} from '../domain/movement-event.js'
import {
  OUTBOX_COLLECTION,
  PUBLISHED_EVENT_TTL_SECONDS,
  createOutboxIndexes,
  writeMovementEvents
} from './movement-events-outbox.js'
import { createWasteInput } from './movement-create.js'
import { updateWasteInput } from './movement-update.js'
import { createBulkWasteInput } from './movement-create-bulk.js'
import { updateBulkWasteInput } from './movement-update-bulk.js'

jest.mock('@defra/cdp-auditing', () => ({
  audit: jest.fn().mockReturnValue(true)
}))

describe('Movement events outbox', () => {
  let client
  let db
  let replicaSet
  let wasteInputs
  let outbox

  const traceId = 'trace-123'
  const bulkId = 'b5a0c3e2-1d4f-4b6a-9c8e-7f6a5b4c3d2e'

  const receivedMovement = (overrides = {}) => ({
    dateTimeReceived: '2026-12-01T08:00:00.000Z',
    carrier: {
      organisationName: 'Carrier Ltd',
      emailAddress: 'carrier@example.com'
    },
    receiver: { siteName: 'Receiving site', phoneNumber: '01234 567890' },
    ...overrides
  })

  const storedMovement = (wasteTrackingId, overrides = {}) => ({
    _id: wasteTrackingId,
    wasteTrackingId,
    orgId: orgId1,
    traceId,
    revision: 1,
    createdAt: new Date(),
    lastUpdatedAt: new Date(),
    receipt: { movement: receivedMovement({ apiCode: apiCode1 }) },
    ...overrides
  })

  const eventsFor = (subject) =>
    outbox.find({ subject }, { sort: { revision: 1 } }).toArray()

  beforeAll(async () => {
    const testMongo = await createTestMongoDb(true)
    client = testMongo.client
    db = testMongo.db
    replicaSet = testMongo.replicaSet
    config.set('orgApiCodes', base64EncodedOrgApiCodes)

    await createOutboxIndexes(db)
  })

  afterAll(async () => {
    await client.close()
    await replicaSet?.stop()
  })

  beforeEach(async () => {
    wasteInputs = db.collection('waste-inputs')
    outbox = db.collection(OUTBOX_COLLECTION)

    await wasteInputs.deleteMany({})
    await db.collection('waste-inputs-history').deleteMany({})
    await outbox.deleteMany({})
  })

  describe('creating a movement', () => {
    it('saves a received event with it', async () => {
      await createWasteInput(
        db,
        {
          wasteTrackingId: '26AAAAAA',
          traceId,
          clientId: 'client-1',
          orgId: orgId1,
          receipt: { movement: receivedMovement({ apiCode: apiCode1 }) }
        },
        traceId,
        client
      )

      const [row] = await eventsFor('26AAAAAA')

      expect(row).toEqual({
        _id: row.event.id,
        subject: '26AAAAAA',
        revision: 1,
        type: MovementEventType.RECEIVED,
        createdAt: expect.any(Date),
        publishedAt: null,
        attempts: 0,
        event: expect.objectContaining({
          type: MovementEventType.RECEIVED,
          subject: '26AAAAAA',
          revision: 1,
          correlationid: traceId,
          authid: 'client-1',
          data: {
            movement: {
              wasteTrackingId: '26AAAAAA',
              submittingOrganisation: { defraCustomerOrganisationId: orgId1 },
              dateTimeReceived: '2026-12-01T08:00:00.000Z',
              carrier: { organisationName: 'Carrier Ltd' },
              receiver: { siteName: 'Receiving site' }
            }
          }
        })
      })
    })

    it('saves neither the movement nor its event when the event is too large to publish', async () => {
      await expect(
        createWasteInput(
          db,
          {
            wasteTrackingId: '26BBBBBB',
            receipt: {
              movement: receivedMovement({
                specialHandlingRequirements: 'x'.repeat(MAX_MESSAGE_BYTES)
              })
            }
          },
          traceId,
          client
        )
      ).rejects.toThrow(MovementEventTooLargeError)

      expect(await wasteInputs.findOne({ _id: '26BBBBBB' })).toBeNull()
      expect(await eventsFor('26BBBBBB')).toEqual([])
    })
  })

  describe('correcting a receipt', () => {
    it('saves a receipt corrected event for the new revision', async () => {
      await wasteInputs.insertOne(storedMovement('26CCCCCC'))

      await updateWasteInput(
        db,
        '26CCCCCC',
        receivedMovement({ apiCode: apiCode1, yourUniqueReference: 'ref-2' }),
        client,
        traceId,
        'receipt.movement'
      )

      const [row] = await eventsFor('26CCCCCC')

      expect(row).toMatchObject({
        revision: 2,
        type: MovementEventType.RECEIPT_CORRECTED,
        event: {
          revision: 2,
          data: { movement: { yourUniqueReference: 'ref-2' } }
        }
      })
    })

    it('saves no event when the correction is from another organisation', async () => {
      await wasteInputs.insertOne(storedMovement('26DDDDDD'))

      await updateWasteInput(
        db,
        '26DDDDDD',
        receivedMovement({ apiCode: apiCode2 }),
        client,
        traceId,
        'receipt.movement'
      )

      expect(await eventsFor('26DDDDDD')).toEqual([])
    })

    it('saves neither the correction nor its event when the event is too large to publish', async () => {
      await wasteInputs.insertOne(storedMovement('26EEEEEE'))

      await expect(
        updateWasteInput(
          db,
          '26EEEEEE',
          receivedMovement({
            apiCode: apiCode1,
            specialHandlingRequirements: 'x'.repeat(MAX_MESSAGE_BYTES)
          }),
          client,
          traceId,
          'receipt.movement'
        )
      ).rejects.toThrow(MovementEventTooLargeError)

      expect(await wasteInputs.findOne({ _id: '26EEEEEE' })).toMatchObject({
        revision: 1
      })
      expect(await eventsFor('26EEEEEE')).toEqual([])
    })
  })

  describe('creating movements in bulk', () => {
    const bulkMovements = () =>
      ['26FFFFF1', '26FFFFF2'].map((wasteTrackingId) => ({
        wasteTrackingId,
        bulkId,
        traceId,
        revision: 1,
        createdAt: new Date(),
        lastUpdatedAt: new Date(),
        receipt: { movement: receivedMovement() }
      }))

    it('saves a received event for each movement', async () => {
      await createBulkWasteInput(db, client, bulkMovements())

      const rows = await outbox.find({}, { sort: { subject: 1 } }).toArray()

      expect(rows).toEqual([
        expect.objectContaining({
          subject: '26FFFFF1',
          revision: 1,
          type: MovementEventType.RECEIVED
        }),
        expect.objectContaining({
          subject: '26FFFFF2',
          revision: 1,
          type: MovementEventType.RECEIVED
        })
      ])
    })

    it('saves an event for each movement when the transaction is retried after a transient error', async () => {
      const insertMany = Collection.prototype.insertMany
      let failedOnce = false
      const spy = jest
        .spyOn(Collection.prototype, 'insertMany')
        .mockImplementation(function (...args) {
          if (this.collectionName === OUTBOX_COLLECTION && !failedOnce) {
            failedOnce = true
            throw new MongoServerError({
              message: 'Write conflict',
              errorLabels: ['TransientTransactionError']
            })
          }
          return insertMany.apply(this, args)
        })

      try {
        await createBulkWasteInput(db, client, bulkMovements())
      } finally {
        spy.mockRestore()
      }

      expect(failedOnce).toBe(true)
      expect(await outbox.countDocuments()).toBe(2)
    })

    it('saves no events when the bulk upload was already created', async () => {
      await createBulkWasteInput(db, client, bulkMovements())
      await outbox.deleteMany({})

      await createBulkWasteInput(db, client, bulkMovements())

      expect(await outbox.countDocuments()).toBe(0)
    })
  })

  describe('correcting receipts in bulk', () => {
    it('saves a receipt corrected event for each movement', async () => {
      const existing = ['26GGGGG1', '26GGGGG2'].map((wasteTrackingId) =>
        storedMovement(wasteTrackingId, { bulkId, clientId: 'creating-client' })
      )
      await wasteInputs.insertMany(existing)

      await updateBulkWasteInput(
        db,
        client,
        existing.map(({ wasteTrackingId }) => ({
          ...receivedMovement({ yourUniqueReference: 'corrected' }),
          wasteTrackingId
        })),
        'a9e8d7c6-b5a4-4392-8170-6f5e4d3c2b1a',
        traceId,
        existing
      )

      const rows = await outbox.find({}, { sort: { subject: 1 } }).toArray()

      expect(rows).toEqual([
        expect.objectContaining({
          subject: '26GGGGG1',
          revision: 2,
          type: MovementEventType.RECEIPT_CORRECTED
        }),
        expect.objectContaining({
          subject: '26GGGGG2',
          revision: 2,
          type: MovementEventType.RECEIPT_CORRECTED
        })
      ])
      expect(rows[0].event.data.movement.yourUniqueReference).toBe('corrected')
      // Spreadsheet uploads have no client, so they aren't credited to the
      // one that created the movement
      expect(rows[0].event).not.toHaveProperty('authid')
    })
  })

  describe('writeMovementEvents', () => {
    it('fails when a movement is missing, so the transaction is aborted', async () => {
      await wasteInputs.insertOne(storedMovement('26HHHHHH'))
      const session = client.startSession()

      try {
        await expect(
          session.withTransaction(() =>
            writeMovementEvents(
              db,
              session,
              ['26HHHHHH', '26MISSING'],
              MovementEventType.RECEIVED
            )
          )
        ).rejects.toThrow('found 1 of 2 movements')
      } finally {
        await session.endSession()
      }

      expect(await outbox.countDocuments()).toBe(0)
    })
  })

  describe('createOutboxIndexes', () => {
    it('allows one event for each revision of a movement', async () => {
      const row = { subject: '26IIIIII', revision: 1, publishedAt: null }
      await outbox.insertOne({ ...row, _id: 'event-1' })

      await expect(
        outbox.insertOne({ ...row, _id: 'event-2' })
      ).rejects.toThrow('duplicate key')
    })

    it('expires events 14 days after they were published', async () => {
      const indexes = await outbox.indexes()

      expect(PUBLISHED_EVENT_TTL_SECONDS).toBe(1209600)
      expect(indexes).toContainEqual(
        expect.objectContaining({
          key: { publishedAt: 1 },
          expireAfterSeconds: PUBLISHED_EVENT_TTL_SECONDS
        })
      )
    })
  })
})
