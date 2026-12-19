import { Component, ItemView, MarkdownRenderer, MarkdownView, Notice, TFile, type ViewStateResult, type WorkspaceLeaf } from "obsidian";
import { preciseDocumentFormat, runDocumentTool, type ToolRequest, type ToolResult } from "./document-tools";
import { blocksToMarkdown, type DiffResult, type ValidateResult } from "./engine";
import { L } from "./locale";
import { checkedLine, comparisonGroups, isResultAction, lintGroups, oncePerResult, tableRows, type ComparisonRow, type FindingRow, type ResultAction, type TableRow } from "./result-model";
import { askPassword, readToolPath, type ToolModalHost } from "./tool-modal";

export const RESULT_VIEW_TYPE = "kordoc-result-view";

export interface ResultTarget {
  action: ResultAction;
  paths: string[];
  external?: { name: string; buffer: ArrayBuffer };
  externalIsNew?: boolean;
  pages?: string;
  tableIndex?: number;
}

type ResultViewHost = Pick<ToolModalHost, "resolveParseOptions"> & {
  saveToolResult(name: string, action: ResultAction | "validate", result: ToolResult): Promise<{ reportPath: string }>;
};
type Report = { action: ResultAction | "validate"; result: ToolResult };
type CopySection = string | (() => string);

function structureTitle() {
  return L({ ko: "HWPX 구조", en: "HWPX structure" });
}

