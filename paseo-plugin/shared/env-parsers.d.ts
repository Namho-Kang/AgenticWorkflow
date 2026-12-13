// AUTO-GENERATED FROM core/ — DO NOT EDIT DIRECTLY. Run `node scripts/sync-core.mjs`.
export interface KiroModelsParseResult {
  models: string[];
  defaultModel: string | null;
}

export interface ParsedAgentFileMeta {
  name: string | null;
  description: string | null;
  model: string | null;
}

export interface WorkspaceListAccumulator {
  assignees: string[];
  variables: string[];
  variableOptions: Record<string, string[]>;
}

export declare function dedupeStringList(items: unknown[]): string[];
export declare function parseKiroListModelsOutput(rawOutput: string): KiroModelsParseResult;
export declare function parseFrontmatter(mdText: string): Record<string, string>;
export declare function parseAgentFileMeta(
  content: string,
  filename: string,
): ParsedAgentFileMeta;
export declare function cleanWorkspaceVarName(raw: unknown): string;
export declare function parseWorkspaceListFile(
  rawText: string,
  filePathOrExt: string,
  kind: "config" | "assignees" | "variables",
  acc?: WorkspaceListAccumulator,
): boolean;
