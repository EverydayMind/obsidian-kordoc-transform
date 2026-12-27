import type { ParseOptions, ParseSuccess } from "./engine";

/**
 * PDF pages that are pictures, for the agent read tools. Nothing runs in the background here: the text
 * is recognized only when a tool is asked to read the document.
 */

/** No further page starts after this. A host waits 30 seconds for a tool. */
export const OCR_TIME_MS = 15_000;
/** The longest `pages` value a tool accepts. */
const MAX_RANGE_CHARS = 64;

/** `pages`: requested pages that hold a picture in place of text. `mostly`: at least half of the requested pages are like that. */
export interface ScannedPages { requested: number[]; pages: number[]; mostly: boolean; }
export interface RecognizedPages {
  markdown: string;
  /** Pages whose text came from a picture. */
  ocr: number[];
  /** Picture pages in which no letters were found: a blank page, a photo. */
  empty: number[];
  /** Pages that could not be read. */
  failed: number[];
  /** Requested pages that are not read yet. */
  rest: number[];
  /** What the engine said about the recognition. */
  notes: string[];
}

/**
 * A page with little text is not always a scan: a cover or a divider page has a few words of real text.
 * The engine names the pages that have a large image, or text drawn as curves, and almost no text. For a document with almost no
 * text at all it only says so once. There the pages without any text count, and with images in the
 * document the pages with a few letters as well. (The image of a page is only listed once per document.)
 */
export function scannedPages(result: Pick<ParseSuccess, "fileType" | "pageQuality" | "warnings" | "blocks">): ScannedPages | undefined {
  if (result.fileType !== "pdf") return undefined;
  const asked = (result.warnings ?? []).filter((warning) => warning.code === "NEEDS_OCR");
  if (!asked.length) return undefined;
  const whole = asked.some((warning) => warning.page === undefined);
  const named = new Set(asked.map((warning) => warning.page));
  const few = result.blocks.some((block) => block.type === "image") ? 10 : 1;
  const quality = result.pageQuality ?? [];
  const pages = quality
    .filter((page) => (page.ocrReason === "low_text" || page.ocrReason === "vector_text") && (named.has(page.page) || (whole && page.textChars < few)))
    .map((page) => page.page);
  if (!pages.length) return undefined;
  return { requested: quality.map((page) => page.page), pages, mostly: pages.length * 2 >= quality.length };
}

/** The parts to read one after another: each picture page alone, and the text pages between them together, so that a table over two pages stays one table. */
function parts({ requested, pages }: ScannedPages): number[][] {
  const result: number[][] = [];
  for (const page of requested) {
    const last = result.at(-1);
    if (last && !pages.includes(page) && !pages.includes(last[0]) && last.at(-1) === page - 1) last.push(page);
    else result.push([page]);
  }
  return result;
}

/** Reads in page order, so that a long document returns what is ready and names the pages that are left. */
export async function recognizePages(
  scanned: ScannedPages,
  parsePages: (options: ParseOptions) => Promise<Pick<ParseSuccess, "markdown" | "warnings" | "pageQuality">>,
  { started = Date.now(), now = Date.now, stopped = () => false }: { started?: number; now?: () => number; stopped?: () => boolean } = {},
): Promise<RecognizedPages> {
  const texts: string[] = [], ocr: number[] = [], empty: number[] = [], failed: number[] = [], notes: string[] = [];
  const todo = parts(scanned);
  for (let first = true; todo.length && !stopped() && (first || now() - started < OCR_TIME_MS); first = false) {
    const part = todo.shift()!;
    const picture = scanned.pages.includes(part[0]);
    try {
      const result = await parsePages({ pages: pageRange(part), images: false, ocr: picture });
      // The page itself is the only image of a scanned page, and it is not saved anywhere.
      const text = (picture ? result.markdown.replace(/^!\[image\]\(image_\d+\.\w+\)[ \t]*$/gm, "") : result.markdown).trim();
      if (text) texts.push(text);
      if (!picture) continue;
      const warnings = result.warnings ?? [];
      if (warnings.some(({ code }) => code === "OCR_FAILED" || code === "NEEDS_OCR")) failed.push(part[0]);
      else if (!text) empty.push(part[0]);
      // Without this mark the engine kept the few letters that the file itself has.
      else if (result.pageQuality?.some((page) => (page as { ocrApplied?: boolean }).ocrApplied)) ocr.push(part[0]);
      notes.push(...warnings.filter(({ code }) => code !== "OCR_APPLIED" && code !== "NEEDS_OCR").map((warning) => warning.message));
    } catch (error) {
      failed.push(...part);
      notes.push(error instanceof Error ? error.message : String(error));
    }
  }
  return { markdown: texts.join("\n\n"), ocr, empty, failed, rest: todo.flat(), notes: [...new Set(notes)] };
}

/** 1,2,3,7 as "1-3,7". */
export function pageRange(pages: readonly number[]): string {
  const ranges: string[] = [];
  for (let i = 0; i < pages.length; i++) {
    const from = pages[i];
    while (pages[i + 1] === pages[i] + 1) i++;
    ranges.push(from === pages[i] ? String(from) : `${from}-${pages[i]}`);
  }
  return ranges.join(",");
}

/** The `pages` values that read these pages: one, or more when the list is longer than a value may be. */
export function pageCalls(pages: readonly number[]): string[] {
  const calls: string[] = [];
  for (const range of pageRange(pages).split(",")) {
    const last = calls.at(-1);
    if (last !== undefined && last.length + 1 + range.length <= MAX_RANGE_CHARS) calls[calls.length - 1] = `${last},${range}`;
    else calls.push(range);
  }
  return calls;
}
