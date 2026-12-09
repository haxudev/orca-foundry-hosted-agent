import { build } from 'esbuild'
import { mkdir, readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const distDir = path.join(rootDir, 'dist')

await mkdir(distDir, { recursive: true })

const common = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  sourcemap: false,
  logLevel: 'info',
  minify: false
}

// 1. Orca trusted-worker entry (bundles ws + src/core; keeps orca externals intact)
await build({
  ...common,
  entryPoints: [path.join(rootDir, 'src', 'worker.ts')],
  outfile: path.join(distDir, 'worker.mjs'),
  external: ['orca', 'orca/*']
})

// 2. Standalone ACP stdio bridge (executable via `node dist/acp-bridge.mjs`)
await build({
  ...common,
  entryPoints: [path.join(rootDir, 'src', 'bridge', 'cli.ts')],
  outfile: path.join(distDir, 'acp-bridge.mjs'),
  banner: { js: '#!/usr/bin/env node' }
})

// 3. Opt-in stdio MCP server (`contributes.mcpServers` -> `node dist/mcp-server.mjs`)
await build({
  ...common,
  entryPoints: [path.join(rootDir, 'src', 'mcp', 'server.ts')],
  outfile: path.join(distDir, 'mcp-server.mjs'),
  banner: { js: '#!/usr/bin/env node' }
})

// 4. Optional: compile core/bridge/mcp unit tests into dist/test/*.test.mjs for `node --test`
const testDir = path.join(rootDir, 'test')
try {
  const entries = await readdir(testDir)
  const testFiles = entries
    .filter((name) => name.endsWith('.test.ts'))
    .map((name) => path.join(testDir, name))
  if (testFiles.length > 0) {
    const outTestDir = path.join(distDir, 'test')
    await mkdir(outTestDir, { recursive: true })
    await build({
      ...common,
      entryPoints: testFiles,
      outdir: outTestDir,
      outExtension: { '.js': '.mjs' },
      packages: 'external'
    })
  }
} catch {
  // No test/ directory yet.
}
