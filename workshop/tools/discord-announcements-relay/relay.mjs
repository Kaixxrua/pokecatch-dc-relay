#!/usr/bin/env node
// Discord 官方公告频道同步 + AI 中文翻译总结中转脚本（零第三方依赖，需 Node.js 20+）。
// 工作流：源公告频道 Follow 到你自己的私有 Discord 服务器 -> 官方 Bot 拉取新消息 -> AI 翻译与要点总结 -> 推送至 PokeCatch 工坊。
// 支持 --once（单次运行，适合 GitHub Actions / cron）、--watch（常驻轮询，适合海外 VPS）、--dry-run（仅预览不推送）。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DISCORD_API_BASE = 'https://discord.com/api/v10';
const DEFAULT_WORKSHOP_ENDPOINT = 'https://pokecatch.aigcnews.cn';
const DEFAULT_LLM_BASE = 'https://api.deepseek.com/v1';
const DEFAULT_LLM_MODEL = 'deepseek-chat';

export function compareSnowflake(a, b) {
  const sa = String(a || ''), sb = String(b || '');
  if (/^\d+$/.test(sa) && /^\d+$/.test(sb)) {
    const ba = BigInt(sa), bb = BigInt(sb);
    return ba > bb ? 1 : ba < bb ? -1 : 0;
  }
  return sa.localeCompare(sb);
}

export function parseChannelSpecs(raw) {
  return String(raw || '')
    .split(/[,\n]+/)
    .map(s => s.trim())
    .filter(Boolean)
    .map(entry => {
      const idx = entry.indexOf(':');
      if (idx > 0) {
        return { id: entry.slice(0, idx).trim(), name: entry.slice(idx + 1).trim() };
      }
      return { id: entry, name: '' };
    })
    .filter(x => /^\d{15,25}$/.test(x.id));
}

