const DOCUMENT_TYPES = new Set(["hwp", "hwpx", "hwpml", "hml", "pdf", "docx"]);

export function canCheckNotation(extension: string): boolean {
  return extension.toLowerCase() === "md" || DOCUMENT_TYPES.has(extension.toLowerCase());
}

export function canExtractTables(extension: string): boolean {
  return DOCUMENT_TYPES.has(extension.toLowerCase());
}

export function canCompareDocuments(extensions: readonly string[]): boolean {
  return extensions.length === 2 && extensions.every(canExtractTables);
}

export function showHwpxExport(extension: string, exporterEnabled: boolean): boolean {
  return extension.toLowerCase() === "md" && !exporterEnabled;
}
