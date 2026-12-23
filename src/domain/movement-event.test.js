import { describe, expect, it } from '@jest/globals'
import {
  MAX_MESSAGE_BYTES,
  MovementEventTooLargeError,
  MovementEventType,
  assertPublishable,
  buildMovementEvent,
  messageAttributesFor,
  toExternalMovement
} from './movement-event.js'

const createdAt = new Date('2026-12-01T09:00:00.000Z')
const lastUpdatedAt = new Date('2026-12-02T10:30:00.000Z')
const recordedAt = new Date('2026-12-02T10:30:01.000Z')

const storedMovement = (overrides = {}) => ({
  _id: '26ABCDEF',
  wasteTrackingId: '26ABCDEF',
  revision: 2,
  orgId: 'org-from-api-code',
  traceId: 'trace-123',
  clientId: 'client-456',
  bulkId: undefined,
  createdAt,
  lastUpdatedAt,
  receipt: {
    movement: {
      apiCode: 'c2a5b1d6-8e3f-4a77-9a1b-2f6c3d4e5f60',
      dateTimeReceived: new Date('2026-12-01T08:00:00.000Z'),
      wasteItems: [
        {
          ewcCodes: ['200301'],
          producer: {
            organisationName: 'Producer Ltd',
            emailAddress: 'producer@example.com',
            phoneNumber: '01234 567890'
          }
        }
      ],
      carrier: {
        organisationName: 'Carrier Ltd',
        emailAddress: 'carrier@example.com',
        phoneNumber: '01234 000000'
      },
      brokerOrDealer: {
        organisationName: 'Broker Ltd',
        phoneNumber: '01234 111111',
        emailAddress: 'broker@example.com'
      },
      receiver: {
        siteName: 'Receiving site',
        emailAddress: 'receiver@example.com',
        phoneNumber: '01234 222222',
        authorisationNumber: 'EPR/AB1234CD'
      },
      receipt: { address: { fullAddress: '1 Road', postcode: 'AB1 2CD' } }
    }
  },
  ...overrides
})

describe('toExternalMovement', () => {
  it('is the movement as submitted, with its id, and without the API code or contact details', () => {
    expect(toExternalMovement(storedMovement())).toEqual({
      wasteTrackingId: '26ABCDEF',
      submittingOrganisation: {
        defraCustomerOrganisationId: 'org-from-api-code'
      },
      dateTimeReceived: new Date('2026-12-01T08:00:00.000Z'),
      wasteItems: [
        {
          ewcCodes: ['200301'],
          producer: { organisationName: 'Producer Ltd' }
        }
      ],
      carrier: { organisationName: 'Carrier Ltd' },
      brokerOrDealer: { organisationName: 'Broker Ltd' },
      receiver: {
        siteName: 'Receiving site',
        authorisationNumber: 'EPR/AB1234CD'
      },
      receipt: { address: { fullAddress: '1 Road', postcode: 'AB1 2CD' } }
    })
  })

  it('includes the submitting organisation, rather than the one looked up from the API code', () => {
    const submittingOrganisation = {
      defraCustomerOrganisationId: 'org-1',
      defraCustomerOrganisationName: 'Org One'
    }

    expect(
      toExternalMovement(storedMovement({ submittingOrganisation }))
        .submittingOrganisation
    ).toEqual(submittingOrganisation)
  })

  it('has no submitting organisation when there is none', () => {
    expect(
      toExternalMovement(storedMovement({ orgId: undefined }))
    ).not.toHaveProperty('submittingOrganisation')
  })

  it('leaves out fields we add, such as the trace id, client id and org id', () => {
    const movement = toExternalMovement(storedMovement())

    for (const field of [
      'traceId',
      'clientId',
      'orgId',
      'revision',
      'apiCode'
    ]) {
      expect(movement).not.toHaveProperty(field)
    }
  })
})

