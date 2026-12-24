import {
  assertPublishable,
  buildMovementEvent
} from '../domain/movement-event.js'

// The transactional outbox (DWT ADR 7): each change to a movement writes its
// event here in the same transaction, and the relay publishes it to the topic
// https://eaflood.atlassian.net/wiki/spaces/DWTH/pages/6607765531
export const OUTBOX_COLLECTION = 'movement-events-outbox'

// Published events are kept as long as SQS keeps a message, then expire.
// Unpublished ones never do
const PUBLISHED_EVENT_RETENTION_DAYS = 14
const SECONDS_IN_A_DAY = 24 * 60 * 60
export const PUBLISHED_EVENT_TTL_SECONDS =
  PUBLISHED_EVENT_RETENTION_DAYS * SECONDS_IN_A_DAY

/**
 * Writes the events for changes to movements to the outbox, reading each
 * movement as the transaction has just left it.
 * @param {import('mongodb').Db} db - The database
 * @param {import('mongodb').ClientSession} session - The transaction's session
 * @param {string[]} wasteTrackingIds - The movements that changed
 * @param {string} type - What happened, a MovementEventType
 * @throws {import('../domain/movement-event.js').MovementEventTooLargeError}
 * When an event is too large to publish, which aborts the transaction
 */
export async function writeMovementEvents(db, session, wasteTrackingIds, type) {
  const wasteInputs = await db
    .collection('waste-inputs')
    // A transaction reads from the primary, but the client's default is to
    // read from a secondary, so that has to be overridden
    .find(
      { _id: { $in: wasteTrackingIds } },
      { session, readPreference: 'primary' }
    )
    .toArray()

  if (wasteInputs.length !== wasteTrackingIds.length) {
    throw new Error(
      `Failed to write movement events: found ${wasteInputs.length} of ${wasteTrackingIds.length} movements`
    )
  }

  const recordedAt = new Date()
  const rows = wasteInputs.map((wasteInput) => {
    const event = buildMovementEvent(wasteInput, type, recordedAt)
    assertPublishable(event)

    return {
      _id: event.id,
      subject: event.subject,
      revision: event.revision,
      type: event.type,
      event,
      createdAt: recordedAt,
      publishedAt: null,
      attempts: 0
    }
  })

  await db.collection(OUTBOX_COLLECTION).insertMany(rows, { session })
}

/**
 * Creates the outbox's indexes
 * @param {import('mongodb').Db} db - The database
 */
export async function createOutboxIndexes(db) {
  await db.collection(OUTBOX_COLLECTION).createIndexes([
    // One event per revision of a movement, and the relay's order within one
    { key: { subject: 1, revision: 1 }, unique: true },
    // The relay's oldest unpublished events first
    { key: { publishedAt: 1, createdAt: 1 } },
    {
      key: { publishedAt: 1 },
      expireAfterSeconds: PUBLISHED_EVENT_TTL_SECONDS
    }
  ])
}
