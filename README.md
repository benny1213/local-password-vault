# Local Password Vault (本地密码箱 + MCP)

一个轻量、安全、专为 **AI Agent + 人类协同登录** 设计的本地加密密码箱与 **MCP (Model Context Protocol)** 服务。

- **GitHub Pages 介绍页**：https://benny1213.github.io/local-password-vault/
- **仓库地址**：https://github.com/benny1213/local-password-vault

---

## 核心特性

1. **本地强加密存储**：
   - 使用 `scrypt` 密钥派生 + `AES-256-GCM` 认证加密保存至 `~/.local-password-vault/vault.enc`（`0o600` 权限）。
   - 支持 **5 小时本地免密会话缓存**（`~/.local-password-vault/.session.json`，仅保存派生密钥与过期时间，不保存明文主密码），避免频繁输入主密码。
2. **Touch ID 指纹 / 原生弹窗审批**：
   - 任何读取或代填密码的操作都必须经过人类显式批准：优先弹出 **macOS Touch ID (`LAContext`)** 系统指纹验证框，不可用时自动回退到原生 `NSAlert` 确认弹窗（「批准」主按钮 /「拒绝」红色按钮）。
3. **零上下文泄露浏览器代填 (`fill_password_in_browser`)**：
   - 指纹批准后，由本地 MCP 进程直接将账号与密码/Token 注入浏览器输入框，**明文密码全程不返回给模型，不进入对话上下文与聊天记录**。
   - 支持三级策略：`Chrome CDP (127.0.0.1:9222)` → `Google Chrome AppleScript DOM 注入`（无需手动聚焦）→ `macOS 辅助功能剪贴板粘贴`（自动置顶目标浏览器并在粘贴后立即清空剪贴板）。
4. **macOS 原生录入 / 修改弹窗**：
   - 存密码、改密码、改主密码均通过 macOS 原生 `NSAlert` 系统窗口完成，支持**普通账号+密码**与**仅 Token 登录（无账号）**。
5. **智能备注闭环 (`update_password_notes`)**：
   - Agent 登录完成后可将登录页 URL、表单结构、常见别名写入加密备注；下次只需说「我想登录 xxx」，即可按名称、URL 或备注搜索并自动完成登录。

---

## 架构与工作流

```
用户: "我想登录测试场 k8s 管理页"
  │
  ▼
Agent ──(search_passwords)──► 本地密码箱 (仅返回 id, name, url, username, notes)
  │
  ▼
Agent ──(fill_password_in_browser)──► Touch ID 指纹批准 (人类确认)
                                            │
                                            ▼ (批准后，明文不经过 Agent)
                                      本地进程直接填入 Chrome DOM / 粘贴
                                            │
                                            ▼
                                      返回 {"approved": true, "filled": true}
```

---

## MCP 工具清单

| 工具名称 | 用途 | 是否暴露明文密码 |
| :--- | :--- | :--- |
| `search_passwords` | 按名称、登录 URL、账号或备注搜索条目 | 否（仅返回元数据） |
| `fill_password_in_browser` | 人类指纹批准后直接填入浏览器输入框 | **否（零上下文泄露）** |
| `request_password` | 人类指纹批准后返回账号与明文密码 | 是（仅在批准后） |
| `open_vault_window` | 弹出 macOS 原生录入框（支持预填 URL/名称/账号/备注） | 否 |
| `edit_password_entry` | 弹出 macOS 原生修改框更新已有条目 | 否 |
| `update_password_notes` | 登录完成后更新或追加网站结构与别名备注 | 否 |
| `change_master_password` | 弹出 macOS 原生框修改主密码并重新加密密码库 | 否 |

---

## 快速安装与配置

### 环境要求
- **macOS**（支持 Touch ID 与原生 `NSAlert` 弹窗；核心加密库与 Web UI 也可跨平台运行）
- **Node.js** `>= 20`（推荐 `>= 22`）
- **Swift 编译器**（macOS 自带 `swiftc`，`npm install` 时会自动编译 `bin/touchid-auth`）

### 1. 克隆并安装
```bash
git clone https://github.com/benny1213/local-password-vault.git
cd local-password-vault
npm install
```

### 2. 配置到 MCP 客户端（Antigravity / Claude Desktop / Cursor）
在 `mcp_config.json` 中添加：

```json
{
  "mcpServers": {
    "local-password-vault": {
      "command": "node",
      "args": [
        "/ABSOLUTE/PATH/TO/local-password-vault/src/mcp-server.js"
      ]
    }
  }
}
```

### 3. 开启 Chrome 免聚焦零泄露注入（推荐）
在 Google Chrome 顶部菜单栏勾选一次：
**`显示 (View)` → `开发者 (Developer)` → `允许 Apple 事件中的 JavaScript (Allow JavaScript from Apple Events)`**。

### 4. 单独打开本地 Web 管理界面（可选）
```bash
npm run ui
```

---

## 运行测试

```bash
npm test
```

## License

[MIT](./LICENSE)
