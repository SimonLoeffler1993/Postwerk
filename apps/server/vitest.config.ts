import { defineConfig } from 'vitest/config';
import os from 'node:os';
import path from 'node:path';

export default defineConfig({
  test: {
    env: { DATA_DIR: path.join(os.tmpdir(), 'postwerk-test-data'), APP_SECRET: 'test-secret-0123456789abcdef', GEOCODER_URL: 'off' },
    include: ['test/**/*.test.ts'],
    testTimeout: 30_000,
  },
});
