import { createDefaultEsmPreset } from 'ts-jest';

const { extensionsToTreatAsEsm, transform } = createDefaultEsmPreset();

export default {
  extensionsToTreatAsEsm,
  transform: {
    // Jest knows no CommonJS `.ts` files next to ESM ones, so `proto/` is ESM
    // here. `runner.spec.ts` covers its real format, CommonJS.
    '/proto/.+\\.ts$': [
      'ts-jest',
      {
        useESM: true,
        tsconfig: {
          esModuleInterop: true,
          isolatedModules: true,
          module: 'esnext',
          moduleResolution: 'bundler',
          target: 'es2024',
        },
      },
    ],
    ...transform,
  },
  testEnvironment: 'node',
  // The sources import `.js`, which only exists once they are compiled.
  moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' },
  watchPlugins: [
    'jest-watch-typeahead/filename',
    'jest-watch-typeahead/testname',
  ],
};
