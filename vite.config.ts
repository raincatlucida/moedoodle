import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'

export default defineConfig({
  publicDir: 'assets/public',
  build: { outDir: 'dist/site', emptyOutDir: true },
  plugins: [{
    name: 'moew-connection-recovery',
    apply: 'build',
    generateBundle(_, bundle) {
      const paths = ['/', ...Object.keys(bundle).filter(path => /^assets\/.*\.(?:js|css)$/.test(path)).sort().map(path => '/' + path)]
      const html = readFileSync(new URL('./index.html', import.meta.url))
      const revision = createHash('sha256').update(html).update(JSON.stringify(paths)).digest('hex').slice(0, 16)
      const worker = readFileSync(new URL('./src/browser/recovery-worker.js', import.meta.url), 'utf8')
        .replace('__RECOVERY_CACHE_REVISION__', revision)
        .replace('__RECOVERY_SHELL_PATHS__', JSON.stringify(paths))
      this.emitFile({ type: 'asset', fileName: 'recovery-worker.js', source: worker })
    },
  }],
})
