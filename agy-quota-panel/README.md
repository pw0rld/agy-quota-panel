# AGY 额度（Orca 插件）

在 Orca 右侧边栏显示服务器上每个 `agy-profile` 账号的剩余额度：模型分组、5 小时和每周窗口、剩余百分比、重置倒计时。状态栏显示各账号的每周剩余额度（取最宽裕的模型分组），点击状态栏即可刷新。

## 工作方式与执行模型

- **数据来源**：服务器上的 `agy-usage`（同目录上一级）。它对每个账号运行 `agy -p /usage --output-format json`（带 `AGY_CLI_DISABLE_AUTO_UPDATE=true`）。`/usage` 是查询命令，不发模型提示，也不消耗额度。
- **插件后台（`src/worker.ts`）运行位置**：在**运行 Orca 桌面应用的电脑**上的独立 Node.js 进程中运行；无界面 Orca 服务器（`orcad`）不运行插件后台或状态栏。
- **4 种读取方式（`transport` 设置）**：
  1. `auto`（默认）：优先通过 Orca 的 `workspace.list` + `terminal.create` 在匹配的远程工作区宿主机上开后台终端运行命令（未填「工作区匹配」时优先选择 `ssh:` 工作区，其次 `runtime:` 工作区）；如果当前没有远程工作区，但配置了「SSH 目标主机」（`sshTarget`），则自动回退到本机 `ssh`。
  2. `orca-terminal`：在 Orca 指定的远程或本地工作区（填「工作区匹配」可显式匹配本地工作区）里开后台终端，自动注入 `PATH="$HOME/.local/bin:$PATH"` 与退出码标记 `@@AGY-USAGE-EXIT:<code>@@`（命令失败时立即中止，不必等 90 秒超时），读取最多 2000 行输出并提取 `--framed` base64 报告后关闭终端。
  3. `ssh`：在 Orca 桌面端直接通过 `execFile('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', sshTarget, ...])` 连接目标主机执行，避免交互式密码提示卡死或 shell 注入。
  4. `local-command`：直接在 Orca 桌面端 shell 执行自定义命令。
- 每 10 分钟自动刷新一次，间隔可在设置里调整；刷新失败时会保留上一次成功的 `checkedAt` 与报表，并单独记录 `errorAt`。

## 服务器端准备与非登录 SSH `PATH`

非交互式 SSH（如 `ssh my-server command`）默认只使用 `/usr/local/bin:/usr/bin`，不包含 `~/.local/bin`。因此：

1. 在服务器上确保两个软链接都指向仓库脚本（`agy-usage` 错误提示会指导用户运行 `agy-profile <账号>` 重新登录）：

```sh
mkdir -p ~/.local/bin
ln -sf /home/pw0rld/orca/workspaces/TEENET/otherwork/agy-profiles/agy-usage ~/.local/bin/agy-usage
ln -sf /home/pw0rld/orca/workspaces/TEENET/otherwork/agy-profiles/agy-profile ~/.local/bin/agy-profile
```

2. `agy-quota-panel` 在 `orca-terminal` 与 `ssh` 模式下会自动在远端命令前加入 `export PATH="$HOME/.local/bin:$PATH"`（除非命令已自行设置 `PATH=` 或为多行脚本）。如需在终端手动测试非登录 SSH `PATH`，请运行：

```sh
ssh my-server 'PATH="$HOME/.local/bin:$PATH" agy-usage --framed'
```

3. 常用服务器 CLI 用法：

```sh
agy-usage            # 表格
agy-usage --json     # JSON（schema 1）
agy-usage --framed   # 给插件读取的 base64 帧格式
```

## 安装到 Orca 桌面应用

无界面的 Orca 服务器不运行插件，所以需要在桌面应用那台电脑上安装：

1. 把本目录复制到桌面电脑上，例如用 `scp -r`，或者从 Git 仓库检出。
2. 在 Orca 里打开「设置 → Plugins」，开启插件功能。
3. 在桌面电脑上运行 `orca plugin install <目录> --json`。它会列出要授予的权限：`storage:own`、`settings:own`、`workspace:read`、`terminal:send`、`terminal:read`。确认无误后，按提示带上 `--approve <fingerprint>` 再运行一次。
4. 如果自动选中的工作区不对，在插件设置里填写「工作区匹配」（如 `otherwork`）；如果经常在本地工作区查看远端额度，可将「读取方式」设为 `auto` 或 `ssh` 并填写「SSH 目标主机」（如 `my-server` 或 `user@host`，需配置免密公钥认证）。

## 开发与检查

服务器端（无需 Orca 桌面端）：

```sh
python3 -m unittest discover -s .. -p 'test_*.py' -v
python3 -m py_compile ../agy-usage ../test_agy_usage.py
sh -n ../agy-profile
node --test src/usage.test.ts src/worker.test.ts
```

Orca 桌面端（需在安装有 Orca Desktop 的机器上执行，`orca plugin check`/`test`/`types` 依赖桌面端内置的 `resources/plugins/`）：

```sh
orca plugin validate . --json
orca plugin types .
npx tsc -p .
orca plugin check .
orca plugin test .
```
