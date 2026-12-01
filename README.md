# agy-quota-panel

多账号 Antigravity CLI（`agy`）额度查询脚本与 Orca 桌面端侧边栏/状态栏插件。

## 目录结构

- `agy-profile`：按独立配置目录切换/登录多个 `agy` 账号。
- `agy-usage`：批量查询所有 `agy-profile` 账号的剩余额度（支持表格、`--json`、`--framed` 输出）。
- `test_agy_usage.py`：`agy-usage` 单元测试。
- `agy-quota-panel/`：Orca 侧边栏与状态栏插件（详细安装与配置说明见 [agy-quota-panel/README.md](./agy-quota-panel/README.md)）。

## 桌面端快速安装插件

```sh
git clone https://github.com/pw0rld/agy-quota-panel.git
cd agy-quota-panel
orca plugin install ./agy-quota-panel --json
# 确认列出的权限指纹后执行：
# orca plugin install ./agy-quota-panel --approve <fingerprint>
```
