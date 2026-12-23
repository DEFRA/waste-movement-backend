import Hapi from '@hapi/hapi'

import { config } from './config.js'
import { router } from './plugins/router.js'
import { requestLogger } from './common/helpers/logging/request-logger.js'
import { mongoDb } from './common/helpers/mongodb.js'
import { failAction } from './common/helpers/fail-action.js'
import { secureContext } from './common/helpers/secure-context/index.js'
import { pulse } from './common/helpers/pulse.js'
import { requestTracing } from './common/helpers/request-tracing.js'
import { setupProxy } from './common/helpers/proxy/setup-proxy.js'
import { errorHandler } from './plugins/error-handler.js'
import {
  basicAuth,
  formatErrorToRFC9457Response,
  getEnvVars
} from '@defra/waste-movement-utils'
import { requestCustomLogger } from './plugins/request-custom-logger.js'
import { isBetaRoute } from './common/helpers/beta-route.js'
import { betaJourneyLogger } from './plugins/beta-journey-logger.js'
import { movementEventsRelay } from './plugins/movement-events-relay.js'

async function createServer() {
  setupProxy()
  const server = Hapi.server({
    host: config.get('host'),
    port: config.get('port'),
    routes: {
      validate: {
        options: {
          abortEarly: false
        },
        failAction
      },
      security: {
        hsts: {
          maxAge: 31536000,
          includeSubDomains: true,
          preload: false
        },
        xss: 'enabled',
        noSniff: true,
        xframe: true
      },
      cors: {
        origin: ['*'],
        additionalHeaders: [
          'accept',
          'authorization',
          'content-type',
          'x-requested-with',
          'x-api-key',
          'x-request-id'
        ],
        additionalExposedHeaders: [
          'accept',
          'authorization',
          'content-type',
          'x-requested-with',
          'x-api-key',
          'x-request-id'
        ],
        credentials: true
      }
    },
    router: {
      stripTrailingSlash: true
    }
  })

  await server.register(router)
  await server.register([
    requestLogger,
    requestTracing,
    requestCustomLogger,
    secureContext,
    pulse,
    mongoDb,
    movementEventsRelay,
    basicAuth(getEnvVars('ACCESS_CRED_')),
    betaJourneyLogger,
    {
      plugin: formatErrorToRFC9457Response,
      options: {
        shouldFormat: isBetaRoute,
        typeBase: config.get('problemDetails.typeBase')
      }
    },
    errorHandler
  ])

  server.auth.default('basic')

  return server
}

export { createServer }
