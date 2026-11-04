export interface AssetGroup {
  id: string;
  from: string;
  to: string;
  extensions: string[];
  fileMode: number;
  dirMode: number;
  consumer: string;
}
export interface RootRuntimeFile {
  path: string;
  consumer: string;
  validate?: string;
}
export interface AssetDiff {
  missing: string[];
  changed: string[];
  extra: string[];
}
export interface AssetReport {
  ok: boolean;
  problems: string[];
  groups: (AssetDiff & { id: string; expected: number; actual: number })[];
  rootFiles: { path: string; present: boolean }[];
  uncovered: string[];
}
export const ASSET_MANIFEST: AssetGroup[];
export const ROOT_RUNTIME_FILES: RootRuntimeFile[];
export function inventory(dir: string, extensions: string[]): Map<string, string>;
export function diffAssets(expected: Map<string, string>, actual: Map<string, string>): AssetDiff;
export function uncoveredAssets(repo: string): string[];
export function verifyAssets(repo: string): AssetReport;
