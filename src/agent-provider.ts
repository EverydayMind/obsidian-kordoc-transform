import { L, getLocale, type Locale } from "./locale";
import type { App, TFile } from "obsidian";
import { parseOffline, preciseDocumentFormat, runDocumentTool, type TableNeighbours, type ToolAction } from "./document-tools";
import { normalizeKordocProviderPath } from "./verbex-contract";
import { isAiPrivatePath } from "./ai-privacy";
import { packUnusableReason } from "./ocr-fallback";
import { pageCalls, pageRange, recognizePages, scannedPages, type RecognizedPages, type ScannedPages } from "./scanned-pdf";
import { createHash } from "node:crypto";

/**
 * Agent facade (agentinterop v1). An agent host discovers this object on the
 * plugin instance under AGENT_CAPABILITY_PROVIDER and calls describe()/callTool().
 * It knows nothing about any particular host. Every tool here only reads a
 * Vault document; nothing is written and no result file is created.
 * The older `api.provider` (HWPX block patch drafts) is a separate contract.
 */
export const AGENT_CAPABILITY_PROVIDER = Symbol.for("dev.agentinterop.capability-provider");
export const PROVIDERS_CHANGED_EVENT = "agentinterop:providers-changed";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };
export interface AgentToolResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: JsonObject;
  isError?: boolean;
  _meta?: JsonObject;
}
export interface AgentCapabilityProvider {
  readonly protocol: "agentinterop";
  readonly protocolVersion: 1;
  describe(): Promise<JsonObject>;
  callTool(name: string, args: JsonObject, ctx?: { signal?: AbortSignal }): Promise<AgentToolResult>;
  dispose(): void;
  /** host-capabilities-v1 members: own data properties, present only when the plugin supplies them. */
  readonly extractText?: { version: 1; extensions: string[]; extractorVersion: { id: string; engineVersion: string; chunkerVersion: string }; extract: (input: ExtractTextInput) => Promise<unknown> };
  readonly ownership?: { openDocumentPaths(): Promise<string[]> };
}
export interface AgentProviderOptions {
  pluginId: string;
  name: string;
  version: string;
  /** Lower-case extensions without the dot. */
  extensions: readonly string[];
  /** Host-only text extraction (host-capabilities-v1 `extractText`). Omitted: the member is not published. */
  extractText?: { extractorVersion: { id: string; engineVersion: string; chunkerVersion: string }; extract: (input: ExtractTextInput) => Promise<unknown> };
  /** Vault paths of the open companion windows (host-capabilities-v1 `ownership`). Omitted: the member is not published. */
  openDocumentPaths?: () => readonly string[];
}
export interface ExtractTextInput { path: string; signal?: AbortSignal; ocr?: "off" | "candidates"; maxChars?: number }

/** host-capabilities-v1 section 5 limits. Over them the answer is a failure, never a truncated list. */
const MAX_OWNERSHIP_PATHS = 100;
const MAX_OWNERSHIP_PATH_CHARS = 4096;

class ToolError extends Error {
  constructor(readonly code: string, message: string, readonly retryable = false) { super(message); }
}

/** Text per call. Kept under the declared maxResultChars so the host never cuts a page. */
const PAGE_CHARS = 8000;
const MAX_RESULT_CHARS = 12000;
const MAX_FILE_BYTES = 100 * 1024 * 1024;
const MAX_LISTED = 40;

