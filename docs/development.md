# fxshell 开发与设计指南

fxshell 是从[上游项目](https://github.com/Max0897/FineShell)派生的桌面客户端。它把界面与持久化偏好放在 React 一侧，把连接、文件操作、凭据和进程生命周期放在 Rust 一侧。两端通过带版本的 Tauri 命令和事件通信。

## 从需求找到入口

| 要改的内容 | 先读 | 设计约束 |
| --- | --- | --- |
| 主窗口、设置和快捷键窗口 | `src/main.tsx`、`src/window-view.ts`、`src/app-window-actions.tsx`、`src-tauri/src/native_menu.rs` | 按窗口标签选择页面，复用辅助窗口。检查三个平台的窗口配置和权限。 |
| 工作区分栏、标题和标签 | `src/App.tsx`、`src/components/AppWorkspaceLayout.tsx`、`SessionTabs.tsx` | App 组合各面板并协调数据。布局接收 React 节点和回调。首页固定，会话 ID 独立于标签顺序。 |
| 终端与 SSH | `src/hooks/useTerminalSessions.ts`、`src/components/TerminalView.tsx`、`src-tauri/src/ssh/` | Hook 管理打开、关闭、重连和选中。TerminalView 持有 xterm 实例。Rust 工作线程处理终端通道、网格调整、探测和转发。 |
| SFTP 与传输 | `src/components/SftpPanel.tsx`、`src/components/sftp/`、`src-tauri/src/sftp/` | 目录通道、上传连接池与独立传输有不同生命周期。目录故障优先在文件面板恢复，避免打断正在使用的 Shell。 |
| AI 侧栏与任务 | `src/hooks/useAiSidebarController.ts`、`src/hooks/useAiRequestOrchestrator.ts`、`src-tauri/src/ai/`、`src-tauri/src/agent/` | 区分模型请求、界面展示和任务状态。沿用提案、审批、执行、验证与恢复流程。 |
| 主机、设置与备份 | `src/app-settings.ts`、`src/config-database.ts`、`src/configuration-mutations.ts`、`src-tauri/src/cloud_backup/` | 读取时校验和补默认值，持久化走统一入口。配置、导出文件和云备份分别维护格式版本。 |

## 沿一条数据流阅读

以打开终端为例，`HostManagerPanel` 调用 `openSession`。Hook 创建会话 ID，读取已知主机信息，通过 `diagnosticInvoke` 调用 `ssh_connect`。Rust 的 `ssh/commands.rs` 登记连接尝试，将阻塞工作交给后台。需要确认指纹时返回状态，前端确认后再连接。工作线程通过 `ssh-output`、`ssh-status` 等事件传递输出和状态。切换标签时，当前 ID 决定哪一个终端可见，以及监控、文件面板和 AI 上下文所对应的主机。

排查类似问题时分别记录会话 ID、连接尝试和面板状态。例如终端仍能输入而目录刷新超时，先查 `sftp_list` 对应的文件通道。SSH 的 TCP 连接正常并不能证明 SFTP 子通道仍可用。

### 前端样式与状态

- 使用严格模式 TypeScript，目标为 ES2020。沿用双引号、分号、两空格缩进和显式类型导入。组件文件用 PascalCase，Hook 以 `use` 开头，通用纯函数模块多用短横线命名。相邻测试用 `.test.ts` 或 `.test.tsx`。
- 组件负责渲染和交互，复用逻辑优先拆入对应领域 Hook。跨面板数据由 App 维护并按会话 ID 索引。用函数式更新处理旧状态，用 ref 持有 xterm、计时器、请求标记等跨回调对象。考虑 React StrictMode 的重复挂载与清理。
- 保持 Arco Design 的菜单、按钮、弹窗、提示和现有图标风格。样式按功能写入 `src/styles/`，由 `src/App.css` 聚合。沿用浅色和深色主题变量。图标按钮补充中文可访问名称，保留键盘操作和焦点反馈。
- 标签拖动只改变会话数组顺序。使用稳定 React key，保留原终端、输入和活动会话。将右键菜单包在整个可拖动标签外层，避免弹出层的指针事件经 React 组件树传给标签并触发指针捕获。Tauri 原生文件拖放仍服务于 SFTP。
- SFTP 自动刷新使用全局 `defaultKeepAliveIntervalSeconds`，只读取当前可见会话的目录。自动刷新沿用目录请求标记，已有请求时跳过，手动导航优先。成功时只替换文件列表，保留路径编辑和访问历史。会话、目录或间隔变化时清理计时器并忽略旧结果。
- SSH 状态提示和重连按钮由主终端统一展示。终端、监控和 SFTP 通过 `isTerminalSessionInterrupted` 判断断开、失败及重连状态，后两个面板仅置灰并禁用。区分正常退出与网络中断时，用 `ssh-status` 的 `recoverable` 决定是否自动重连。SSH 仍可用时，文件通道故障由 SFTP 面板单独恢复。
- 区分键盘焦点、终端网格和历史滚动位置。只有可见且可测量时才调整网格。原来跟随输出的终端应继续跟随，主动查看历史时应保留阅读位置。回滚历史被终端控制序列清除时需要单独处理。

### Rust 与跨端协议

- `src-tauri/src/lib.rs` 负责注册状态、插件和公开命令。现有 SSH、SFTP 模块按 `commands.rs`、`manager.rs`、`session.rs` 划分调用入口、句柄管理与工作循环。领域计算和具体文件操作在各自模块内实现。
- 遵循 rustfmt、snake_case、按需使用 `pub(super)` 和 `pub(crate)`。避免长时间持有状态锁执行网络 I/O。阻塞连接用 `spawn_blocking` 或已有工作线程，命令通过通道分派。关闭和重连时核对本次连接的所有权，旧结果不得清理同 ID 的新连接。
- 以 `protocol/contract.json` 为命令名、事件名和枚举值的共同依据。新增命令同步注册处理器、传输类型与测试。协议变化时核对 Rust 的 `PROTOCOL_VERSION` 和契约版本，启动阶段由 `verifyProtocolVersion` 校验。Rust 常用 `serde(rename_all = "camelCase")` 对齐前端字段。
- 命令边界沿用 `CommandResult` 和结构化错误。部分老命令返回字符串，由 `src/tauri-protocol.ts` 兼容。优先根据错误码区分断线、权限不足和业务冲突。探测可用只读请求，写入一旦发出就不能因网络结果不明而自动重放。
- 密码、口令和 API 密钥由系统凭据库管理。沿用 `src/diagnostics.ts` 与 Rust 的诊断脱敏流程。日志记录操作、会话 ID、时长和失败阶段，避免记录凭据与原始终端内容。

## 分支身份和兼容性

桌面应用标识为 `io.github.zhlio.fxshell`，包名和可执行文件名为 `fxshell`。与上游分开使用本地配置、宿主数据目录和系统凭据。手动导入支持原版导出文件。配置中的密钥引用不包含私钥内容。

### 首次启动迁移

1. 在安装版入口 `src/main.tsx` 先初始化配置，再挂载工作区和设置窗口。Windows 预加载了隐藏的设置窗口。两者通过 Web Locks 协调，共用 `fxshell.config`。有 `primary` 记录时跳过探测。
2. Windows 和 Linux 的 `legacy_import.rs` 在旧应用标识对应的本地数据目录打开隐藏 WebView。由 `src/legacy-migration.ts` 只读访问旧配置库，兼容更早的 localStorage。源窗口只执行读取和回传，避免启动完整应用或初始化新库。
3. 旧配置通过现有校验和默认值处理。只有用户确认后，`legacy_ssh.rs` 才在本机复制配置引用的 SSH 认证资料。托管密钥限于旧应用的 `ssh-keys` 目录。认证资料不进入前端或日志。AI 和云备份的访问密钥不在迁移范围内。
4. 目标库在同一读写事务中再次检查记录，再调用 `add`。区分“没有旧配置”和“读取失败”。后者保留空库供下次启动重试。回归时覆盖同一用户的双窗口竞争、旧库过新、已有目标记录、拒绝复制认证资料以及二次启动。

产品显示名和安装包名统一为 `fxshell`。保留已有云备份路径、主题 ID 和 Shell 集成标记的大小写，确保旧配置可用。Debian 包通过 `Conflicts` 和 `Replaces` 声明替换旧包 `fx-shell`。真实服务器测试读取 `FXSHELL_LIVE_*` 变量。读取旧数据用到的标识集中在 `src/legacy-storage.ts` 和 `src-tauri/src/legacy_storage.rs`。更新通道目前停用，发布配置见 [发布流水线](release-pipeline.md)。

## 开发和验证

使用 CI 对应的 Bun 1.3.11、Rust stable 与 Clippy。Ubuntu 开发库清单见 [CI](../.github/workflows/ci.yml)，安装包依赖见 [发布工作流](../.github/workflows/release.yml)。

```bash
bun install --frozen-lockfile
bun run tauri dev
```

`bun run dev` 可单独预览前端，完整的系统调用和 SSH 会话依赖 Tauri。调试局部改动时先运行相邻测试，例如标签与 SFTP。

```bash
bun test src/components/SessionTabs.test.tsx src/hooks/useTerminalSessions.test.tsx
bun test src/components/SftpPanel.test.tsx
cargo test --manifest-path src-tauri/Cargo.toml --locked sftp::
```

提交前运行全量验证。内存有限时可在当前终端设置 `CARGO_BUILD_JOBS=4` 和 `CARGO_PROFILE_DEV_DEBUG=0`。

```bash
bun run check
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
cargo test --manifest-path src-tauri/Cargo.toml --locked
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --all-features --locked -- -D warnings
```

Bun 组件测试使用 happy-dom，适合验证回调、状态、无障碍名称与错误反馈。真实尺寸、滚动和指针捕获应补浏览器回放。Windows 交付前在 WebView2 检查标签左右移动、后台恢复、终端连续输出、主动查看历史、远程 TUI 重绘及文件通道过期后的目录刷新。用独立本地服务模拟超时和断线时，同时检查取消、主机指纹和写入次数。

### 在 Ubuntu 上构建 Windows x64 测试包

正式发布沿用 Windows 工作流。本地交叉构建使用 MinGW 和 NSIS，生成未签名的安装包。除了前面的依赖，Ubuntu 24.04 还需要 `g++-mingw-w64-x86-64-posix`、`nsis` 和 `jq`。在仓库根目录运行以下命令。

```bash
rustup target add x86_64-pc-windows-gnu
mkdir -p /tmp/FXShell
(
  set -e
  work="$(mktemp -d /tmp/FXShell/build.XXXXXXXX)"
  trap 'rm -rf -- "$work"' EXIT
  export TMPDIR="$work" TMP="$work" TEMP="$work"
  scripts/build-windows-gnu.sh
)
```

本机交付的安装包和 SHA-256 校验文件放在 `/tmp/FXShell/`，旧包归入 `previous/`。测试和解包也在该路径下创建独立的临时目录，结束后清理，保留交付文件。

脚本使用 Rust 自带的 LLD 链接 Windows x64 程序。Ubuntu 24.04 的旧版 GNU ld 会给 Rust 1.101 生成的部分线程局部存储偏移添加错误的 `HIGHLOW` 重定位。Windows 将程序加载到其他地址时，这些偏移会被改写，进程可能在进入 `main` 前发生 `0xC0000005` 访问异常。脚本保留 ASLR，并在生成 NSIS 安装包之前运行 `scripts/check-windows-gnu.sh`，检查 x64、地址随机化和重定位类型。

安装包默认位于 `src-tauri/target/x86_64-pc-windows-gnu/release/bundle/nsis/`。可对解压出的主程序再次运行 `scripts/check-windows-gnu.sh /path/to/fxshell.exe`。NSIS 引导程序本身是 32 位。

用 7-Zip 测试并解压安装包，检查 `fxshell.exe` 和 `WebView2Loader.dll` 均为 x64。DLL 应与构建目录中的文件逐字节一致。Tauri 打包时会将程序中的 `__TAURI_BUNDLE_TYPE_VAR_UNK` 改成 `__TAURI_BUNDLE_TYPE_VAR_NSS`，未签名测试包的其余字节应一致。最后在 Windows 上验证首次启动和实际连接。
