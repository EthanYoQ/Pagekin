import path from 'node:path'

export default {
  test: {
    environment: 'node',
    setupFiles: [path.resolve(import.meta.dirname, 'vitest.contracts.setup.mjs')],
    globalSetup: [],
    exclude: ['**/node_modules/**', '**/.git/**', '**/.worktrees/**', '**/dist/**', '**/dist-electron/**'],
    sequence: { concurrent: false },
    retry: 0,
    expect: { requireAssertions: true },
  },
}