function tools(options: AgentProviderOptions, locale: Locale): JsonObject[] {
  const L = <T>(values: { ko: T; en: T }): T => values[locale];
const PATH = { type: "string", minLength: 1, maxLength: 4096, description: L({ ko: "Vault 기준 상대 경로.", en: "Vault-relative path." }) };
const PAGES = { type: "string", minLength: 1, maxLength: 64, description: L({ ko: "읽을 쪽 범위. 예: 1-3 또는 1,3,5-7. 생략하면 전체.", en: "Page range to read, e.g. 1-3 or 1,3,5-7. Omit to read all pages." }) };

  const types = options.extensions.map((extension) => `.${extension}`);
  const meta = (extra: JsonObject = {}): JsonObject => ({
    "dev.agentinterop/effect": "read", "dev.agentinterop/group": "core",
    "dev.agentinterop/resourceTypes": types, "dev.agentinterop/maxResultChars": MAX_RESULT_CHARS, ...extra,
  });
  // A host shows an extended tool only when the request mentions one of its keywords.
  const extended = (keywords: string[]): JsonObject => ({ "dev.agentinterop/group": "extended", "dev.agentinterop/keywords": [...new Set(keywords)] });
  const tool = (name: string, title: string, description: string, properties: JsonObject, required: string[], extra?: JsonObject): JsonObject => ({
    name, title, description,
    inputSchema: { type: "object", additionalProperties: false, required, properties },
    annotations: { readOnlyHint: true }, _meta: meta(extra),
  });
  return [
    tool("get_document_info", L({ ko: "문서 정보", en: "Document information" }),
      L({ ko: "HWP·HWPX·PDF·DOCX·XLSX·XLS·PPTX(Markdown 노트 제외) 문서의 실제 형식, 쪽 수, 문서 정보, 개요(제목 목록), 표 개수, 본문 길이를 돌려준다. 문서를 읽기 전에 크기와 구성을 알고 싶을 때 부른다.", en: "Return the actual format, page count, metadata, outline (headings), table count and body length of HWP, HWPX, PDF, DOCX, XLSX, XLS and PPTX documents (excluding Markdown notes). Call to learn a document's size and structure before reading it." }),
      { path: PATH }, ["path"]),
    tool("read_document", L({ ko: "문서 본문 읽기", en: "Read document text" }),
      L({ ko: "문서 본문을 Markdown으로 읽는다. 표는 Markdown 표로 나온다. 한 번에 약 8,000자씩 주며, 결과가 \"계속: cursor=...\"로 끝나면 그 cursor로 다시 불러 이어서 읽는다. 스캔한 PDF는 OCR 추가 팩이 있으면 그림에서 글자를 인식해 읽는다.", en: "Read document text as Markdown, including Markdown tables. Returns about 8,000 characters per call. If the result ends with \"Continue: cursor=...\", call again with that cursor to continue reading. In a scanned PDF, text is recognized from the page images if the OCR add-on pack is installed." }),
      { path: PATH, pages: PAGES, cursor: { type: "string", minLength: 1, maxLength: 200, description: L({ ko: "앞선 결과가 준 cursor. pages는 그때와 똑같이 준다. 처음에는 생략한다.", en: "The cursor from a previous result. Supply the same pages value as before. Omit on the first call." }) } }, ["path"]),
    tool("read_tables", L({ ko: "문서 표 읽기", en: "Read document tables" }),
      L({ ko: "문서의 표를 읽는다. table을 생략하면 표 목록(순번, 쪽, 행·열 수, 첫 행)을 주고, table에 순번을 주면 그 표 전체를 Markdown 표로 준다.", en: "Read document tables. Omit table to get a list (index, page, row/column counts and first row), or supply a table index to get that entire table as Markdown." }),
      { path: PATH, pages: PAGES, table: { type: "integer", minimum: 1, maximum: 100000, description: L({ ko: "표 순번(1부터). 목록을 볼 때와 같은 pages로 부른다.", en: "Table index (starting at 1). Use the same pages value as for the list." }) } }, ["path"]),
    tool("read_form_fields", L({ ko: "양식 필드 읽기", en: "Read form fields" }),
      L({ ko: "양식 문서에서 채울 수 있는 칸(라벨과 지금 값)과 HWPX 누름틀을 찾아 돌려준다.", en: "Find fillable fields (labels and current values) and HWPX click-here fields in a form document." }),
      { path: PATH }, ["path"], extended(["양식", "서식", "누름틀", "필드", "입력란", "빈칸", "채우", "form", "template", "click-here", "field", "input", "blank", "fill", "form"])),
    tool("compare_documents", L({ ko: "문서 신구 비교", en: "Compare document versions" }),
      L({ ko: "두 문서의 문단과 표 칸을 비교해 추가·삭제·수정된 곳을 돌려준다. path가 이전 문서, second_path가 새 문서다. 형식이 달라도 된다.", en: "Compare paragraphs and table cells in two documents and return additions, deletions and modifications. path is the old document; second_path is the new one. Formats may differ." }),
      { path: PATH, second_path: { ...PATH, description: L({ ko: "비교할 새 문서의 Vault 기준 상대 경로.", en: "Vault-relative path to the new document for comparison." }) } }, ["path", "second_path"], extended(["비교", "신구", "대비", "차이", "달라", "바뀐", "변경", "compare", "versions", "comparison", "difference", "different", "changed", "change", "compare", "diff"])),
    tool("lint_document", L({ ko: "공문서 표기·문체 검사", en: "Check official document notation and style" }),
      L({ ko: "문서의 공문서 표기(날짜·금액·항목 기호 등)와 개조식 문체를 검사하고, HWPX면 파일 구조도 검사한다. 고칠 곳의 목록만 주며 문서를 바꾸지 않는다. 고칠 때는 replace_in_file 같은 노트 도구가 아니라 그 형식의 문서 편집 도구를 쓴다.", en: "Check official document notation (dates, amounts, list symbols, etc.) and bullet-style writing; also validate file structure for HWPX. Returns a list of issues without modifying the document. Use editing tools for that document format to fix issues, rather than note tools such as replace_in_file." }),
      { path: PATH }, ["path"], extended(["검사", "점검", "검토", "표기", "문체", "맞춤법", "오류", "check", "inspect", "review", "notation", "style", "spelling", "error", "lint"])),
  ];
}

const instructions = (locale: Locale): string => L({ ko: "한글(HWP·HWPX)·PDF·Word·Excel·PowerPoint 문서를 읽는 도구다. Markdown 노트(.md)는 이 도구로 읽지 않는다. 노트는 read_file 같은 노트 읽기 도구를 쓴다. 문서 내용에 대해 답하기 전에 read_document나 read_tables로 실제 내용을 확인한다. 긴 문서는 get_document_info로 쪽 수와 개요를 먼저 보고 pages로 범위를 좁힌다. cursor는 그 결과가 나온 파일 상태에서만 유효하며 파일이 바뀌면 처음부터 다시 읽는다. 이 도구들은 문서를 바꾸지 않고 파일도 만들지 않는다. 이 문서들은 노트용 쓰기 도구로 고칠 수 없다. 고치려면 그 형식의 문서 편집 도구를 쓰고, 여기서 읽은 본문에는 그 도구의 핸들이나 블록 번호가 없으므로 그 도구의 읽기 도구로 대상을 다시 확인한다. 암호가 걸린 문서는 읽지 못한다.", en: "Tools for reading Hangul (HWP/HWPX), PDF, Word, Excel and PowerPoint documents. Do not use these tools for Markdown notes (.md); use note-reading tools such as read_file. Before answering questions about document content, verify the actual content with read_document or read_tables. For long documents, first check the page count and outline with get_document_info, then narrow the range with pages. A cursor is valid only for the file state that produced it; restart reading if the file changes. These tools do not modify documents or create files. Note-writing tools cannot edit these documents. Use editing tools for that document format; text read here has no handles or block numbers for those tools, so verify the targets again using their reading tools. Password-protected documents cannot be read." }, locale);

import { knownPageCount } from "./page-count";

interface Loaded { file: TFile; path: string; buffer: ArrayBuffer; stamp: string }
interface Parsed { markdown: string; format: string; pageCount: number; sectionMode: boolean; scanned?: ScannedPages }
/** `recognized`: the text of the pages that are pictures. `ocrError`: why there is none. */
interface ReadText extends Parsed { recognized?: RecognizedPages; ocrError?: string }
/** A host waits 30 seconds for a tool. The work goes on, so the same call finds the result a little later. */
const ANSWER_TIME_MS = 25_000;
// HWPX without a layout cache reports sections, not rendered pages (metadata pageMode "section").
// Label them as sections so a model does not take "1쪽" as the real page count of a 5-page document.
const sectionMode = (metadata: unknown): boolean => (metadata as { pageMode?: unknown } | undefined)?.pageMode === "section";
const formatUnitCount = (count: number | string, sections: boolean, locale: Locale): string => {
 const L = <T>(values: {ko:T;en:T}):T => values[locale];
 return sections ? L({ ko: `구역 ${count}개(레이아웃 정보 없음, 실제 쪽 수 미확인)`, en: `${count} sections (no layout information; actual page count unknown)` }) : L({ ko: `${count}쪽`, en: `${count} pages` });
};

