import esbuild from "esbuild";
import { lazyModules } from "./scripts/lazy-modules.mjs";
import process from "process";
import { builtinModules } from "node:module";
import { fileURLToPath } from "url";
import { VERSION } from "kordoc";
import { dependencyShimsPlugin } from "./scripts/dependency-shims.mjs";
import { embedHayroWasm } from "./scripts/embed-hayro.mjs";
import { safeJsZipStrings } from "./scripts/safe-jszip-strings.mjs";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { zodIsolationPlugin, zodSideEffectsPlugin, checkBundleIsolation } from "./scripts/zod-isolation.mjs";

const production = process.argv[2] === "production";
const zip = safeJsZipStrings();
const nativeLoader = {
  name: "runtime-native-loader",
  setup(build) {
    build.onResolve({ filter: /^(sharp|onnxruntime-node|@huggingface\/tokenizers)$/ }, args => ({ path: args.path, namespace: "runtime-native" }));
    build.onLoad({ filter: /.*/, namespace: "runtime-native" }, args => ({
      contents: `const { runtimeRequire } = require("./src/runtime-paths.ts"); module.exports = runtimeRequire(${JSON.stringify(args.path)});`,
      resolveDir: process.cwd(),
      loader: "js",
    }));
  },
};

// "module" 셰임 경로 (cfb 동적 require 를 번들에 포함시키기 위함 — module-shim.ts 참고).
const moduleShim = fileURLToPath(new URL("./src/module-shim.ts", import.meta.url));

const notices = readFileSync("THIRD_PARTY_NOTICES.md", "utf8").replace(/\r\n/g, "\n").replaceAll("*/", "* /");
const banner = `/*!\n${notices}\n*/\n/*
KorDoc 문서 변환기 — kordoc ${VERSION} 기반 Obsidian 플러그인.
이 파일은 esbuild로 번들된 결과물입니다. 직접 수정하지 마세요. (src/main.ts 수정 후 빌드)
*/
// CJS 로 로드되는 환경에서 ESM 의 import.meta.url 을 main.js 경로 기반 file URL 로 shim.
const import_meta_url = require('url').pathToFileURL(__filename).href;
`;

/**
 * external 처리 대상.
 * - obsidian / electron / Node 빌트인: Obsidian 런타임이 제공.
 * 엔진은 scripts/build-runtime.mjs에서 runtime/engine.cjs로 빌드한다.
 * @rhwp/core, libheif-js는 kordoc의 선택 peer다. 설치되어 있지 않아도 기존 기능이 동작하도록 번들에 넣지 않는다.
 * 네이티브 OCR 라이브러리는 runtime/node_modules에 보존하며 첫 OCR 때 로드한다.
 */
const external = [
  "obsidian",
  "electron",
  "@codemirror/autocomplete",
  "@codemirror/collab",
  "@codemirror/commands",
  "@codemirror/language",
  "@codemirror/lint",
  "@codemirror/search",
  "@codemirror/state",
  "@codemirror/view",
  "@lezer/common",
  "@lezer/highlight",
  "@lezer/lr",
  // 엔진 의존성이 시작 번들에 들어오지 않도록 유지한다.
  "canvas",
  "@huggingface/transformers",
  "puppeteer-core",
  "zxing-wasm/reader",
  "@rhwp/core",
  "libheif-js/libheif-wasm/libheif-bundle.js",
  ...builtinModules,
];

const ctx = await esbuild.context({
  entryPoints: ["src/main.ts"],
  bundle: true,
  external,
  format: "cjs",
  target: "es2020",
  platform: "node",
  logLevel: "info",
  sourcemap: production ? false : "inline",
  treeShaking: true,
  plugins: [zodIsolationPlugin(), zodSideEffectsPlugin(), lazyModules(), nativeLoader, dependencyShimsPlugin({ mcpValidator: 1 }), zip.plugin, embedHayroWasm()],
  minify: production,
  metafile: production,
  outfile: "main.js",
  banner: { js: banner },
  // kordoc 이 createRequire(import.meta.url)("cfb") 로 cfb 를 동적 로드한다.
  // "module" import 를 셰임으로 바꿔 cfb 를 번들에 정적 포함시킨다.
  alias: {
    module: moduleShim,
    "@hyzyla/pdfium": fileURLToPath(new URL("./src/pdfium-shim.ts", import.meta.url)),
  },
  // ESM 패키지를 CJS 로 인터롭
  mainFields: ["module", "main"],
  conditions: ["import", "node", "default"],
  // safe-text-encoder: 엔진과 의존성의 TextEncoder를 모두 안전한 것으로 바꾼다(긴 문자열에 창이 죽는 Electron 결함).
  inject: ["src/model-dir.ts", "src/safe-text-encoder.ts"],
  define: {
    "__KORDOC_RUNTIME_DIRECTORY__": "undefined",
    "process.env.NODE_ENV": production ? '"production"' : '"development"',
    // kordoc 이 ESM 의 import.meta.url 로 createRequire 를 호출한다.
    // Obsidian 은 main.js 를 CJS 로 로드하므로 import.meta.url 이 비어 크래시.
    // __filename(=main.js 경로) 기반 file URL 로 shim 한다.
    "import.meta.url": "import_meta_url",
    "process.env.KORDOC_MODEL_CACHE": "kordocModelDir",
    "process.env.KORDOC_OFFLINE": '"1"',
  },
});

if (production) {
  // 빌드나 확인이 실패하면 확인을 통과하지 못한 main.js를 남기지 않고 이전 파일로 되돌린다.
  const previousMain = existsSync("main.js") ? readFileSync("main.js") : null;
  try {
    const result = await ctx.rebuild();
    zip.assertUsed();
    // zod 전역(__zod_global*)이 번들에 남지 않았는지 확인한다. 다시 읽을 때마다 옛 세대가 붙잡히는 것을 막는다.
    const isolationProblems = checkBundleIsolation({ metafile: result.metafile, mainJs: readFileSync("main.js", "utf8") });
    if (isolationProblems.length > 0) {
      throw new Error(`zod 격리 확인 실패:\n${isolationProblems.join("\n")}`);
    }
  } catch (error) {
    if (previousMain) writeFileSync("main.js", previousMain);
    else rmSync("main.js", { force: true });
    throw error;
  } finally {
    await ctx.dispose();
  }
  console.log("✅ production build 완료 → main.js");
} else {
  await ctx.watch();
  console.log("👀 watch 모드 — src 변경 감지 중");
}
