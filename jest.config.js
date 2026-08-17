/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: ['**/tests/**/*.test.ts'],
  // Temporal workflow tests spin up a test server and replay histories; they are
  // slower than a typical unit test but still well under a minute each.
  testTimeout: 120_000,
};
