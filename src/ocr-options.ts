import type { ParseOptions } from "./engine";

/**
 * kordoc 4.25 adds a Korean handwriting re-read that downloads its model at run time when OCR is on
 * and `ocrRec` is not given. The plugin is offline-only and ships no handwriting model, so every call
 * that reaches the engine with OCR on must carry `ocrRec: "printed"` (the 4.24.59 behaviour).
 */
export function withPrintedOcr<T extends ParseOptions>(options: T): T {
  return options.ocr ? { ...options, ocrRec: "printed" } : options;
}
