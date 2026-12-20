/**
 * moonBotResolver.ts  —  Webhook-Powered Edition
 * ─────────────────────────────────────────────────
 * Uses @L_10_BOT in the Telegram channel as the PRIMARY audio source.
 *
 * Architecture:
 *  ┌─────────────────────────────────────────────────┐
 *  │  resolveViaMoonBot()                            │
 *  │    1. Send "يوتيوب" → bot posts menu in channel │
 *  │    2. Press "بحث اليوتوب صوت" via MTProto user │
 *  │       session (mtprotoPress) — no human needed  │
 *  │    3. Send "تحميل {title} {artist}" message    │
 *  │    4. Poll Neon DB (moonbot_pending table)       │
 *  │       ↑ populated by /api/telegram/webhook      │
 *  │       ↑ which receives @L_10_BOT audio posts    │
 *  │    5. Return /api/telegram/stream URL            │
 *  └─────────────────────────────────────────────────┘
 *
 * Why DB polling instead of getUpdates?
 *   Telegram Bot API getUpdates does NOT return messages from
 *   other bots in the same channel. The webhook endpoint receives
 *   ALL channel posts including @L_10_BOT's audio files.
 */

import { saveTelegramCacheRecord, getTelegramDirectUrl } from "./telegramStorage";
import { query } from "@apis/neon";
import { JANNAT_OLD_CLASSICS } from "@/data/jannatClassics";
import { ANGHAM_OLD_CLASSICS } from "@/data/anghamClassics";
import { BILINGUAL_ARTIST_MAP, extractSmartArtistAndTitle, isStrictArtistMismatch } from "@/services/music/artistMatcher";

const BOT_TOKEN =
  process.env.TELEGRAM_BOT_TOKEN || "8831422517:AAEXQFzQxzcyIKWI1WtfVh2XGzguGXAnCak";
const CHANNEL_ID = process.env.TELEGRAM_CHANNEL_ID || "-1004310944763";
const BASE = `https://api.telegram.org/bot${BOT_TOKEN}`;

export interface MoonBotResult {
  fileId: string;
  streamUrl: string;
  title: string;
  artist?: string;
  durationSec?: number;
  fileSize?: number;
  mimeType?: string;
}

/** Send a single message to the channel. Returns message_id. */
async function sendMsg(text: string): Promise<number | null> {
  try {
    const res = await fetch(`${BASE}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: CHANNEL_ID, text }),
      signal: AbortSignal.timeout(8000),
    });
    const data = await res.json();
    if (data.ok && data.result?.message_id) {
      console.log(`[WeciBot] Sent: "${text.slice(0, 40)}" → msg_id=${data.result.message_id}`);
      return data.result.message_id;
    }
    console.warn("[WeciBot] sendMessage failed:", data.description);
  } catch (err: any) {
    console.warn("[WeciBot] sendMessage error:", err.message);
  }
  return null;
}

/** Delete a message (channel cleanup). */
async function deleteMsg(messageId: number): Promise<void> {
  try {
    await fetch(`${BASE}/deleteMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: CHANNEL_ID, message_id: messageId }),
      signal: AbortSignal.timeout(5000),
    });
  } catch {}
}

/**
 * Ensure moonbot_pending table exists in Neon DB.
 */
async function ensurePendingTable(): Promise<void> {
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS moonbot_pending (
        id SERIAL PRIMARY KEY,
        tg_file_id TEXT UNIQUE NOT NULL,
        tg_message_id BIGINT,
        reply_to_message_id BIGINT,
        title TEXT,
        artist TEXT,
        duration_sec INT,
        file_size BIGINT,
        mime_type TEXT DEFAULT 'audio/mpeg',
        received_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
  } catch {}
}

/**
 * Validates whether candidate audio from moonbot_pending matches requirements:
 * not a snippet (<45s), not Khaleeji mismatch, not a different singer/cover.
 */
