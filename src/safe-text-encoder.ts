/**
 * Node keeps the text of a Buffer.toString() result longer than about a million characters outside the
 * V8 heap. Handing such a string to a browser API ends the whole Obsidian window at once (seen with
 * Electron 43.7.7 in TextEncoder, Blob, DOMParser and text nodes), and no exception can be caught. The
 * engine reads every ZIP part that way and encodes it in its XML parser, so one large HWPX section was
 * enough. Node's own encoder is not affected.
 *
 * The bundlers inject this for every `TextEncoder` in our code and in the dependencies (check-bundle.mjs
 * refuses a bundle that still has the browser one). browser-parse-worker.ts does the same in its worker.
 */
export { TextEncoder } from "node:util";
