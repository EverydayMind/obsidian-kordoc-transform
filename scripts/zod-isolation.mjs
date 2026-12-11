import fs from 'node:fs/promises'

// zod 4 keeps its config and registry on globalThis so that several copies of
// the library share them. In Obsidian every plugin reload evaluates the bundle
// again in the same window, so those globals would keep the previous load's
// schemas (and everything they reference) alive. Each bundle gets its own.
const coreReplacements = [
  [
    '(_a = globalThis).__zod_globalConfig ?? (_a.__zod_globalConfig = {});\nexport const globalConfig = globalThis.__zod_globalConfig;',
    'export const globalConfig = {};',
  ],
  [
    'globalThis.__zod_globalConfig?.postProcessor',
    'globalConfig.postProcessor',
  ],
]

const registriesReplacements = [
  [
    '(_a = globalThis).__zod_globalRegistry ?? (_a.__zod_globalRegistry = registry());\nexport const globalRegistry = globalThis.__zod_globalRegistry;',
    'export const globalRegistry = registry();',
  ],
]

function applyReplacements(source, replacements) {
  for (const [before, after] of replacements) {
    if (source.split(before).length !== 2) {
      throw new Error(`zod isolation target changed: ${before}`)
    }
    source = source.replace(before, () => after)
  }
  if (source.includes('__zod_global')) {
    throw new Error('zod isolation target changed: __zod_global remains')
  }
  return source
}

export function patchZodCore(source) {
  return applyReplacements(source, coreReplacements)
}

export function patchZodRegistries(source) {
  return applyReplacements(source, registriesReplacements)
}

export function zodIsolationPlugin() {
  return {
    name: 'zod-isolation-plugin',
    setup(build) {
      // Only the ESM files are patched. The .cjs copies are deliberately not
      // targets: if the bundle ever resolves them, checkBundleIsolation fails.
      build.onLoad(
        {
          filter:
            /node_modules[/\\]zod[/\\]v4[/\\]core[/\\](core|registries)\.js$/,
        },
        async (args) => {
          const source = await fs.readFile(args.path, 'utf8')
          const contents = /registries\.js$/.test(args.path)
            ? patchZodRegistries(source)
            : patchZodCore(source)
          return { contents, loader: 'js' }
        },
      )
    },
  }
}

// zod's package.json declares "sideEffects": false. When kordoc (lazy engine, wrapped by lazy-modules)
// and the MCP SDK (loaded at startup) share zod, esbuild then drops the init call that the startup
// side needs and the SDK evaluates `custom()` before zod's classic schemas exist
// ("Class2 is not a constructor", kordoc >= 4.25). Keep every zod file as side-effectful so init runs first.
export function zodSideEffectsPlugin() {
  return {
    name: 'zod-side-effects',
    setup(build) {
      build.onResolve({ filter: /.*/ }, async (args) => {
        if (args.pluginData?.zodSideEffects) return
        const inZod = /[\\/]node_modules[\\/]zod[\\/]/.test(args.importer ?? '')
        if (!inZod && !/^zod(?:\/|$)/.test(args.path)) return
        const result = await build.resolve(args.path, {
          kind: args.kind,
          importer: args.importer,
          namespace: args.namespace,
          resolveDir: args.resolveDir,
          pluginData: { zodSideEffects: true },
        })
        if (result.errors.length > 0) return result
        return { ...result, sideEffects: true }
      })
    },
  }
}

function countOccurrences(text, needle) {
  return text.split(needle).length - 1
}

export function checkBundleIsolation({ metafile, mainJs }) {
  const problems = []
  const inputs = Object.keys(metafile?.inputs ?? {}).map((p) =>
    p.replace(/\\/g, '/'),
  )
  for (const file of ['core.js', 'registries.js']) {
    const suffix = `node_modules/zod/v4/core/${file}`
    const count = inputs.filter((p) => p.endsWith(suffix)).length
    if (count !== 1) {
      problems.push(
        `zod ${file} must appear exactly once in the bundle inputs (found ${count})`,
      )
    }
  }
  const cjs = inputs.filter((p) => /node_modules\/zod\/.*\.cjs$/.test(p))
  if (cjs.length > 0) {
    problems.push(`zod .cjs inputs must not be bundled: ${cjs.join(', ')}`)
  }
  const globals = countOccurrences(mainJs, '__zod_global')
  if (globals !== 0) {
    problems.push(`bundle must not contain __zod_global (found ${globals})`)
  }
  return problems
}
