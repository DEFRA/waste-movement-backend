import { ValidationError } from '../common/helpers/errors/validation-error.js'
import { createLogger } from '../common/helpers/logging/logger.js'
import { getOrgIdForApiCode } from '../common/helpers/validate-api-code.js'
import { config } from '../config.js'
import { AUDIT_LOGGER_TYPE } from '@defra/waste-movement-utils'
import { auditLogger } from '../common/helpers/logging/audit-logger.js'
import { createHistoryEntry } from '../common/helpers/create-history-entry.js'
import { findWasteInputs } from '../common/helpers/find-waste-inputs.js'
import { writeMovementEvents } from './movement-events-outbox.js'
import { MovementEventType } from '../domain/movement-event.js'

const logger = createLogger()

function createOrgMismatchError() {
  return new ValidationError(
    'apiCode',
    'the API Code supplied does not relate to the same Organisation as created the original waste item record',
    'BusinessRuleViolation'
  )
}

function buildUpdateSet(
  updateData,
  fieldToUpdate,
  submittingOrganisation,
  traceId,
  clientId
) {
  const updateSet = {
    ...(fieldToUpdate ? { [fieldToUpdate]: { ...updateData } } : updateData),
    lastUpdatedAt: new Date(),
    traceId,
    clientId
  }

  if (submittingOrganisation?.defraCustomerOrganisationId) {
    updateSet.submittingOrganisation = submittingOrganisation
    const { apiCode, ...dataWithoutApiCode } = updateData
    if (fieldToUpdate) {
      updateSet[fieldToUpdate] = { ...dataWithoutApiCode }
    }
  }

  return updateSet
}

function buildOrFilter(requestOrgId) {
  return [
    { orgId: requestOrgId },
    {
      'submittingOrganisation.defraCustomerOrganisationId': requestOrgId
    }
  ]
}

export async function updateWasteInput(
  db,
  wasteTrackingId,
  updateData,
  mongoClient,
  traceId,
  fieldToUpdate = undefined,
  { submittingOrganisation = null, clientId = null } = {}
) {
  const session = mongoClient.startSession()

  try {
    const wasteInputsCollection = db.collection('waste-inputs')
    const wasteInputsHistoryCollection = db.collection('waste-inputs-history')
    const invalidSubmissionsCollection = db.collection('invalid-submissions')

    const existingWasteInput = await wasteInputsCollection.findOne({
      _id: wasteTrackingId
    })

    if (!existingWasteInput) {
      await invalidSubmissionsCollection.insertOne({
        wasteTrackingId,
        updateData,
        timestamp: new Date(),
        reason: 'Waste input not found'
      })
      return { matchedCount: 0, modifiedCount: 0 }
    }

    const historyEntry = createHistoryEntry(existingWasteInput, wasteTrackingId)

    const requestOrgId = submittingOrganisation?.defraCustomerOrganisationId
      ? submittingOrganisation.defraCustomerOrganisationId
      : getOrgIdForApiCode(updateData.apiCode, config.get('orgApiCodes'))

    const revision = existingWasteInput.revision
    let result

    const updateSet = buildUpdateSet(
      updateData,
      fieldToUpdate,
      submittingOrganisation,
      traceId,
      clientId
    )

    await session.withTransaction(async () => {
      result = await saveUpdate(db, session, {
        historyEntry,
        wasteTrackingId,
        requestOrgId,
        revision,
        updateSet
      })
    })

    if (result.matchedCount === 0) {
      return createOrgMismatchError()
    }

    await createAuditLog(
      [wasteInputsCollection, wasteInputsHistoryCollection],
      wasteTrackingId,
      revision,
      traceId
    )

    return {
      matchedCount: result?.matchedCount,
      modifiedCount: result?.modifiedCount
    }
  } catch (error) {
    logger.error({ error }, 'Failed to update waste input')
    throw error
  } finally {
    await session.endSession()
  }
}

/**
 * Saves an update to a movement, with its history entry and its event, in the
 * session's transaction
 * @returns {Promise<import('mongodb').UpdateResult>} The movement's update
 */
async function saveUpdate(
  db,
  session,
  { historyEntry, wasteTrackingId, requestOrgId, revision, updateSet }
) {
  await db
    .collection('waste-inputs-history')
    .insertOne(historyEntry, { session })

  const result = await db.collection('waste-inputs').updateOne(
    {
      _id: wasteTrackingId,
      $or: buildOrFilter(requestOrgId),
      revision
    },
    {
      $set: updateSet,
      $inc: { revision: 1 }
    },
    { session }
  )

  // No event when the update didn't happen, as there's no new revision
  if (result.matchedCount === 1) {
    await writeMovementEvents(
      db,
      session,
      [wasteTrackingId],
      MovementEventType.RECEIPT_CORRECTED
    )
  }

  return result
}

/**
 * Fetches the updated record from either of the provided collections and sends to the CDP audit endpoint
 * @param {Array} collections - The MongoDB collections from which the audit data is fetched
 * @param {Number} wasteTrackingId - The request waste tracking id
 * @param {Number} existingRevision - The revision of the updated record
 * @param {String} traceId - The unique id of the request
 */
async function createAuditLog(
  collections,
  wasteTrackingId,
  existingRevision,
  traceId
) {
  const [updatedWasteInput] = await findWasteInputs(1, collections, [
    { wasteTrackingId, revision: existingRevision + 1 }
  ])

  auditLogger({
    type: AUDIT_LOGGER_TYPE.MOVEMENT_UPDATED,
    traceId,
    data: updatedWasteInput,
    wasteTrackingId,
    revision: existingRevision + 1
  })
}
