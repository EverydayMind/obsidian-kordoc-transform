import { L } from "./locale";
import type { ParseOptions, ParseWarning } from "./engine";
import { runtimePackError } from "./runtime-paths";

export interface ResolvedParseOptions {
  options: ParseOptions;
  /** Set when OCR from the saved settings was dropped because the OCR add-on pack cannot be used. Holds the pack error (it ends with the install guide). */
  ocrFallback?: string;
}

const OCR_KEYS = ["ocr", "formulaOcr"] as const;

/** The same judgement as requireRuntimePack(): a missing, mismatched or damaged pack all count as unusable. */
export function packUnusableReason(): string | undefined { return runtimePackError(true); }

/**
 * OCR that comes from the saved settings must not make a conversion fail when the OCR add-on pack was
 * not replaced after a plugin update (the pack must match the bundled engine version). The conversion
 * continues without OCR and the caller reports why. Fields listed in `explicit` came from the caller of
 * a request (for example a tool call), not from the settings: they are left unchanged, so an explicit
 * `true`/"force" still fails with the pack error and an explicit `false` stays `false`.
 */
export function resolveOcrFallback(options: ParseOptions, explicit: ReadonlySet<string> = new Set(), packError: () => string | undefined = packUnusableReason): ResolvedParseOptions {
  let next = options;
  let ocrFallback: string | undefined;
  for (const key of OCR_KEYS) {
    if (explicit.has(key) || !next[key]) continue;
    const error = packError();
    if (!error) break;
    ocrFallback = error;
    next = { ...next, [key]: false };
  }
  return ocrFallback === undefined ? { options } : { options: next, ocrFallback };
}

/** Saved settings only (conversion commands, folder auto-convert, the document tool window). */
export function resolveSettingsParseOptions(settings: ParseOptions, packError?: () => string | undefined): ResolvedParseOptions {
  return resolveOcrFallback(settings, new Set(), packError);
}

/**
 * Local MCP: `requested` is the tool call's `options`. Each OCR field is judged on its own: an omitted
 * field follows the settings (with fallback), an explicit field stays as given.
 */
export function resolveMcpParseOptions(settings: ParseOptions, requested: unknown, packError?: () => string | undefined): ResolvedParseOptions {
  const raw = requested && typeof requested === "object" && !Array.isArray(requested) ? requested as Record<string, unknown> : {};
  const explicit = new Set(OCR_KEYS.filter(key => raw[key] !== undefined));
  return resolveOcrFallback({ ...settings, ...raw }, explicit, packError);
}

export function ocrFallbackMessage(reason: string): string {
  return L({ ko: `OCR 추가 팩을 쓸 수 없어 OCR 없이 변환했습니다. ${reason}`, en: `Converted without OCR because the OCR add-on pack cannot be used. ${reason}` });
}

export function ocrFallbackWarning(reason: string): ParseWarning {
  return { code: "OCR_FALLBACK", message: ocrFallbackMessage(reason) };
}
