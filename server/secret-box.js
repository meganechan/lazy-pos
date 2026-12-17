// AES-256-GCM for per-store secrets at rest (LINE channel secret/token, later
// AI agent keys). Key = SETTINGS_ENC_KEY, base64 of 32 random bytes:
//   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
// No key → secretBox() returns null: the server still boots, but saving or
// using a secret is refused (never stored in plaintext).
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export function secretBox(keyB64) {
  const key = keyB64 ? Buffer.from(keyB64, 'base64') : null;
  if (!key || key.length !== 32) return null;
  return {
    seal(plain) {
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
      return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), body.toString('base64')].join(':');
    },
    open(sealed) {
      const [v, iv, tag, body] = String(sealed).split(':');
      if (v !== 'v1') throw new Error('unknown secret format');
      const d = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
      d.setAuthTag(Buffer.from(tag, 'base64'));
      return Buffer.concat([d.update(Buffer.from(body, 'base64')), d.final()]).toString('utf8');
    },
  };
}
