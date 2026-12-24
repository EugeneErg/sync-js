import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    typecheck: { enabled: true, include: ['tests/**/*.test-d.ts'] },
    coverage: { reporter: ['text', 'json'], include: ['src/**'], thresholds: { 100: true } },
  },
});
