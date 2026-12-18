// LINE OA Messaging adapter.
// - createLineAdapter(env): quote push/confirm — still a demo mock (never sends);
//   moves to the per-store client with customer LINE booking (plan step 4).
// - createLineClient / verifyLineSignature (below): the real per-store client,
//   used by LINE attendance in the staff group.

import { randomUUID, createHmac, timingSafeEqual, createHash } from 'node:crypto';

export function createLineAdapter(env = {}) {
  const token = env.LINE_CHANNEL_ACCESS_TOKEN;
  const secret = env.LINE_CHANNEL_SECRET;
  // This adapter is a stub even when credentials are present. Never claim delivery.
  const mock = true;
  if (mock) {
    console.log('[line] demo adapter: no LINE message is sent');
  }

  return {
    mock,
    // pushQuote({ lineUserId, ticketId, quotedTotal })
    //   -> Promise<{ lineMsgId: string }>
    async pushQuote({ lineUserId, ticketId, quotedTotal } = {}) {
      return { lineMsgId: 'line_' + randomUUID().slice(0, 8), mock: true, sent: false };
    },

    // confirm({ ticketId }) -> Promise<{ confirmed: true }>
    // (mock acknowledgement of a customer confirm)
    async confirm({ ticketId } = {}) {
      return { confirmed: true };
    },
  };
}

// ---- Real per-store LINE Messaging API client (§LINE-1) ----
// One client per store: credentials come from that store's store_line row, not
// env. LINE_API_BASE overrides the host so e2e can point at a fake LINE server.

export const LINE_API_BASE = process.env.LINE_API_BASE || 'https://api.line.me';
// Message content (images a customer sends) is served from a separate host.
export const LINE_API_DATA_BASE = process.env.LINE_API_DATA_BASE || process.env.LINE_API_BASE || 'https://api-data.line.me';

// x-line-signature = base64(HMAC-SHA256(channel secret, raw request body)).
export function verifyLineSignature(secret, rawBody, signature) {
  if (!secret || !rawBody || typeof signature !== 'string') return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  const got = Buffer.from(signature, 'base64');
  return got.length === expected.length && timingSafeEqual(got, expected);
}

// Deterministic UUID for X-Line-Retry-Key: re-sending the same logical push
// (e.g. after a timeout) is accepted once by LINE, then answered 409.
export function retryKeyFor(name) {
  const h = createHash('sha256').update(name).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function createLineClient({ accessToken, apiBase = LINE_API_BASE }) {
  const call = async (method, path, body, headers = {}) => {
    const r = await fetch(apiBase + path, {
      method,
      signal: AbortSignal.timeout(10000),
      headers: { authorization: `Bearer ${accessToken}`, ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!r.ok) {
      const e = new Error(`LINE ${method} ${path} → ${r.status}`);
      e.status = r.status;
      throw e;
    }
    return r.headers.get('content-type')?.includes('json') ? r.json() : {};
  };
  return {
    reply: (replyToken, messages) => call('POST', '/v2/bot/message/reply', { replyToken, messages }),
    // Returns { duplicate: true } when LINE already accepted this retry key.
    async push(to, messages, retryKey) {
      try {
        await call('POST', '/v2/bot/message/push', { to, messages }, retryKey ? { 'X-Line-Retry-Key': retryKey } : {});
        return { duplicate: false };
      } catch (e) {
        if (e.status === 409 && retryKey) return { duplicate: true };
        throw e;
      }
    },
    groupMemberCount: async (groupId) =>
      (await call('GET', `/v2/bot/group/${encodeURIComponent(groupId)}/members/count`)).count,
    // Up to 500 user ids per call; quota counts each recipient (§CRM-1 promotions).
    async multicast(to, messages, retryKey) {
      try {
        await call('POST', '/v2/bot/message/multicast', { to, messages }, retryKey ? { 'X-Line-Retry-Key': retryKey } : {});
        return { duplicate: false };
      } catch (e) {
        if (e.status === 409 && retryKey) return { duplicate: true };
        throw e;
      }
    },
    // Bytes of an image/file a user sent: { data: Buffer, type }.
    // Over maxBytes → throws { tooLarge } without reading the rest.
    async content(messageId, maxBytes = Infinity) {
      const ac = new AbortController(); const timer = setTimeout(() => ac.abort(), 15000);
      try {
        const r = await fetch(`${LINE_API_DATA_BASE}/v2/bot/message/${encodeURIComponent(messageId)}/content`, {
          signal: ac.signal, headers: { authorization: `Bearer ${accessToken}` },
        });
        if (!r.ok) throw Object.assign(new Error(`LINE content ${messageId} → ${r.status}`), { status: r.status });
        const tooLarge = () => { ac.abort(); return Object.assign(new Error(`LINE content ${messageId} over ${maxBytes} bytes`), { tooLarge: true }); };
        if (Number(r.headers.get('content-length')) > maxBytes) throw tooLarge();
        const parts = []; let n = 0;
        for await (const chunk of r.body) {
          n += chunk.length;
          if (n > maxBytes) throw tooLarge();
          parts.push(chunk);
        }
        return { data: Buffer.concat(parts), type: (r.headers.get('content-type') || '').split(';')[0] };
      } finally { clearTimeout(timer); }
    },
    // 1:1 friend's profile (displayName) — used to offer "use your LINE name".
    profile: (userId) => call('GET', `/v2/bot/profile/${encodeURIComponent(userId)}`),
    groupMemberProfile: (groupId, userId) =>
      call('GET', `/v2/bot/group/${encodeURIComponent(groupId)}/member/${encodeURIComponent(userId)}`),
  };
}
