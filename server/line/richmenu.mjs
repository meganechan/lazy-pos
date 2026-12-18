// Create the customer rich menu on a shop's OWN LINE OA (§CRM-1).
// Dry run by default: prints what it would do and sends nothing.
//   node line/richmenu.mjs <image.png|jpg 2500x843, ≤1MB>            # dry run
//   LINE_TOKEN=<shop channel access token> node line/richmenu.mjs <image> --apply
// The token is read from env only; never pass it as an argument or commit it.
// --apply changes the shop's LINE OA: run it only after the shop owner (Tony
// for RM) says so.
import { readFileSync } from 'node:fs';

const [image, flag] = process.argv.slice(2);
const menu = JSON.parse(readFileSync(new URL('./richmenu.json', import.meta.url)));
if (!image) { console.error('usage: node line/richmenu.mjs <image> [--apply]'); process.exit(2); }
const png = readFileSync(image);
const type = image.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg';
console.log(`menu "${menu.name}": ${menu.areas.map((a) => a.action.data).join(', ')} · image ${png.length} bytes ${type}`);
if (flag !== '--apply') { console.log('dry run: nothing sent (add --apply with LINE_TOKEN set)'); process.exit(0); }

const token = process.env.LINE_TOKEN;
if (!token) { console.error('LINE_TOKEN not set'); process.exit(2); }
const call = async (url, init) => {
  const r = await fetch(url, { ...init, headers: { authorization: `Bearer ${token}`, ...init.headers } });
  if (!r.ok) throw new Error(`${init.method} ${url} → ${r.status} ${await r.text()}`);
  return r.headers.get('content-type')?.includes('json') ? r.json() : {};
};
const { richMenuId } = await call('https://api.line.me/v2/bot/richmenu', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(menu) });
await call(`https://api-data.line.me/v2/bot/richmenu/${richMenuId}/content`, { method: 'POST', headers: { 'content-type': type }, body: png });
await call(`https://api.line.me/v2/bot/user/all/richmenu/${richMenuId}`, { method: 'POST', headers: {} });
console.log('default rich menu set:', richMenuId);
