# 发布流水线

fxshell 将版本准备与跨平台构建拆成两个 GitHub Actions 工作流：

1. `Prepare Release` 根据 `patch`、`minor` 或 `major` 自动升级所有版本文件。
2. 工作流将 `CHANGELOG.md` 的 `Unreleased` 内容归档到新版本，并创建 `fix/release-vX.Y.Z` Pull Request。
3. 发布 PR 合并到 `main` 后，`Release` 自动校验版本和发布说明并创建 Draft Release。
4. 工作流并行构建 macOS、Linux 和 Windows 安装包。
5. 所有平台构建成功后，工作流写入发布说明并公开 GitHub Release。

## 应用内更新已停用

fxshell 仍保留更新协议及相关测试。默认配置没有更新公钥和清单地址。前端跳过启动检查、更新提示和线路测试，Rust 不加载更新和重启插件。发布工作流不上传更新清单或更新签名。

恢复应用内更新时，应先为本仓库配置独立的签名密钥和公钥，再核对 Tauri 的 `plugins.updater`、`bundle.createUpdaterArtifacts`、窗口重启权限、Rust 端下载地址限制及工作流中的清单生成和校验。确认全部目标平台的签名验证通过后再开放客户端入口。

## GitHub 配置

工作流使用仓库提供的 `GITHUB_TOKEN` 创建发布 PR、Release 和构建产物，无需额外访问令牌。

仓库的 Actions 设置需要允许 GitHub Actions 创建 Pull Request。`main` 分支保护继续负责审核发布 PR，工作流不会直接向 `main` 提交。

## 日常准备

开发过程中只需将面向用户的变更记录到 `CHANGELOG.md` 顶部的 `Unreleased` 区域，不要提前修改应用版本或创建版本标签。

## Git 提交范围

GitHub 文件列表显示最近修改该路径的提交标题。每次提交用一句中文说明改了什么。例如分别提交“支持拖动 Shell 标签排序”“修复 Windows x64 启动崩溃”和“补充 Windows 交叉构建说明”。同一功能的前后端改动和回归测试可以一起提交。合并时保留不同主题的提交，避免把它们压成一条发布摘要。

功能和修复合入 `main` 后，单独创建标题为 `准备发布 vX.Y.Z` 的发布提交和 PR。发布说明汇总本版变化。版本提交只做下列五个文件的同步和归档。

- `package.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml` 和 `src-tauri/Cargo.lock` 只更新应用版本号。
- `CHANGELOG.md` 将已有的 `Unreleased` 条目归档到新版本。

手动准备时，先用 `git diff --cached` 核对暂存内容和提交标题，再运行 `bun scripts/check-release-commit.ts --staged`。自动准备流程会在提交前运行同一检查。CI 和发布流程对比当前提交和第一父提交，PR 按合并结果相对于目标分支的差异检查。应用版本变化时，混入其他路径或版本文件中的其他配置会导致检查失败。

## 正常发布

1. 在 GitHub Actions 中运行 `Prepare Release`。
2. 选择 `patch`、`minor` 或 `major`。
3. 检查工作流创建的发布 PR，确认版本和更新日志后合并。
4. 合并会自动触发 `Release`；所有平台构建通过后 Release 自动公开。

本地可以使用 `bun run release:prepare -- patch` 验证版本准备脚本。该命令会直接修改当前工作区，因此只能在干净的非 `main` 分支执行。

## 手动恢复

正常流程不需要手动创建 tag。自动发布未触发时，可以在 GitHub Actions 中从 `main` 手动运行 `Release` 并填写与应用版本一致的 `vX.Y.Z`；发布提交必须属于 `main`。

## 失败重试

- `Prepare Release` 失败：修正 `Unreleased` 内容或清理同名远程分支后重新运行。
- 创建发布 PR 失败：确认仓库已允许 GitHub Actions 创建 Pull Request；工作流推送的发布分支可用于手动创建 PR。
- 单个平台偶发失败：在 GitHub Actions 中重跑失败任务。
- 发布构建失败：修复后发布新版本；未公开的 Draft Release 可以手动删除。
