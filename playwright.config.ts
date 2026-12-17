import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests/ui',
  testMatch: '**/*.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 75_000,
  expect: { timeout: 15_000 },
  outputDir: './artifacts/ui-test-results',
  reporter: [['list'], ['json', { outputFile: './artifacts/ui-test-results.json' }]],
});
