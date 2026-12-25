import { createHash, timingSafeEqual } from 'node:crypto';

const ALLOWED_MODELS = new Set([
  'gemini-3.5-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-3-flash-preview',
]);
const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const FALLBACK_MODEL = 'gemini-flash-lite-latest';
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

const BASE_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow',
};

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: BASE_HEADERS,
  });
}

function passcodeMatches(provided, expected) {
  const a = createHash('sha256').update(String(provided), 'utf8').digest();
  const b = createHash('sha256').update(String(expected), 'utf8').digest();
  return timingSafeEqual(a, b);
}

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: BASE_HEADERS });
}

export async function POST(request) {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  const expectedPasscode = (process.env.KOUYU_PASSCODE || '').trim();

  if (!apiKey || !expectedPasscode) {
    return jsonResponse(
      {
        error:
          'Vercel 後台尚未設定環境變數（GEMINI_API_KEY 或 KOUYU_PASSCODE），請至 Vercel Settings → Environment Variables 新增並重新部署。',
        code: 'NOT_CONFIGURED',
      },
      503
    );
  }

  const provided = (request.headers.get('x-kouyu-passcode') || '').trim();
  if (!provided || !passcodeMatches(provided, expectedPasscode)) {
    return jsonResponse(
      {
        error: '通關密碼不正確，請再確認一次！',
        code: 'INVALID_PASSCODE',
      },
      401
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: '請求格式錯誤（無效的 JSON）。', code: 'BAD_JSON' }, 400);
  }

  if (body?.action === 'verify') {
    return jsonResponse({ ok: true, mode: 'cloud' }, 200);
  }

  if (!Array.isArray(body?.contents) || body.contents.length === 0) {
    return jsonResponse({ error: '缺少必要的對話內容（contents）。', code: 'MISSING_CONTENTS' }, 400);
  }

  const requestedModel = ALLOWED_MODELS.has(body.model) ? body.model : DEFAULT_MODEL;
  const candidates =
    requestedModel === FALLBACK_MODEL
      ? [requestedModel]
      : [requestedModel, FALLBACK_MODEL];

  const upstreamPayload = {
    contents: body.contents,
    generationConfig: body.generationConfig || {
      temperature: 0.65,
      responseMimeType: 'application/json',
    },
  };
  if (body.systemInstruction) {
    upstreamPayload.systemInstruction = body.systemInstruction;
  }

  let lastStatus = 502;
  let lastMessage = 'Gemini 服務暫時無法回應，請稍後再試。';

  for (const model of candidates) {
    const url = `${GEMINI_BASE}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    try {
      const upstream = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(upstreamPayload),
      });

      const text = await upstream.text();
      if (upstream.ok) {
        return new Response(text, { status: 200, headers: BASE_HEADERS });
      }

      lastStatus = upstream.status;
      try {
        const parsed = JSON.parse(text);
        if (parsed?.error?.message) {
          lastMessage = String(parsed.error.message).replaceAll(apiKey, '[REDACTED]');
        }
      } catch {
        lastMessage = `上游錯誤 (${upstream.status})`;
      }

      if (
        (upstream.status === 404 || upstream.status === 429 || upstream.status === 503) &&
        model !== candidates[candidates.length - 1]
      ) {
        continue;
      }

      return jsonResponse(
        { error: `${lastStatus}: ${lastMessage}`, code: 'UPSTREAM_ERROR' },
        lastStatus
      );
    } catch {
      lastStatus = 502;
      lastMessage = '連線 Gemini 服務逾時或中斷，請稍後再試。';
      if (model === candidates[candidates.length - 1]) {
        return jsonResponse({ error: lastMessage, code: 'NETWORK_ERROR' }, 502);
      }
    }
  }

  return jsonResponse({ error: lastMessage, code: 'UPSTREAM_ERROR' }, lastStatus);
}
