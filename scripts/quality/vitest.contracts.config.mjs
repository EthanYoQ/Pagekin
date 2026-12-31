import path from 'node:path'

export default {
  test: {
    environment: 'node',
    setupFiles: [path.resolve(import.meta.dirname, 'vitest.contracts.setup.mjs')],
    globalSetup: [],
    retry: 0,
    expect: {
      requireAssertions: true,
    },
  },
}
