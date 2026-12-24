import { createLogger } from '../common/helpers/logging/logger.js'
import { AUDIT_LOGGER_TYPE } from '@defra/waste-movement-utils'
import { auditLogger } from '../common/helpers/logging/audit-logger.js'
import { findWasteInputs } from '../common/helpers/find-waste-inputs.js'
import { writeMovementEvents } from './movement-events-outbox.js'
import { MovementEventType } from '../domain/movement-event.js'

const logger = createLogger()

export async function createWasteInput(db, wasteInput, traceId, mongoClient) {
  const session = mongoClient.startSession()

  try {
    wasteInput._id = wasteInput.wasteTrackingId
    wasteInput.revision = 1
    const now = new Date()
    wasteInput.createdAt = now
    wasteInput.lastUpdatedAt = now
    const wasteInputsCollection = db.collection('waste-inputs')
    let wasteTrackingId

    // The movement and its event are saved together or not at all
    await session.withTransaction(async () => {
      const result = await wasteInputsCollection.insertOne(wasteInput, {
        session
      })
      wasteTrackingId = result?.insertedId

      await writeMovementEvents(
        db,
        session,
        [wasteTrackingId],
        MovementEventType.RECEIVED
      )
    })

    const [createdWasteInput] = await findWasteInputs(
      1,
      [wasteInputsCollection],
      [{ wasteTrackingId, revision: 1 }]
    )

    auditLogger({
      type: AUDIT_LOGGER_TYPE.MOVEMENT_CREATED,
      traceId,
      data: createdWasteInput,
      wasteTrackingId: createdWasteInput.wasteTrackingId,
      revision: createdWasteInput.revision
    })

    return { _id: wasteTrackingId }
  } catch (error) {
    logger.error({ error }, 'Failed to create waste input')
    throw error
  } finally {
    await session.endSession()
  }
}
