# FXShell 开发约定

本仓库维护 zhlio/FXShell。接手任务时先读 [开发与设计指南](docs/development.md)，再看目标模块及相邻测试。以代码和用户本次需求为准。

## 修改路径

- 先找到状态的持有者。工作区编排在 `src/App.tsx`，复用布局在 `AppWorkspaceLayout`，交互放到对应组件或 Hook，可单测的计算放到同领域的 TypeScript 模块。
- 前端使用严格 TypeScript、React 函数组件、Arco Design 和现有主题变量。遵循同目录的命名与格式，保留中文界面文案和英文测试描述。
- 后端从 `src-tauri/src/lib.rs` 找到命令入口。复用已有 manager、工作线程、事件与错误处理。跨端改动同步检查 `protocol/contract.json`、`src/tauri-protocol.ts`、`src-tauri/src/protocol.rs` 和两端契约测试。
- 会话、异步请求、窗口和传输均按稳定 ID 区分。清理监听、定时器与后台任务，防止迟到结果覆盖新状态。保留主机指纹验证、系统凭据库和现有审批流程。
- 产品名为 FXShell，应用标识为 `io.github.zhlio.fxshell`。保持自动更新停用，除非任务明确要求恢复。旧数据标识只用于读取兼容。Windows x64 交叉构建使用 `scripts/build-windows-gnu.sh`，打包前验证地址随机化与重定位表。
- 维护首启迁移时保留旧版源记录和 FXShell 已有配置。认证资料只在用户确认后由本机后端复制。测试使用隔离的样例数据。

## 交付前

- 在功能分支上开发。修复缺陷时先建立可重复用例，优先运行相邻测试。面向用户的变化记入 `CHANGELOG.md` 的 Unreleased，版本号由发布流程管理。
- 主要验证命令为 `bun run check`、`cargo test --manifest-path src-tauri/Cargo.toml --locked` 和 `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --all-features --locked -- -D warnings`。Rust 改动也检查 rustfmt。
- 涉及实际布局、拖动或终端滚动时，用真实浏览器或桌面 WebView 验证。报告实测平台、覆盖范围和未验证场景。真实服务器测试需有明确的测试目标与授权。
