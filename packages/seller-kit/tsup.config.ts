import { defineConfig } from 'tsup';

export default defineConfig([
  {
    entry: { index: 'src/index.ts' },
    format: ['esm', 'cjs'],
    dts: true,
    clean: false,
    sourcemap: true,
  },
  {
    entry: { 'seller-check': 'bin/seller-check.ts' },
    format: ['esm'],
    platform: 'node',
    sourcemap: true,
    clean: false,
  },
]);
