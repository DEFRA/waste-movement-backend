import cron from 'node-cron'
import { SNSClient } from '@aws-sdk/client-sns'
import { Metrics } from '@defra/cdp-metrics'
import { config } from '../config.js'
import { createLogger } from '../common/helpers/logging/logger.js'
import {
  recordOutboxMetrics,
  relayMovementEvents
} from '../services/movement-events-relay.js'
import { OUTBOX_COLLECTION } from '../services/movement-events-outbox.js'

const logger = createLogger()

// The relay runs every few seconds, but the outbox's metrics only need
// recording once a minute
const METRICS_INTERVAL_MS = 60 * 1000

const SNS_CONNECTION_TIMEOUT_MS = 5 * 1000
const SNS_REQUEST_TIMEOUT_MS = 10 * 1000

/**
 * Relays once, logging rather than throwing if it fails, so the next run
 * tries again
 */
async function relayOnce({ server, sns, metrics, lastMetricsAt }) {
  const {
    topicArn,
    relayBatchSize: batchSize,
    relayConcurrency: concurrency,
    maxAttempts
  } = config.get('movementEvents')

  try {
    const { locked, published, failed } = await relayMovementEvents({
      db: server.db,
      locker: server.locker,
      sns,
      topicArn,
      batchSize,
      concurrency
    })

    if (published > 0) {
      logger.info(`Movement events relay published ${published} events`)
      metrics.counter('movementEventsPublished', published)
    }

    if (failed > 0) {
      logger.warn(
        `Movement events relay failed to publish events for ${failed} movements, and will try again`
      )
    }

    // Only the instance that relayed records metrics, so they aren't counted
    // once for each instance
    if (locked && Date.now() - lastMetricsAt >= METRICS_INTERVAL_MS) {
      await recordOutboxMetrics(
        server.db.collection(OUTBOX_COLLECTION),
        metrics,
        maxAttempts
      )
      return Date.now()
    }
  } catch (error) {
    logger.error({ err: error }, 'Movement events relay failed')
  }

  return lastMetricsAt
}

/**
 * Publishes the movement events in the outbox to the topic on a schedule
 * (DWT ADR 7). It only runs when the topic is configured
 */
export const movementEventsRelay = {
  plugin: {
    name: 'movement-events-relay',
    dependencies: ['mongodb'],
    register(server) {
      const { topicArn, awsRegion, snsEndpoint, relaySchedule } =
        config.get('movementEvents')

      if (!topicArn) {
        logger.warn(
          'Movement events are not being published, as MOVEMENT_EVENTS_TOPIC_ARN is not set'
        )
        return
      }

      const sns = new SNSClient({
        region: awsRegion,
        ...(snsEndpoint && { endpoint: snsEndpoint }),
        // Without timeouts a call that never returns would hold the lock, and
        // so stop every instance relaying
        requestHandler: {
          connectionTimeout: SNS_CONNECTION_TIMEOUT_MS,
          requestTimeout: SNS_REQUEST_TIMEOUT_MS,
          // Otherwise the request timeout only logs a warning
          throwOnRequestTimeout: true
        }
      })
      const metrics = new Metrics(logger)
      let task
      let running = Promise.resolve()
      let lastMetricsAt = 0

      server.events.on('start', () => {
        task = cron.schedule(
          relaySchedule,
          async () => {
            running = relayOnce({ server, sns, metrics, lastMetricsAt })
            lastMetricsAt = await running
          },
          { noOverlap: true, name: 'movement-events-relay' }
        )
      })

      // Before Mongo closes, as a run in progress still needs it
      server.ext('onPreStop', async () => {
        await task?.stop()
        await running
        sns.destroy()
      })
    }
  }
}
