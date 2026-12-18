# 模型管理 Model Manager（OpenCode Rune 插件）

Tier 1 Psychoscript JS 插件，同一份文件夹在 **Windows / Linux / macOS** 上都能跑，无需编译。

## 功能

- **从 opencode 获取**：一键从 opencode 本体的模型目录拉取全部供应商和模型列表（自带供应商如 NVIDIA、以及配置文件里后加的供应商都在内），并自动从配置文件补齐每个供应商的接口地址、密钥和接口类型。已有的供应商不重复添加，只更新模型列表、地址和密钥。
- **服务商管理**：添加 / 编辑 / 删除 / 启用停用，支持 OpenAI 兼容（Chat）和 Responses 两种接口类型；「从配置导入」直接读取 `~/.config/opencode/opencode.jsonc`（或 `opencode.json`，新版 `providers` 与旧版 `provider` 两种结构都认）和 `auth.json`，无需手动复制；也支持粘贴 JSON 批量导入。
- **模型获取**：对单个或全部已启用服务商请求 `GET {baseUrl}/models`，模型列表持久保存，可搜索。没有 OpenAI 兼容接口地址的自带供应商（如 OpenCode API、GitHub Copilot）会提示改用「从 opencode 获取」刷新列表。
- **测速**：单个模型测速、单服务商批量测速、全部服务商批量测速；并发可选 1/2/4/8，可中途停止。测速发送一条最小请求（`ping`，`max_tokens: 1`），消耗极少额度。
- **延迟着色**：≤0.8s 绿 · ≤2s 黄绿 · ≤5s 黄 · ≤10s 橙 · >10s 红 · 失败红字显示状态码和错误。可按延迟排序；测速结果还会以徽章形式显示到 Rune 自己的模型选择器里（服务商 id/名称与目录匹配时）。
- **同步到 opencode**：把已启用服务商（含密钥和已获取的模型列表）合并写入 `opencode.jsonc`，按配置文件现有格式写回（新版 `providers` 或旧版 `provider`），已有模型的元数据保留，同步前自动备份为 `opencode.jsonc.bak`。重启 Rune 后这些供应商即可在本体模型选择器里选用。自带供应商（如 NVIDIA）只同步禁用标记，不覆盖其模型元数据。注意：同步会把密钥以明文写入 `opencode.jsonc`，且文件重写为标准 JSON 后原有注释会丢失（备份里还在）。
- **禁用供应商 / 禁用模型**：每个供应商都有「禁用供应商」按钮，模型行有「禁用」按钮；同步并重启后，被禁用的供应商或模型不再出现在本体模型选择器里，再点一次取消并重新同步即可恢复。
- **导出配置**：「复制 opencode 配置」生成配置片段，可选包含真实密钥或写成 `{env:XXX_API_KEY}` 占位符。

入口：设置页「模型管理」、侧边栏面板「模型管理」、命令面板 / 斜杠命令 `/model-manager`。

## 密钥存储

插件内填写的 API 密钥通过 Rune 的 Secrets 服务存入系统钥匙串：Windows 凭据管理器 / Linux Secret Service（gnome-keyring、KWallet）/ macOS Keychain，**不写入插件数据文件**。Linux 若没有可用的 Secret Service，插件会明确提示且拒绝明文保存（无需密钥的服务商不受影响）。例外是「同步到 opencode」：同步写入 `opencode.jsonc` 的密钥是明文，与 opencode 本体后加供应商的存法一致。

## 安装

把整个 `model-manager` 文件夹复制到 Rune 的插件目录，重启后首次运行会询问是否启用，确认即可。升级时覆盖整个文件夹，再在扩展页点「重新加载」：

| 系统 | 路径 |
| --- | --- |
| Windows | `%APPDATA%\rune-opencode\plugins\model-manager` |
| Linux | `~/.local/share/rune-opencode/plugins/model-manager`（XDG data 目录） |
| macOS | `~/Library/Application Support/rune-opencode/plugins/model-manager` |

开发调试（改代码热重载）：

```
opencode-desktop --plugin-dir <model-manager 文件夹路径> --plugin-hot
```

## 文件

- `plugin.toml` — 清单（contract 1.15，能力：network / secrets / process）
- `init.js` — 界面与逻辑（设置页 + 面板 + 命令）
- `lib.js` — 纯函数：URL 规范化、模型列表解析、延迟分级、测速请求构造、并发池、配置解析与合并

## 说明

- 插件不能真正接管 opencode 的模型管理（插件 API 没有改写宿主模型目录的接口，也读不到自带供应商的密钥），定位是「外挂管理 + 同步写入」：在插件里管理供应商、获取模型、测速，点「同步到 opencode」后本体才能调用这些模型。
- 测速延迟是完整请求往返时间（含首 token 生成），不是纯网络 ping；同一模型多测几次取较小值更准。
- 部分推理模型拒绝 `max_tokens`，插件会自动改用 `max_completion_tokens` 重试一次。
- embed 等非对话模型测速返回 404 是正常的，忽略即可。