function isValidPendingAudioRow(row: any, expectedTitle?: string, expectedArtist?: string): boolean {
  if (!row?.tg_file_id) return false;

  // 1. Check for bad duration (snippets < 45s)
  if (row.duration_sec && row.duration_sec > 0 && row.duration_sec < 45) {
    console.warn(`[WeciBot] Ignoring snippet (<45s): "${row.title}" (${row.duration_sec}s)`);
    return false;
  }

  // 2. Filter out known Khaleeji / mismatched singers
  const rowArtist = (row.artist || "").toLowerCase();
  const rowTitle = (row.title || "").toLowerCase();
  const isKhaleejiMismatch =
    rowArtist.includes("حماده") ||
    rowArtist.includes("مجرشي") ||
    rowArtist.includes("majra") ||
    rowTitle.includes("مجرشي") ||
    rowTitle.includes("حماده مجرشي") ||
    rowTitle.includes("شيلة") ||
    rowTitle.includes("شيلات") ||
    rowTitle.includes("جلسة عود") ||
    row.file_size === 8419726 ||
    row.file_size === 5634752;

  if (isKhaleejiMismatch) {
    console.warn(`[WeciBot] ❌ Rejected Khaleeji / bad audio: "${row.title}" by "${row.artist}"`);
    query(`DELETE FROM moonbot_pending WHERE tg_file_id = $1`, [row.tg_file_id]).catch(() => {});
    return false;
  }

  // 3. Artist check: reject mismatched covers or different singers
  if (isStrictArtistMismatch(expectedArtist, row.artist, row.title)) {
    console.warn(`[WeciBot] ❌ Rejected artist mismatch: "${row.artist}" - "${row.title}" for expected "${expectedArtist}"`);
    return false;
  }

  // 4. Title check: candidate title must match expectedTitle
  if (expectedTitle) {
    const cleanExpT = expectedTitle.toLowerCase().replace(/[^\u0621-\u064A0-9a-z\s]/gi, "").trim();
    const cleanRowT = rowTitle.toLowerCase().replace(/[^\u0621-\u064A0-9a-z\s]/gi, "").trim();
    const wordsExp = cleanExpT.split(/\s+/).filter((w) => w.length > 2);

    const hasMatch =
      cleanRowT.includes(cleanExpT) ||
      cleanExpT.includes(cleanRowT) ||
      (wordsExp.length > 0 && wordsExp.some((w) => cleanRowT.includes(w)));

    if (!hasMatch) {
      return false;
    }
  }

  return true;
}

/**
 * Check if a matching audio was already delivered in the last 15 minutes to moonbot_pending.
 * If found, returns it immediately without sending any new command to Telegram.
 */
async function findRecentPendingAudio(cleanTitle: string, cleanArtist?: string): Promise<any | null> {
  try {
    const res = await query<any>(
      `SELECT tg_file_id, tg_message_id, reply_to_message_id, title, artist, duration_sec, file_size, mime_type
       FROM moonbot_pending
       WHERE received_at > NOW() - INTERVAL '15 minutes'
       ORDER BY id DESC
       LIMIT 20`
    );

    for (const row of res.rows) {
      if (isValidPendingAudioRow(row, cleanTitle, cleanArtist)) {
        return row;
      }
    }
  } catch (err: any) {
    console.warn("[WeciBot] findRecentPendingAudio error:", err.message);
  }
  return null;
}

/**
 * Poll Neon DB for an audio entry that arrived AFTER our command message (or replied to it).
 */
