# KA28 Telegram 自动走势图推送

本补丁按 KA28 当前 `js/ka28-app.js` 的 `exportTrendPNG()` 实现接入：云端浏览器打开官网的受控渲染模式，复用官网同一份 `trendHTML()`、主题/皮肤导出样式、13 列数据和 2x Canvas 绘图逻辑，再把生成的 PNG 发给 Telegram。不是另画一张近似图。

## 推送行为

- Cloudflare Worker 每分钟运行一次，使用 Cloudflare Browser Run（原 Browser Rendering） 打开官网并等待在线历史数据。
- 仅当最新期号变化时推送；在线 API 未成功时拒绝使用离线快照发送。
- 目标包括配置的群组、频道，以及曾经向机器人私聊发送 `/start` 的用户。
- 同一期所有目标都发送成功后才写入去重期号；部分失败会在下一轮重试。
- 指令：`/start`、`/subscribe`、`/unsubscribe`、`/trend`、`/status`。

## 部署前准备

1. 将补丁中的 `js/ka28-app.js` 覆盖仓库同名文件（或合并对应修改），提交并部署 GitHub Pages。
2. 在 Cloudflare 创建 Worker、Browser Rendering Browser binding（绑定名 `BROWSER`）和 KV Namespace（绑定名 `BOT_KV`）。
3. 修改 `wrangler.toml` 中 KV 的 `id`，确认 `SITE_URL` 指向实际 GitHub Pages 地址。
4. 在 `telegram-bot` 目录执行：

   ```bash
   npm install
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
   npx wrangler secret put ADMIN_SECRET
   npx wrangler deploy
   ```

5. 设置 Worker 变量 `GROUP_CHAT_ID`、`CHANNEL_CHAT_ID`。群组和频道需先把机器人加入；频道需授予发布消息权限。私聊用户必须先主动向机器人发送 `/start`，Telegram 不允许机器人主动私聊从未启动过它的用户。
6. 设置 webhook（将 URL、token、secret 换成真实值）：

   ```bash
   curl -X POST "https://api.telegram.org/bot<TOKEN>/setWebhook" \
     -d "url=https://<WORKER_SUBDOMAIN>.workers.dev/telegram/webhook" \
     -d "secret_token=<TELEGRAM_WEBHOOK_SECRET>"
   ```

7. 先在群组、频道和个人私聊分别测试 `/trend`，然后调用 Worker `/admin/run`（Authorization: Bearer ADMIN_SECRET）测试自动广播。

## Cloudflare 资源要求

该实现需要 Cloudflare Workers、Workers KV 和 Browser Run（原 Browser Rendering）。需在 Cloudflare 账户中启用 Browser Run 并配置 `BROWSER` binding；不能仅靠 GitHub Pages 的静态托管实现无人值守截图。

## 安全

Bot Token、Webhook secret、Admin secret 必须使用 Worker Secrets，不得写入网站 JS、GitHub 仓库或公开配置。群组/频道 ID 可以作为 Worker Variables。`preview=1` 是原项目已有的本地预览兼容参数；本补丁仅在额外带有 `telegram-render=1` 时启用 Canvas 输出模式。
