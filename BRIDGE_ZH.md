# wacrm（中文 + 个人号 Baileys 桥接增强版）

本项目基于 [ArnasDon/wacrm](https://github.com/ArnasDon/wacrm)（已同步上游安全更新至 `d5b642f`），新增了以下开箱即用功能：

## 主要增强功能

- **双通道 WhatsApp 接入**：
  - **官方 Meta Business Cloud API**：保留原有全部能力、模板、群发、24 小时窗口与附件大小限制（图片 5 MB / 视频·音频·文档 16 MB / Caption 1024 字符）。
  - **个人号轻量 Baileys 桥接（`bridge/server.mjs`）**：扫码登录、联系人与头像同步、历史消息与历史媒体同步、实时双向收发、已读/送达回执、表情回应与引用回复。
- **个人号通道适配**：
  - 无 24 小时会话窗口限制（隐藏倒计时与过期锁定，隐藏 `expiring` 筛选）。
  - 媒体附件直存本地磁盘 `data/media/`（流式写入，单文件上限 **500 MB**，支持 HTTP `Range` 播放），不占用 Supabase Storage。
  - 媒体说明文字（Caption）无 1024 字符上限。
  - 仅官方 API 支持的功能（群发广播、模板、交互式按钮消息）自动标记 **`Business`** 徽章与提示。
- **完整简体中文界面**：内置 `messages/zh.json`，通过 `NEXT_PUBLIC_APP_LOCALE=zh` 启用。
- **主题配色与 UI 优化**：WhatsApp Web 风格气泡与回执对勾配色，浅色/深色主题提示框高对比度适配。

## 快速开始

### 1. 安装依赖

```bash
npm install
cd bridge && npm install && cd ..
```

### 2. 配置环境变量

复制 `.env.example` 为 `.env.local`，填好你自己的 Supabase、加密密钥与桥接配置：

```env
NEXT_PUBLIC_SUPABASE_URL=https://你的项目.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=你的anon_key
SUPABASE_SERVICE_ROLE_KEY=你的service_role_key
ENCRYPTION_KEY=随机32字节密钥

NEXT_PUBLIC_APP_LOCALE=zh
BRIDGE_URL=http://127.0.0.1:3001
BRIDGE_PORT=3001
BRIDGE_SHARED_SECRET=自定义长随机密钥
WACRM_WEBHOOK_URL=http://localhost:3000/api/whatsapp/bridge/webhook
```

### 3. 执行数据库迁移

按编号顺序在 Supabase SQL Editor 或 CLI 执行 `supabase/migrations/` 下的所有 SQL 文件（包括本地新增的 `071_baileys_bridge.sql`、`072_redeem_invitation_bridge_guard.sql` 及重编号后的 `073`–`076`）。

### 4. 启动服务

开两个终端分别运行：

```bash
# 终端 1：Web 应用（http://localhost:3000）
npm run dev

# 终端 2：个人号 Baileys 桥接（http://127.0.0.1:3001）
npm run bridge
```

打开浏览器访问 `http://localhost:3000` 注册登录，在 **设置 → WhatsApp** 选择「个人号桥接」扫码连接即可。

> 注意：`.env.local`、`bridge/.auth/`（WhatsApp 登录态）和 `data/media/`（本地聊天媒体）均已在 `.gitignore` 中排除，切勿提交到公开仓库。