/** Runtime-safe TFile guard: Obsidian's TFile class is not available in headless tests. */
function isVaultFile(value: unknown): value is TFile {
  return Boolean(value && typeof value === "object" && typeof (value as { path?: unknown }).path === "string" && typeof (value as { extension?: unknown }).extension === "string");
}

/** Plain JSON only: the host rejects undefined, class instances and binary values. */
function plain(value: unknown, depth = 0): Json {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "object" || depth > 12 || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return null;
  if (Array.isArray(value)) return value.map((item) => plain(item, depth + 1));
  const record: JsonObject = {};
  for (const [key, item] of Object.entries(value)) if (item !== undefined && typeof item !== "function") record[key] = plain(item, depth + 1);
  return record;
}

const stringify: (value: unknown) => string = String;
const clip = (value: unknown, max: number): string => {
  const text = (typeof value === "string" ? value : stringify(value ?? "")).replace(/\s+/g, " ").trim();
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
};

/** Joins lines up to the page budget and says how many were left out, so a cut is never silent. */
function boundedLines(lines: string[], omittedLabel: string, locale: Locale): string {
 const L = <T>(values: {ko:T;en:T}):T => values[locale];
  const kept: string[] = [];
  let size = 0;
  for (const line of lines) {
    if (size + line.length + 1 > PAGE_CHARS) break;
    kept.push(line); size += line.length + 1;
  }
  if (kept.length < lines.length) kept.push(L({ ko: `… ${omittedLabel} ${lines.length}개 중 ${kept.length}개 표시, ${lines.length - kept.length}개 생략.`, en: `… ${kept.length} of ${lines.length} ${omittedLabel} shown; ${lines.length - kept.length} omitted.` }));
  return kept.join("\n");
}

