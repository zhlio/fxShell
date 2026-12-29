import { describe, expect, test } from "bun:test";
import { checkReleaseCommit } from "./check-release-commit";

const previous: Record<string, string> = {
  "package.json": '{"name":"fxshell","version":"1.2.3"}',
  "src-tauri/tauri.conf.json": '{"version":"1.2.3","productName":"FXShell"}',
  "src-tauri/Cargo.toml": '[package]\nname = "fxshell"\nversion = "1.2.3"\n',
  "src-tauri/Cargo.lock": '[[package]]\nname = "fxshell"\nversion = "1.2.3"\n',
  "CHANGELOG.md": "## [Unreleased]\n\n- An improvement\n",
};

const release = Object.fromEntries(
  Object.entries(previous).map(([path, contents]) => [
    path,
    contents.replace("1.2.3", "1.2.4").replace("[Unreleased]", "[1.2.4]"),
  ]),
);

function check(files: Record<string, string>, paths = Object.keys(files)) {
  return checkReleaseCommit(paths, (path) => previous[path], (path) => files[path]);
}

describe("release commit scope", () => {
  test("allows the four version updates and changelog together", () => {
    expect(check(release)).toBe(true);
  });

  test("rejects unrelated paths in a version bump and reports their names", () => {
    expect(() =>
      check(release, [...Object.keys(release), "README.md", "src/App.tsx"]),
    ).toThrow(/README.md.*src\/App.tsx/);
  });

  test("rejects configuration changes hidden in the version files", () => {
    expect(() =>
      check({
        ...release,
        "package.json": '{"name":"renamed","version":"1.2.4"}',
      }),
    ).toThrow("package.json");
    expect(() =>
      check({
        ...release,
        "src-tauri/Cargo.lock": release["src-tauri/Cargo.lock"] + "# edit\n",
      }),
    ).toThrow("Cargo.lock");
  });

  test("requires the changelog alongside the version files", () => {
    const paths = Object.keys(release).filter((path) => path !== "CHANGELOG.md");
    expect(() => check(release, paths)).toThrow("CHANGELOG.md");
  });

  test("allows a feature to touch multiple areas without changing the version", () => {
    expect(
      check({
        "src-tauri/tauri.conf.json":
          '{"version":"1.2.3","productName":"Renamed"}',
        "src/App.tsx": "export {}",
      }),
    ).toBe(false);
  });
});
