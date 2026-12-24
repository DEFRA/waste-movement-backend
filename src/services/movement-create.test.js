import { createWasteInput } from './movement-create.js'
import * as cdpAuditing from '@defra/cdp-auditing'
import { AUDIT_LOGGER_TYPE } from '@defra/waste-movement-utils'
import * as logger from '../common/helpers/logging/logger.js'
import { createTestMongoDb } from '../test/create-test-mongo-db.js'

jest.mock('@defra/cdp-auditing', () => ({
  audit: jest
    .fn()
    .mockImplementationOnce(() => true)
    .mockImplementationOnce(() => {
      throw new Error('Internal Server Error')
    })
}))

describe('createWasteInput', () => {
  let client
  let db
  let replicaSet
  let wasteInputsCollection

  const traceId = 'abc-def-123'

  beforeAll(async () => {
    // Creating a movement is a transaction, which needs a replica set
    const testMongo = await createTestMongoDb(true)
    client = testMongo.client
    db = testMongo.db
    replicaSet = testMongo.replicaSet
  })

  afterAll(async () => {
    await client.close()
    await replicaSet?.stop()
  })

  beforeEach(async () => {
    wasteInputsCollection = db.collection('waste-inputs')

    await wasteInputsCollection.deleteMany({})
    await db.collection('movement-events-outbox').deleteMany({})
  })

  it('should create a movement, call the audit endpoint and return the inserted id', async () => {
    const wasteTrackingId = '123456789'
    const mockMovement = {
      wasteTrackingId,
      traceId,
      receipt: { movement: {} }
    }
    const auditSpy = jest.spyOn(cdpAuditing, 'audit')

    const result = await createWasteInput(db, mockMovement, undefined, client)

    expect(result).toEqual({ _id: wasteTrackingId })

    const createdWasteInput = await wasteInputsCollection.findOne({
      _id: wasteTrackingId
    })

    expect(createdWasteInput).toMatchObject({
      ...mockMovement,
      revision: 1,
      traceId
    })

    expect(auditSpy).toHaveBeenCalledTimes(1)
    expect(auditSpy).toHaveBeenCalledWith({
      metadata: {
        type: AUDIT_LOGGER_TYPE.MOVEMENT_CREATED,
        traceId: undefined,
        version: 1
      },
      data: mockMovement
    })
  })

  it('should create a movement and return the inserted id when calling the audit endpoint fails', async () => {
    const wasteTrackingId = '123456789'
    const mockMovement = {
      wasteTrackingId,
      traceId,
      receipt: { movement: {} }
    }
    const errorLoggerSpy = jest.spyOn(logger.createLogger(), 'error')

    const result = await createWasteInput(db, mockMovement, undefined, client)

    expect(result).toEqual({ _id: wasteTrackingId })

    const createdWasteInput = await wasteInputsCollection.findOne({
      _id: wasteTrackingId
    })

    expect(createdWasteInput).toMatchObject({
      ...mockMovement,
      revision: 1,
      traceId
    })

    expect(errorLoggerSpy).toHaveBeenCalledTimes(1)
  })

  it('should handle database errors and not call the audit endpoint', async () => {
    const mockMovement = {
      wasteTrackingId: '124453465'
    }
    const mockError = new Error('Database error')
    const auditSpy = jest.spyOn(cdpAuditing, 'audit')

    await expect(
      createWasteInput(
        {
          collection: jest.fn().mockImplementation(() => {
            throw mockError
          })
        },
        mockMovement,
        undefined,
        client
      )
    ).rejects.toThrow(mockError.message)

    expect(auditSpy).not.toHaveBeenCalled()
  })
})
