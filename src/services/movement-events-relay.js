import { PublishCommand } from '@aws-sdk/client-sns'
import { messageAttributesFor } from '../domain/movement-event.js'
import { createLogger } from '../common/helpers/logging/logger.js'
import { OUTBOX_COLLECTION } from './movement-events-outbox.js'

const logger = createLogger()

// One instance relays at a time. The lock is held for as long as a run
// lasts, and frees itself a minute after an instance stops refreshing it
export const RELAY_LOCK = 'movement-events-relay'

// Secondaries can lag behind, so the relay would miss new events and could
// read events it had just published as unpublished
const PRIMARY = Object.freeze({ readPreference: 'primary' })

/**
 * The unpublished events of the movements with the oldest unpublished
 * events, each movement's in revision order
 * @param {import('mongodb').Collection} outbox - The outbox
 * @param {number} batchSize - How many of the oldest events to find the
 * movements of
 * @returns {Promise<object[][]>} Each movement's events
 */
async function unpublishedEventsByMovement(outbox, batchSize) {
  const oldest = await outbox
    .find(
      { publishedAt: null },
      {
        ...PRIMARY,
        sort: { createdAt: 1 },
        limit: batchSize,
        projection: { subject: 1 }
      }
    )
    .toArray()
  const subjects = [...new Set(oldest.map(({ subject }) => subject))]

  if (subjects.length === 0) {
    return []
  }

  // All of a movement's unpublished events, so none is published before an
  // earlier revision that wasn't among the oldest
  const events = await outbox
    .find(
      { publishedAt: null, subject: { $in: subjects } },
      { ...PRIMARY, sort: { subject: 1, revision: 1 } }
    )
    .toArray()
  const eventsBySubject = Map.groupBy(events, ({ subject }) => subject)

  return subjects.map((subject) => eventsBySubject.get(subject))
}

/**
 * Publishes a movement's events in revision order, stopping at the first that
 * fails, so a later revision is never published before an earlier one
 * @returns {Promise<{ published: number, failed: number }>}
 */
async function publishInOrder({ sns, outbox, topicArn, lock }, events) {
  let published = 0

  // One at a time, as the order matters
  for (const row of events) {
    // Another instance may have the lock if this one lost it
    if (!lock.locked) {
      return { published, failed: 0 }
    }

    const attemptedAt = new Date()

    try {
      await sns.send(
        new PublishCommand({
          TopicArn: topicArn,
          Message: JSON.stringify(row.event),
          MessageAttributes: messageAttributesFor(row.event)
        })
      )
    } catch (error) {
      logger.error(
        { err: error },
        `Failed to publish movement event ${row._id} for ${row.subject} revision ${row.revision}, attempt ${row.attempts + 1}`
      )
      await outbox.updateOne(
        { _id: row._id },
        {
          $set: {
            lastAttemptedAt: attemptedAt,
            // A refused connection has only a code
            lastError: error.message || error.code || error.name
          },
          $inc: { attempts: 1 }
        }
      )
      return { published, failed: 1 }
    }

    // If this fails the event is published again on a later run, which
    // consumers allow for (DWT ADR 6, "Delivery semantics")
    await outbox.updateOne(
      { _id: row._id },
      {
        $set: { publishedAt: new Date(), lastAttemptedAt: attemptedAt },
        $unset: { lastError: '' },
        $inc: { attempts: 1 }
      }
    )
    published++
  }

  return { published, failed: 0 }
}

/**
 * Records how the outbox is doing, for alerts
 * @param {import('mongodb').Collection} outbox - The outbox
 * @param {import('@defra/cdp-metrics').Metrics} metrics - Records metrics
 * @param {number} maxAttempts - Attempts after which an event needs looking at
 */
export async function recordOutboxMetrics(outbox, metrics, maxAttempts) {
  const [unpublished, oldest, overAttemptLimit] = await Promise.all([
    outbox.countDocuments({ publishedAt: null }, PRIMARY),
    outbox.findOne(
      { publishedAt: null },
      { ...PRIMARY, sort: { createdAt: 1 }, projection: { createdAt: 1 } }
    ),
    outbox.countDocuments(
      { publishedAt: null, attempts: { $gte: maxAttempts } },
      PRIMARY
    )
  ])
  const oldestAgeSeconds = oldest
    ? Math.round((Date.now() - oldest.createdAt.getTime()) / 1000)
    : 0

  await Promise.all([
    metrics.gauge('movementEventsUnpublished', unpublished),
    metrics.gauge(
      'movementEventsOldestUnpublishedAgeSeconds',
      oldestAgeSeconds
    ),
    metrics.gauge('movementEventsOverAttemptLimit', overAttemptLimit)
  ])
}

/**
 * Publishes the outbox's unpublished events to the topic (DWT ADR 7, "The
 * relay"), unless another instance is already doing so
 * @param {object} options
 * @param {import('mongodb').Db} options.db - The database
 * @param {import('mongo-locks').LockManager} options.locker - Takes the lock
 * @param {import('@aws-sdk/client-sns').SNSClient} options.sns - Publishes
 * @param {string} options.topicArn - The topic to publish to
 * @param {number} options.batchSize - The most movements to publish for
 * @param {number} options.concurrency - How many movements to publish for at once
 * @returns {Promise<{ locked: boolean, published: number, failed: number }>}
 * Whether this instance ran, and how many events it published and failed to
 */
export async function relayMovementEvents({
  db,
  locker,
  sns,
  topicArn,
  batchSize,
  concurrency
}) {
  const lock = await locker.lock(RELAY_LOCK)

  if (!lock) {
    return { locked: false, published: 0, failed: 0 }
  }

  try {
    const outbox = db.collection(OUTBOX_COLLECTION)
    const movements = await unpublishedEventsByMovement(outbox, batchSize)
    const totals = { locked: true, published: 0, failed: 0 }

    // A few movements at a time, each publishing its events in order
    for (let start = 0; start < movements.length; start += concurrency) {
      // Every movement's publishing finishes before the lock is freed, even
      // when one fails, so no other instance publishes alongside it
      const results = await Promise.allSettled(
        movements
          .slice(start, start + concurrency)
          .map((events) =>
            publishInOrder({ sns, outbox, topicArn, lock }, events)
          )
      )
      const failure = results.find(({ status }) => status === 'rejected')

      if (failure) {
        throw failure.reason
      }

      results.forEach(({ value: { published, failed } }) => {
        totals.published += published
        totals.failed += failed
      })
    }

    return totals
  } finally {
    await lock.free()
  }
}
