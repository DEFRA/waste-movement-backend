import Hapi from '@hapi/hapi'
import { Db, MongoClient, MongoServerSelectionError } from 'mongodb'
import { LockManager } from 'mongo-locks'

import { createServer } from '../../server.js'
import { config } from '../../config.js'
import { mongoDb } from './mongodb.js'

jest.mock('@defra/cdp-auditing', () => ({
  audit: jest.fn().mockReturnValue(true)
}))

describe('#mongoDb', () => {
  let server

  describe('Set up', () => {
    beforeAll(async () => {
      server = await createServer()
      await server.initialize()
    })

    afterAll(async () => {
      await server.stop({ timeout: 0 })
    })

    test('Server should have expected MongoDb decorators', () => {
      expect(server.db).toBeInstanceOf(Db)
      expect(server.mongoClient).toBeInstanceOf(MongoClient)
      expect(server.locker).toBeInstanceOf(LockManager)
    })

    test('MongoDb should have expected database name', () => {
      expect(server.db.databaseName).toBe('waste-movement-backend')
    })

    test('MongoDb should have expected namespace', () => {
      expect(server.db.namespace).toBe('waste-movement-backend')
    })
  })

  describe('Shut down', () => {
    beforeAll(async () => {
      server = await createServer()
      await server.initialize()
    })

    test('Should close Mongo client on server stop', async () => {
      const closeSpy = jest.spyOn(server.mongoClient, 'close')
      await server.stop({ timeout: 0 })

      expect(closeSpy).toHaveBeenCalledWith(true)
    })
  })

  describe('Authenticates as on CDP', () => {
    // CDP's Mongo signs in with the task's IAM role (MONGODB-AWS). mongodb 7 needs
    // @aws-sdk/credential-providers to fetch that role, and without it the client
    // fails before it reaches the server. The test Mongo has no IAM auth, so the
    // server refusing the sign-in is the pass.
    const originalEnv = process.env

    beforeAll(() => {
      process.env = {
        ...originalEnv,
        AWS_ACCESS_KEY_ID: 'test-access-key-id',
        AWS_SECRET_ACCESS_KEY: 'test-secret-access-key'
      }
    })

    afterAll(() => {
      process.env = originalEnv
    })

    test('Client should reach the server with MONGODB-AWS auth', async () => {
      const error = await MongoClient.connect(process.env.MONGO_URI, {
        authMechanism: 'MONGODB-AWS',
        authSource: '$external'
      }).catch((error) => error)

      expect(error.name).toBe('MongoServerError')
      expect(error.message).toContain('MONGODB-AWS')
    })
  })

  describe('Handles errors', () => {
    test('Server should throw an error if MongoDB times out whilst connecting', async () => {
      config.set('mongo.timeoutMs', 1)

      await expect(() => createServer()).rejects.toThrowError(
        'Failed to connect to MongoDB'
      )
    })

    test('Server should log the error that stopped it connecting to MongoDB', async () => {
      config.set('mongo.timeoutMs', 1)
      const server = Hapi.server()
      const logger = { info: jest.fn(), error: jest.fn() }
      server.decorate('server', 'logger', logger)

      await expect(server.register(mongoDb)).rejects.toThrowError(
        'Failed to connect to MongoDB'
      )

      expect(logger.error).toHaveBeenCalledWith(
        { err: expect.any(MongoServerSelectionError) },
        'Failed to connect to MongoDB'
      )
    })
  })
})
