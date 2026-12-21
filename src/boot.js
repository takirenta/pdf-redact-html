// このスクリプトは、モジュールスクリプトが動く前に、
// gzip+base64で埋め込まれたMuPDFのWASMを同期展開して準備する。
import { gunzipSync } from "fflate";
const b64 = "__WASM_GZ_B64__";
const bin = atob(b64);
const gz = new Uint8Array(bin.length);
for (let i = 0; i < bin.length; i++) gz[i] = bin.charCodeAt(i);
const bytes = gunzipSync(gz);
globalThis["$libmupdf_wasm_Module"] = { wasmBinary: bytes };
