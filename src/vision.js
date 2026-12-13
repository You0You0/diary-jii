// ============================================================
// 日记姬 (Diary Jii) — 多模态视觉层 (DeepSeek V4 Flash Vision)
// ============================================================
// 负责：将 Telegram 附件(file_id)下载为字节 → base64 → 视觉模型描述。
// 只支持图片（JPEG/PNG/GIF/WebP）；视频用其封面缩略图(thumbnail)。

import { DEEPSEEK_API, DEEPSEEK_VISION_MODEL, VISION_DESC_MAX_CHARS } from './constants.js';

/** 通过 Telegram API 下载文件字节（file_id → getFile → file_path → bytes） */
export async function downloadTelegramFile(env, fileId) {
  const token = env.BOT_TOKEN;
  if (!token) throw new Error('BOT_TOKEN not set');
  const gfResp = await fetch(`https://api.telegram.org/bot${token}/getFile`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file_id: fileId }),
  });
  const gf = await gfResp.json();
  const filePath = gf?.result?.file_path;
  if (!filePath) throw new Error(`getFile failed: ${gf?.description || 'unknown'}`);
  const dlResp = await fetch(`https://api.telegram.org/file/bot${token}/${filePath}`);
  if (!dlResp.ok) throw new Error(`download failed: ${dlResp.status}`);
  return await dlResp.arrayBuffer();
}

/** ArrayBuffer → base64（分块转换，避免超大字符串） */
export function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/** 魔数嗅探图片 MIME（DeepSeek 支持 JPEG/PNG/GIF/WebP）。无法识别返回 null */
export function detectImageMime(buffer) {
  const b = new Uint8Array(buffer);
  if (b.length >= 4 && b[0] === 0xFF && b[1] === 0xD8) return 'image/jpeg';
  if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return 'image/png';
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return null; // 非图片（PDF/doc/zip 等）
}

/**
 * 诊断未知文件格式（用于给用户/Agent 明确提示）。
 * 返回可读的格式名；DeepSeek 视觉不支持时告知如何解决。
 */
export function detectUnsupportedImageFormat(buffer) {
  const b = new Uint8Array(buffer);
  const sig = (start, bytes) => bytes.every((x, i) => b[start + i] === x);
  if (b.length >= 4 && sig(0, [0x00, 0x00, 0x01, 0x00])) {
    return { format: 'ICO', hint: '这是图标文件格式，DeepSeek 视觉只支持 JPEG/PNG/GIF/WebP。把图片重新另存为 PNG/JPEG 再发送即可。' };
  }
  if (b.length >= 8 && sig(4, [0x66, 0x74, 0x79, 0x70])) {
    const brand = String.fromCharCode(b[8], b[9], b[10], b[11]);
    if (brand === 'avif') return { format: 'AVIF', hint: 'AVIF 是新型压缩格式，DeepSeek 视觉暂不支持。转成 PNG/JPEG 再发一次即可。' };
    if (brand === 'heic') return { format: 'HEIC', hint: 'HEIC 是苹果手机常用格式，DeepSeek 视觉暂不支持。用"另存为/导出为 JPEG"转换后再发。' };
    return { format: `ISO-BMFF(${brand})`, hint: '容器格式不被支持，转成 PNG/JPEG 再发。' };
  }
  if (b.length >= 5 && (sig(0, [0x3C, 0x3F, 0x78, 0x6D, 0x6C]) ||
      (b[0] === 0x3C && b[1] === 0x73 && b[2] === 0x76 && b[3] === 0x67))) {
    return { format: 'SVG', hint: 'SVG 是矢量图格式，DeepSeek 视觉不认识。截图成 PNG 或导出为 PNG 再发。' };
  }
  if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4D) {
    return { format: 'BMP', hint: 'BMP 格式不被 DeepSeek 视觉支持，转成 PNG/JPEG 再发。' };
  }
  if (b.length >= 4 && ((sig(0, [0x49, 0x49, 0x2A, 0x00])) || (sig(0, [0x4D, 0x4D, 0x00, 0x2A])))) {
    return { format: 'TIFF', hint: 'TIFF 格式不被 DeepSeek 视觉支持，转成 PNG/JPEG 再发。' };
  }
  return null;
}

/**
 * 调用 DeepSeek 视觉模型描述一张图。
 * @param {string} imageDataUrl - data:image/xxx;base64,YYYY
 * @param {string} prompt - 期望返回的描述指令
 * @returns {Promise<string|null>}
 */
export async function callVision(env, imageDataUrl, prompt) {
  const apiKey = env.DEEPSEEK_API_KEY;
  if (!apiKey) return null;

  try {
    const resp = await fetch(DEEPSEEK_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: DEEPSEEK_VISION_MODEL,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              { type: 'image_url', image_url: { url: imageDataUrl } },
            ],
          },
        ],
        temperature: 0.3,
        max_tokens: 300,
        thinking: { type: 'disabled' },
      }),
    });

    if (!resp.ok) {
      console.error('[callVision] API error:', resp.status);
      return null;
    }
    const data = await resp.json();
    return data.choices?.[0]?.message?.content?.trim() || null;
  } catch (err) {
    console.error('[callVision] error:', err.message);
    return null;
  }
}

