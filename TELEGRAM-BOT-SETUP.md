# KA28 Telegram 自动走势图推送接入说明

本项目新增 `telegram-bot/` 云端机器人目录，并在 `js/ka28-app.js` 中加入受控的云端 PNG 渲染出口。完整部署步骤、机器人指令、密钥配置和 Cloudflare 资源要求见 [`telegram-bot/README.md`](telegram-bot/README.md)。

## 本次接入内容

- 群组 + 频道 + 私聊订阅者自动播报。
- 每分钟检查一次官网在线开奖数据；发现新期号后推送。
- 图片直接复用官网 `exportTrendPNG()` 的 Canvas 绘制代码，保留完整 13 列、25 期走势图、原始红蓝走势色、连续长龙框、官网主题/皮肤导出样式及 2x PNG 清晰度。
- `/start` 注册私聊订阅；`/unsubscribe` 取消；`/trend` 手动获取；`/status` 查询状态。
- 按期号 + 接收目标记录发送结果，部分目标失败时只重试未成功目标，降低重复消息。
- Bot Token、Webhook secret、管理密钥全部由 Cloudflare Worker Secrets 保存，不写入 GitHub Pages。

## 重要限制

Telegram 机器人不能主动私聊从未启动过机器人的用户。每位私聊订阅者必须先打开机器人并发送 `/start`。群组和频道需要先添加机器人；频道还要授予发布消息权限。

本次交付是可部署的源码补丁，不代表已经替用户部署到 GitHub/Cloudflare 或绑定 Telegram 账号。上线仍需用户在自己的 Cloudflare 和 Telegram BotFather 账户完成 README 中的密钥、资源和目标 ID 配置。
