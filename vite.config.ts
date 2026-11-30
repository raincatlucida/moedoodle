import { defineConfig } from 'vite'

export default defineConfig({
  publicDir: 'assets/public',
  build: { outDir: 'dist/site', emptyOutDir: true },
})
