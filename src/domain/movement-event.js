import { v4 as uuidv4 } from 'uuid'

// Movement events are CloudEvents in their JSON format, as DWT ADR 6 sets out:
// https://eaflood.atlassian.net/wiki/spaces/DWTH/pages/6606391670
export const MOVEMENT_EVENT_SOURCE = 'waste-movement-backend'

export const MovementEventType = Object.freeze({
  // A movement was received, as the receiver recorded it
  RECEIVED: 'uk.gov.defra.dwt.movement.received',
  // The receiver updated what they recorded about a movement they received,
  // giving the receipt its next revision
  RECEIPT_REVISED: 'uk.gov.defra.dwt.movement.receipt_revised'
})

// SNS takes at most 256 KiB a message, counting its attributes
export const MAX_MESSAGE_BYTES = 256 * 1024

// Fields only some callers may see stay out of events, as every subscriber
// gets each one (DWT ADR 7, "One External Model")
const CONTACT_DETAIL_FIELDS = new Set(['emailAddress', 'phoneNumber'])

export class MovementEventTooLargeError extends Error {
  constructor(subject, bytes) {
    super(
      `Movement event for ${subject} is ${bytes} bytes, over SNS's limit of ${MAX_MESSAGE_BYTES}`
    )
    this.name = 'MovementEventTooLargeError'
    // Content Too Large, as the movement can't be saved without its event
    this.statusCode = 413
  }
}

/**
 * Copies a value without any contact details, at any depth, with dates as
 * ISO strings, as they are once the event is JSON
 * @param {unknown} value - The value to copy
 * @returns {unknown} The copy
 */
function withoutContactDetails(value) {
  if (Array.isArray(value)) {
    return value.map(withoutContactDetails)
  }

  if (value instanceof Date) {
    return value.toISOString()
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(
          ([key, field]) =>
            !CONTACT_DETAIL_FIELDS.has(key) && field !== undefined
        )
        .map(([key, field]) => [key, withoutContactDetails(field)])
    )
  }

  return value
}

/**
 * The organisation the movement was submitted for. The external API normally
 * sends it, but when it doesn't we look it up from the API code (the orgId)
 * @param {object} wasteInput - The stored movement
 * @returns {object|undefined} The organisation, as the API accepts it
 */
function submittingOrganisationOf(wasteInput) {
  if (wasteInput.submittingOrganisation) {
    return wasteInput.submittingOrganisation
  }

  return wasteInput.orgId
    ? { defraCustomerOrganisationId: wasteInput.orgId }
    : undefined
}

/**
 * The movement as a receiver submitted it, which is what the API accepts,
 * with the organisation it was for (DWT ADR 6, "Envelope") but without the
 * API code, the fields we add, or contact details
 * @param {object} wasteInput - The stored movement
 * @returns {object} The movement for an event
 */
export function toExternalMovement(wasteInput) {
  const { apiCode, ...submitted } = wasteInput.receipt?.movement ?? {}
  const submittingOrganisation = submittingOrganisationOf(wasteInput)

  return withoutContactDetails({
    wasteTrackingId: wasteInput.wasteTrackingId,
    ...(submittingOrganisation && { submittingOrganisation }),
    ...submitted
  })
}

/**
 * Builds the event for a change to a movement, from the movement as stored
 * after the change. It holds only JSON values, so it reads back from the
 * outbox exactly as it was built.
 * @param {object} wasteInput - The stored movement, after the change
 * @param {string} type - What happened, a MovementEventType
 * @param {Date} [recordedAt] - When the event was written
 * @returns {object} The event
 */
export function buildMovementEvent(wasteInput, type, recordedAt = new Date()) {
  const changedAt = wasteInput.lastUpdatedAt ?? wasteInput.createdAt

  // No dataschema yet: it would name the payload's schema in the AsyncAPI
  // catalogue, which doesn't exist yet
  const event = {
    specversion: '1.0',
    id: uuidv4(),
    source: MOVEMENT_EVENT_SOURCE,
    type,
    subject: wasteInput.wasteTrackingId,
    time: new Date(changedAt ?? recordedAt).toISOString(),
    datacontenttype: 'application/json',
    recordedtime: recordedAt.toISOString(),
    ...(wasteInput.traceId && { correlationid: wasteInput.traceId }),
    // The credential a software provider called the API with. Spreadsheet
    // uploads have none
    ...(wasteInput.clientId && {
      authtype: 'api_key',
      authid: wasteInput.clientId
    }),
    revision: wasteInput.revision,
    data: { movement: toExternalMovement(wasteInput) }
  }

  return event
}

/**
 * The SNS message attributes for an event, so consumers can drop what they
 * don't need before reading the body (DWT ADR 6, "Envelope")
 * @param {object} event - The event
 * @returns {Record<string, { DataType: string, StringValue: string }>} Its attributes
 */
export function messageAttributesFor(event) {
  const values = {
    type: event.type,
    source: event.source,
    subject: event.subject,
    ...(event.correlationid && { 'x-cdp-request-id': event.correlationid })
  }

  return Object.fromEntries(
    Object.entries(values).map(([name, value]) => [
      name,
      { DataType: 'String', StringValue: String(value) }
    ])
  )
}

/**
 * Throws if an event would be too large to publish, counting its attributes
 * as SNS does
 * @param {object} event - The event
 * @throws {MovementEventTooLargeError} When it's over SNS's limit
 */
export function assertPublishable(event) {
  const attributeBytes = Object.entries(messageAttributesFor(event)).reduce(
    (total, [name, { DataType, StringValue }]) =>
      total +
      Buffer.byteLength(name) +
      Buffer.byteLength(DataType) +
      Buffer.byteLength(StringValue),
    0
  )
  const bytes = Buffer.byteLength(JSON.stringify(event)) + attributeBytes

  if (bytes > MAX_MESSAGE_BYTES) {
    throw new MovementEventTooLargeError(event.subject, bytes)
  }
}
