# waste-movement-backend service

Internal backend service for DEFRA's Digital Waste Tracking Service. This service provides the data persistence layer for waste receipt movements, storing and managing waste tracking data in MongoDB.

## Overview

The waste-movement-backend is an internal service that:

- Persists waste receipt movement data to MongoDB
- Manages waste input records with unique tracking IDs
- Maintains complete history of all changes to waste movements
- Tracks invalid submissions for audit purposes
- Provides organizational validation via API codes

This service is **not directly accessible externally**. It is called by the `waste-movement-external-api` service, which handles public-facing REST endpoints and authentication.

### Architecture

The waste tracking system follows a 3-tier architecture:

```
External Clients
       ↓
waste-movement-external-api (Port 3001)
  - JWT authentication via AWS Cognito
  - Public REST endpoints
  - Generates tracking IDs via waste-tracking-id-backend
       ↓
waste-movement-backend (Internal)
  - Data persistence layer
  - MongoDB operations
  - History tracking
       ↓
MongoDB (Database)
  - waste-inputs (current state)
  - waste-inputs-history (audit trail)
  - invalid-submissions (failed submissions)
  - movement-events-outbox (events waiting to be published)
```

- [Movement events](#movement-events)
- [Requirements](#requirements)
  - [Node.js](#nodejs)
- [Local development](#local-development)
  - [Setup](#setup)
  - [Development](#development)
  - [Testing](#testing)
  - [Production](#production)
  - [Npm scripts](#npm-scripts)
  - [Update dependencies](#update-dependencies)
  - [Formatting](#formatting)
    - [Windows prettier issue](#windows-prettier-issue)
- [API endpoints](#api-endpoints)
- [Development helpers](#development-helpers)
  - [MongoDB Locks](#mongodb-locks)
  - [Proxy](#proxy)
- [Docker](#docker)
  - [Development image](#development-image)
  - [Production image](#production-image)
  - [Docker Compose](#docker-compose)
  - [Dependabot](#dependabot)
  - [SonarCloud](#sonarcloud)
- [Licence](#licence)
  - [About the licence](#about-the-licence)

## Movement events

Each time a receipt is recorded or corrected, an event is published on the `waste_movement_backend_events` SNS topic, for other DWT services to subscribe to. It follows DWT [ADR 6](https://eaflood.atlassian.net/wiki/spaces/DWTH/pages/6606391670) (CloudEvents on SNS) and [ADR 7](https://eaflood.atlassian.net/wiki/spaces/DWTH/pages/6607765531) (a transactional outbox).

| Event type                                    | When                                             |
| :-------------------------------------------- | :----------------------------------------------- |
| `uk.gov.defra.dwt.movement.received`          | A receipt movement is created, singly or in bulk |
| `uk.gov.defra.dwt.movement.receipt_corrected` | A receipt movement is updated, singly or in bulk |

- The event is written to `movement-events-outbox` in the same transaction as the change, so a change is never saved without its event. A change whose event would be over SNS's 256 KiB limit is refused with a 413.
- `subject` is the waste tracking id and `revision` the movement's revision. `data.movement` is the movement as submitted, with its `wasteTrackingId` and the organisation it was for, but without the API code or any `emailAddress` or `phoneNumber`, as every subscriber gets every event.
- A relay publishes the outbox's events every 5 seconds, one instance at a time, each movement's in revision order. An event that fails to publish is tried again on the next run, before any later revision of that movement. The topic is a standard one, so events can arrive more than once and out of order: consumers should ignore any revision no later than one they've already handled.
- Published events are deleted after 14 days. Unpublished ones are kept until they're published.
- The relay records `movementEventsUnpublished`, `movementEventsOldestUnpublishedAgeSeconds`, `movementEventsOverAttemptLimit` and `movementEventsPublished` metrics.

The relay only runs when `MOVEMENT_EVENTS_TOPIC_ARN` is set. Locally, `docker compose up` publishes to the shared stack's Floci, where the insights service's `dwt_insights_service_movements` queue is subscribed to the topic.

## Requirements

### Node.js

Please install the [Node.js](http://nodejs.org/) version noted in `engines` in `package.json` and [npm](https://nodejs.org/) `>= v12`. You will find it
easier to use the Node Version Manager [nvm](https://github.com/creationix/nvm)

To use the correct version of Node.js for this application, via nvm:

```bash
cd waste-movement-backend
nvm use
```

## Local development

### Setup

Install application dependencies:

```bash
npm install
```

### Development

To run the application in `development` mode run:

```bash
npm run dev
```

### Testing

To test the application run:

```bash
npm run test
```

### Production

To mimic the application running in `production` mode locally run:

```bash
npm start
```

### Npm scripts

All available Npm scripts can be seen in [package.json](./package.json).
To view them in your command line run:

```bash
npm run
```

### Update dependencies

To update dependencies use [npm-check-updates](https://github.com/raineorshine/npm-check-updates):

> The following script is a good start. Check out all the options on
> the [npm-check-updates](https://github.com/raineorshine/npm-check-updates)

```bash
ncu --interactive --format group
```

### Formatting

#### Windows prettier issue

If you are having issues with formatting of line breaks on Windows update your global git config by running:

```bash
git config --global core.autocrlf false
```

## API endpoints

| Endpoint             | Description                    |
| :------------------- | :----------------------------- |
| `GET: /health`       | Health                         |
| `GET: /example    `  | Example API (remove as needed) |
| `GET: /example/<id>` | Example API (remove as needed) |

## Development helpers

### MongoDB Locks

If you require a write lock for Mongo you can acquire it via `server.locker` or `request.locker`:

```javascript
async function doStuff(server) {
  const lock = await server.locker.lock('unique-resource-name')

  if (!lock) {
    // Lock unavailable
    return
  }

  try {
    // do stuff
  } finally {
    await lock.free()
  }
}
```

Keep it small and atomic.

You may use **using** for the lock resource management.
Note test coverage reports do not like that syntax.

```javascript
async function doStuff(server) {
  await using lock = await server.locker.lock('unique-resource-name')

  if (!lock) {
    // Lock unavailable
    return
  }

  // do stuff

  // lock automatically released
}
```

Helper methods are also available in `/src/helpers/mongo-lock.js`.

### Proxy

We are using forward-proxy which is set up by default. To make use of this: `import { fetch } from 'undici'` then
because of the `setGlobalDispatcher(new ProxyAgent(proxyUrl))` calls will use the ProxyAgent Dispatcher

If you are not using Wreck, Axios or Undici or a similar http that uses `Request`. Then you may have to provide the
proxy dispatcher:

To add the dispatcher to your own client:

```javascript
import { ProxyAgent } from 'undici'

return await fetch(url, {
  dispatcher: new ProxyAgent({
    uri: proxyUrl,
    keepAliveTimeout: 10,
    keepAliveMaxTimeout: 10
  })
})
```

## Docker

### Development image

Build:

```bash
docker build --target development --no-cache --tag waste-movement-backend:development .
```

Run:

```bash
docker run -e PORT=3001 -p 3001:3001 waste-movement-backend:development
```

### Production image

Build:

```bash
docker build --no-cache --tag waste-movement-backend .
```

Run:

```bash
docker run -e PORT=3001 -p 3001:3001 waste-movement-backend
```

### Docker Compose

A local environment with:

- MongoDB (required for this service)
- This service

```bash
docker compose up --build -d
```

The stack is defined once in digital-waste-tracking-uat ([shared-compose/](https://github.com/DEFRA/digital-waste-tracking-uat/tree/main/shared-compose)) and shared with the other service repos. `compose.yml` includes it and `compose.override-shared.yml` builds this service from your checkout. Its credentials are made-up local-only values, so no `.env` is needed; see `.env.example` for the optional overrides.

### Dependabot

We have added an example dependabot configuration file to the repository. You can enable it by renaming
the [.github/example.dependabot.yml](.github/example.dependabot.yml) to `.github/dependabot.yml`

### SonarCloud

Instructions for setting up SonarCloud can be found in [sonar-project.properties](./sonar-project.properties)

## Licence

THIS INFORMATION IS LICENSED UNDER THE CONDITIONS OF THE OPEN GOVERNMENT LICENCE found at:

<http://www.nationalarchives.gov.uk/doc/open-government-licence/version/3>

The following attribution statement MUST be cited in your products and applications when using this information.

> Contains public sector information licensed under the Open Government license v3

### About the licence

The Open Government Licence (OGL) was developed by the Controller of Her Majesty's Stationery Office (HMSO) to enable
information providers in the public sector to license the use and re-use of their information under a common open
licence.

It is designed to encourage use and re-use of information freely and flexibly, with only a few conditions.