export function formatBeijingTime(unixSec) {
  const ms = Number(unixSec) * 1000;
  if (!Number.isFinite(ms)) return '';
  try {
    return new Date(ms).toLocaleString('zh-CN', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).replace(/\//g, '-') + ' (北京时间)';
  } catch {
    return new Date(ms).toISOString();
  }
}

export function cleanDiscordMarkup(text) {
  return String(text || '')
    .replace(/<t:(\d+)(?::[tTdDfFR])?>/g, (_, ts) => formatBeijingTime(ts))
    .replace(/\|\|([^|]+)\|\|/g, '$1')
    .replace(/<@&\d+>/g, '@全体/身份组')
    .replace(/<@!?\d+>/g, '@成员')
    .replace(/<#\d+>/g, '#频道')
    .replace(/<a?:([a-zA-Z0-9_]+):\d+>/g, ':$1:')
    .replace(/\r\n?/g, '\n')
    .trim();
}

export function formatDiscordMessage(msg) {
  const parts = [];
  const mainText = cleanDiscordMarkup(msg?.content || '');
  if (mainText) parts.push(mainText);

  if (Array.isArray(msg?.embeds)) {
    for (const emb of msg.embeds) {
      const segs = [];
      if (emb?.title) segs.push('【' + cleanDiscordMarkup(emb.title) + '】');
      if (emb?.description) segs.push(cleanDiscordMarkup(emb.description));
      if (Array.isArray(emb?.fields)) {
        for (const f of emb.fields) {
          const n = cleanDiscordMarkup(f?.name || '');
          const v = cleanDiscordMarkup(f?.value || '');
          if (n || v) segs.push((n ? n + ': ' : '') + v);
        }
      }
      if (segs.length) parts.push(segs.join('\n'));
    }
  }

  const rawText = parts.join('\n\n').trim();
  const attachments = Array.isArray(msg?.attachments) ? msg.attachments.length : 0;
  return {
    rawText,
    attachments,
    author: String(msg?.author?.global_name || msg?.author?.username || 'Discord').trim(),
    publishedAt: msg?.timestamp || new Date().toISOString()
  };
}

export function inferTopic(channelName, rawText = '') {
  const ch = String(channelName || '').trim();
  if (/status|状态|维护|停服|故障|outage/i.test(ch)) return 'status';
  if (/news|新闻|活动|event|announcements?|公告/i.test(ch)) return 'news';
  if (/changelog|更新日志|更新|patch|updates?/i.test(ch)) return 'changelog';
  if (/\bv\d+\.\d+/i.test(String(rawText || ''))) return 'changelog';
  return 'news';
}

export function buildTranslationMessages(rawText, { channelName = '', topic = '', gameName = "Poke'Catch / 宝可梦网页游戏" } = {}) {
  const effectiveTopic = topic || inferTopic(channelName, rawText);
  const topicHint = effectiveTopic === 'status'
    ? '6. 本条属于「服务器状态」通知：请用极简清晰的标题直接说明状态（如「游戏服务器维护中」「游戏服务器出现波动」「游戏服务器已恢复正常」），tags 优先包含「维护」或「服务器状态」。'
    : effectiveTopic === 'news'
      ? '6. 本条属于「官方新闻」通知：突出活动时间、玩法亮点或核心预告，tags 优先从「活动」「重要通知」中选择。'
      : '6. 本条属于「更新日志」通知：突出版本号与关键新增/修复内容，tags 优先从「版本更新」「问题修复」「平衡调整」中选择。';
  const system = [
    `你是 ${gameName} 玩家社区的专业中文公告翻译与编辑。`,
    '请将收到的 Discord 英文（或法语/多语）游戏公告整理为结构化中文 JSON，严格只输出一个 JSON 对象，不要附加 Markdown 代码块或多余解释。',
    'JSON 字段格式如下：',
    '{',
    '  "title": "简明中文标题（10-36字，直击核心；若含版本号如 v0.6.02，建议以「游戏 v0.6.02 更新：...」或「游戏 v0.6.02 修复：...」开头）",',
    '  "summary": "一句话中文核心总结（20-70字，适合横幅快速浏览）",',
    '  "highlights": ["要点1", "要点2", "要点3"],',
    '  "body": "准确、自然、易读的完整中文翻译（分段清晰；宝可梦/招式/道具使用官方简体中文译名；若涉及时间请注明北京时间）",',
    '  "tags": ["版本更新"]',
    '}',
    '要求：',
    '1. highlights 提取 2-5 条最重要信息（每条不超过 80 字）。',
    '2. tags 从以下常用标签中选 1-2 个：版本更新、活动、维护、服务器状态、平衡调整、问题修复、重要通知。',
    '3. 常用游戏内译名参考：Mega Stone=超级石、Opal=蛋白石、Horde=宝可梦群、Game Corner=游戏城、Coin Pusher=推币机、Day Care=培育屋、Underground=地下通道、Battle Tower=对战塔、Rank up=提升等阶。',
    '4. 忽略原文末尾的赞赏/捐助链接（如 Support the developer、ko-fi、stripe 等）。',
    '5. 如果原文已经是中文，则优化提炼 title、summary、highlights，body 保留清晰中文正文。',
    topicHint
  ].join('\n');

  const user = (channelName ? `来源频道：#${channelName}\n\n` : '') + '公告原文：\n' + rawText.slice(0, 10000);
  return [
    { role: 'system', content: system },
    { role: 'user', content: user }
  ];
}

export function parseLlmResponse(content, fallbackText) {
  const raw = String(content || '').trim();
  const unfenced = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  const start = unfenced.indexOf('{');
  const end = unfenced.lastIndexOf('}');
  let parsed = null;
  if (start !== -1 && end > start) {
    try {
      parsed = JSON.parse(unfenced.slice(start, end + 1));
    } catch {}
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const title = String(parsed.title || '').trim().slice(0, 120);
    const summary = String(parsed.summary || '').trim().slice(0, 200);
    const highlights = Array.isArray(parsed.highlights)
      ? parsed.highlights.map(s => String(s || '').trim().slice(0, 240)).filter(Boolean).slice(0, 8)
      : [];
    const body = String(parsed.body || '').trim().slice(0, 12000);
    const tags = Array.isArray(parsed.tags)
      ? parsed.tags.map(s => String(s || '').trim().slice(0, 24)).filter(Boolean).slice(0, 4)
      : [];
    if (title) {
      return {
        title,
        summary: summary || highlights[0] || title,
        highlights,
        body: body || fallbackText,
        tags: tags.length ? tags : ['游戏动态']
      };
    }
  }
  const firstLine = String(fallbackText || '').split('\n').map(s => s.trim()).find(Boolean) || '官方游戏公告';
  return {
    title: firstLine.slice(0, 48),
    summary: firstLine.slice(0, 120),
    highlights: [],
    body: String(fallbackText || '').slice(0, 12000),
    tags: ['游戏动态']
  };
}

export async function translateAnnouncement(rawText, llmConfig = {}, fetcher = globalThis.fetch) {
  const apiKey = String(llmConfig.apiKey || '').trim();
  const apiBase = String(llmConfig.apiBase || DEFAULT_LLM_BASE).replace(/\/$/, '');
  const model = String(llmConfig.model || DEFAULT_LLM_MODEL).trim();
  if (!apiKey) {
    return parseLlmResponse('', rawText);
  }
  const resp = await fetcher(`${apiBase}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model,
      temperature: 0.2,
      messages: buildTranslationMessages(rawText, {
        channelName: llmConfig.channelName || '',
        topic: llmConfig.topic || '',
        gameName: llmConfig.gameName || "Poke'Catch / 宝可梦网页游戏"
      })
    })
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`LLM API ${resp.status}: ${errText.slice(0, 200)}`);
  }
  const data = await resp.json();
  const content = data?.choices?.[0]?.message?.content || '';
  return parseLlmResponse(content, rawText);
}

async function discordRequest(endpoint, token, fetcher = globalThis.fetch) {
  const resp = await fetcher(`${DISCORD_API_BASE}${endpoint}`, {
    headers: {
      Authorization: `Bot ${token}`,
      'User-Agent': 'PokeCatchAnnouncementsRelay/1.0'
    }
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`Discord API ${resp.status} (${endpoint}): ${errText.slice(0, 200)}`);
  }
  return resp.json();
}

function loadLocalCursors(stateFile) {
  if (!stateFile) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    return raw && typeof raw.cursors === 'object' ? { ...raw.cursors } : {};
  } catch {
    return {};
  }
}

function saveLocalCursors(stateFile, cursors) {
  if (!stateFile) return;
  fs.mkdirSync(path.dirname(path.resolve(stateFile)), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify({ cursors, updatedAt: new Date().toISOString() }, null, 2) + '\n');
}

export async function syncOnce(cfg, { fetcher = globalThis.fetch, logger = console } = {}) {
  const channels = parseChannelSpecs(cfg.channelIds);
  if (!channels.length) throw new Error('DISCORD_CHANNEL_IDS 未配置有效的频道 ID');
  if (!cfg.discordBotToken) throw new Error('DISCORD_BOT_TOKEN 未配置');
  const workshopEndpoint = String(cfg.workshopEndpoint || DEFAULT_WORKSHOP_ENDPOINT).replace(/\/$/, '');
  if (!cfg.dryRun && !cfg.workshopIngestToken) throw new Error('WORKSHOP_INGEST_TOKEN 未配置');

  const cursors = loadLocalCursors(cfg.stateFile);
  if (cfg.workshopIngestToken) {
    try {
      const stResp = await fetcher(`${workshopEndpoint}/api/v1/internal/announcements/state`, {
        headers: { Authorization: `Bearer ${cfg.workshopIngestToken}` }
      });
      if (stResp.ok) {
        const stJson = await stResp.json();
        const remoteCursors = stJson?.state?.cursors || {};
        for (const [cid, mid] of Object.entries(remoteCursors)) {
          if (!cursors[cid] || compareSnowflake(mid, cursors[cid]) > 0) cursors[cid] = mid;
        }
      }
    } catch (e) {
      logger.warn(`[relay] 读取远端游标失败，将使用本地游标：${e.message}`);
    }
  }

  const backfillLimit = Math.max(1, Math.min(20, Number(cfg.backfillLimit) || 3));
  const summary = { processed: 0, pushed: 0, skipped: 0, channels: [] };

  for (const ch of channels) {
    let channelName = ch.name;
    if (!channelName) {
      try {
        const meta = await discordRequest(`/channels/${ch.id}`, cfg.discordBotToken, fetcher);
        channelName = String(meta?.name || ch.id);
      } catch {
        channelName = ch.id;
      }
    }

    const afterId = cursors[ch.id] || '';
    const query = afterId ? `?limit=20&after=${encodeURIComponent(afterId)}` : `?limit=${backfillLimit}`;
    const rawMessages = await discordRequest(`/channels/${ch.id}/messages${query}`, cfg.discordBotToken, fetcher);
    const ordered = (Array.isArray(rawMessages) ? rawMessages : [])
      .filter(m => m && m.id && (m.type === 0 || m.type === 19 || m.type == null))
      .sort((a, b) => compareSnowflake(a.id, b.id));

    let chPushed = 0;
    for (const msg of ordered) {
      summary.processed++;
      const extracted = formatDiscordMessage(msg);
      if (!extracted.rawText) {
        summary.skipped++;
        if (!cursors[ch.id] || compareSnowflake(msg.id, cursors[ch.id]) > 0) cursors[ch.id] = msg.id;
        continue;
      }

      const topic = inferTopic(channelName, extracted.rawText);
      let translated;
      try {
        translated = await translateAnnouncement(extracted.rawText, {
          apiBase: cfg.llmApiBase,
          apiKey: cfg.llmApiKey,
          model: cfg.llmModel,
          channelName,
          topic,
          gameName: cfg.gameName
        }, fetcher);
      } catch (e) {
        if (cfg.allowFallbackOnLlmError) {
          logger.warn(`[relay] AI 翻译失败，回退原文推送 (${msg.id}): ${e.message}`);
          translated = parseLlmResponse('', extracted.rawText);
        } else {
          throw e;
        }
      }

      const verMatch = /\bv(\d+\.\d+(?:\.\d+)*)\b/i.exec(extracted.rawText);
      const payload = {
        externalId: `discord:${ch.id}:${msg.id}`,
        category: 'game',
        topic,
        ...(verMatch ? { version: verMatch[1] } : {}),
        title: translated.title,
        summary: translated.summary,
        highlights: translated.highlights,
        body: translated.body,
        originalText: extracted.rawText,
        tags: translated.tags,
        publishedAt: extracted.publishedAt,
        source: {
          platform: 'discord',
          channelId: ch.id,
          messageId: msg.id,
          channelName,
          author: extracted.author
        }
      };

      if (cfg.dryRun) {
        logger.log(JSON.stringify(payload, null, 2));
        summary.pushed++;
        chPushed++;
      } else {
        const pushResp = await fetcher(`${workshopEndpoint}/api/v1/internal/announcements`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${cfg.workshopIngestToken}`
          },
          body: JSON.stringify(payload)
        });
        if (!pushResp.ok) {
          const errText = await pushResp.text().catch(() => '');
          throw new Error(`Workshop ingest ${pushResp.status}: ${errText.slice(0, 200)}`);
        }
        summary.pushed++;
        chPushed++;
      }

      if (!cursors[ch.id] || compareSnowflake(msg.id, cursors[ch.id]) > 0) cursors[ch.id] = msg.id;
      saveLocalCursors(cfg.stateFile, cursors);
    }
    summary.channels.push({ id: ch.id, name: channelName, fetched: ordered.length, pushed: chPushed, cursor: cursors[ch.id] || null });
  }

  return summary;
}