function title(action: ResultAction) {
  switch (action) {
    case "lint": return L({ ko: "표기 점검", en: "Check notation" });
    case "compare": return L({ ko: "두 문서 비교", en: "Compare two documents" });
    case "tables": return L({ ko: "표 꺼내기", en: "Extract tables" });
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function reportData<T>(result: ToolResult | undefined): T | undefined {
  return (result?.report as { result: T } | undefined)?.result;
}

function dimensions(table: { rows: number; cols: number; firstRow: string[] }): string {
  const size = L({ ko: `${table.rows}행 ${table.cols}열`, en: `${table.rows} rows × ${table.cols} columns` });
  const firstRow = table.firstRow.join(" · ");
  return firstRow.trim() ? `${size} · ${firstRow}` : size;
}

function tableLabel(table: TableRow): string {
  const label = L({ ko: `표 ${table.index}`, en: `Table ${table.index}` });
  const page = table.page === undefined ? "" : L({ ko: `${table.page}쪽 · `, en: `p. ${table.page} · ` });
  return `${label} · ${page}${dimensions(table)}`;
}

function renderRows<T>(container: HTMLElement, rows: readonly T[], render: (parent: HTMLElement, row: T) => void) {
  if (!rows.length) {
    container.createEl("p", { text: L({ ko: "없음", en: "None" }) });
    return;
  }
  let offset = 0;
  const more = container.createEl("button");
  const append = () => {
    const batch = container.createDiv();
    container.insertBefore(batch, more);
    for (const row of rows.slice(offset, offset + 100)) render(batch, row);
    offset += 100;
    const remaining = rows.length - offset;
    if (remaining > 0) more.setText(L({ ko: `더 보기 (${remaining}개 남음)`, en: `Show more (${remaining} remaining)` }));
    else more.remove();
  };
  more.addEventListener("click", append);
  append();
}

function disclosure(container: HTMLElement, label: string, render: (parent: HTMLElement) => void) {
  const details = container.createEl("details");
  details.createEl("summary", { text: label });
  const expand = () => {
    if (!details.open) return;
    details.removeEventListener("toggle", expand);
    render(details.createDiv({ cls: "kordoc-result-rows" }));
  };
  details.addEventListener("toggle", expand);
}

export class KordocResultView extends ItemView {
  private target?: ResultTarget;
  private generation = 0;
  private passwordPrompt?: AbortController;
  private renderedMarkdown?: Component;

  constructor(leaf: WorkspaceLeaf, private readonly host: ResultViewHost) {
    super(leaf);
  }

  getViewType() { return RESULT_VIEW_TYPE; }
  getDisplayText() { return L({ ko: "문서 도구 결과", en: "Document tool results" }); }
  getIcon() { return "file-check"; }

  getState() {
    const target = this.target;
    if (!target || target.external || !target.paths.every((path) => this.app.vault.getAbstractFileByPath(path) instanceof TFile)) return {};
    return { action: target.action, paths: [...target.paths] };
  }

  async setState(state: unknown, result: ViewStateResult) {
    this.invalidate();
    const saved = state as Partial<ResultTarget> | undefined;
    this.target = undefined;
    if (isResultAction(saved?.action) && Array.isArray(saved.paths) &&
        saved.paths.length === (saved.action === "compare" ? 2 : 1) &&
        saved.paths.every((path) => typeof path === "string" && path.length > 0)) {
      this.target = { action: saved.action, paths: [...saved.paths] };
    }
    this.draw();
    await super.setState(state, result);
  }

  async onClose() {
    this.invalidate();
    this.target = undefined;
    this.clearContent();
  }

  invalidate() {
    this.generation++;
    this.passwordPrompt?.abort();
    this.passwordPrompt = undefined;
  }

  show(target: ResultTarget, password?: string, editorText?: string) {
    this.invalidate();
    this.target = target;
    this.app.workspace.requestSaveLayout();
    void this.run(password, editorText);
  }

  private clearContent() {
    if (this.renderedMarkdown) this.removeChild(this.renderedMarkdown);
    this.renderedMarkdown = undefined;
    this.contentEl.empty();
  }

  private draw(ran = false) {
    this.clearContent();
    this.contentEl.addClass("kordoc-result-view");
    const target = this.target;
    if (!target) return;
    const { action, paths, external, externalIsNew } = target;
    this.contentEl.createEl("h4", { text: title(action) });
    const names = this.contentEl.createDiv({ cls: "kordoc-result-targets" });
    const name = (path: string, override?: string) => names.createSpan({ text: override ?? path.split("/").pop(), attr: { title: override ?? path } });
    if (action === "compare") names.createSpan({ text: L({ ko: "구: ", en: "Old: " }) });
    name(paths[0], externalIsNew ? undefined : external?.name);
    if (action === "compare") {
      names.createSpan({ text: L({ ko: " → 신: ", en: " → New: " }) });
      name(paths[1] ?? "", externalIsNew ? external?.name : undefined);
    }
    const buttons = this.contentEl.createDiv({ cls: "kordoc-result-actions" });
    buttons.createEl("button", { text: L({ ko: "다시 실행", en: "Run again" }) }).onclick = () => void this.run();
    if (ran && action === "compare" && (paths[0] || external && !externalIsNew) && (paths[1] || external && externalIsNew)) {
      buttons.createEl("button", { text: L({ ko: "구·신 바꾸기", en: "Swap old and new" }) }).onclick = () => {
        this.show({ ...target, paths: [paths[1], paths[0]], externalIsNew: external ? !externalIsNew : undefined });
      };
    }
    return {
      buttons,
      names: names.textContent ?? "",
      body: this.contentEl.createDiv(),
      status: this.contentEl.createDiv({ cls: "kordoc-result-status", attr: { role: "status" } }),
    };
  }

  private async run(password?: string, editorText?: string) {
    const target = this.target;
    if (!target) return;
    this.invalidate();
    const generation = this.generation;
    const current = () => generation === this.generation;
    const ui = this.draw(true)!;
    ui.status.setText(L({ ko: "처리 중…", en: "Processing…" }));
    const { action, paths, external, externalIsNew, pages, tableIndex } = target;
    const reports: Report[] = [];
    const errors: { label: string; message: string }[] = [];
    const markdown: CopySection[] = [`# ${title(action)}`, ui.names];
    let name = paths[0];
    try {
      const source = external && !externalIsNew ? {
        ...external,
        markdown: /\.md$/i.test(external.name) ? new TextDecoder().decode(external.buffer) : undefined,
      } : await readToolPath(this.app, paths[0], editorText);
      if (!current()) return;
      name = source.name;
      const vaultMarkdown = !external && source.markdown !== undefined;
      const issues = action === "lint" && this.checkStructure(source.buffer, current);
      let tables: TableRow[] = [];
      let result: ToolResult | undefined;
      const calculate = async (openingPassword?: string) => {
        const second = action === "compare"
          ? externalIsNew ? external?.buffer : paths[1] ? (await readToolPath(this.app, paths[1])).buffer : undefined
          : undefined;
        if (!current()) return;
        const options = { ...this.host.resolveParseOptions().options, ...(pages === undefined ? {} : { pages }), password: openingPassword };
        const request: ToolRequest = { action, ...source, second, tableIndex, options };
        return runDocumentTool(request, action === "tables" ? (raw, index, origin) => {
          if (current()) tables = tableRows(raw, index, origin, blocksToMarkdown);
        } : undefined);
      };
      try {
        try { result = await calculate(password); }
        catch (error) {
          if (!current()) return;
          if (action === "compare" || !(error instanceof Error) || !("code" in error) || error.code !== "ENCRYPTED") throw error;
          const prompt = this.passwordPrompt = new AbortController();
          const answer = await askPassword(this.app, prompt.signal);
          if (!current()) return;
          this.passwordPrompt = undefined;
          if (!answer) throw error;
          result = await calculate(answer);
        }
      } catch (error) { errors.push({ label: title(action), message: errorText(error) }); }
      const structure = issues ? await issues : undefined;
      if (!current()) return;
      if (result) reports.push({ action, result });
      if (structure?.result) reports.push({ action: "validate", result: structure.result });
      if (structure?.error !== undefined) errors.push({ label: structureTitle(), message: structure.error });
      if (action === "lint") {
        this.drawLint(ui.body, markdown, result, structure?.result, vaultMarkdown ? { path: paths[0], checked: source.markdown! } : undefined, current);
      } else if (action === "compare" && result) {
        this.drawComparison(ui.body, markdown, reportData<DiffResult>(result)!);
      } else if (action === "tables" && result) {
        this.drawTables(ui.body, markdown, tables, external ? "" : paths[0]);
      }
    } catch (error) { errors.push({ label: title(action), message: errorText(error) }); }
    if (!current()) return;
    ui.status.empty();
    for (const { label, message } of errors) {
      ui.body.createEl("h5", { text: label });
      ui.body.createEl("p", { text: message });
      markdown.push(`## ${label}\n\n${message}`);
    }
    if (action === "compare" && errors.length) {
      const hint = L({ ko: "암호가 있는 문서는 문서 도구 창에서 암호를 넣어 비교할 수 있습니다.", en: "You can compare password-protected documents by entering a password in the document tools dialog." });
      ui.body.createEl("p", { text: hint });
      markdown.push(hint);
    }
    if (reports.length) {
      this.addSave(ui.buttons, ui.status, name, reports, current);
      ui.buttons.createEl("button", { text: L({ ko: "복사", en: "Copy" }) }).onclick =
        () => void this.copy(markdown.map((part) => typeof part === "string" ? part : part()).join("\n\n"), current);
    }
  }

  private async checkStructure(buffer: ArrayBuffer, current: () => boolean): Promise<{ result?: ToolResult; error?: string }> {
    try {
      if (await preciseDocumentFormat(buffer) === "hwpx" && current()) return { result: await runDocumentTool({ action: "validate", name: "", buffer }) };
      return {};
    } catch (error) { return { error: errorText(error) }; }
  }

  private drawLint(
    body: HTMLElement, markdown: CopySection[], lint: ToolResult | undefined, validate: ToolResult | undefined,
    note: { path: string; checked: string } | undefined, current: () => boolean,
  ) {
    const groups = lintGroups(reportData(lint), reportData<ValidateResult>(validate), !!note);
    const none = L({ ko: "없음", en: "None" });
    const display = (label: string, findings: FindingRow[]) => {
      const heading = L({ ko: `${label} ${findings.length}건`, en: `${label} (${findings.length})` });
      const rowText = (row: FindingRow) => [row.line === undefined ? "" : L({ ko: `${row.line}줄`, en: `Line ${row.line}` }), row.message, row.match, row.suggest].filter(Boolean).join(" · ");
      markdown.push(() => `## ${heading}\n\n${findings.map((row) => `- ${rowText(row)}`).join("\n") || none}`);
      disclosure(body, heading, (rows) => renderRows(rows, findings, (parent, row) => {
        const line = row.line;
        if (note && line !== undefined) {
          const button = parent.createEl("button", { cls: "kordoc-result-finding", text: rowText(row) });
          button.onclick = (event) => void this.jumpToLine(note, line, event.ctrlKey || event.metaKey, current).catch((error) => {
            if (current()) new Notice(errorText(error));
          });
        } else parent.createEl("p", { text: rowText(row) });
      }));
    };
    if (validate) display(structureTitle(), groups.structure);
    if (lint) {
      display(L({ ko: "표기", en: "Notation" }), groups.notation);
      display(L({ ko: "문체", en: "Style" }), groups.style);
    }
  }

  private async jumpToLine(note: { path: string; checked: string }, line: number, newTab: boolean, current: () => boolean) {
    const { workspace, vault } = this.app;
    const file = vault.getAbstractFileByPath(note.path);
    const existing = workspace.getLeavesOfType("markdown").find(({ view }) => view instanceof MarkdownView && view.file === file && view.editor);
    const editor = existing?.view instanceof MarkdownView ? existing.view.editor : undefined;
    const value = file instanceof TFile ? editor?.getValue() ?? await vault.cachedRead(file) : undefined;
    if (!current()) return;
    const targetLine = value === undefined ? undefined : checkedLine(note.checked, value, line);
    const changed = () => new Notice(L({ ko: "점검 뒤 노트가 바뀌었습니다. 다시 실행하세요.", en: "The note changed after the check. Run it again." }));
    if (!(file instanceof TFile) || targetLine === undefined) { changed(); return; }
    const leaf = newTab ? workspace.getLeaf("tab") : existing ?? workspace.getLeaf(false);
    if (!(leaf.view instanceof MarkdownView) || leaf.view.file !== file || leaf.view.getMode() !== "source") {
      await leaf.openFile(file, { state: { mode: "source" } });
    }
    if (!current() || !(leaf.view instanceof MarkdownView)) return;
    if (leaf.view.editor.getValue() !== note.checked) { changed(); return; }
    workspace.setActiveLeaf(leaf, { focus: true });
    const cursor = { line: targetLine, ch: 0 };
    leaf.view.editor.setCursor(cursor);
    leaf.view.editor.scrollIntoView({ from: cursor, to: cursor }, true);
  }

  private drawComparison(body: HTMLElement, markdown: CopySection[], diff: DiffResult) {
    const groups = comparisonGroups(diff);
    const labels = {
      added: L({ ko: "추가", en: "Added" }),
      removed: L({ ko: "삭제", en: "Removed" }),
      modified: L({ ko: "수정", en: "Modified" }),
      unchanged: L({ ko: "그대로", en: "Unchanged" }),
    };
    const counts = (["added", "removed", "modified", "unchanged"] as const).map((key) => `${labels[key]} ${diff.stats[key]}`).join(" · ");
    body.createEl("p", { text: counts });
    markdown.push(counts);
    const text = (row: { before?: string; after?: string }) =>
      row.before !== undefined && row.after !== undefined ? `${row.before} → ${row.after}` : row.before ?? row.after ?? "";
    const cellText = (cell: NonNullable<ComparisonRow["cells"]>[number]) =>
      L({ ko: `${cell.row}행 ${cell.col}열 · ${labels[cell.type]} · ${text(cell)}`, en: `Row ${cell.row}, column ${cell.col} · ${labels[cell.type]} · ${text(cell)}` });
    for (const key of ["added", "removed", "modified"] as const) {
      const label = `${labels[key]} ${diff.stats[key]}`;
      const rows = groups[key];
      const blockText = (row: ComparisonRow) => [text(row), row.table && dimensions(row.table)].filter(Boolean).join(" · ");
      markdown.push(() => `## ${label}\n\n${rows.map((row) => {
        const head = blockText(row);
        const cells = row.cells?.map((cell) => `- ${cellText(cell)}`).join("\n");
        return [head && `- ${head}`, cells].filter(Boolean).join("\n");
      }).join("\n") || L({ ko: "없음", en: "None" })}`);
      disclosure(body, label, (container) => renderRows(container, rows, (parent, row) => {
        const item = parent.createDiv({ cls: "kordoc-result-comparison" });
        const summary = blockText(row);
        if (summary) item.createEl("p", { text: summary });
        if (row.cells) renderRows(item, row.cells, (cells, cell) => cells.createEl("p", { text: cellText(cell) }));
      }));
    }
  }

  private drawTables(body: HTMLElement, markdown: CopySection[], tables: TableRow[], sourcePath: string) {
    const label = L({ ko: `표 ${tables.length}개`, en: `Tables (${tables.length})` });
    markdown.push(`## ${label}`, () => tables.map((table) => `### ${tableLabel(table)}\n\n${table.markdown}`).join("\n\n"));
    const component = this.renderedMarkdown = this.addChild(new Component());
    disclosure(body, label, (container) => renderRows(container, tables, (parent, table) => {
      disclosure(parent, tableLabel(table), (content) => {
        content.createEl("button", { text: L({ ko: "Markdown 표 복사", en: "Copy Markdown table" }) }).onclick =
          () => void this.copy(table.markdown, () => this.renderedMarkdown === component);
        const rendered = content.createDiv({ cls: "kordoc-result-table" });
        void MarkdownRenderer.render(this.app, table.markdown, rendered, sourcePath, component).catch((error) => rendered.setText(errorText(error)));
      });
    }));
  }

  private addSave(buttons: HTMLElement, status: HTMLElement, name: string, reports: Report[], current: () => boolean) {
    const progress = status.createEl("p");
    const save = oncePerResult(async () => {
      for (const { action, result } of reports) {
        try {
          const { reportPath } = await this.host.saveToolResult(name, action, result);
          if (!current()) continue;
          const link = status.createEl("p").createEl("a", { text: reportPath, attr: { href: reportPath, title: reportPath } });
          link.onclick = (event) => {
            event.preventDefault();
            const file = this.app.vault.getAbstractFileByPath(reportPath);
            if (file instanceof TFile) void this.app.workspace.getLeaf(event.ctrlKey || event.metaKey ? "tab" : false).openFile(file).catch((error) => new Notice(errorText(error)));
          };
        } catch (error) {
          if (current()) status.createEl("p", { text: `${action === "validate" ? structureTitle() : title(action)} · ${errorText(error)}` });
        }
      }
    });
    const button = buttons.createEl("button", { text: L({ ko: "노트로 저장", en: "Save to note" }) });
    button.onclick = () => {
      button.disabled = true;
      const pending = save();
      if (!pending) return;
      progress.setText(L({ ko: "저장 중…", en: "Saving…" }));
      void pending.finally(() => progress.remove());
    };
  }

  private async copy(markdown: string, current: () => boolean) {
    try {
      await navigator.clipboard.writeText(markdown);
      if (current()) new Notice(L({ ko: "복사했습니다.", en: "Copied." }));
    } catch (error) {
      if (current()) new Notice(errorText(error));
    }
  }
}
