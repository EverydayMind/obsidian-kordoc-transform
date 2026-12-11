import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

// kordoc's PDF engine (hayro) reads hayro-pdf.wasm from a file next to its own module. The public
// plugin release ships only main.js, so each bundle embeds the WASM instead. This plugin replaces
// only kordoc's private wasmBytes() loader with a function that returns the embedded bytes.
// The replaced source must match exactly once per build; otherwise the build fails so that an
// engine upgrade is re-checked instead of silently shipping a bundle whose PDF conversion is broken.
const WASM_SHA256 = '7b658ef1855d3c26295301ee7e403f1a3a9b4b676dafa21b28336097815f3dc6'; // kordoc 4.25.76
const ESM_LOADER = `async function wasmBytes() {
  const url = new URL("./hayro-pdf.wasm", import.meta.url);
  if (typeof process !== "undefined" && process.versions?.node) {
    const { readFile } = await import("node:fs/promises");
    return readFile(url);
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(\`hayro-pdf.wasm 을 받지 못했습니다 (\${res.status})\`);
  return res.arrayBuffer();
}`;
const CJS_LOADER = `async function wasmBytes() {
  const url = new URL("./hayro-pdf.wasm", kordocModuleUrl);
  if (typeof process !== "undefined" && process.versions?.node) {
    const { readFile: readFile5 } = await import("node:fs/promises");
    return readFile5(url);
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(\`hayro-pdf.wasm 을 받지 못했습니다 (\${res.status})\`);
  return res.arrayBuffer();
}`;
const REPLACEMENT = 'async function wasmBytes() { return kordocHayroWasm; }';

export function embedHayroWasm() {
  const counts = { esm: 0, cjs: 0, wasmBytes: 0 };
  return {
    name: 'embed-hayro-wasm',
    setup(build) {
      build.onStart(() => { counts.esm = 0; counts.cjs = 0; counts.wasmBytes = 0; });
      build.onResolve({ filter: /^kordoc-hayro-wasm:/ }, args => ({ path: args.path.slice('kordoc-hayro-wasm:'.length), namespace: 'hayro-wasm' }));
      build.onLoad({ filter: /.*/, namespace: 'hayro-wasm' }, async args => {
        const bytes = await fs.readFile(args.path);
        const digest = createHash('sha256').update(bytes).digest('hex');
        if (digest !== WASM_SHA256) throw new Error(`hayro-pdf.wasm changed (${digest}); re-check the embedded loader`);
        return { contents: bytes, loader: 'binary' };
      });
      build.onLoad({ filter: /kordoc[\\/]dist[\\/][^\\/]+\.(?:js|cjs)$/ }, async ({ path: filename }) => {
        const source = await fs.readFile(filename, 'utf8');
        if (!source.includes('async function wasmBytes()')) return;
        counts.wasmBytes++;
        const isCjs = filename.endsWith('.cjs');
        const loader = isCjs ? CJS_LOADER : ESM_LOADER;
        const found = source.split(loader).length - 1;
        if (found !== 1) throw new Error(`hayro wasmBytes() loader pattern changed in ${filename} (found ${found})`);
        counts[isCjs ? 'cjs' : 'esm']++;
        const wasm = path.join(path.dirname(filename), 'hayro-pdf.wasm');
        const specifier = JSON.stringify('kordoc-hayro-wasm:' + wasm);
        const patched = source.replace(loader, () => REPLACEMENT);
        const statement = isCjs ? `const kordocHayroWasm = require(${specifier});\n` : `import kordocHayroWasm from ${specifier};\n`;
        return { contents: statement + patched, loader: 'js', resolveDir: path.dirname(filename) };
      });
      build.onEnd(result => {
        if (result.errors.length) return;
        if (counts.esm + counts.cjs !== 1 || counts.wasmBytes !== 1) {
          return { errors: [{ text: `Expected exactly one hayro wasmBytes() replacement, got ${JSON.stringify(counts)}` }] };
        }
      });
    },
  };
}
