import { defineConfig } from 'vitest/config';

const isShardedRun = process.argv.some((arg) => arg === '--shard' || arg.startsWith('--shard='));
const skipCoverageThresholds = process.env['VITEST_SKIP_COVERAGE_THRESHOLDS'] === '1' || isShardedRun;

export default defineConfig({
    test: {
        globals: true,
        environment: 'node',
        include: ['tests/**/*.test.ts'],
        exclude: ['tests/mocks/**', 'node_modules/**', 'dist/**'],
        setupFiles: ['./tests/setup.ts'],
        restoreMocks: true,
        clearMocks: true,
        silent: 'passed-only',
        coverage: {
            provider: 'v8',
            reporter: ['text', 'json', 'html', 'cobertura'],
            exclude: [
                'src/index.ts',
                'src/handlers/**',
                'tests/**',
                'bin/**',
                'scripts/**',
                'dist/**'
            ],
            ...(skipCoverageThresholds
                ? {}
                : {
                    thresholds: {
                        lines: 60,
                        functions: 55,
                        branches: 50,
                        statements: 60,
                        'src/core/worker/hostCallDispatcher.ts': { lines: 80, functions: 80, branches: 70, statements: 80 },
                        'src/core/worker/workerHost.ts': { lines: 40, functions: 40, branches: 30, statements: 40 },
                        'src/gateway/fencing.ts': { lines: 60, functions: 60, branches: 50, statements: 60 },
                        'src/utils/manifest.ts': { lines: 70, functions: 70, branches: 60, statements: 70 }
                    }
                })
        },
        testTimeout: 30000,
        hookTimeout: 30000,
        teardownTimeout: 10000,
        isolate: true,
        pool: 'forks',
        maxWorkers: 3,
        fileParallelism: true
    }
});
