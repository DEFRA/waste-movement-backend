export default {
  rootDir: '.',
  verbose: true,
  testMatch: ['<rootDir>/test/integration/**/*.test.js'],
  reporters: ['default', ['github-actions', { silent: false }], 'summary'],
  setupFiles: ['<rootDir>/test/integration/helpers/setup-env.js'],
  testTimeout: 30000,
  collectCoverage: false,
  transform: {
    '^.+\\.(js|mjs)$': 'babel-jest'
  },
  // Deliberate duplication of jest.config.js's array (plus @defra/cdp-auditing,
  // ESM-only like the rest: unit tests never hit this because they always
  // jest.mock() it, but this suite calls the real audit logger).
  transformIgnorePatterns: [
    `node_modules/(?!${[
      '@defra/hapi-tracing', // Supports ESM only
      'node-fetch', // Supports ESM only
      'uuid',
      'mongodb', // Its import('os') has to become a require under Jest
      '@defra/waste-movement-[^/]+', // The library and the packages it depends on
      '@defra/cdp-auditing',
      '@joi/date', // Supports ESM only
      '@defra/cdp-metrics' // Supports ESM only
    ].join('|')}/)`
  ]
}