describe('buildMovementEvent', () => {
  it('is a CloudEvent for the movement as stored', () => {
    const event = buildMovementEvent(
      storedMovement(),
      MovementEventType.RECEIPT_CORRECTED,
      recordedAt
    )

    expect(event).toEqual({
      specversion: '1.0',
      id: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      ),
      source: 'waste-movement-backend',
      type: 'uk.gov.defra.dwt.movement.receipt_corrected',
      subject: '26ABCDEF',
      time: '2026-12-02T10:30:00.000Z',
      datacontenttype: 'application/json',
      recordedtime: '2026-12-02T10:30:01.000Z',
      correlationid: 'trace-123',
      authtype: 'api_key',
      authid: 'client-456',
      revision: 2,
      data: {
        movement: {
          ...JSON.parse(JSON.stringify(toExternalMovement(storedMovement())))
        }
      }
    })
  })

  it('has dates as ISO strings, as it is read back from the outbox', () => {
    const event = buildMovementEvent(
      storedMovement(),
      MovementEventType.RECEIVED,
      recordedAt
    )

    expect(event.data.movement.dateTimeReceived).toBe(
      '2026-12-01T08:00:00.000Z'
    )
  })

  it('gives each event its own id', () => {
    const first = buildMovementEvent(
      storedMovement(),
      MovementEventType.RECEIVED
    )
    const second = buildMovementEvent(
      storedMovement(),
      MovementEventType.RECEIVED
    )

    expect(first.id).not.toEqual(second.id)
  })

  it('has no credential for a spreadsheet upload, which has no client id', () => {
    const event = buildMovementEvent(
      storedMovement({ clientId: undefined }),
      MovementEventType.RECEIVED
    )

    expect(event).not.toHaveProperty('authtype')
    expect(event).not.toHaveProperty('authid')
  })

  it('has no correlation id when the change had no trace id', () => {
    const event = buildMovementEvent(
      storedMovement({ traceId: undefined }),
      MovementEventType.RECEIVED
    )

    expect(event).not.toHaveProperty('correlationid')
  })

  it('uses when the movement was created when it has no last updated time', () => {
    const event = buildMovementEvent(
      storedMovement({ lastUpdatedAt: undefined }),
      MovementEventType.RECEIVED
    )

    expect(event.time).toBe('2026-12-01T09:00:00.000Z')
  })
})

describe('messageAttributesFor', () => {
  it('has the type, source, subject and request id as strings', () => {
    const event = buildMovementEvent(
      storedMovement(),
      MovementEventType.RECEIVED
    )

    expect(messageAttributesFor(event)).toEqual({
      type: {
        DataType: 'String',
        StringValue: 'uk.gov.defra.dwt.movement.received'
      },
      source: { DataType: 'String', StringValue: 'waste-movement-backend' },
      subject: { DataType: 'String', StringValue: '26ABCDEF' },
      'x-cdp-request-id': { DataType: 'String', StringValue: 'trace-123' }
    })
  })

  it('has no request id when the event has no correlation id', () => {
    const event = buildMovementEvent(
      storedMovement({ traceId: undefined }),
      MovementEventType.RECEIVED
    )

    expect(messageAttributesFor(event)).not.toHaveProperty('x-cdp-request-id')
  })
})

describe('assertPublishable', () => {
  const eventWithDescriptionOf = (bytes) =>
    buildMovementEvent(
      storedMovement({
        receipt: {
          movement: { specialHandlingRequirements: 'x'.repeat(bytes) }
        }
      }),
      MovementEventType.RECEIVED
    )

  it('accepts an event within the limit', () => {
    expect(() => assertPublishable(eventWithDescriptionOf(1000))).not.toThrow()
  })

  it('rejects an event over the limit', () => {
    expect(() =>
      assertPublishable(eventWithDescriptionOf(MAX_MESSAGE_BYTES))
    ).toThrow(MovementEventTooLargeError)
  })

  it('is a Content Too Large error, for the API to respond with', () => {
    expect(new MovementEventTooLargeError('26ABCDEF', 1).statusCode).toBe(413)
  })

  it('counts the message attributes towards the limit', () => {
    const event = eventWithDescriptionOf(0)
    const bodyBytes = Buffer.byteLength(JSON.stringify(event))
    const justUnderWithoutAttributes = eventWithDescriptionOf(
      MAX_MESSAGE_BYTES - bodyBytes - 1
    )

    expect(
      Buffer.byteLength(JSON.stringify(justUnderWithoutAttributes))
    ).toBeLessThan(MAX_MESSAGE_BYTES)
    expect(() => assertPublishable(justUnderWithoutAttributes)).toThrow(
      MovementEventTooLargeError
    )
  })
})
