import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  build: {
    outDir: '../server/webdist',
    emptyOutDir: true,
    target: 'es2022',
    minify: 'esbuild',
  },
});
