# pokecatch-dc-relay

PokeCatch 工坊 Discord 官方公告自动同步与 AI 中文翻译中转仓库（基于 GitHub Actions，每 5 分钟自动巡检一次）。

## 必需的 Repository Secrets

在 **Settings → Secrets and variables → Actions** 中配置以下 7 个 Secrets：

- `DISCORD_BOT_TOKEN`：Discord 官方 Bot Token（需开启 `Message Content Intent`）
- `DISCORD_CHANNEL_IDS`：私有服务器接收频道 ID（多个用逗号分隔，例如 `123456789012345678:更新日志,987654321098765432:官方新闻`）
- `WORKSHOP_ENDPOINT`：`https://pokecatch.aigcnews.cn`
- `WORKSHOP_INGEST_TOKEN`：工坊服务端公告同步密钥
- `LLM_API_BASE`：OpenAI 兼容接口地址（如 `https://api.deepseek.com/v1`）
- `LLM_API_KEY`：大模型 API Key
- `LLM_MODEL`：大模型名称（如 `deepseek-chat`、`qwen-plus`、`gpt-4o-mini`）

## 手动触发测试

进入 **Actions → Sync Discord Game Announcements to PokeCatch → Run workflow** 即可手动测试。