async function pollDbForAudio(
  afterMsgId: number,
  expectedTitle?: string,
  expectedArtist?: string,
  maxWaitMs = 18000
): Promise<any | null> {
  const start = Date.now();
  const pollIntervalMs = 700;

  while (Date.now() - start < maxWaitMs) {
    try {
      const res = await query<any>(
        `SELECT tg_file_id, tg_message_id, reply_to_message_id, title, artist, duration_sec, file_size, mime_type
         FROM moonbot_pending
         WHERE (tg_message_id > $1 OR reply_to_message_id = $1 OR received_at > NOW() - INTERVAL '3 minutes')
         ORDER BY (reply_to_message_id = $1) DESC NULLS LAST, (tg_message_id > $1) DESC, id DESC
         LIMIT 10`,
        [afterMsgId]
      );

      for (const row of res.rows) {
        if (isValidPendingAudioRow(row, expectedTitle, expectedArtist)) {
          const elapsed = ((Date.now() - start) / 1000).toFixed(1);
          console.log(`[WeciBot] ✅ Audio validated hit in ${elapsed}s: "${row.title}" by "${row.artist}"`);
          return row;
        }
      }
    } catch (err: any) {
      if (err.message?.includes("does not exist")) {
        await ensurePendingTable();
      } else {
        console.warn("[WeciBot] DB poll error:", err.message);
      }
    }

    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }

  return null;
}

/**
 * Register the Vercel webhook with Telegram (idempotent — safe to call multiple times).
 * Called once on first use to ensure the webhook is active.
 */
