import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  readJsonVersion,
  updateCargoLockVersion,
  updateCargoPackageVersion,
} from "./prepare-release";

const TAURI_CONFIG = "src-tauri/tauri.conf.json";
const JSON_FILES = ["package.json", TAURI_CONFIG];
const CARGO = "src-tauri/Cargo.toml";
const LOCK = "src-tauri/Cargo.lock";
const RELEASE_FILES = [...JSON_FILES, CARGO, LOCK, "CHANGELOG.md"];

type ReadFile = (path: string) => string;

export function checkReleaseCommit(
  paths: string[],
  before: ReadFile,
  after: ReadFile,
) {
  if (!paths.includes(TAURI_CONFIG)) return false;
  const previous = readJsonVersion(before(TAURI_CONFIG), TAURI_CONFIG);
  const version = readJsonVersion(after(TAURI_CONFIG), TAURI_CONFIG);
  if (previous === version) return false;

  const extra = paths.filter((path) => !RELEASE_FILES.includes(path));
  if (extra.length) {
    throw new Error(`请将以下改动从发布提交中拆出：${extra.join("、")}`);
  }
  const missing = RELEASE_FILES.filter((path) => !paths.includes(path));
  if (missing.length) {
    throw new Error(`发布提交缺少以下文件的更新：${missing.join("、")}`);
  }

  for (const path of JSON_FILES) {
    const expected = { ...JSON.parse(before(path)), version };
    if (!isDeepStrictEqual(JSON.parse(after(path)), expected)) {
      throw new Error(`发布提交中 ${path} 只能同步版本号到 ${version}`);
    }
  }
  if (after(CARGO) !== updateCargoPackageVersion(before(CARGO), version)) {
    throw new Error(`发布提交中 ${CARGO} 只能同步版本号到 ${version}`);
  }
  if (after(LOCK) !== updateCargoLockVersion(before(LOCK), previous, version)) {
    throw new Error(`发布提交中 ${LOCK} 只能同步版本号到 ${version}`);
  }
  return true;
}

if (import.meta.main) {
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: resolve(import.meta.dir, ".."),
      encoding: "utf8",
    });
  const staged = process.argv[2] === "--staged";
  // A PR merge is compared to the target branch. An empty revision reads the index.
  const base = staged ? "HEAD" : "HEAD^1";
  const tip = staged ? "" : "HEAD";
  try {
    const paths = git(
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      ...(staged ? ["--cached", base] : [base, tip]),
      "--",
    )
      .split("\0")
      .filter(Boolean);
    const isRelease = checkReleaseCommit(
      paths,
      (path) => git("show", `${base}:${path}`),
      (path) => git("show", `${tip}:${path}`),
    );
    if (staged && !isRelease) {
      throw new Error(`暂存区缺少 ${TAURI_CONFIG} 的版本变更`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
