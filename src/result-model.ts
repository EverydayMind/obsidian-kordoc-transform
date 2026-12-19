import type { CellDiff, DiffResult, IRBlock, IRTable, ValidateResult } from "./engine";

export type ResultAction = "lint" | "compare" | "tables";

export function isResultAction(action: unknown): action is ResultAction {
  return action === "lint" || action === "compare" || action === "tables";
}

export function orderComparison<T extends { path: string; stat: { mtime: number } }>(first: T, second: T): [T, T] {
  const order = first.stat.mtime - second.stat.mtime || first.path.localeCompare(second.path, "ko");
  return order <= 0 ? [first, second] : [second, first];
}

export interface FindingRow {
  message: string;
  match: string;
  suggest?: string;
  line?: number;
}

export function lintGroups(
  lint: { gongmun: FindingRow[]; munche: FindingRow[] } | undefined,
  structure: ValidateResult | undefined,
  vaultMarkdown: boolean,
) {
  const findings = (rows: FindingRow[] = []): FindingRow[] => rows.map(({ message, match, suggest, line }) => ({
    message, match, ...(suggest === undefined ? {} : { suggest }), ...(vaultMarkdown && line !== undefined ? { line } : {}),
  }));
  return {
    structure: structure?.issues.map(({ path, message }): FindingRow => ({ message, match: path ?? "" })) ?? [],
    notation: findings(lint?.gongmun),
    style: findings(lint?.munche),
  };
}

export function checkedLine(checked: string, current: string, line: number): number | undefined {
  return checked === current && Number.isInteger(line) && line >= 1 ? line - 1 : undefined;
}

function tableSummary(table: IRTable) {
  return { rows: table.rows, cols: table.cols, firstRow: (table.cells[0] ?? []).map((cell) => cell.text) };
}

export interface ComparisonRow {
  before?: string;
  after?: string;
  cells?: (CellDiff & { row: number; col: number })[];
  table?: ReturnType<typeof tableSummary>;
}

export function comparisonGroups(diff: DiffResult) {
  const groups: Record<"added" | "removed" | "modified", ComparisonRow[]> = { added: [], removed: [], modified: [] };
  for (const { type, before, after, cellDiffs } of diff.diffs) {
    if (type === "unchanged") continue;
    const cells = cellDiffs?.flatMap((row, r) => row.flatMap((cell, c) => cell.type === "unchanged" ? [] : [{ ...cell, row: r + 1, col: c + 1 }]));
    const table = after?.table ?? before?.table;
    groups[type].push({
      before: before?.text,
      after: after?.text,
      ...(cells?.length ? { cells } : table ? { table: tableSummary(table) } : {}),
    });
  }
  return { ...groups, unchanged: diff.stats.unchanged };
}

export interface TableSource {
  table?: IRTable;
  page?: number;
}

export type TableOrigin = "extractTables" | "collectTableBlocks";

export function tableRows(
  tables: readonly TableSource[], firstIndex: number, origin: TableOrigin,
  serialize: (blocks: IRBlock[]) => string,
) {
  return tables.flatMap(({ table, page }, offset) => table ? [{
    index: firstIndex + offset,
    // extractTables substitutes 1 for missing page numbers.
    ...(origin === "collectTableBlocks" && Number.isInteger(page) ? { page } : {}),
    ...tableSummary(table),
    markdown: serialize([{ type: "table", table }]),
  }] : []);
}

export type TableRow = ReturnType<typeof tableRows>[number];

export function oncePerResult<T>(save: () => Promise<T>): () => Promise<T> | undefined {
  let attempted = false;
  return () => {
    if (attempted) return;
    attempted = true;
    return save();
  };
}