let webhookRegistered = false;
async function ensureWebhookRegistered(): Promise<void> {
  if (webhookRegistered) return;

  // Must be the PRODUCTION domain — VERCEL_URL points at per-deployment
  // preview hosts which are auth-protected (Telegram gets 401 and queues updates).
  const vercelUrl =
    process.env.NEXT_PUBLIC_APP_URL || "https://aura-musiic.vercel.app";

  const webhookUrl = `${vercelUrl}/api/telegram/webhook`;

  try {
    // Check current webhook
    const infoRes = await fetch(`${BASE}/getWebhookInfo`, { signal: AbortSignal.timeout(5000) });
    const info = await infoRes.json();
    const currentUrl = info.result?.url || "";

    if (currentUrl === webhookUrl) {
      webhookRegistered = true;
      return; // Already registered
    }

    // Set webhook
    const setRes = await fetch(`${BASE}/setWebhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: webhookUrl,
        allowed_updates: ["message", "channel_post", "edited_channel_post"],
        drop_pending_updates: false,
      }),
      signal: AbortSignal.timeout(8000),
    });
    const setData = await setRes.json();
    if (setData.ok) {
      console.log(`[L10Bot] ✅ Webhook registered: ${webhookUrl}`);
      webhookRegistered = true;
    } else {
      console.warn("[L10Bot] Webhook registration failed:", setData.description);
    }
  } catch (err: any) {
    console.warn("[L10Bot] Webhook registration error:", err.message);
  }
}

/**
 * Main export: resolve a song via @L_10_BOT → Telegram CDN.
 *
 * Flow:
 *   1. Ensure webhook is registered (Vercel receives all channel posts)
 *   2. Send "يوتيوب" — bot posts its download menu in the channel
 *   3. Wait (≤20s) for a human to press "بحث اليوتوب صوت" (webhook
 *      marks the window in moonbot_mode when the menu is edited)
 *   4. Send "تحميل {title} {artist}" — answered only inside that window
 *   5. Poll Neon DB until webhook delivers the audio (max 90s)
 *   6. Save to main cache → return stream URL
 */
async function processPendingAudio(
  pending: any,
  videoId: string | undefined,
  title: string,
  artist: string
): Promise<MoonBotResult | null> {
  const fileId: string = pending.tg_file_id;
  const mimeType: string = pending.mime_type || "audio/mpeg";
  const durationSec: number | undefined = pending.duration_sec;
  const fileSize: number | undefined = pending.file_size;
  const resolvedTitle: string = pending.title || title;
  const resolvedArtist: string = pending.artist || artist || "Aura Music";

  // Get direct Telegram CDN URL
  const directUrl = await getTelegramDirectUrl(fileId);
  if (!directUrl) {
    console.warn("[L10Bot] Could not resolve CDN URL for file_id:", fileId);
    return null;
  }

  // Save to main cache (for future instant lookups)
  await saveTelegramCacheRecord({
    videoId,
    title: resolvedTitle,
    artist: resolvedArtist,
    tgFileId: fileId,
    tgMessageId: pending.tg_message_id,
    durationSec,
    fileSize,
    mimeType,
  });

  // Clean up pending record
  query(`DELETE FROM moonbot_pending WHERE tg_file_id = $1`, [fileId]).catch(() => {});

  const streamUrl = `/api/telegram/stream?fileId=${encodeURIComponent(fileId)}&title=${encodeURIComponent(resolvedTitle)}`;

  console.log(`[L10Bot] 🎵 Ready: "${resolvedTitle}" by "${resolvedArtist}" → ${streamUrl}`);

  return {
    fileId,
    streamUrl,
    title: resolvedTitle,
    artist: resolvedArtist,
    durationSec,
    fileSize,
    mimeType,
  };
}

export function cleanQueryForWeciBot(rawTitle: string, rawArtist?: string): {
  primaryQuery: string;
  invertedQuery?: string;
  cleanTitle: string;
  cleanArtist: string;
  isArabic: boolean;
} {
  const extracted = extractSmartArtistAndTitle(rawTitle, rawArtist);
  let title = extracted.title;
  let artist = extracted.artist;

  // If title matches Jannat or Angham classics, enforce the canonical title and artist
  const jannat = JANNAT_OLD_CLASSICS.find(c =>
    c.title.trim().toLowerCase() === title.toLowerCase() ||
    title.toLowerCase().includes(c.title.trim().toLowerCase())
  );
  if (jannat) {
    title = jannat.title;
    artist = "جنات";
  } else {
    const angham = ANGHAM_OLD_CLASSICS.find(c =>
      c.title.trim().toLowerCase() === title.toLowerCase() ||
      title.toLowerCase().includes(c.title.trim().toLowerCase())
    );
    if (angham) {
      title = angham.title;
      artist = "أنغام";
    }
  }

  const isArabic = /[\u0600-\u06FF]/.test(`${title} ${artist}`);

  // Only map Latin artist to Arabic IF it's an Arabic song / artist
  if (isArabic && artist && BILINGUAL_ARTIST_MAP[artist.toLowerCase().trim()]) {
    artist = BILINGUAL_ARTIST_MAP[artist.toLowerCase().trim()];
  }

  const queryParts = [title];
  if (artist && !title.toLowerCase().includes(artist.toLowerCase())) {
    queryParts.push(artist);
  }

  const primaryQuery = queryParts.join(" ").replace(/\s+/g, " ").trim();

  let invertedQuery: string | undefined = undefined;
  if (artist && !title.toLowerCase().includes(artist.toLowerCase())) {
    invertedQuery = `${artist} ${title}`.replace(/\s+/g, " ").trim();
  }

  return { primaryQuery, invertedQuery, cleanTitle: title, cleanArtist: artist, isArabic };
}

// In-flight request deduplication map to prevent multiple Telegram messages for concurrent requests
const botFlightMap = new Map<string, Promise<MoonBotResult | null>>();

export async function resolveViaMoonBot(params: {
  title: string;
  artist?: string;
  videoId?: string;
  forDownload?: boolean;
}): Promise<MoonBotResult | null> {
  let { title, artist = "", videoId, forDownload = false } = params;

  // Resolve classic artist if missing
  const jannat = JANNAT_OLD_CLASSICS.find(c =>
    (videoId && (c.songId === videoId || c.youtubeVideoId === videoId)) ||
    c.title.trim().toLowerCase() === title.trim().toLowerCase()
  );
  if (jannat) {
    title = jannat.title;
    artist = "جنات";
    if (!videoId) videoId = jannat.youtubeVideoId;
  }

  const angham = ANGHAM_OLD_CLASSICS.find(c =>
    (videoId && (c.songId === videoId || c.youtubeVideoId === videoId)) ||
    c.title.trim().toLowerCase() === title.trim().toLowerCase()
  );
  if (angham) {
    title = angham.title;
    artist = "أنغام";
    if (!videoId) videoId = angham.youtubeVideoId;
  }

  if (!BOT_TOKEN || !CHANNEL_ID) {
    console.warn("[WeciBot] Missing BOT_TOKEN or CHANNEL_ID");
    return null;
  }

  // Register webhook if needed (fast no-op after first call)
  await ensureWebhookRegistered();

  // Ensure DB tables exist
  await ensurePendingTable();

  const { primaryQuery, cleanTitle, cleanArtist } = cleanQueryForWeciBot(title, artist);

  // In-flight deduplication: if an identical request is already running, await that exact promise!
  const flightKey = `${cleanTitle}___${cleanArtist || ""}`.toLowerCase().trim();
  const existingFlight = botFlightMap.get(flightKey);
  if (existingFlight) {
    console.log(`[BotResolver] ⚡ Deduplicating concurrent request for "${cleanTitle}" — reusing active bot request!`);
    return existingFlight;
  }

  const runPromise = (async (): Promise<MoonBotResult | null> => {
    // 0. Check if matching audio is ALREADY available in moonbot_pending (from recent bot reply or previous run)
    const existingPending = await findRecentPendingAudio(cleanTitle, cleanArtist);
    if (existingPending) {
      console.log(`[BotResolver] ⚡ Found existing pending audio for "${cleanTitle}" — instant pickup!`);
      return await processPendingAudio(existingPending, videoId, cleanTitle, cleanArtist);
    }

    // ══════════════════════════════════════════════════════════════════
    // TIER 1: Primary Bot (@wecibot) — Command: "تحميل {title} {artist}"
    // ══════════════════════════════════════════════════════════════════
    const weciCommand = `تحميل ${primaryQuery}`;
    console.log(`[BotResolver] 🤖 [Tier 1 @wecibot] Sending: "${weciCommand}" for "${cleanTitle}" by "${cleanArtist}"...`);
    const weciMsgId = await sendMsg(weciCommand);
    if (weciMsgId) {
      const waitTime = forDownload ? 25000 : 18000;
      console.log(`[BotResolver] Sent Tier 1 "${weciCommand}" (msgId=${weciMsgId}) — waiting up to ${waitTime / 1000}s...`);
      const pending = await pollDbForAudio(weciMsgId, cleanTitle, cleanArtist, waitTime);

      // Clean up primary command message
      deleteMsg(weciMsgId).catch(() => {});

      if (pending) {
        console.log(`[BotResolver] ✅ Audio received successfully from Tier 1 (@wecibot) for "${cleanTitle}"!`);
        return await processPendingAudio(pending, videoId, cleanTitle, cleanArtist);
      }
      console.warn(`[BotResolver] ⚠️ @wecibot did not deliver audio for "${cleanTitle}".`);
    }

    // ══════════════════════════════════════════════════════════════════
    // TIER 2: Secondary / Fallback Bot (@L_10_BOT) — Command: "تحميل {title} {artist}"
    // ══════════════════════════════════════════════════════════════════
    const oldBotCommand = `تحميل ${primaryQuery}`;
    console.log(`[BotResolver] 🤖 [Tier 2 @L_10_BOT] Sending fallback: "${oldBotCommand}" for "${cleanTitle}"...`);
    const oldBotMsgId = await sendMsg(oldBotCommand);
    if (oldBotMsgId) {
      console.log(`[BotResolver] Sent Tier 2 "${oldBotCommand}" (msgId=${oldBotMsgId}) — waiting up to 12s...`);
      const pending = await pollDbForAudio(oldBotMsgId, cleanTitle, cleanArtist, 12000);

      // Clean up secondary command message
      deleteMsg(oldBotMsgId).catch(() => {});

      if (pending) {
        console.log(`[BotResolver] ✅ Audio received successfully from old bot (@L_10_BOT) for "${cleanTitle}"!`);
        return await processPendingAudio(pending, videoId, cleanTitle, cleanArtist);
      }
      console.warn(`[BotResolver] ❌ Both bots failed to deliver audio for "${cleanTitle}"`);
    }

    return null;
  })().finally(() => {
    botFlightMap.delete(flightKey);
  });

  botFlightMap.set(flightKey, runPromise);
  return runPromise;
}