/** 日记场景的图片描述 prompt（简洁、第一人称、适合作为日记补注） */
export function buildDiaryImagePrompt(lang = 'zh') {
  if (lang === 'zh') {
    return `请描述这张图片，用于补充到用户的日记中。要求：
1. 用第一人称、口语化的中文，不超过 ${VISION_DESC_MAX_CHARS} 字
2. 说出画面里最关键的内容：主体/场景/人物/地点或时间线索（如"晚上楼下的猫""上课笔记的PPT"）
3. 如果是文字/截图，提炼其要点
4. 只输出描述本身，不要引号、不要"这张图片"之类的开头`;
  }
  return `Describe this image briefly (<=${VISION_DESC_MAX_CHARS} chars) for a diary entry. Focus on the main subject/scene/people. Output only the description.`;
}

/**
 * 一键链路：Telegram file_id → 下载字节 → base64 → 视觉模型描述。
 * @returns {Promise<{desc: string, mime: string} | {desc: null, reason: string, format?: string, hint?: string} | null>}
 *  失败原因细分：unsupported_format（带格式诊断）/ not_image / too_large / download_failed / api_failed / empty
 */
export async function describeTelegramImage(env, fileId) {
  try {
    const buffer = await downloadTelegramFile(env, fileId);
    if (buffer.byteLength > 30 * 1024 * 1024) {
      console.warn('[describeTelegramImage] file too large:', buffer.byteLength);
      return { desc: null, reason: 'too_large', hint: '文件超过 30MB，超出 DeepSeek 请求体限制。压缩后再发送。' };
    }
    const mime = detectImageMime(buffer);
    if (!mime) {
      // 尝试诊断：是"知名但不支持的图片格式"还是真非图片
      const diag = detectUnsupportedImageFormat(buffer);
      if (diag) {
        console.warn(`[describeTelegramImage] unsupported image format: ${diag.format}`);
        return { desc: null, reason: 'unsupported_format', format: diag.format, hint: diag.hint };
      }
      console.warn('[describeTelegramImage] not an image, skip:', buffer.byteLength);
      return { desc: null, reason: 'not_image', hint: '这个文件不是图片，无法进行视觉识别。' };
    }
    const dataUrl = `data:${mime};base64,${arrayBufferToBase64(buffer)}`;
    const desc = await callVision(env, dataUrl, buildDiaryImagePrompt('zh'));
    if (!desc) return { desc: null, reason: 'api_failed', hint: '视觉模型调用失败（网络或 API 问题），稍后再试。' };
    return { desc, mime };
  } catch (e) {
    console.error('[describeTelegramImage] error:', e.message);
    return { desc: null, reason: 'download_failed', hint: '文件下载失败（附件可能已失效）：' + e.message };
  }
}

/** 从 message 对象提取可用于视觉识别的图片 file_id（photo/sticker 本体 / document 图片 / video・animation・video_note 封面缩略图） */
export function pickVisionFileId(msg, mediaType, fileId) {
  if (mediaType === 'photo' || mediaType === 'sticker') return fileId;
  // 电脑端"以文件发送"的图片 → Telegram 记为 document，用 mime_type 判断是否为图片
  if (mediaType === 'document') {
    const mime = msg?.document?.mime_type || '';
    return mime.startsWith('image/') ? fileId : null;
  }
  if (mediaType === 'video') return msg?.video?.thumbnail?.file_id || null;
  if (mediaType === 'video_note') return msg?.video_note?.thumbnail?.file_id || null;
  if (mediaType === 'animation') return msg?.animation?.thumbnail?.file_id || null;
  return null; // voice/audio 不支持（纯音频无视觉内容）
}

/** 按用户问题重新看图（追问场景：ai_desc 缓存只摘要了要点，用户问细节需重看） */
export async function askImageQuestion(env, fileId, question) {
  const prompt = `用户就这张图片提出了问题，请仔细看图后回答：
问题：${question}

要求：
1. 若图片是表格/截图/文字，逐项读出与问题相关的确切内容（人名/数字/条目）
2. 若图片中找不到相关信息，如实说"图里没有"，不要编造
3. 回答用中文，简洁但完整（150字以内）`;
  const buffer = await downloadTelegramFile(env, fileId);
  if (buffer.byteLength > 30 * 1024 * 1024) {
    console.warn('[askImageQuestion] file too large:', buffer.byteLength);
    return null;
  }
  const mime = detectImageMime(buffer);
  if (!mime) {
    const diag = detectUnsupportedImageFormat(buffer);
    console.warn(`[askImageQuestion] unsupported: ${diag?.format || 'not_image'}`);
    return null;
  }
  const dataUrl = `data:${mime};base64,${arrayBufferToBase64(buffer)}`;
  const answer = await callVision(env, dataUrl, prompt);
  return answer ? { answer, mime } : null;
}
