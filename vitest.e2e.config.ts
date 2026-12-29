import { defineConfig } from 'vitest/config'

//  Starts real main and media processes on this host (needs the mediasoup worker binary).
export default defineConfig({
  test: {
    environment: 'node',
    include: ['e2e/**/*.e2e.ts'],
    testTimeout: 15000,
    hookTimeout: 20000,
  },
})
