# Orca Git

在 Orca 主工作区或右侧栏查看代码差异、管理分支和提交历史，以及从同一份工作区里挑出某个会话的改动单独提交。基于 `agy-git` 0.3.0（`ee9d933`）移植，使用 Orca 的 HTML 面板、自定义编辑器、本地 Node Worker 和 MCP。两个项目的设置和会话记录互相独立。

## 从 Orca 插件商店安装

在 [Orca 插件商店](https://orca.dev/plugins/lfzl000/orca-git) 搜索 **Orca Git**，确认发布者为 `lfzl000`，查看权限并安装。需要 Orca 1.4.328 或更新版本、Git 和 PATH 中可用的 Node.js 20+。也可通过 Orca CLI 安装指定版本。

```sh
orca plugin install lfzl000/orca-git@v0.3.0 --json
```

商店版标识为 `lfzl000.git-sessions`。如果已安装本地开发版 `local.git-sessions`，请避免同时启用两个版本，以免重复注册 MCP 和编辑器。

![按会话查看文件改动和代码差异](assets/changes.png)

## 展开到主工作区

在右侧栏选择本地 Git 仓库，点击仓库选择框右边的 **展开**。Orca 会在主工作区打开或复用 Git 标签页，收起右侧栏，保留左侧导航、顶部标签栏和底部状态栏。查看文件差异时，也可直接点差异标题旁的展开图标。

宽屏下，「变更记录」左边列出文件，右边预览差异。拖动分隔线调整宽度，双击恢复默认比例。「Git 总览」可以同时显示分支、提交图和提交详情。点 **在侧栏打开** 会恢复 Git 侧栏，原标签页仍可使用。切回聊天或关闭 Git 标签页即可继续对话。

Orca 的编辑器标签页需要文件。插件会在当前 Git 工作区创建并复用空文件 `.git/Orca Git.orcagit`。如果当前对话没有 Git 工作区，会在所选仓库的工作区打开。对于关联工作树或仅打开仓库子目录的情况，插件使用该目录下的 `.orca-git/Orca Git.orcagit` 和只忽略插件文件的局部 `.gitignore`。这些入口不存放草稿、代码或密钥，也不会出现在 Git 变更中。

## 日常使用

1. 点击 Orca 底部状态栏或右侧栏的 **Orca Git**。面板默认跟随当前工作区。普通聊天没有关联仓库时，在「选择一个仓库」中选择已添加到 Orca 的本地项目。手动选择后可从顶部切回「跟随当前工作区」。
2. 在「变更记录」中点文件查看 Diff。部分暂存的文件可以分别查看暂存区和工作区。选择「所选文件」会提交所选文件的完整内容，选择「已暂存」只提交 Git 索引中的内容。
3. 要把同一文件中不同会话的修改拆开，请点会话旁的 **隔离提交**。核对预览中的行和提交说明，点「确认提交」。状态栏入口在能确定当前工作区唯一会话且该会话有改动时会直接尝试打开此预览。打开预览不会提交或推送。
4. 在「Git 总览」中浏览分支、标签、Stash、提交图和单个提交的文件差异。支持创建和切换分支、还原提交、重置和创建标签。面板拉宽后可并排查看分支、历史和详情。拉取与推送需要仓库已配置相应的远程访问权限。

普通提交框中的「快速草稿」使用本地规则。「AI 生成」只回填文字，**「生成并提交」会在生成成功并通过范围检查后执行本地提交**。要先审阅说明，请使用前两项。提交与推送是两个独立操作。

## 用当前 Orca 对话生成提交说明

从 0.2.0 起，默认生成方式是 **Orca 当前对话模型**。之前的「自动选择」配置也会使用此方式。无需另外提供 API 密钥。切换对话模型后，下次生成沿用该对话的选择。

- 在本地 Orca 聊天里打开 Git 面板，选好文件或暂存区，点「AI 生成」。也可以在「隔离提交」中生成，这时模型只看到预览范围内的差异。手动切换仓库不会切换接收请求的聊天。
- Orca 通过当前聊天处理请求，**聊天记录中会出现一条生成请求**。同一工作区有多个聊天时，每次从面板选择目标。忙碌的对话需等当前任务结束，终端 Agent 无法接收此类聊天请求。
- 生成前会保存一份仅当前用户可读的临时快照，包含提交规则、相关文件名和节选的差异。面板通过 Orca CLI 发送请求编号，模型使用 `orca_git.git_commit_context` 读取快照，并通过 `orca_git.set_commit_draft` 回填。旧版工具也能按提示只读打开快照。没有回填工具时，插件只接受该聊天中带有本次快照编号的 JSON 回复。
- 「取消生成」会停止面板等待，已送达的聊天消息仍会保留。超时或取消后，迟到的回复不会自动提交。生成失败时不会改用其他模型或覆盖现有提交说明。
- 请保留当前聊天窗口。若在生成时切换工作区，插件可能要求重新生成。提交阶段会再次核对分支和提交范围。

## 在插件中保存 Gemini API Key 和选择模型

1. 打开 **Orca Git → 设置 → 提交信息生成方式**，选择 **Gemini API**。无需先打开仓库。
2. 在 [Google AI Studio](https://aistudio.google.com/apikey) 创建或复制密钥，粘贴到密码框。已有密钥可直接使用。
3. 在 **Gemini 模型** 中保留「自动（优先 Flash Lite）」，或点击「刷新模型」从 Google 返回的列表中选择。也可以选择「手动填写模型 ID」，支持 `gemini-3.5-flash-lite` 和带 `models/` 前缀的写法。
4. 点击「测试连接」确认实际模型和权限。刷新只查询模型列表，测试只发送一条简短消息，两者都不会发送仓库内容或保存更改。点击「保存」后，生成提交说明将沿用该设置。切回「Orca 当前对话模型」会保留 Gemini 配置。

**自动选择**会实时查询支持 `generateContent` 的模型，优先选择稳定版 Flash Lite，再考虑 Flash，旧版 2.x 排在后面。第一个模型返回 HTTP 404 时，自动模式最多再试一个候选。手动选定模型后，测试和生成都只请求该模型。之前通过 Worker 环境变量 `ORCA_GIT_MODEL` 配置的合法 Gemini 模型会作为初始选择，改选自动并保存即可覆盖。

**排查连接错误**时，先确认模型 ID。Google 返回的列表可能包含当前项目无权调用的型号。例如 [Google 文档](https://ai.google.dev/gemini-api/docs/deprecations) 说明，`gemini-2.5-flash-lite` 目前要求有 Gemini 2.5 的使用记录。遇到 HTTP 404 可改选自动或刷新列表后换一个模型测试。HTTP 403 请检查密钥和项目权限，HTTP 429 请检查配额或稍后重试。

重新打开设置时，输入框只显示保存状态。输入新密钥并保存即可替换。留空保留原密钥。要删除，请点「清除密钥」再点「保存」。如果未保存密钥，插件可使用 Worker 环境里的 `GEMINI_API_KEY`。

密钥保存在 Orca 为本插件提供的加密存储中，由系统密钥环保护。密钥不会写入工程、`state.json`、面板返回值或请求网址。加密存储不可用时会禁用保存和清除。此时仍可使用环境变量。

## 会话归属

插件在本机终端 Agent 报告工具调用前后，结合工作区、终端和会话 ID 记录编辑范围。启用前的修改、手工编辑及无法可靠关联的修改可以通过文件或暂存区提交。原生聊天和部分 Agent 可能没有完整的工具事件。

- 按行拆分使用临时 Git 索引。确认时再次检查分支、HEAD、文件状态和待提交的树。预览失效后需要重新打开。
- 同一行被反复覆盖、多个工具同时写入、文件缺少可靠记录时，插件可能拒绝隔离提交。重命名、部分暂存、非 UTF-8 文本、二进制以及超过 1 MiB 或 2 万行的文件请手动核对。发生冲突、处于游离 HEAD 或正在执行变基等操作时，先处理仓库状态。
- Shell 命令执行期间，其他程序或人同时写入的内容可能无法准确区分。提交前请核对 Diff。需要精确隔离的并行任务适合使用独立 worktree。
- 默认在规则允许时附上 `Orca-Session` 溯源标记。若不希望会话 ID 进入 Git 历史，可在提交框关闭「溯源标记」。

## 从聊天调用 MCP

安装后由 Orca 注册 `orca_git`。已有的 Agent 进程可能要新开会话才能看到新工具。可直接对已连接该服务的 Agent 说：

> 用 orca_git 查看当前仓库的会话改动，预览指定会话的 Diff，只生成草稿，等我确认后再提交。

可通过 `git_status` 查看会话 ID，用 `git_session_preview` 预览，用 `git_session_commit` 提交。普通的 `git_commit` 面向整文件和暂存区。常规仓库操作建议明确提供本地仓库绝对路径 `repoPath`。MCP 客户端给出唯一的本地根目录时可以省略。面板生成请求的 `git_commit_context` 仅需传入其专用的 `requestId`。

对于缺少终端事件的聊天，可由 Agent 按以下顺序标记一组编辑。示例中的路径和返回值应替换为实际值。

```text
git_edit_begin   {"repoPath":"/path/to/repo","files":["src/index.ts"]}
# 保存返回的 sessionId，在五分钟内完成上面列明的文件编辑
git_edit_end     {"repoPath":"/path/to/repo","sessionId":"<sessionId>","title":"修复入口参数"}
git_session_preview {"repoPath":"/path/to/repo","sessionId":"<sessionId>"}
# 核对上一步的 diff 后，再用同一次预览的 token 提交
git_session_commit  {"repoPath":"/path/to/repo","sessionId":"<sessionId>","token":"<token>","message":"fix: 修复入口参数"}
```

每次开始会返回一个新 ID，最多列出 200 个文件。若要放弃记录，调用 `git_edit_end` 时加上 `"cancel":true`，工作区文件会保留。已自动上报事件的终端无需同时手动标记。

## 设置与数据

- 「设置」支持中英文界面，提交规则可来自项目规则文件（如 `AGENTS.md`、`CLAUDE.md`、`GEMINI.md`）、近期提交历史或自定义规则。
- 常规 Git 操作和快速草稿无需 AI 账号。使用 AI 生成会将所选范围的差异、文件名、规则和相关上下文交给所选服务。只有从「设置」手动切换生成方式后，插件才会直接使用 Gemini API、已登录的 `agy` CLI 或兼容 OpenAI Chat Completions 的服务。远程地址需使用 HTTPS，本机允许 HTTP。
- 默认数据目录为 `~/.orca/orca-git/`，可用 `ORCA_GIT_DATA_DIR` 覆盖。设置文件 `state.json` 以 `0600` 权限写入，兼容 OpenAI 的自定义服务密钥仍以明文保存在该文件中。Gemini 密钥独立加密保存。仓库记录包含会话 ID、标题、路径、行指纹及草稿。跟踪器不保存完整对话或源文件正文。生成请求的临时快照在 `draft-requests/` 下，完成、取消或超时后删除。进程意外退出留下的超时快照会在后续启动或生成时清理。对话记录及工具返回内容按 Orca 和所选模型的设置保留。
- 这是本地可信 Worker，使用当前系统账号运行 Git，已声明工作区读取、Agent 读取、工作区写入和本插件专属的加密存储权限（`secrets:own`）。工作区写入用于从 Diff 打开文件。MCP 向 Agent 提供提交、暂存、分支、Stash 和同步等写操作，仅对可信 Agent 启用。

## 从源码安装和维护

需要 Orca 1.4.328 或更新版本、Git、Node.js 20+、npm 和 Orca CLI。若 CLI 不在 PATH，可设置 `ORCA_CLI_COMMAND` 指向可执行文件。工程目录为 `orca-git`，插件在 Orca 中的本地标识为 `local.git-sessions`。

```sh
npm ci
npm run types
npm run build
npm run validate
orca plugin install ./dist --json
```

安装或更新如返回 `approval_required`，核对所列权限与本地目录后执行 Orca 给出的带 `--approve` 指纹的命令。0.3.0 新增了仅匹配 `Orca Git.orcagit` 的自定义编辑器，首次从旧版更新时需确认。已安装的本机无需重复安装。日常修改后在原工程目录执行：

```sh
npm run update:local
orca plugin open local.git-sessions --panel git --json
orca plugin logs local.git-sessions --json
```

本地开发版的安装来源是本机 `dist/`。构建时 MCP 启动命令会写入 Node 和 `dist/server.mjs` 的绝对路径。请保留构建目录。更换 Node 路径后重新构建并更新插件。迁移到另一台电脑或移动工程目录时，请从新位置重新构建并安装。

## 开发与验证

`npm run build:store` 会生成商店所需的根目录 `orca-plugin.json` 和 `plugin/`。发布时将它们与源码和 `assets/` 一起提交，再创建与版本号对应的 Git 标签。

```sh
npm run types
npm run typecheck
npm run check:styles
npm test
orca plugin check dist --json
```

`npm test` 自动构建并运行 Vitest。集成测试在临时 Git 仓库中运行，覆盖 MCP stdio、同文件多会话、已有暂存、异常中断、分支切换和过期预览。Worker 测试使用模拟 Orca 宿主事件配合真实 Git 命令。

源文件按用途分布在 `src/orca/`（宿主接口与会话归属）、`src/ui/`（React 面板）、`src/server/`（MCP 和草稿）、`src/shared/`（Git、规则与存储）、`src/hook/` 和 `src/overview/`（变更捕获与临时索引）。授权条款见 [MIT LICENSE](LICENSE)。