export function createAgentProvider(app: App, options: AgentProviderOptions, locale: Locale = getLocale()): AgentCapabilityProvider {
  const L = <T>(values: {ko:T;en:T}):T => values[locale];
  const unitCount = (count: number | string, sections: boolean) => formatUnitCount(count, sections, locale);
  const bounded = (lines: string[], label: string) => boundedLines(lines, label, locale);
  const descriptor: JsonObject = {
    provider: { id: options.pluginId, name: options.name, version: options.version, description: L({ ko: "한글·PDF·오피스 문서 읽기 (오프라인)", en: "Read Hangul, PDF and Office documents (offline)" }) },
    instructions: instructions(locale),
    tools: tools(options, locale),
  };
  const parsed = new Map<string, Promise<Parsed>>();
  const recognized = new WeakMap<Parsed, Promise<ReadText>>();
  let disposed = false;

  const load = async (input: unknown, label = "path"): Promise<Loaded> => {
    let path: string;
    try { path = normalizeKordocProviderPath(input); }
    catch (error) { throw new ToolError("INVALID_ARGUMENT", `${label}: ${error instanceof Error ? error.message : String(error)}`, true); }
    if (isAiPrivatePath(app, path)) throw new ToolError("AI_PRIVATE", L({ ko: "이 문서는 사용자가 HWP Hands에서 AI 비공개로 지정해 읽지 않았습니다. 해제는 사용자가 HWP Hands에서 합니다.", en: "The user marked this document as AI-private in HWP Hands, so it was not read. Only the user can remove that setting, in HWP Hands." }), false);
    const file = app.vault.getAbstractFileByPath(path);
    if (!isVaultFile(file)) {
      const name = path.split('/').pop();
      const matches = (app.vault.getFiles?.() ?? []).filter(candidate => {
        if (candidate.name !== name || candidate.path === path || candidate.path.split('/').some(part => part.startsWith('.')) || isAiPrivatePath(app, candidate.path)) return false;
        try { normalizeKordocProviderPath(candidate.path); return true; } catch { return false; }
      }).map(candidate => candidate.path).sort((a, b) =>
        Number(b === name) - Number(a === name) || (a < b ? -1 : a > b ? 1 : 0)
      ).slice(0, 5);
      const candidates = JSON.stringify(matches);
      const hint = matches.length && candidates.length <= 6000
        ? L({ ko: `\n같은 파일명이 실제로 있는 Vault 상대 경로: ${candidates}\n이 경로를 확인해 새 요청으로 읽으세요. 폴더를 임의로 덧붙이지 마세요.`, en: `
Actual vault-relative paths with the same filename: ${candidates}
Verify these paths and read in a new request. Do not invent folder prefixes.` })
        : L({ ko: '\n이 경로의 부재만 확인했습니다. search_vault/list_files로 실제 경로를 확인하세요.', en: "\nOnly the absence of this path was confirmed. Use search_vault/list_files to find the actual path." });
      throw new ToolError("NOT_FOUND", L({ ko: `요청한 경로에 파일이 없다: ${path}${hint}`, en: `No file at the requested path: ${path}${hint}` }), true);
    }
    if (!options.extensions.includes(file.extension.toLowerCase())) {
      const hint = file.extension.toLowerCase() === 'md'
        ? L({ ko: '\nMarkdown(.md)는 호스트의 텍스트/노트 읽기 도구(예: read_file, read_note_section)를 사용하세요. 이 오류는 이 문서 읽기 도구의 입력 형식 제한이며, 파일 부재나 전체 읽기/내보내기 불가를 뜻하지 않습니다.', en: "\nFor Markdown (.md), use the host's text/note reading tools (e.g. read_file, read_note_section). This error indicates an input format restriction of this document reader; it does not mean the file is absent or cannot be read/exported by other tools." })
        : '';
      throw new ToolError("UNSUPPORTED_FORMAT", L({ ko: `이 문서 읽기 도구가 지원하지 않는 형식: .${file.extension}. 지원 형식: ${options.extensions.join(", ")}${hint}`, en: `Unsupported format for this document reader: .${file.extension}. Supported formats: ${options.extensions.join(", ")}${hint}` }));
    }
    const size = file.stat?.size ?? 0;
    if (size > MAX_FILE_BYTES) throw new ToolError("TOO_LARGE", L({ ko: `파일이 너무 크다(${Math.round(size / 1048576)}MB). 100MB 이하만 읽는다.`, en: `File too large (${Math.round(size / 1048576)}MB). Only files up to 100MB can be read.` }));
    return { file, path, buffer: await app.vault.readBinary(file), stamp: `${(file.stat?.mtime ?? 0).toString(36)}.${size.toString(36)}` };
  };
  /** The text of the file itself. Two calls at the same time share one reading. */
  const parse = (source: Loaded, pages: unknown): Promise<Parsed> => {
    const range = typeof pages === "string" ? pages.trim() : "";
    const key = `${source.path}|${source.stamp}|${range}`;
    const cached = parsed.get(key);
    if (cached) return cached;
    const entry = parseOffline(source.buffer, { ...(range ? { pages: range } : {}), images: false }).then(
      (result): Parsed => ({ markdown: result.markdown ?? "", format: String(result.fileType ?? ""), pageCount: Number(result.pageCount) || 0, sectionMode: sectionMode(result.metadata), scanned: scannedPages(result) }),
      (error: unknown) => {
        parsed.delete(key);
        throw new ToolError("PARSE_FAILED", L({ ko: `문서를 읽지 못했다: ${error instanceof Error ? error.message : String(error)}`, en: `Could not read the document: ${error instanceof Error ? error.message : String(error)}` }));
      },
    );
    parsed.set(key, entry);
    // A few recent documents, so cursor paging does not reparse a large file on every call.
    if (parsed.size > 8) parsed.delete(parsed.keys().next().value as string);
    return entry;
  };
  /** The text of the file, and for a scan the text recognized in its pictures. */
  const recognize = async (source: Loaded, pages: unknown, started: number): Promise<ReadText> => {
    const document = await parse(source, pages);
    const { scanned } = document;
    if (!scanned?.mostly) return document;
    let text = recognized.get(document);
    if (!text) {
      const error = packUnusableReason();
      text = error ? Promise.resolve({ ...document, ocrError: error }) : recognizePages(scanned, (part) => parseOffline(source.buffer, part), { started, stopped: () => disposed })
        .then((result): ReadText => ({ ...document, markdown: result.markdown, recognized: result }));
      recognized.set(document, text);
    }
    const result = await text, read = result.recognized;
    if (result.markdown.replace(/!\[image\]\([^)]*\)/g, "").trim() || !(result.ocrError || (read?.failed.length && !read.rest.length))) return result;
    // The next call may try again. When this answer comes too late for its call, the next one gets it.
    if (Date.now() - started < ANSWER_TIME_MS) recognized.delete(document);
    const reason = result.ocrError ?? read?.notes.join(" / ");
    throw new ToolError("OCR_FAILED", L({ ko: `이 PDF의 쪽에는 글자 정보가 없고(스캔한 그림이거나 빈 쪽), 그림에서 글자를 인식하지 못했다. ${reason}`, en: `The pages of this PDF hold no text (scanned images or blank pages), and no text could be recognized in the images. ${reason}` }));
  };
  const readText = async (source: Loaded, pages: unknown): Promise<ReadText> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ToolError("STILL_READING", L({ ko: "문서를 아직 읽고 있다. 같은 인자로 다시 부르면 이어서 결과를 준다.", en: "The document is still being read. Call again with the same arguments to get the result." }), true)), ANSWER_TIME_MS);
    });
    try { return await Promise.race([recognize(source, pages, Date.now()), late]); }
    finally { clearTimeout(timer); }
  };
  const resource = (...sources: Loaded[]): JsonObject => ({
    "dev.agentinterop/resource": { path: sources[0].path },
    ...(sources.length > 1 ? { "dev.agentinterop/evidencePaths": sources.map((source) => source.path) } : {}),
  });
  const run = async (action: ToolAction, source: Loaded, extra: { pages?: unknown; second?: ArrayBuffer; tableIndex?: number } = {}): Promise<{ artifacts: Array<{ extension: string; data: string | ArrayBuffer }>; result: unknown }> => {
    const range = typeof extra.pages === "string" && extra.pages.trim() ? { pages: extra.pages.trim() } : {};
    try {
      const output = await runDocumentTool({ action, name: source.file.name, buffer: source.buffer, options: range, second: extra.second, tableIndex: extra.tableIndex });
      return { artifacts: output.artifacts, result: (output.report as { result?: unknown }).result };
    } catch (error) { throw new ToolError("TOOL_FAILED", error instanceof Error ? error.message : String(error)); }
  };

  /**
   * Tools that need the text of the file itself find nothing in a scan, and an empty result would look like
   * an answer. When only some pages are pictures, the returned line says which pages were left out.
   */
  const checkScan = async (source: Loaded, pages?: unknown): Promise<string[]> => {
    if (source.file.extension.toLowerCase() !== "pdf") return [];
    const scanned = (await parse(source, pages).catch(() => undefined))?.scanned;
    if (!scanned) return [];
    if (scanned.pages.length < scanned.requested.length) return [L({ ko: `… ${source.path}에서 그림이라 글자를 보지 못한 쪽: ${pageRange(scanned.pages)}`, en: `… Pages of ${source.path} that are images and were not looked at: ${pageRange(scanned.pages)}` })];
    const error = packUnusableReason();
    throw new ToolError("SCANNED_PDF", L({ ko: `이 PDF는 쪽이 글자 없는 그림(스캔)이라 이 도구로는 읽을 글자가 없다: ${source.path}\n${error ? `read_document로도 그림 속 글자를 인식할 수 없다. ${error}` : "read_document를 쓰면 그림에서 글자를 인식해 읽는다. 표도 인식되면 그 본문에 나온다."}`, en: `The pages of this PDF are images without text (a scan), so this tool finds no text in it: ${source.path}\n${error ? `read_document cannot recognize the text of the images either. ${error}` : "read_document recognizes the text of the images. Tables that it can recognize are part of that text."}` }));
  };

  /** Before the text: how it was read. After the text, once it is read to its end: which pages are left. */
  const scanNotes = ({ scanned, recognized: read, ocrError }: ReadText): { before: string[]; after: string[] } => {
    if (!scanned) return { before: [], after: [] };
    const calls = (pages: number[]): string => pageCalls(pages).map((call) => `pages="${call}"`).join(", ");
    if (read) return {
      before: [
        ...(read.ocr.length ? [L({ ko: `글자 인식(OCR)으로 읽은 쪽: ${pageRange(read.ocr)}. 원본이 그림이라 띄어쓰기나 모양이 비슷한 글자가 원본과 다를 수 있다.`, en: `Pages read by text recognition (OCR): ${pageRange(read.ocr)}. The original is an image, so spacing and similar-looking characters can differ from it.` })] : []),
        ...(read.empty.length ? [L({ ko: `그림에서 글자를 찾지 못한 쪽: ${pageRange(read.empty)}`, en: `Pages in whose images no letters were found: ${pageRange(read.empty)}` })] : []),
        ...(read.failed.length ? [L({ ko: `읽지 못한 쪽: ${pageRange(read.failed)}`, en: `Pages that could not be read: ${pageRange(read.failed)}` })] : []),
        ...read.notes.slice(0, 3).map((note) => clip(note, 160)),
      ],
      after: read.rest.length ? [L({ ko: `… 아직 읽지 않은 쪽: ${pageRange(read.rest)}. 이어서 읽으려면 cursor 없이 ${calls(read.rest)}로 부른다.`, en: `… Pages not read yet: ${pageRange(read.rest)}. To go on, call without a cursor and with ${calls(read.rest)}.` })] : [],
    };
    const range = pageRange(scanned.pages);
    return { before: [], after: [ocrError
      ? L({ ko: `… 그림이라 글자를 읽지 못한 쪽: ${range}. ${ocrError}`, en: `… Pages that are images and whose text was not read: ${range}. ${ocrError}` })
      : L({ ko: `… 글자가 거의 없고 큰 그림이 있는 쪽: ${range}. ${calls(scanned.pages)}로 부르면 그림에서 글자를 인식해 읽는다.`, en: `… Pages with a large image and almost no text: ${range}. Call with ${calls(scanned.pages)} to recognize the text of the images.` })] };
  };

  /** A list over several pages often comes as several tables with the same first row. */
  const otherTables = (total: number, same: TableNeighbours["sameFirstRow"], ranged: boolean): string => {
    if (total < 2) return "";
    const where = ranged ? L({ ko: "이 쪽 범위의", en: "This page range has" }) : L({ ko: "이 문서의", en: "This document has" });
    if (!same.length) return L({ ko: `\n${where} 표는 모두 ${total}개이고, 위는 그중 하나다. table 없이 부르면 목록이 나온다.`, en: `\n${where} ${total} tables; the one above is one of them. Call without table for the list.` });
    const listed = same.slice(0, 5).map(({ index, page, rows }) => L({ ko: `표 ${index}(${page ? `${page}쪽, ` : ""}${rows}행)`, en: `table ${index} (${page ? `page ${page}, ` : ""}${rows} rows)` })).join(", ") + (same.length > 5 ? L({ ko: ` 등 ${same.length}개`, en: ` and ${same.length - 5} more` }) : "");
    return L({ ko: `\n${where} 표는 모두 ${total}개다. 첫 행이 같은 표가 더 있다: ${listed}. 쪽이 나뉘며 갈라진 한 목록일 수 있으니, 전체가 필요하면 같은 path에 table=${same[0].index}을 주어 함께 읽는다.`, en: `\n${where} ${total} tables. Others begin with the same row: ${listed}. They may be one list split over pages; to read all of it, call again with the same path and table=${same[0].index}.` });
  };

  const handlers: Record<string, (args: JsonObject) => Promise<AgentToolResult>> = {
    async get_document_info(args): Promise<AgentToolResult> {
      const source = await load(args.path);
      const format = await preciseDocumentFormat(source.buffer);
      let result: Awaited<ReturnType<typeof parseOffline>>;
      try { result = await parseOffline(source.buffer, { images: false }); }
      catch (error) { throw new ToolError("PARSE_FAILED", L({ ko: `문서를 읽지 못했다: ${error instanceof Error ? error.message : String(error)}`, en: `Could not read the document: ${error instanceof Error ? error.message : String(error)}` })); }
      const outline = (Array.isArray(result.outline) ? result.outline : []) as Array<{ level?: number; text?: string; pageNumber?: number }>;
      const tables = result.blocks.filter((block) => block.type === "table").length;
      const pageCount = knownPageCount(result);
      const scanned = scannedPages(result);
      // The engine names the option of its command line here; this tool has its own sentence for these pages.
      const warnings = (result.warnings ?? []).filter((warning) => warning.code !== "NEEDS_OCR" || !(warning.page === undefined || scanned?.pages.includes(warning.page)));
      const lines = [
        L({ ko: `문서 ${source.path} · 형식 ${format} · ${unitCount(result.pageCount ?? "?", sectionMode(result.metadata))} · 블록 ${result.blocks.length}개 · 표 ${tables}개 · 본문 ${result.markdown.length}자`, en: `Document ${source.path} · Format ${format} · ${unitCount(result.pageCount ?? "?", sectionMode(result.metadata))} · ${result.blocks.length} blocks · ${tables} tables · ${result.markdown.length} body characters` }),
        ...Object.entries(result.metadata ?? {}).filter(([, value]) => typeof value === "string" || typeof value === "number").map(([key, value]) => `${key}: ${clip(value, 200)}`),
        ...(warnings.length ? [L({ ko: `경고 ${warnings.length}건${warnings.length > 5 ? " 중 5건 표시" : ""}: ${warnings.slice(0, 5).map((warning) => clip((warning as { message?: unknown }).message ?? warning, 160)).join(" / ")}`, en: `${warnings.length} warnings${warnings.length > 5 ? " (5 shown)" : ""}: ${warnings.slice(0, 5).map((warning) => clip((warning as { message?: unknown }).message ?? warning, 160)).join(" / ")}` })] : []),
        ...(scanned ? [L({ ko: `쪽이 그림이고 글자 정보가 거의 없는 쪽: ${pageRange(scanned.pages)}. ${packUnusableReason() ?? "read_document가 그림에서 글자를 인식해 읽는다."}`, en: `Pages that are images with almost no text: ${pageRange(scanned.pages)}. ${packUnusableReason() ?? "read_document recognizes the text of the images."}` })] : []),
        ...(outline.length ? [L({ ko: "개요:", en: "Outline:" }), ...outline.slice(0, MAX_LISTED).map((item) => L({ ko: `${"  ".repeat(Math.max(0, (item.level ?? 1) - 1))}- ${clip(item.text, 120)}${item.pageNumber ? ` (${item.pageNumber}쪽)` : ""}`, en: `${"  ".repeat(Math.max(0, (item.level ?? 1) - 1))}- ${clip(item.text, 120)}${item.pageNumber ? L({ ko: ` (${item.pageNumber}쪽)`, en: ` (page ${item.pageNumber})` }) : ""}` }))] : []),
        ...(outline.length > MAX_LISTED ? [L({ ko: `… 개요 ${outline.length}개 중 ${MAX_LISTED}개 표시, ${outline.length - MAX_LISTED}개 더 있음`, en: `… ${MAX_LISTED} of ${outline.length} outline items shown; ${outline.length - MAX_LISTED} more` })] : []),
      ];
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: { format, pageCount: pageCount ?? null, blocks: result.blocks.length, tables, characters: result.markdown.length, outlineItems: outline.length },
        _meta: resource(source),
      };
    },
    async read_document(args): Promise<AgentToolResult> {
      const source = await load(args.path);
      const range = typeof args.pages === "string" ? args.pages.trim() : "";
      const pathHash = createHash("sha256").update(source.path).digest("hex").slice(0, 32);
      const binding = `${pathHash}|${source.stamp}|${range}`;
      const restart = JSON.stringify({ path: source.path, ...(typeof args.pages === "string" ? { pages: args.pages } : {}) });
      const stale = () => new ToolError("CURSOR_STALE", L({ ko: `cursor가 이 문서, 파일 상태 또는 pages와 맞지 않는다. 처음부터 읽으려면 cursor 없이 read_document를 호출한다: ${restart}`, en: `The cursor does not match this document, file state, or pages. To read from the beginning, call read_document without a cursor: ${restart}` }), true);
      let offset = 0;
      if (args.cursor !== undefined) {
        const [position, ...rest] = stringify(args.cursor).split(":");
        offset = Number.parseInt(position, 36);
        if (!Number.isSafeInteger(offset) || offset < 0 || !rest.join(":").startsWith(binding)) throw stale();
      }
      const document = await readText(source, range);
      // Text recognized again can differ, and then a position in the old text means nothing.
      const bound = document.recognized ? `${binding}|${createHash("sha256").update(document.markdown).digest("hex").slice(0, 8)}` : binding;
      if (args.cursor !== undefined && !stringify(args.cursor).endsWith(`:${bound}`)) throw stale();
      const total = document.markdown.length;
      if (offset > total) throw new ToolError("CURSOR_STALE", L({ ko: "cursor가 문서 끝을 지났다. cursor 없이 다시 읽어라.", en: "The cursor is past the document end. Read again without a cursor." }), true);
      let end = Math.min(total, offset + PAGE_CHARS);
      if (end < total) {
        // Cut at a line end so a table row or a sentence is not split across pages.
        const breakAt = document.markdown.lastIndexOf("\n", end);
        if (breakAt > offset + PAGE_CHARS / 2) end = breakAt + 1;
      }
      const cursor = end < total ? `${end.toString(36)}:${bound}` : undefined;
      const notes = scanNotes(document);
      const text = [
        L({ ko: `문서 ${source.path} · 형식 ${document.format} · ${unitCount(document.pageCount, document.sectionMode)}${range ? ` · ${document.sectionMode ? "구역" : "쪽"} 범위 ${range}` : ""} · 본문 ${total}자 중 ${offset + (total ? 1 : 0)}~${end}`, en: `Document ${source.path} · Format ${document.format} · ${unitCount(document.pageCount, document.sectionMode)}${range ? L({ ko: ` · ${document.sectionMode ? "구역" : "쪽"} 범위 ${range}`, en: ` · ${document.sectionMode ? L({ ko: "구역", en: "Section" }) : L({ ko: "쪽", en: "Page" })} range ${range}` }) : ""} · Body characters ${offset + (total ? 1 : 0)}–${end} of ${total}` }),
        ...notes.before,
        document.markdown.slice(offset, end),
        ...(cursor ? [] : notes.after),
        ...(cursor ? [L({ ko: `… 계속: cursor=${cursor} (남은 ${total - end}자)`, en: `… Continue: cursor=${cursor} (${total - end} characters remaining)` })] : []),
      ].join("\n");
      return {
        content: [{ type: "text", text }],
        structuredContent: { characters: total, from: offset, to: end, complete: !cursor && !document.ocrError && !document.recognized?.rest.length && !document.recognized?.failed.length, ...(document.recognized ? { ocrPages: document.recognized.ocr } : {}), ...(cursor ? { cursor } : {}) },
        _meta: resource(source),
      };
    },
    async read_tables(args): Promise<AgentToolResult> {
      const source = await load(args.path);
      const index = typeof args.table === "number" ? args.table : undefined;
      const output = await run("tables", source, { pages: args.pages, tableIndex: index }).catch(async (error: unknown) => { await checkScan(source, args.pages); throw error; });
      const json = output.artifacts.find((artifact) => artifact.extension === "json");
      const tables = (json && typeof json.data === "string" ? JSON.parse(json.data) : []) as Array<{ table?: { rows?: number; cols?: number; cells?: Array<Array<{ text?: string }>> }; page?: number; pageNumber?: number }>;
      if (index !== undefined) {
        const markdown = stringify(output.artifacts.find((artifact) => artifact.extension === "md")?.data ?? "");
        const cut = markdown.length > PAGE_CHARS;
        let guidance = "";
        if (cut) {
          const page = tables[0]?.page ?? tables[0]?.pageNumber;
          const document = Number.isSafeInteger(page) && page! > 0 ? await parse(source, args.pages).catch(() => undefined) : undefined;
          const knownPage = document && !document.sectionMode && page! <= document.pageCount ? page : undefined;
          guidance = knownPage
            ? L({ ko: `… 표 ${index}은 ${PAGE_CHARS}자에서 잘렸다. read_document에 같은 path와 pages="${knownPage}"를 주고, 결과에 cursor가 있으면 같은 pages와 함께 사용해 계속 읽을 수 있다.`, en: `… Table ${index} was truncated at ${PAGE_CHARS} characters. Call read_document with the same path and pages="${knownPage}"; if a cursor is returned, continue with that cursor and the same pages.` })
            : L({ ko: `… 표 ${index}은 ${PAGE_CHARS}자에서 잘렸다. 표의 쪽을 확인할 수 없다.`, en: `… Table ${index} was truncated at ${PAGE_CHARS} characters. Its page could not be confirmed.` });
        }
        const { total = 1, sameFirstRow = [] } = (output.result ?? {}) as Partial<TableNeighbours>;
        const others = otherTables(total, sameFirstRow, typeof args.pages === "string" && args.pages.trim() !== "");
        return {
          content: [{ type: "text", text: L({ ko: `문서 ${source.path} · 표 ${index}${total > 1 ? ` (모두 ${total}개)` : ""}\n${cut ? `${markdown.slice(0, PAGE_CHARS)}\n${guidance}` : markdown}${others}`, en: `Document ${source.path} · Table ${index}${total > 1 ? ` of ${total}` : ""}\n${cut ? `${markdown.slice(0, PAGE_CHARS)}\n${guidance}` : markdown}${others}` }) }],
          structuredContent: { table: index, tables: total, characters: markdown.length, complete: !cut },
          _meta: resource(source),
        };
      }
      const unseen = await checkScan(source, args.pages);
      const lines = tables.map((entry, position) => {
        const shape = entry.table ?? {};
        const page = entry.page ?? entry.pageNumber;
        const rowText = (row: Array<{ text?: string }> = []) => clip(row.map((cell) => clip(cell?.text, 24)).join(" | "), 160);
        const first = rowText(shape.cells?.[0]);
        // A title or a unit line over the table hides what its columns are: the first row with a text of its own in most of them is told as well.
        const head = (shape.cells ?? []).slice(0, 6).findIndex((row) => new Set(row.map((cell) => cell?.text?.trim()).filter(Boolean)).size > row.length / 2);
        const names = head > 0 ? L({ ko: ` · ${head + 1}행: ${rowText(shape.cells?.[head])}`, en: ` · Row ${head + 1}: ${rowText(shape.cells?.[head])}` }) : "";
        return L({ ko: `표 ${position + 1}${page ? ` · ${page}쪽` : ""} · ${shape.rows ?? "?"}행 ${shape.cols ?? "?"}열 · 첫 행: ${first}${names}`, en: `Table ${position + 1}${page ? L({ ko: ` · ${page}쪽`, en: ` · Page ${page}` }) : ""} · ${shape.rows ?? "?"} rows, ${shape.cols ?? "?"} columns · First row: ${first}${names}` });
      });
      return {
        content: [{ type: "text", text: [L({ ko: `문서 ${source.path} · 표 ${tables.length}개${tables.length ? " · table에 순번을 주면 그 표 전체를 읽는다" : ""}`, en: `Document ${source.path} · ${tables.length} tables${tables.length ? L({ ko: " · table에 순번을 주면 그 표 전체를 읽는다", en: " · Supply a table index in table to read the entire table" }) : ""}` }), bounded(lines, L({ ko: "표", en: "tables" })), ...unseen].filter(Boolean).join("\n") }],
        structuredContent: { tables: tables.length },
        _meta: resource(source),
      };
    },
    async read_form_fields(args): Promise<AgentToolResult> {
      const source = await load(args.path);
      const unseen = await checkScan(source);
      const report = (await run("form", source)).result as { fields?: Array<{ label?: string; value?: string }>; clickHere?: Array<Record<string, unknown>>; confidence?: number } | undefined;
      const fields = report?.fields ?? [];
      const clickHere = report?.clickHere ?? [];
      const lines = [
        ...fields.map((field) => L({ ko: `칸 「${clip(field.label, 80)}」 = ${field.value ? `「${clip(field.value, 120)}」` : "(비어 있음)"}`, en: `Field 「${clip(field.label, 80)}」 = ${field.value ? `「${clip(field.value, 120)}」` : L({ ko: "(비어 있음)", en: "(empty)" })}` })),
        ...clickHere.map((field) => L({ ko: `누름틀 ${clip(JSON.stringify(plain(field)), 240)}`, en: `Click-here field ${clip(JSON.stringify(plain(field)), 240)}` })),
      ];
      return {
        content: [{ type: "text", text: [L({ ko: `문서 ${source.path} · 양식 칸 ${fields.length}개 · 누름틀 ${clickHere.length}개`, en: `Document ${source.path} · ${fields.length} form fields · ${clickHere.length} click-here fields` }), bounded(lines, L({ ko: "항목", en: "items" })), ...unseen].filter(Boolean).join("\n") }],
        structuredContent: { fields: fields.length, clickHere: clickHere.length, ...(typeof report?.confidence === "number" ? { confidence: report.confidence } : {}) },
        _meta: resource(source),
      };
    },
    async compare_documents(args): Promise<AgentToolResult> {
      const source = await load(args.path);
      const second = await load(args.second_path, "second_path");
      const unseen = [...await checkScan(source), ...await checkScan(second)];
      const diff = (await run("compare", source, { second: second.buffer })).result as { stats?: Record<string, number>; diffs?: Array<{ type?: string; before?: { text?: string }; after?: { text?: string }; cellDiffs?: unknown }> } | undefined;
      const changes = (diff?.diffs ?? []).filter((item) => item.type !== "unchanged");
      const side = (value: unknown) => value ? `「${clip(value, 200)}」` : L({ ko: "(없음)", en: "(none)" });
      const lines = changes.flatMap((item) => {
        if (!Array.isArray(item.cellDiffs)) return [`[${item.type}] ${side(item.before?.text)} → ${side(item.after?.text)}`];
        // A changed table is reported cell by cell; rows and columns count from 1.
        const cells = (item.cellDiffs as Array<Array<{ type?: string; before?: string; after?: string }>>).flatMap((row, r) =>
          (Array.isArray(row) ? row : []).flatMap((cell, c) => cell && cell.type !== "unchanged" ? [L({ ko: `[표 칸 ${r + 1}행 ${c + 1}열 ${cell.type}] ${side(cell.before)} → ${side(cell.after)}`, en: `[Table cell row ${r + 1} column ${c + 1} ${cell.type}] ${side(cell.before)} → ${side(cell.after)}` })] : []));
        return cells.length ? cells : [L({ ko: `[${item.type}] 표`, en: `[${item.type}] Table` })];
      });
      return {
        content: [{ type: "text", text: [L({ ko: `비교 ${source.path} → ${second.path} · ${Object.entries(diff?.stats ?? {}).map(([key, value]) => `${key} ${value}`).join(" · ")}`, en: `Compare ${source.path} → ${second.path} · ${Object.entries(diff?.stats ?? {}).map(([key, value]) => `${key} ${value}`).join(" · ")}` }), bounded(lines, L({ ko: "변경", en: "changes" })), ...unseen].filter(Boolean).join("\n") }],
        structuredContent: { stats: plain(diff?.stats ?? {}), changes: changes.length },
        _meta: resource(source, second),
      };
    },
    async lint_document(args): Promise<AgentToolResult> {
      const source = await load(args.path);
      const unseen = await checkScan(source);
      const format = await preciseDocumentFormat(source.buffer);
      const lint = (await run("lint", source)).result as { gongmun?: unknown; munche?: unknown } | undefined;
      const issues = (value: unknown): Array<Record<string, unknown>> => {
        const entries: unknown = Array.isArray(value) ? value : value && typeof value === "object" && "issues" in value ? value.issues : [];
        return Array.isArray(entries) ? entries.filter((item): item is Record<string, unknown> => item !== null && typeof item === "object" && !Array.isArray(item)) : [];
      };
      const gongmun = issues(lint?.gongmun), munche = issues(lint?.munche);
      const structure = format === "hwpx" ? (await run("validate", source)).result as { ok?: boolean; issues?: Array<{ path?: string; message?: string }> } | undefined : undefined;
      const line = (kind: string, issue: Record<string, unknown>) => L({ ko: `[${kind}] ${clip(issue.message ?? issue.rule ?? JSON.stringify(plain(issue)), 200)}${issue.line ? ` (${stringify(issue.line)}행)` : ""}${issue.match ? ` 「${clip(issue.match, 80)}」` : ""}${issue.suggest ? ` → ${clip(issue.suggest, 120)}` : ""}`, en: `[${kind}] ${clip(issue.message ?? issue.rule ?? JSON.stringify(plain(issue)), 200)}${issue.line ? L({ ko: ` (${stringify(issue.line)}행)`, en: ` (line ${stringify(issue.line)})` }) : ""}${issue.match ? ` 「${clip(issue.match, 80)}」` : ""}${issue.suggest ? ` → ${clip(issue.suggest, 120)}` : ""}` });
      const lines = [
        ...(structure?.issues ?? []).map((issue) => L({ ko: `[구조] ${clip(issue.message, 200)}${issue.path ? ` (${issue.path})` : ""}`, en: `[Structure] ${clip(issue.message, 200)}${issue.path ? ` (${issue.path})` : ""}` })),
        ...gongmun.map((issue) => line(L({ ko: "표기", en: "Notation" }), issue)), ...munche.map((issue) => line(L({ ko: "문체", en: "Style" }), issue)),
      ];
      return {
        content: [{ type: "text", text: [L({ ko: `문서 ${source.path} · 형식 ${format}${structure ? ` · HWPX 구조 ${structure.ok ? "정상" : "문제 있음"}` : " · 구조 검사는 HWPX만 한다"} · 표기 ${gongmun.length}건 · 문체 ${munche.length}건`, en: `Document ${source.path} · Format ${format}${structure ? L({ ko: ` · HWPX 구조 ${structure.ok ? "정상" : "문제 있음"}`, en: ` · HWPX structure ${structure.ok ? L({ ko: "정상", en: "valid" }) : L({ ko: "문제 있음", en: "has issues" })}` }) : L({ ko: " · 구조 검사는 HWPX만 한다", en: " · Structure validation is available for HWPX only" })} · ${gongmun.length} notation issues · ${munche.length} style issues` }), bounded(lines, L({ ko: "항목", en: "items" })), /^hwp/.test(format) ? L({ ko: "저장된 파일을 검사했다. 문서 편집기에서 고치고 아직 저장하지 않은 내용은 들어 있지 않다.", en: "This checked the saved file. Changes made in a document editor and not saved yet are not in it." }) : "", ...unseen].filter(Boolean).join("\n") }],
        structuredContent: { format, ...(structure ? { structureOk: structure.ok === true, structureIssues: structure.issues?.length ?? 0 } : {}), notation: gongmun.length, style: munche.length },
        _meta: resource(source),
      };
    },
  };

  const hostMembers: { -readonly [K in "extractText" | "ownership"]?: AgentCapabilityProvider[K] } = {};
  if (options.extractText) {
    const { extractorVersion, extract } = options.extractText;
    hostMembers.extractText = {
      version: 1,
      extensions: [".hwp", ".hwpx", ".pdf"],
      extractorVersion: { id: extractorVersion.id, engineVersion: extractorVersion.engineVersion, chunkerVersion: extractorVersion.chunkerVersion },
      extract,
    };
  }
  const openPaths = options.openDocumentPaths;
  if (openPaths) {
    hostMembers.ownership = {
      async openDocumentPaths(): Promise<string[]> {
        if (disposed) throw new Error("KorDoc provider has shut down");
        const paths = [...new Set(openPaths().map(normalizeKordocProviderPath))];
        if (paths.length > MAX_OWNERSHIP_PATHS) throw new Error(`Too many open document paths: ${paths.length}`);
        if (paths.some((path) => path.length > MAX_OWNERSHIP_PATH_CHARS)) throw new Error("An open document path is too long");
        return paths;
      },
    };
  }

  return {
    protocol: "agentinterop",
    protocolVersion: 1,
    ...hostMembers,
    async describe() { return descriptor; },
    async callTool(name, args, ctx) {
      try {
        if (disposed) throw new ToolError("DISPOSED", L({ ko: "플러그인이 종료됐다.", en: "The plugin has shut down." }));
        const handler = Object.prototype.hasOwnProperty.call(handlers, name) ? handlers[name] : undefined;
        if (!handler) throw new ToolError("UNKNOWN_TOOL", L({ ko: `알 수 없는 도구다: ${name}`, en: `Unknown tool: ${name}` }));
        const result = await handler(args ?? {});
        if (ctx?.signal?.aborted) throw new ToolError("CANCELLED", L({ ko: "호출이 취소됐다.", en: "The call was cancelled." }));
        return result;
      } catch (error) {
        const known = error instanceof ToolError;
        const code = known ? error.code : "INTERNAL", retryable = known && error.retryable;
        return {
          isError: true,
          content: [{ type: "text", text: known ? error.message : L({ ko: `도구 실행 중 오류: ${error instanceof Error ? error.message : String(error)}`, en: `Error running tool: ${error instanceof Error ? error.message : String(error)}` }) }],
          structuredContent: { code, retryable },
          _meta: { "dev.agentinterop/error": { code, retryable } },
        };
      }
    },
    dispose() { disposed = true; parsed.clear(); },
  };
}
