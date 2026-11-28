// @vitest-environment node
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { compile } from 'tailwindcss'
import { describe, expect, it } from 'vitest'

const stylesDir = path.dirname(fileURLToPath(import.meta.url))

function packageDir(base: string, id: string): string {
  for (let dir = base; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules', id)
    if (existsSync(path.join(candidate, 'package.json'))) return candidate
    if (dir === path.dirname(dir)) throw new Error(`Cannot find package ${id} from ${base}`)
  }
}

async function resolveStylesheet(base: string, id: string) {
  if (id.startsWith('.')) return path.resolve(base, id)
  const dir = packageDir(base, id)
  const pkg = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'))
  return path.join(dir, pkg.exports?.['.']?.style ?? pkg.style)
}

// Builds src/styles/globals.css the way the Tailwind Vite plugin does, for the
// given class candidates, so a test can see which utilities actually exist.
async function buildGlobals(candidates: string[]) {
  const css = await readFile(path.join(stylesDir, 'globals.css'), 'utf8')
  const compiler = await compile(css, {
    base: stylesDir,
    async loadStylesheet(id, base) {
      const file = await resolveStylesheet(base, id)
      return { path: file, base: path.dirname(file), content: await readFile(file, 'utf8') }
    },
    async loadModule(id, base) {
      const file = id.startsWith('.') ? path.resolve(base, id) : createRequire(path.join(base, 'noop.js')).resolve(id)
      const mod = await import(pathToFileURL(file).href)
      return { path: file, base: path.dirname(file), module: mod.default ?? mod }
    },
  })
  return compiler.build(candidates)
}

describe('globals.css typography', () => {
  // The Markdown preview (src/components/preview/text-preview.tsx) asks for these.
  const previewClasses = ['prose', 'prose-sm', 'prose-zpan', 'max-w-none']

  it('generates the prose styles the Markdown preview uses', async () => {
    const out = await buildGlobals(previewClasses)
    expect(out).toMatch(/\.prose\s*\{/)
    expect(out).toMatch(/\.prose-sm\s*\{/)
    expect(out).toMatch(/\.prose-zpan\s*\{/)
    expect(out).toMatch(/list-style-type:\s*disc/)
    expect(out).toMatch(/list-style-type:\s*decimal/)
  })

  it('colours prose from the theme tokens, not the plugin palette', async () => {
    const out = await buildGlobals(previewClasses)
    const zpan = out.slice(out.indexOf('.prose-zpan {'))
    for (const role of ['body', 'headings', 'links', 'code', 'quote-borders', 'pre-bg']) {
      expect(zpan).toMatch(new RegExp(`--tw-prose-${role}:\\s*var\\(--color-`))
    }
  })
})
