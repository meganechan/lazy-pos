// Fake LINE Messaging API + signed webhook helper for e2e (no network).
import http from 'node:http';
import { once } from 'node:events';
import { createHmac } from 'node:crypto';

export async function startFakeLine({ memberCount = 3 } = {}) {
  const calls = [];
  const acceptedRetryKeys = new Set();
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const c of req) body += c;
    const call = { method: req.method, path: req.url, auth: req.headers.authorization, retryKey: req.headers['x-line-retry-key'], body: body ? JSON.parse(body) : null };
    calls.push(call);
    res.setHeader('content-type', 'application/json');
    if (req.url.endsWith('/members/count')) return res.end(JSON.stringify({ count: memberCount }));
    if (req.url === '/v2/bot/message/push' && call.retryKey) {
      if (acceptedRetryKeys.has(call.retryKey)) { res.statusCode = 409; return res.end('{}'); }
      acceptedRetryKeys.add(call.retryKey);
    }
    res.end('{}');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return {
    calls,
    base: `http://127.0.0.1:${server.address().port}`,
    replies: () => calls.filter((c) => c.path === '/v2/bot/message/reply'),
    pushes: () => calls.filter((c) => c.path === '/v2/bot/message/push'),
    close: () => new Promise((r) => server.close(r)),
  };
}

export const signLine = (secret, raw) => createHmac('sha256', secret).update(raw).digest('base64');

// Staff-bot chat driver: say(text) posts a signed text event and returns the
// reply — a string for plain text, the message object otherwise, an array when
// the reply carried several messages, null when the bot stayed silent.
export function lineChat({ base, fake, secret, path = '/line/staff/webhook' }) {
  let seq = 0;
  const webhook = async (events, s = secret, p = path) => {
    const raw = JSON.stringify({ destination: 'x', events });
    return (await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-line-signature': signLine(s, raw) }, body: raw })).status;
  };
  const say = async (t, { group, user } = {}) => {
    const n = fake.replies().length;
    const ev = {
      type: 'message', replyToken: 'rt' + (++seq), timestamp: Date.now(), mode: 'active',
      source: group ? { type: 'group', groupId: group, ...(user ? { userId: user } : {}) } : { type: 'user', userId: user },
      message: { type: 'text', id: String(seq), text: t },
    };
    if (await webhook([ev]) !== 200) throw new Error('webhook rejected');
    if (fake.replies().length === n) return null;
    const msgs = fake.replies().at(-1).body.messages.map((m) => (m.type === 'text' && !m.quickReply ? m.text : m));
    return msgs.length === 1 ? msgs[0] : msgs;
  };
  return { say, webhook };
}