async function runCli() {
  const args = new Set(process.argv.slice(2));
  const watch = args.has('--watch');
  const dryRun = args.has('--dry-run');
  const pollMs = Math.max(15, Number(process.env.POLL_INTERVAL_SECONDS) || 60) * 1000;

  const cfg = {
    discordBotToken: process.env.DISCORD_BOT_TOKEN || '',
    channelIds: process.env.DISCORD_CHANNEL_IDS || '',
    workshopEndpoint: process.env.WORKSHOP_ENDPOINT || DEFAULT_WORKSHOP_ENDPOINT,
    workshopIngestToken: process.env.WORKSHOP_INGEST_TOKEN || '',
    llmApiBase: process.env.LLM_API_BASE || DEFAULT_LLM_BASE,
    llmApiKey: process.env.LLM_API_KEY || '',
    llmModel: process.env.LLM_MODEL || DEFAULT_LLM_MODEL,
    gameName: process.env.GAME_NAME || "Poke'Catch / 宝可梦网页游戏",
    backfillLimit: process.env.BACKFILL_LIMIT || 3,
    stateFile: process.env.STATE_FILE || '',
    allowFallbackOnLlmError: process.env.ALLOW_LLM_FALLBACK === '1',
    dryRun
  };

  if (!watch) {
    const res = await syncOnce(cfg);
    console.log('[relay] sync done:', JSON.stringify(res));
    return;
  }

  console.log(`[relay] watch mode started, polling every ${pollMs / 1000}s`);
  let backoffMs = pollMs;
  while (true) {
    try {
      const res = await syncOnce(cfg);
      if (res.pushed > 0) console.log('[relay] synced:', JSON.stringify(res));
      backoffMs = pollMs;
    } catch (err) {
      console.error('[relay] error:', err.message);
      backoffMs = Math.min(10 * 60 * 1000, Math.max(pollMs, backoffMs * 2));
    }
    await new Promise(r => setTimeout(r, backoffMs));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli().catch(err => {
    console.error('[relay] fatal:', err.message);
    process.exit(1);
  });
}
