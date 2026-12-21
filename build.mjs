// pdf-redact.html（単体ファイル）をビルドする。
// 前提: vendor/ に npm mupdf@1.28.6 の中身があること
//   npm pack mupdf@1.28.6 && mkdir -p vendor && tar xzf mupdf-1.28.6.tgz -C vendor --strip-components=1
// 実行: npm install && node build.mjs
// MuPDFのWASMはgzip圧縮してbase64で埋め込み、起動時に同期展開する。
import { readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";

const version = JSON.parse(readFileSync("vendor/package.json", "utf8")).version;

const bundled = await build({
  entryPoints: ["src/app.js"],
  bundle: true,
  format: "esm",
  platform: "browser",
  write: false,
  minify: true,
  charset: "utf8",
  // MuPDF.js内のNode専用動的import（ブラウザでは実行されない）
  alias: { "node:fs": "./src/empty.js", "module": "./src/empty.js" },
  logLevel: "warning",
});
let appJs = bundled.outputFiles[0].text;
// インラインscriptを途中で終わらせない
appJs = appJs.replaceAll("</script", "<\\/script");

const booted = await build({
  entryPoints: ["src/boot.js"],
  bundle: true,
  format: "iife",
  platform: "browser",
  write: false,
  minify: true,
  charset: "utf8",
  logLevel: "warning",
});
let bootJs = booted.outputFiles[0].text;
bootJs = bootJs.replace("__WASM_GZ_B64__", () =>
  gzipSync(readFileSync("vendor/dist/mupdf-wasm.wasm"), { level: 9 }).toString("base64")
);

const agpl = readFileSync("vendor/LICENSE", "utf8")
  .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

let html = readFileSync("src/index.html", "utf8");
html = html.replaceAll("<!--MUPDF_VERSION-->", version);
html = html.replace("<!--AGPL_TEXT-->", () => agpl);
html = html.replace("/*__BOOT_JS__*/", () => bootJs);
html = html.replace("/*__APP_JS__*/", () => appJs);

writeFileSync("pdf-redact.html", html);
console.log(`pdf-redact.html: ${Buffer.byteLength(html)} bytes (MuPDF.js ${version})`);
