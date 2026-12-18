import express from 'express';
import { BUSINESS_TIME_ZONE } from './business-time.js';
import 'express-async-errors';
import { validAmount, validateDateRange } from './validation.js';
import pg from 'pg';
import multer from 'multer';
import {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import { readFileSync } from 'node:fs';
import { randomUUID, randomInt } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import heicConvert from 'heic-convert';
import { createBeamAdapter } from './adapters/beam.js';
import { createBeamBoltAdapter } from './adapters/beamBolt.js';
import { createLineAdapter, createLineClient, verifyLineSignature, retryKeyFor } from './adapters/line.js';
import { secretBox } from './secret-box.js';
import * as lineHooks from './line-hooks.js';
import { crm } from './crm.js';
import {
  businessClock, morningPostDue, autoCheckoutDue, parseCommand, pickLocation,
  morningPostMessage, chooseLocationMessage, summaryText, validHhmm,
} from './line-attendance.js';
import { newTicketText } from './line-notify.js';
import {
  hashPin,
  verifyPin,
  createSession,
  getSession,
  destroySession,
  canonicalUserId,
  takeLoginAttempt,
  clearLoginAttempts,
} from './auth.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 8080;

// Swappable integration adapters — instantiated once from env at startup.
// Mock now, real later, WITHOUT changing core endpoint logic.
const beamAdapter = createBeamAdapter(process.env);
const beamBoltAdapter = createBeamBoltAdapter(process.env);
const lineAdapter = createLineAdapter(process.env);

// §4 INVARIANT 2: idempotency key may only be reused for retries within this
// window. Beyond it, the key is considered expired → no retry, manual reconcile.
const IDEMPOTENCY_REUSE_WINDOW_MS = 12 * 60 * 60 * 1000; // 12 hours
const { Pool } = pg;
const pool = new Pool({
  // Apply the business day to every pooled connection (date casts, CURRENT_DATE).
  options: `-c timezone=${BUSINESS_TIME_ZONE}`,
  connectionString:
    process.env.DATABASE_URL ||
    'postgres://lazy:lazy@localhost:5432/lazypos',
});

const q = (text, params) => pool.query(text, params);

// ---- §issue#29 service images → DigitalOcean Spaces (S3-compatible) ----
// Config is read from env at startup (injected by coolify) — never hardcoded.
// Spaces uses virtual-hosted-style URLs on the SDK v3 default (forcePathStyle
// false), which is the documented path for <bucket>.<region>.digitaloceanspaces.com.
const SPACES_BUCKET = process.env.SPACES_BUCKET;
const SPACES_REGION = process.env.SPACES_REGION;
const SPACES_ENDPOINT = process.env.SPACES_ENDPOINT;
const SPACES_PUBLIC_BASE = process.env.SPACES_PUBLIC_BASE;
// Built once at module scope (not per request).
const s3 = new S3Client({
  region: SPACES_REGION,
  endpoint: SPACES_ENDPOINT,
  credentials: {
    accessKeyId: process.env.SPACES_KEY,
    secretAccessKey: process.env.SPACES_SECRET,
  },
});

// multer: in-memory storage, 10MB/file, images only. Buffers go straight to S3.
// Tight server-side mime allowlist (don't trust the client) — jpeg/png/webp +
// HEIC/HEIF (iOS). HEIC/HEIF are converted to JPEG before upload (#46 Part 2).
// 10MB cap: iOS HEIC originals routinely exceed the old 5MB limit.
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const ALLOWED_IMAGE_MIME = new Set([
  'image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif',
]);

// iOS sometimes sends image/heic|heif, and sometimes an empty mimetype with a
// .heic/.heif filename — treat either as HEIC so it gets converted to JPEG.
function isHeic(file) {
  const mt = file.mimetype || '';
  return mt === 'image/heic' || mt === 'image/heif'
    || /\.hei[cf]$/i.test(file.originalname || '');
}
const uploadImages = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_BYTES },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_IMAGE_MIME.has(file.mimetype) || isHeic(file)) return cb(null, true);
    cb(null, false); // silently skip disallowed types (no hard crash)
  },
});

// Map a mimetype/filename to a file extension for the S3 key.
function imageExt(file) {
  const fromName = (file.originalname || '').split('.').pop();
  if (fromName && /^[a-zA-Z0-9]{1,5}$/.test(fromName) && fromName !== file.originalname)
    return fromName.toLowerCase();
  const sub = (file.mimetype || '').split('/')[1] || 'bin';
  return (sub === 'jpeg' ? 'jpg' : sub).toLowerCase();
}

// ---- bootstrap: schema + seed (idempotent) ----
async function bootstrap() {
  const schema = readFileSync(join(__dirname, '../db/schema.sql'), 'utf8');
  await q(schema);
  // §issue#29 — service images table (also in db/schema.sql; kept here so the
  // bootstrap runner is self-contained and idempotent).
  await q(`CREATE TABLE IF NOT EXISTS service_image (
    id          SERIAL PRIMARY KEY,
    store_id    INT,
    service_id  INT REFERENCES service(id) ON DELETE CASCADE,
    url         TEXT NOT NULL,
    sort_order  INT DEFAULT 0,
    is_menu     BOOLEAN DEFAULT false,
    created_at  TIMESTAMPTZ DEFAULT now()
  )`);
  // §issue#31 — menu image flag. Idempotent ADD COLUMN migrates deployed DBs.
  await q(`ALTER TABLE service_image ADD COLUMN IF NOT EXISTS is_menu BOOLEAN DEFAULT false`);
  // §issue#37 — soft-delete (void) column on ticket. Idempotent migrate.
  await q(`ALTER TABLE ticket ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ`);
  // §issue#42 — add-on service flag. Idempotent ADD COLUMN migrates deployed DBs.
  await q(`ALTER TABLE service ADD COLUMN IF NOT EXISTS is_addon BOOLEAN DEFAULT false`);
  // §issue#31 — one-time (idempotent) backfill: every service that HAS images
  // but has NO is_menu=true image gets its lowest-sort_order (tiebreak id) image
  // promoted to menu. Only touches services currently lacking a menu, so it's
  // safe to run on every boot.
  await q(`
    UPDATE service_image SET is_menu = true
     WHERE id IN (
       SELECT DISTINCT ON (service_id) id
         FROM service_image
        WHERE service_id IN (
          SELECT service_id FROM service_image
           GROUP BY service_id
          HAVING bool_or(is_menu) IS NOT TRUE
        )
        ORDER BY service_id, sort_order, id
     )`);
  const { rows } = await q('SELECT count(*)::int AS n FROM store');
  if (rows[0].n === 0) {
    const seed = readFileSync(join(__dirname, '../db/seed.sql'), 'utf8');
    await q(seed);
    console.log('[bootstrap] seeded demo data');
  }
  // §v0.8 — keep store #1 as the demo tenant. Give it a stable shop code so the
  // shop-login picker can find it. Only set if it exists with a NULL code.
  await q(
    "UPDATE store SET code='LAZY01' WHERE id=1 AND code IS NULL");
  await ensureDefaultLocations(q);
  // Demo users seeded from JS (not seed.sql) because PIN hashing lives in JS.
  // PINs are stored scrypt-hashed — never log the raw PINs.
  const { rows: userRows } = await q('SELECT count(*)::int AS n FROM app_user');
  if (userRows[0].n === 0) {
    await q(
      `INSERT INTO app_user (store_id, name, role, pin_hash)
       VALUES (1,$1,'owner',$2),(1,$3,'staff',$4)`,
      [
        'เจ้าของร้าน (Owner)', hashPin('1234'),
        'พนักงาน (Staff)', hashPin('5678'),
      ]);
    console.log('[bootstrap] seeded demo users (owner + staff) with hashed PINs');
  }
  console.log('[bootstrap] schema ready');
}

async function withRetry(fn, tries = 30) {
  for (let i = 0; i < tries; i++) {
    try { return await fn(); }
    catch (e) {
      console.log(`[bootstrap] db not ready (${i + 1}/${tries}): ${e.code || e.message}`);
      await new Promise(r => setTimeout(r, 2000));
    }
  }
  throw new Error('database never became ready');
}

// ---- audit helper ----
// Inserts an audit_log row. Wrapped so an audit failure NEVER breaks the
// main request (best-effort logging).
async function audit(actorUserId, storeId, action, entity, entityId, detail, query = q) {
  const transactional = query !== q;
  if (transactional) await query('SAVEPOINT audit_write');
  try {
    await query(
      `INSERT INTO audit_log (store_id, actor_user_id, action, entity, entity_id, detail)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [
        storeId ?? null,
        actorUserId ?? null,
        action,
        entity ?? null,
        entityId == null ? null : String(entityId),
        detail == null ? null : JSON.stringify(detail),
      ]);
  } catch (e) {
    if (transactional) await query('ROLLBACK TO SAVEPOINT audit_write');
    console.error('[audit] failed to write audit row:', e.message);
  } finally {
    if (transactional) await query('RELEASE SAVEPOINT audit_write');
  }
}

// ---- helpers ----

// PIN policy: numeric, 4–6 digits. Shared by signup + user create/update so the
// rule is defined once (DRY). Returns true if the PIN is acceptable.
const isValidPin = (p) => /^\d{4,6}$/.test(p == null ? '' : String(p).trim());
const PIN_RULE_MSG = 'PIN ต้องเป็นตัวเลข 4–6 หลัก';

// §v0.6 — derived "busy until" for a ticket. A ticket locks its technician only
// while in_progress with both started_at and est_minutes set. Returns a Date or
// null. busy_until = started_at + est_minutes*60000ms.
function busyUntil(t) {
  if (!t || t.status !== 'in_progress' || !t.started_at || t.est_minutes == null)
    return null;
  return new Date(new Date(t.started_at).getTime() + Number(t.est_minutes) * 60000);
}

// §v0.6 — effective minutes for a ticket_item: explicit minutes, else fall back
// to the service's duration_min. Row must carry minutes + duration_min columns.
function itemMinutes(row) {
  return row.minutes == null ? Number(row.duration_min) || 0 : Number(row.minutes);
}

// §v0.6 — recompute ticket.est_minutes = Σ(effective minutes × qty) from live
// items (per-item minutes, falling back to service.duration_min). Persists and
// returns the new total.
// §v0.8 — store-scoped: only recompute over items belonging to this store's
// ticket. The UPDATE is constrained to the ticket id (already store-scoped by
// the caller that resolved it).
async function recomputeEstMinutes(ticketId) {
  const rows = (await q(
    `SELECT ti.minutes, ti.qty, s.duration_min
       FROM ticket_item ti LEFT JOIN service s ON s.id = ti.service_id
      WHERE ti.ticket_id=$1`, [ticketId])).rows;
  const est = rows.reduce((sum, r) => sum + itemMinutes(r) * Number(r.qty), 0);
  await q('UPDATE ticket SET est_minutes=$2 WHERE id=$1', [ticketId, est]);
  return est;
}

// §v1.2 — discount + staff-pricing helpers.
// round2: money rounding to 2 decimals (Math.round avoids float drift).
const round2 = (x) => Math.round(Number(x) * 100) / 100;
const clamp = (x, lo, hi) => Math.min(Math.max(Number(x), lo), hi);

// discountAmount: pure. percent → gross * clamp(value,0,100)/100; baht →
// min(max(value,0), gross). Never exceeds gross, never negative. Anything else
// (null/unknown type) → 0.
function discountAmount(gross, type, value) {
  const g = Number(gross) || 0;
  const v = Number(value);
  if (!Number.isFinite(v)) return 0;
  if (type === 'percent') return round2(g * clamp(v, 0, 100) / 100);
  if (type === 'baht') return round2(Math.min(Math.max(v, 0), g));
  return 0;
}

// getSettings: store_settings row, or the all-zero defaults if none. Read-only —
// never inserts a row (PUT /api/settings owns creation).
async function getSettings(storeId) {
  const row = (await q('SELECT * FROM store_settings WHERE store_id=$1', [storeId])).rows[0];
  return row || {
    max_discount_percent: 0,
    max_discount_baht: 0,
    daily_discount_quota: 0,
    daily_staff_price_quota: 0,
  };
}

// getEffectiveSettings: the discount/quota limits that actually apply to a user.
// §v1.3 — a per-staff override (staff_settings) wins field-by-field when set;
// any NULL field falls back to the store default (store_settings).
async function getEffectiveSettings(storeId, userId) {
  const store = await getSettings(storeId);
  const ov = (await q(
    'SELECT * FROM staff_settings WHERE store_id=$1 AND user_id=$2',
    [storeId, userId])).rows[0];
  const pick = (f) => (ov && ov[f] != null ? Number(ov[f]) : Number(store[f]));
  return {
    max_discount_percent: pick('max_discount_percent'),
    max_discount_baht: pick('max_discount_baht'),
    daily_discount_quota: pick('daily_discount_quota'),
    daily_staff_price_quota: pick('daily_staff_price_quota'),
  };
}

// verifyOwnerPin: true if `pin` matches ANY active owner's PIN for this store.
// Reuses verifyPin from ./auth.js (hashing untouched). Empty pin → false.
async function verifyOwnerPin(storeId, pin) {
  if (!pin) return false;
  const key = `override:${storeId}`;
  if (!takeLoginAttempt(key)) return false; // reserve before the DB await
  const owners = (await q(
    "SELECT pin_hash FROM app_user WHERE store_id=$1 AND role='owner' AND active",
    [storeId])).rows;
  const valid = owners.some((o) => verifyPin(pin, o.pin_hash));
  if (valid) clearLoginAttempts(key);
  return valid;
}

// §v1.5 — is this user checked in (and not checked out) for today?
async function isCheckedIn(storeId, userId) {
  const row = (await q(
    `SELECT check_in_at, check_out_at FROM attendance
      WHERE store_id=$1 AND user_id=$2 AND day=CURRENT_DATE`,
    [storeId, userId])).rows[0];
  return !!(row && row.check_in_at && !row.check_out_at);
}

// todayUsage: how many `kind` actions this user has logged today (0 if none).
async function todayUsage(storeId, userId, kind) {
  const row = (await q(
    `SELECT count FROM staff_daily_usage
      WHERE store_id=$1 AND user_id=$2 AND day=CURRENT_DATE AND kind=$3`,
    [storeId, userId, kind])).rows[0];
  return row ? Number(row.count) : 0;
}

// bumpUsage: increment today's counter for (store,user,kind), upserting the row.
async function bumpUsage(storeId, userId, kind) {
  await q(
    `INSERT INTO staff_daily_usage (store_id, user_id, day, kind, count)
     VALUES ($1,$2,CURRENT_DATE,$3,1)
     ON CONFLICT (store_id, user_id, day, kind)
     DO UPDATE SET count = staff_daily_usage.count + 1`,
    [storeId, userId, kind]);
}

// §v0.8 — store-scoped ticket detail. storeId constrains the parent ticket
// lookup; if the ticket is not in this store (or absent) → null (caller 404s).
// All child rows (member, items, payments, quote) hang off this scoped ticket.
async function ticketDetail(id, storeId, query = q) {
  const t = (await query(
    'SELECT * FROM ticket WHERE id=$1 AND store_id=$2', [id, storeId])).rows[0];
  if (!t) return null;
  const member = t.member_id
    ? (await query('SELECT * FROM member WHERE id=$1 AND store_id=$2', [t.member_id, storeId])).rows[0] || null
    : null;
  const assigned = t.assigned_user_id
    ? (await query('SELECT id, name, role FROM app_user WHERE id=$1 AND store_id=$2', [t.assigned_user_id, storeId])).rows[0]
    : null;
  const items = (await query(
    `SELECT ti.*, COALESCE(s.name, ti.custom_name) AS service_name, s.category, s.duration_min
       FROM ticket_item ti LEFT JOIN service s ON s.id = ti.service_id
      WHERE ti.ticket_id=$1 ORDER BY ti.id`, [id])).rows
    .map(r => {
      // §v1.2 — per-item discount: gross = price×qty, net = gross − discount.
      const gross = Number(r.quoted_price) * r.qty;
      const discount_amount = discountAmount(gross, r.discount_type, r.discount_value);
      return {
        ...r,
        minutes: itemMinutes(r),
        is_custom: r.service_id == null,
        discount_type: r.discount_type ?? null,
        discount_value: r.discount_value == null ? null : Number(r.discount_value),
        discount_amount,
        net: round2(gross - discount_amount),
      };
    });
  const payments = (await query(
    'SELECT * FROM payment WHERE ticket_id=$1 ORDER BY payment_seq', [id])).rows;
  const quote = (await query(
    'SELECT * FROM quote_confirm WHERE ticket_id=$1 ORDER BY id DESC LIMIT 1', [id])).rows[0] || null;
  // §v1.2 — totals after discounts. items_gross = Σ gross; subtotal = Σ net
  // (after per-item discounts); then the bill-level discount on the subtotal.
  // `total` stays the NET total so the existing payment flow charges the
  // discounted amount. discount_total = total savings (for the receipt).
  const items_gross = round2(items.reduce((s, i) => s + Number(i.quoted_price) * i.qty, 0));
  const subtotal = round2(items.reduce((s, i) => s + i.net, 0));
  const bill_discount_amount = discountAmount(subtotal, t.discount_type, t.discount_value);
  const total = round2(subtotal - bill_discount_amount);
  const discount_total = round2((items_gross - subtotal) + bill_discount_amount);
  const paid = payments.filter(p => p.status === 'success')
    .reduce((s, p) => s + Number(p.amount), 0);
  const bu = busyUntil(t);
  return {
    ...t,
    member,
    line_mock: lineAdapter.mock,
    assigned_name: assigned ? assigned.name : null,
    busy_until: bu ? bu.toISOString() : null,
    discount_type: t.discount_type ?? null,
    discount_value: t.discount_value == null ? null : Number(t.discount_value),
    items, payments, quote,
    items_gross, subtotal, bill_discount_amount, discount_total,
    total, paid,
  };
}

// §issue#31 Part 4 — close-on-pay. Shared 'closed' transition used by BOTH the
// manual close endpoint and the auto-close-on-full-payment path (DRY). This
// ONLY updates ticket.status/closed_at — it never touches payment rows, the
// idempotency key, or any hash (SACRED untouched).
async function closeTicketRow(ticketId, storeId, userId, action, query = q) {
  await query("UPDATE ticket SET status='closed', closed_at=now() WHERE id=$1 AND store_id=$2 AND status<>'closed'",
    [ticketId, storeId]);
  await audit(userId, storeId, action, 'ticket', ticketId, null, query);
}

// Auto-close a bill once it is fully paid. Called AFTER the payment insert /
// idempotency logic (unchanged) on every path a payment can become success
// (cash, beam_edc, bolt poll, bolt webhook). Reads the post-payment totals and
// flips status→'closed' ONLY when success-paid ≥ net total (>0). Unpaid/partial
// payments are 'pending' (not counted in `paid`) so they never reach total →
// the bill stays open, exactly as specified.
async function maybeCloseOnFullPayment(ticketId, storeId, userId, query = q) {
  const d = await ticketDetail(ticketId, storeId, query);
  if (!d || d.status === 'closed') return;
  if (!(Number(d.total) > 0)) return;            // empty bill / nothing due
  if (Number(d.paid) < Number(d.total)) return;  // unpaid / partial → keep open
  await closeTicketRow(ticketId, storeId, userId, 'ticket_auto_close_paid', query);
}

// Serialize payment decisions on the ticket, including totals, sequence and close.
// Provider calls happen AFTER commit: the stored idempotency key stays durable.
const conflict = code => Object.assign(new Error(code), { status: 409 });
async function withTicketLock(ticketId, storeId, work) {
  const client = await pool.connect();
  const query = (text, params) => client.query(text, params);
  try {
    await query('BEGIN');
    const ticket = (await query('SELECT * FROM ticket WHERE id=$1 AND store_id=$2 FOR UPDATE',
      [ticketId, storeId])).rows[0];
    if (!ticket) throw Object.assign(new Error('ticket not found'), { status: 404 });
    const result = await work(query, ticket);
    await query('COMMIT');
    return result;
  } catch (error) {
    await query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

async function paymentBalance(query, ticket, checkPending = true) {
  if (ticket.status === 'closed' || ticket.voided_at) throw conflict('ticket_closed');
  if (checkPending && (await query(
    "SELECT 1 FROM payment WHERE ticket_id=$1 AND method='beam_edc' AND status='pending' LIMIT 1",
    [ticket.id])).rowCount) throw conflict('pending_card_payment');
  const detail = await ticketDetail(ticket.id, ticket.store_id, query);
  const outstanding = round2(Math.max(0, detail.total - detail.paid));
  if (outstanding === 0) throw conflict('amount_exceeds_outstanding');
  return outstanding;
}

// Webhook/poll/cancel share one transition gate. Re-read under the ticket lock:
// a request's earlier snapshot must not overwrite a concurrent success/void.
async function transitionPayment(p, requested, actorId) {
  return withTicketLock(p.ticket_id, p.store_id, async (query) => {
    const current = (await query('SELECT * FROM payment WHERE id=$1 AND ticket_id=$2 FOR UPDATE',
      [p.id, p.ticket_id])).rows[0];
    const allowed = current.status === 'pending'
      || (current.status === 'failed' && ['success', 'voided'].includes(requested));
    const applied = !!requested && allowed && current.status !== requested;
    if (applied) {
      await query('UPDATE payment SET status=$2 WHERE id=$1', [p.id, requested]);
      if (requested === 'success') await maybeCloseOnFullPayment(p.ticket_id, p.store_id, actorId, query);
    }
    return { status: applied ? requested : current.status, applied };
  });
}

// §v1.4 — ticket access guard (staff see only their own bills). Resolves the
// ticket store-scoped; owner has full access; a staff may only touch a ticket
// they are assigned to OR opened (created_by). Writes the HTTP error itself and
// returns null when denied (404 not-in-store, 403 someone else's), so callers
// do: `const t = await guardTicket(req, res); if (!t) return;`
async function guardTicket(req, res) {
  const row = (await q(
    'SELECT id, assigned_user_id, created_by FROM ticket WHERE id=$1 AND store_id=$2',
    [req.params.id, req.user.storeId])).rows[0];
  if (!row) { res.status(404).json({ error: 'not found' }); return null; }
  if (req.user.role !== 'owner'
      && row.assigned_user_id !== req.user.id
      && row.created_by !== req.user.id) {
    res.status(403).json({ error: 'forbidden' });
    return null;
  }
  return row;
}

const app = express();
// Capture the raw request body so the Beam webhook receiver can verify the
// HMAC signature over the exact bytes (express.json() otherwise discards them).
app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));

// ---- auth middleware ----
// requireAuth: resolve Bearer token → req.user. Missing/invalid → 401.
// async now — sessions are looked up in the DB (durable across restart).
async function requireAuth(req, res, next) {
  const header = req.headers['authorization'] || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : null;
  let session;
  try {
    session = await getSession(q, token);
  } catch (e) {
    console.error('[requireAuth]', e);
    return res.status(500).json({ error: 'session_lookup_failed' });
  }
  if (!session) return res.status(401).json({ error: 'unauthorized' });
  req.user = {
    id: session.userId,
    name: session.name,
    role: session.role,
    storeId: session.storeId,
    token,
  };
  next();
}

// requireOwner: must already be authed; owner role only, else 403.
function requireOwner(req, res, next) {
  if (!req.user || req.user.role !== 'owner')
    return res.status(403).json({ error: 'forbidden' });
  next();
}

// §v0.8 — generate a short, unique, uppercased alphanumeric shop code. Avoids
// ambiguous chars (0/O, 1/I). Retries on the (unlikely) unique-index collision.
function randomShopCode(len = 6) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < len; i++)
    s += alphabet[Math.floor(Math.random() * alphabet.length)];
  return s;
}

// §v0.8 — standard starter service catalog copied into every new store on signup
// so the shop is usable immediately. (Mirrors the demo seed set.)
const DEFAULT_SERVICES = [
  ['Classic Manicure', 'Manicure', 350, 40],
  ['Gel Manicure', 'Manicure', 650, 60],
  ['Classic Pedicure', 'Pedicure', 450, 50],
  ['Gel Pedicure', 'Pedicure', 750, 70],
  ['Nail Art (per nail)', 'Art', 80, 15],
  ['Gel Removal', 'Care', 150, 20],
  ['Hand Spa & Paraffin', 'Spa', 500, 45],
  ['Acrylic Extension', 'Extension', 1200, 120],
];

// ---- PUBLIC API (no token) ----
app.get('/api/health', (_req, res) => res.json({ ok: true }));

// §v0.8 — list shops for the login picker. Shop name/code are NOT sensitive;
// user lists are (see /api/auth/users which now requires a store filter).
app.get('/api/auth/shops', async (_req, res) => {
  const rows = (await q(
    'SELECT id, code, name FROM store WHERE code IS NOT NULL ORDER BY name')).rows;
  res.json(rows);
});

// §v0.8 — shop-scoped login picker. REQUIRES ?store_id=<id> or ?code=<code>;
// returns ONLY that store's active users. Without a store filter → [] (no
// cross-shop user-list leakage).
app.get('/api/auth/users', async (req, res) => {
  const { store_id, code } = req.query;
  let storeId = null;
  if (store_id != null && String(store_id).trim() !== '') {
    storeId = Number(store_id);
    if (!Number.isInteger(storeId)) return res.json([]);
  } else if (code != null && String(code).trim() !== '') {
    const s = (await q(
      'SELECT id FROM store WHERE code=$1', [String(code).trim()])).rows[0];
    if (!s) return res.json([]);
    storeId = s.id;
  } else {
    return res.json([]);
  }
  const rows = (await q(
    'SELECT id, name, role FROM app_user WHERE store_id=$1 AND active ORDER BY role, name',
    [storeId])).rows;
  res.json(rows);
});

// Login — verify PIN, issue session token. Audits 'login' on success.
// §v0.8 — userId already implies a store; the issued session carries that
// store_id and the response user includes store_id.
app.post('/api/auth/login', async (req, res) => {
  const { userId, pin } = req.body || {};
  const id = canonicalUserId(userId);
  if (id == null || pin == null)
    return res.status(401).json({ error: 'invalid_credentials' });
  // Reserve before the await — see takeLoginAttempt in auth.js.
  if (!takeLoginAttempt(id))
    return res.status(429).json({ error: 'too_many_attempts' });
  const user = (await q(
    'SELECT * FROM app_user WHERE id=$1 AND active', [id])).rows[0];
  if (!user) {
    clearLoginAttempts(id); // no account to guess at; don't keep the entry
    return res.status(401).json({ error: 'invalid_credentials' });
  }
  if (!verifyPin(pin, user.pin_hash))
    return res.status(401).json({ error: 'invalid_credentials' });
  clearLoginAttempts(id);
  const token = await createSession(q, user);
  await audit(user.id, user.store_id, 'login', 'app_user', user.id, null);
  res.json({
    token,
    user: { id: user.id, name: user.name, role: user.role, store_id: user.store_id },
  });
});

// §v0.8 — shop signup (onboarding). Creates a new tenant store (with a unique
// shop code), an owner app_user with a scrypt-hashed PIN, and seeds the default
// service catalog into the new store. Audits 'shop_signup' scoped to the new
// store. Public — anyone can create a shop.
app.post('/api/auth/signup', async (req, res) => {
  const { shop_name, owner_name, owner_pin } = req.body || {};
  const shopName = typeof shop_name === 'string' ? shop_name.trim() : '';
  const ownerName = typeof owner_name === 'string' ? owner_name.trim() : '';
  const pinStr = owner_pin == null ? '' : String(owner_pin).trim();
  if (!shopName || !ownerName || !isValidPin(pinStr))
    return res.status(400).json({
      error: 'shop_name, owner_name and a 4-6 digit owner_pin are required',
    });

  const client = await pool.connect();
  const query = (text, params) => client.query(text, params);
  try {
    await query('BEGIN');
    // Create the store with a unique shop code (retry on rare code collision).
    let store = null;
    for (let attempt = 0; attempt < 5 && !store; attempt++) {
      const code = randomShopCode();
      store = (await query(
          'INSERT INTO store (name, code) VALUES ($1,$2) ON CONFLICT (code) DO NOTHING RETURNING id, code, name',
          [shopName, code])).rows[0];

    }
    if (!store)
      throw new Error('could not allocate a unique shop code');

    // Owner user for the new store (scrypt-hashed PIN).
    const owner = (await query(
      `INSERT INTO app_user (store_id, name, role, pin_hash)
       VALUES ($1,$2,'owner',$3) RETURNING id`,
      [store.id, ownerName, hashPin(pinStr)])).rows[0];

    await ensureDefaultLocations(query);

    // Seed the default service catalog into the new store (usable immediately).
    for (const [name, category, base_price, duration_min] of DEFAULT_SERVICES) {
      await query(
        `INSERT INTO service (store_id, name, category, base_price, duration_min)
         VALUES ($1,$2,$3,$4,$5)`,
        [store.id, name, category, base_price, duration_min]);
    }

    await audit(owner.id, store.id, 'shop_signup', 'store', store.id,
      { shop_name: store.name, code: store.code, owner_name: ownerName }, query);
    await query('COMMIT');
    res.json({ ok: true, store: { id: store.id, code: store.code, name: store.name } });
  } catch (error) {
    await query('ROLLBACK');
    throw error;
  } finally { client.release(); }
});

// ---- Beam Bolt webhook receiver (PUBLIC — no session) ----
// MUST be registered BEFORE the `app.use('/api', requireAuth)` gate below, since
// Beam calls this server-to-server with no app session. Authenticity is enforced
// via the HMAC signature (X-Beam-Signature) instead. PoC with no webhook secret
// configured -> signature check is skipped (warn + proceed).
app.post('/api/webhooks/beam', async (req, res) => {
  const event = req.headers['x-beam-event'];
  const sig = req.headers['x-beam-signature'];

  const { verified, skipped } = beamBoltAdapter.verifyWebhookSignature(
    req.rawBody, sig);
  if (verified === false && !skipped) {
    return res.status(401).json({ error: 'invalid signature' });
  }
  if (skipped) {
    console.warn('[beam webhook] BEAM_WEBHOOK_SECRET not set — signature NOT verified (PoC)');
  }

  const body = req.body || {};

  // Classify the terminal outcome from event name + body fields. Beam may send
  // any of: a typed event (X-Beam-Event), a `result` enum, or a `status` field.
  const PAID =
    event === 'bolt_intent.paid' ||
    body.result === 'CH_SUCCEEDED' ||
    body.status === 'PAID';
  const FAILED =
    event === 'bolt_intent.canceled' ||
    event === 'bolt_intent.expired' ||
    body.status === 'CANCELED' ||
    body.status === 'EXPIRED';

  // Locate the payment row: primary key is beam_charge_id (the Bolt Intent id we
  // stored at creation). Fallback: parse referenceId 'tkt-<id>-pay-<pid>'.
  let p = null;
  if (body.id) {
    p = (await q(
      `SELECT p.*, t.store_id AS store_id
         FROM payment p JOIN ticket t ON t.id = p.ticket_id
        WHERE p.beam_charge_id=$1`,
      [body.id])).rows[0] || null;
  }
  if (!p && typeof body.referenceId === 'string') {
    const m = body.referenceId.match(/^tkt-(\d+)-pay-(\d+)$/);
    if (m) {
      p = (await q(
        `SELECT p.*, t.store_id AS store_id
           FROM payment p JOIN ticket t ON t.id = p.ticket_id
          WHERE p.id=$1 AND p.ticket_id=$2`,
        [m[2], m[1]])).rows[0] || null;
    }
  }

  let newStatus = null;
  if (p) {
    if (PAID) newStatus = 'success';
    else if (FAILED) newStatus = 'failed';
    if (newStatus) {
      const transition = await transitionPayment(p, newStatus, null);
      newStatus = transition.applied ? transition.status : null;
    }
    await audit(null, p.store_id, 'bolt_webhook', 'payment', p.id,
      { event: event || null, result: body.result || null, status: body.status || null,
        new_status: newStatus, skipped: !!skipped });
  } else {
    await audit(null, null, 'bolt_webhook', 'payment', body.id || null,
      { event: event || null, result: body.result || null, status: body.status || null,
        matched: false, skipped: !!skipped });
  }

  res.status(200).json({ received: true });
});

// ---- AUTH GATE: everything below /api/* requires a valid session ----
app.use('/api', requireAuth);
// §CRM-1 appointments / booking settings / CRM (server/crm.js), staff session required.
app.use('/api', crm.router);

// Logout — destroy current session.
app.post('/api/auth/logout', async (req, res) => {
  await destroySession(q, req.user.token);
  res.json({ ok: true });
});

// ---- Beam Bolt device pairing (PAIRING mode setup) ----
// Pair a physical EDC terminal to this store. Owner-only. Stores the returned
// Bolt connection + device ids on the store row; reused as boltConnectionId on
// every PAIRING bolt-intent. Audits 'bolt_pair'.
app.post('/api/bolt/pair', requireOwner, async (req, res) => {
  const pairingCode =
    typeof req.body?.pairingCode === 'string' ? req.body.pairingCode.trim() : '';
  if (!pairingCode)
    return res.status(400).json({ error: 'pairingCode is required' });

  let result;
  try {
    result = await beamBoltAdapter.pairDevice({ pairingCode });
  } catch (e) {
    return res.status(502).json({ error: String(e.message || e) });
  }

  await q(
    `UPDATE store SET bolt_connection_id=$2, bolt_device_id=$3 WHERE id=$1`,
    [req.user.storeId, result.boltConnectionId, result.deviceId]);

  await audit(req.user.id, req.user.storeId, 'bolt_pair', 'store', req.user.storeId,
    { boltConnectionId: result.boltConnectionId, deviceId: result.deviceId,
      mock: !!result.mock });

  res.json({
    paired: true,
    boltConnectionId: result.boltConnectionId,
    deviceId: result.deviceId,
    mock: !!result.mock,
  });
});

// Report this store's Bolt pairing status (any authed user).
app.get('/api/bolt/connection', async (req, res) => {
  const s = (await q(
    'SELECT bolt_connection_id, bolt_device_id FROM store WHERE id=$1',
    [req.user.storeId])).rows[0] || {};
  res.json({
    paired: !!s.bolt_connection_id,
    boltConnectionId: s.bolt_connection_id || null,
    deviceId: s.bolt_device_id || null,
  });
});

// ---- OWNER-ONLY: user management ----
app.get('/api/users', requireOwner, async (req, res) => {
  const rows = (await q(
    `SELECT id, name, role, active, created_at FROM app_user
      WHERE store_id=$1
      ORDER BY created_at, id`, [req.user.storeId])).rows;
  res.json(rows);
});

app.post('/api/users', requireOwner, async (req, res) => {
  const { name, role, pin } = req.body || {};
  if (!name || !role)
    return res.status(400).json({ error: 'name and role required' });
  if (!['owner', 'staff'].includes(role))
    return res.status(400).json({ error: 'bad role' });
  if (!isValidPin(pin))
    return res.status(400).json({ error: PIN_RULE_MSG });
  const u = (await q(
    `INSERT INTO app_user (store_id, name, role, pin_hash)
     VALUES ($1,$2,$3,$4)
     RETURNING id, name, role, active, created_at`,
    [req.user.storeId, name, role, hashPin(String(pin).trim())])).rows[0];
  await audit(req.user.id, req.user.storeId, 'user_create', 'app_user', u.id,
    { name: u.name, role: u.role });
  res.json(u);
});

app.put('/api/users/:id', requireOwner, async (req, res) => {
  const existing = (await q(
    'SELECT * FROM app_user WHERE id=$1 AND store_id=$2',
    [req.params.id, req.user.storeId])).rows[0];
  if (!existing) return res.status(404).json({ error: 'user not found' });
  const { name, role, pin, active } = req.body || {};
  if (role !== undefined && !['owner', 'staff'].includes(role))
    return res.status(400).json({ error: 'bad role' });
  // validate PIN only when one is being set/changed; omitting pin = keep current.
  if (pin !== undefined && pin !== null && !isValidPin(pin))
    return res.status(400).json({ error: PIN_RULE_MSG });
  const next = {
    name: name === undefined ? existing.name : name,
    role: role === undefined ? existing.role : role,
    active: active === undefined ? existing.active : !!active,
    pin_hash: pin === undefined || pin === null ? existing.pin_hash : hashPin(String(pin).trim()),
  };
  const u = (await q(
    `UPDATE app_user SET name=$2, role=$3, active=$4, pin_hash=$5
      WHERE id=$1 AND store_id=$6
      RETURNING id, name, role, active, created_at`,
    [req.params.id, next.name, next.role, next.active, next.pin_hash,
     req.user.storeId])).rows[0];
  // Deactivation is a distinct, security-relevant action.
  const deactivated = existing.active === true && next.active === false;
  await audit(
    req.user.id, req.user.storeId,
    deactivated ? 'user_deactivate' : 'user_update',
    'app_user', u.id,
    { name: u.name, role: u.role, active: u.active, pin_changed: pin !== undefined && pin !== null });
  res.json(u);
});

// ---- OWNER-ONLY: audit log ----
app.get('/api/audit', requireOwner, async (req, res) => {
  const action = (req.query.action || '').trim();
  // §v0.8 — scope to this store. store_id is always $1.
  const params = [req.user.storeId];
  let where = 'WHERE a.store_id = $1';
  if (action) { where += ' AND a.action = $2'; params.push(action); }
  const rows = (await q(
    `SELECT a.id, a.actor_user_id, u.name AS actor_name, a.action,
            a.entity, a.entity_id, a.detail, a.created_at
       FROM audit_log a
       LEFT JOIN app_user u ON u.id = a.actor_user_id
       ${where}
      ORDER BY a.created_at DESC, a.id DESC
      LIMIT 200`, params)).rows;
  res.json(rows);
});

// §v1.6 — OWNER-ONLY sales report (read-only aggregates). Date range via
// ?from=YYYY-MM-DD&to=YYYY-MM-DD (inclusive; default = today). "Revenue" =
// payments with status='success' (cash on the spot, EDC after it succeeds);
// 'unpaid' rows stay pending and are reported separately as outstanding.
// All aggregation is in SQL (store-scoped), nothing pulls whole tables into JS.
app.get('/api/reports', requireOwner, validateDateRange, async (req, res) => {
  const storeId = req.user.storeId;
  // Validate dates; default both to today. Range is [from 00:00, to+1day 00:00).
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  const from = dateRe.test(req.query.from || '') ? req.query.from : null;
  const to = dateRe.test(req.query.to || '') ? req.query.to : null;
  // p1=store, p2=from, p3=to (to is exclusive upper via +1 day in SQL)
  const params = [storeId, from, to];
  // payment-based filter: success payments whose created_at is in range.
  const payWhere =
    `p.status='success' AND t.store_id=$1 AND t.voided_at IS NULL
       AND ($2::date IS NULL OR p.created_at >= $2::date)
       AND ($3::date IS NULL OR p.created_at < ($3::date + INTERVAL '1 day'))`;
  // ticket-based filter (for service / discount breakdowns): tickets created in range.
  // §issue#37 — voided (soft-deleted) tickets excluded from ALL report aggregates.
  const tWhere =
    `t.store_id=$1 AND t.voided_at IS NULL
       AND ($2::date IS NULL OR t.created_at >= $2::date)
       AND ($3::date IS NULL OR t.created_at < ($3::date + INTERVAL '1 day'))`;

  // 1) Totals + 2) by method (one pass over success payments).
  const methodRows = (await q(
    `SELECT p.method, COUNT(DISTINCT p.ticket_id)::int AS bills,
            COUNT(*)::int AS txns, COALESCE(SUM(p.amount),0)::float AS amount
       FROM payment p JOIN ticket t ON t.id = p.ticket_id
      WHERE ${payWhere}
      GROUP BY p.method`, params)).rows;
  const revenue = methodRows.reduce((s, r) => s + r.amount, 0);
  const paidBillsRow = (await q(
    `SELECT COUNT(DISTINCT p.ticket_id)::int AS n
       FROM payment p JOIN ticket t ON t.id = p.ticket_id
      WHERE ${payWhere}`, params)).rows[0];
  const paid_bills = paidBillsRow.n;

  // Receivable = discounted ticket net minus ALL successful payments. Pending
  // unpaid markers are reminders, not an additional amount owed after settlement.
  const outstanding = (await q(
    `WITH balances AS (
       SELECT GREATEST(0, items.subtotal - CASE
         WHEN t.discount_type='percent' THEN ROUND(items.subtotal * LEAST(GREATEST(COALESCE(t.discount_value,0),0),100)/100,2)
         WHEN t.discount_type='baht' THEN ROUND(LEAST(GREATEST(COALESCE(t.discount_value,0),0),items.subtotal),2)
         ELSE 0 END - paid.amount) AS balance
       FROM ticket t
       CROSS JOIN LATERAL (
         SELECT COALESCE(SUM(ti.quoted_price*ti.qty - CASE
           WHEN ti.discount_type='percent' THEN ROUND(ti.quoted_price*ti.qty * LEAST(GREATEST(COALESCE(ti.discount_value,0),0),100)/100,2)
           WHEN ti.discount_type='baht' THEN ROUND(LEAST(GREATEST(COALESCE(ti.discount_value,0),0),ti.quoted_price*ti.qty),2)
           ELSE 0 END),0) AS subtotal
         FROM ticket_item ti WHERE ti.ticket_id=t.id
       ) items
       CROSS JOIN LATERAL (
         SELECT COALESCE(SUM(p.amount),0) AS amount FROM payment p
         WHERE p.ticket_id=t.id AND p.status='success'
       ) paid
       WHERE ${tWhere}
         AND (t.status='closed' OR EXISTS (SELECT 1 FROM payment marker
           WHERE marker.ticket_id=t.id AND marker.method='unpaid'))
     ) SELECT COUNT(*) FILTER (WHERE balance>0)::int AS count,
              COALESCE(SUM(balance),0)::float AS amount FROM balances`,
    params)).rows[0];

  // 4) By staff — attribute each success payment to the ticket's tech
  // (assigned, else whoever opened it).
  const byStaff = (await q(
    `SELECT COALESCE(t.assigned_user_id, t.created_by) AS user_id,
            u.name, COUNT(DISTINCT p.ticket_id)::int AS bills,
            COALESCE(SUM(p.amount),0)::float AS amount
       FROM payment p JOIN ticket t ON t.id = p.ticket_id
       LEFT JOIN app_user u ON u.id = COALESCE(t.assigned_user_id, t.created_by) AND u.store_id = t.store_id
      WHERE ${payWhere}
      GROUP BY COALESCE(t.assigned_user_id, t.created_by), u.name
      ORDER BY amount DESC`, params)).rows;

  // 5) By service/category — net of per-item discount, for tickets that have a
  // success payment in range (i.e. actually sold). Bill-level discount is NOT
  // distributed per item here (reported separately under discounts).
  const byService = (await q(
    `SELECT ti.service_id, COALESCE(s.name, ti.custom_name, 'ตามสั่ง') AS name,
            s.category,
            SUM(ti.qty)::int AS qty,
            COALESCE(SUM(
              ti.quoted_price*ti.qty - CASE
                WHEN ti.discount_type='percent' THEN ti.quoted_price*ti.qty*LEAST(ti.discount_value,100)/100
                WHEN ti.discount_type='baht' THEN LEAST(ti.discount_value, ti.quoted_price*ti.qty)
                ELSE 0 END),0)::float AS amount
       FROM ticket_item ti
       JOIN ticket t ON t.id = ti.ticket_id
       LEFT JOIN service s ON s.id = ti.service_id
      WHERE ${tWhere}
        AND EXISTS (SELECT 1 FROM payment p WHERE p.ticket_id=t.id AND p.status='success')
      GROUP BY ti.service_id, COALESCE(s.name, ti.custom_name, 'ตามสั่ง'), s.category
      ORDER BY amount DESC
      LIMIT 20`, params)).rows;

  // 6) Discounts given — total baht (item-level via CASE + bill-level over the
  // per-ticket subtotal) and number of discount_apply audit events, in range.
  const discRow = (await q(
    `WITH ic AS (
       SELECT ti.ticket_id,
              SUM(ti.quoted_price*ti.qty) AS gross,
              SUM(CASE WHEN ti.discount_type='percent' THEN ti.quoted_price*ti.qty*LEAST(ti.discount_value,100)/100
                       WHEN ti.discount_type='baht' THEN LEAST(ti.discount_value, ti.quoted_price*ti.qty)
                       ELSE 0 END) AS item_disc
         FROM ticket_item ti GROUP BY ti.ticket_id
     )
     SELECT COALESCE(SUM(
       ic.item_disc + CASE
         WHEN t.discount_type='percent' THEN (ic.gross-ic.item_disc)*LEAST(t.discount_value,100)/100
         WHEN t.discount_type='baht' THEN LEAST(t.discount_value, ic.gross-ic.item_disc)
         ELSE 0 END),0)::float AS total
       FROM ticket t JOIN ic ON ic.ticket_id=t.id
      WHERE ${tWhere}`, params)).rows[0];
  const discEvents = (await q(
    `SELECT COUNT(*)::int AS n FROM audit_log a
      WHERE a.store_id=$1 AND a.action='discount_apply'
        AND ($2::date IS NULL OR a.created_at >= $2::date)
        AND ($3::date IS NULL OR a.created_at < ($3::date + INTERVAL '1 day'))`,
    params)).rows[0].n;

  // 7) Daily revenue trend (success payments per day).
  const daily = (await q(
    `SELECT to_char(p.created_at::date,'YYYY-MM-DD') AS day,
            COALESCE(SUM(p.amount),0)::float AS amount
       FROM payment p JOIN ticket t ON t.id = p.ticket_id
      WHERE ${payWhere}
      GROUP BY p.created_at::date
      ORDER BY p.created_at::date`, params)).rows;

  // §issue#38 — bill log: every bill with a SUCCESS payment in range (payWhere already
  // excludes voided + scopes store + success-in-range). Who / which services / amount /
  // method, per bill. Two queries (avoid join row-multiplication) stitched in JS.
  const billRows = (await q(
    `SELECT t.id, t.created_at,
            COALESCE(m.name,'ลูกค้าทั่วไป') AS member_name,
            COALESCE(u.name, t.staff_name, '—') AS staff_name,
            SUM(p.amount)::float AS amount,
            string_agg(DISTINCT p.method, ',') AS methods,
            MAX(p.created_at) AS paid_at
       FROM payment p
       JOIN ticket t ON t.id = p.ticket_id
       LEFT JOIN member m ON m.id = t.member_id AND m.store_id = t.store_id
       LEFT JOIN app_user u ON u.id = COALESCE(t.assigned_user_id, t.created_by) AND u.store_id = t.store_id
      WHERE ${payWhere}
      GROUP BY t.id, m.name, u.name, t.staff_name
      ORDER BY MAX(p.created_at) DESC
      LIMIT 200`, params)).rows;
  let billLog = [];
  if (billRows.length) {
    const billIds = billRows.map(b => b.id);
    const itemRows = (await q(
      `SELECT ti.ticket_id, COALESCE(s.name, ti.custom_name, 'ตามสั่ง') AS name, ti.qty::int AS qty
         FROM ticket_item ti LEFT JOIN service s ON s.id = ti.service_id
        WHERE ti.ticket_id = ANY($1) ORDER BY ti.id`, [billIds])).rows;
    const svcByTicket = {};
    for (const r of itemRows) (svcByTicket[r.ticket_id] = svcByTicket[r.ticket_id] || []).push({ name: r.name, qty: r.qty });
    billLog = billRows.map(b => ({
      id: b.id, created_at: b.created_at, paid_at: b.paid_at,
      member_name: b.member_name, staff_name: b.staff_name, amount: b.amount,
      methods: (b.methods || '').split(',').filter(Boolean),
      services: svcByTicket[b.id] || [],
    }));
  }

  const by_method = methodRows
    .filter(r => r.method !== 'unpaid')
    .map(r => ({ method: r.method, amount: r.amount, count: r.bills, txns: r.txns }));

  res.json({
    range: { from, to },
    totals: {
      revenue,
      paid_bills,
      avg_per_bill: paid_bills ? revenue / paid_bills : 0,
    },
    by_method,
    outstanding: { amount: outstanding.amount, count: outstanding.count },
    by_staff: byStaff.map(r => ({ user_id: r.user_id, name: r.name || '—', amount: r.amount, bills: r.bills })),
    by_service: byService.map(r => ({ service_id: r.service_id, name: r.name, category: r.category || 'อื่นๆ', amount: r.amount, qty: r.qty })),
    discounts: { total: discRow.total, events: discEvents },
    daily,
    bills: billLog,
  });
});

app.get('/api/summary', async (req, res) => {
  const storeId = req.user.storeId;
  // §v0.8 — payment has no store_id of its own here; scope via its parent ticket.
  const sales = (await q(
    `SELECT COALESCE(SUM(p.amount),0)::float AS revenue, COUNT(*)::int AS txns
       FROM payment p JOIN ticket t ON t.id = p.ticket_id
      WHERE p.status='success' AND p.created_at::date = now()::date
        AND t.store_id=$1 AND t.voided_at IS NULL`, [storeId])).rows[0];
  const members = (await q(
    'SELECT COUNT(*)::int n FROM member WHERE store_id=$1', [storeId])).rows[0].n;
  // §v1.4 — staff see only their own open bills in the count; owner sees all.
  const staffScope = req.user.role !== 'owner';
  const openTickets = (await q(
    `SELECT COUNT(*)::int n FROM ticket
      WHERE status IN ('open','in_progress','done') AND store_id=$1 AND voided_at IS NULL
        ${staffScope ? 'AND (assigned_user_id=$2 OR created_by=$2)' : ''}`,
    staffScope ? [storeId, req.user.id] : [storeId])).rows[0].n;
  const services = (await q(
    'SELECT COUNT(*)::int n FROM service WHERE active AND store_id=$1', [storeId])).rows[0].n;
  res.json({ revenue: sales.revenue, txns: sales.txns, members, openTickets, services });
});

// §v0.7 — list services. Default = ACTIVE services with their ACTIVE options
// (the ticket picker). ?all=1 = ALL services with ALL options (owner management
// table). Each service includes `description` + an `options` array.
app.get('/api/services', async (req, res) => {
  const all = req.query.all === '1' || req.query.all === 'true';
  // §v0.8 — scope catalog to this store. Options inherit scope via service ids.
  // §issue#31 — menu_image_url per service (store-scoped). LEFT JOIN LATERAL
  // picks each service's is_menu image url; NULL when it has none. The open-bill
  // picker grid (Part 3) reads this off the list response.
  const menuJoin = `LEFT JOIN LATERAL (
        SELECT url FROM service_image si
         WHERE si.service_id = service.id AND si.store_id = $1 AND si.is_menu = true
         ORDER BY si.sort_order, si.id LIMIT 1
      ) mi ON true`;
  // §issue#46 — image_count per service (store-scoped) so the FE gallery can
  // surface which services actually have images. Correlated subquery per row.
  const imgCount = `(SELECT COUNT(*)::int FROM service_image si2
         WHERE si2.service_id = service.id AND si2.store_id = $1) AS image_count`;
  const services = (await q(
    all
      ? `SELECT service.*, mi.url AS menu_image_url, ${imgCount} FROM service ${menuJoin}
          WHERE store_id=$1 ORDER BY category, name`
      : `SELECT service.*, mi.url AS menu_image_url, ${imgCount} FROM service ${menuJoin}
          WHERE store_id=$1 AND active ORDER BY category, name`,
    [req.user.storeId])).rows;
  if (services.length === 0) return res.json([]);
  const ids = services.map(s => s.id);
  // Active-only picker exposes a slim option shape; ?all exposes full rows.
  const opts = (await q(
    all
      ? 'SELECT * FROM service_option WHERE service_id = ANY($1) ORDER BY id'
      : `SELECT id, service_id, name, price_delta, minute_delta
           FROM service_option WHERE service_id = ANY($1) AND active ORDER BY id`,
    [ids])).rows;
  const byService = new Map(ids.map(id => [id, []]));
  for (const o of opts) byService.get(o.service_id)?.push(o);
  res.json(services.map(s => ({ ...s, options: byService.get(s.id) || [] })));
});

// §v0.7 — one service (incl description) + ALL its options (active+inactive).
app.get('/api/services/:id', async (req, res) => {
  const s = (await q(
    'SELECT * FROM service WHERE id=$1 AND store_id=$2',
    [req.params.id, req.user.storeId])).rows[0];
  if (!s) return res.status(404).json({ error: 'service not found' });
  const options = (await q(
    'SELECT * FROM service_option WHERE service_id=$1 ORDER BY id', [req.params.id])).rows;
  // §issue#29 — include uploaded images (ordered) in the service detail.
  // §issue#31 — images carry is_menu; menu_image_url = url of the is_menu image.
  const images = await imagesForService(req.params.id, req.user.storeId);
  const menuImg = images.find(im => im.is_menu);
  res.json({ ...s, options, images, menu_image_url: menuImg ? menuImg.url : null });
});

// §issue#29 — service images on DO Spaces. Helpers + 3 endpoints.
// All are owner-only (POST/DELETE) or service-detail read-scoped (GET), and
// every action is store-scoped: the target service must belong to the caller's
// store or we 404 before any S3/db work (no cross-tenant leakage).

// Load a service row scoped to this store, or null.
async function serviceForStore(serviceId, storeId) {
  return (await q(
    'SELECT * FROM service WHERE id=$1 AND store_id=$2',
    [serviceId, storeId])).rows[0] || null;
}

// All images for a service, store-scoped, in stable display order. Each row
// carries is_menu (§issue#31) so every read (list/upload/delete/menu/detail)
// exposes which image is the menu/cover.
async function imagesForService(serviceId, storeId) {
  return (await q(
    `SELECT id, service_id, url, sort_order, is_menu FROM service_image
      WHERE service_id=$1 AND store_id=$2 ORDER BY sort_order, id`,
    [serviceId, storeId])).rows;
}

// §issue#31 — set a single image as the service's menu image, store-scoped,
// enforcing the ≤1-menu-per-service invariant: first unset any existing menu in
// this service+store, then set the target. Caller must have verified the image
// belongs to the service+store. Returns false if the image row doesn't match.
async function setMenuImage(serviceId, imageId, storeId) {
  await q(
    `UPDATE service_image SET is_menu = false
      WHERE service_id=$1 AND store_id=$2 AND is_menu = true`,
    [serviceId, storeId]);
  const r = await q(
    `UPDATE service_image SET is_menu = true
      WHERE id=$1 AND service_id=$2 AND store_id=$3`,
    [imageId, serviceId, storeId]);
  return r.rowCount > 0;
}

// GET images for a service (store-scoped). Read-guard mirrors service detail.
app.get('/api/services/:id/images', async (req, res) => {
  try {
    const svc = await serviceForStore(req.params.id, req.user.storeId);
    if (!svc) return res.status(404).json({ error: 'service not found' });
    res.json({ images: await imagesForService(req.params.id, req.user.storeId) });
  } catch (e) {
    console.error('[service-images:list]', e.message);
    res.status(500).json({ error: 'failed to list images' });
  }
});

// POST upload one or more images (multipart field name: "images"). Owner only.
app.post('/api/services/:id/images', requireOwner,
  uploadImages.array('images'), async (req, res) => {
  try {
    const svc = await serviceForStore(req.params.id, req.user.storeId);
    if (!svc) return res.status(404).json({ error: 'service not found' });
    const files = (req.files || []).filter(f => ALLOWED_IMAGE_MIME.has(f.mimetype) || isHeic(f));
    if (files.length === 0)
      return res.status(400).json({ error: 'no valid image files (field "images"; jpeg/png/webp/heic only, ≤10MB each)' });
    if (!SPACES_BUCKET || !SPACES_PUBLIC_BASE)
      return res.status(500).json({ error: 'image storage not configured' });

    // Next sort_order = current max + 1, then increment per inserted image.
    let nextOrder = (await q(
      'SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM service_image WHERE service_id=$1 AND store_id=$2',
      [req.params.id, req.user.storeId])).rows[0].n;

    for (const file of files) {
      // #46 Part 2 — browsers can't render HEIC/HEIF; convert to JPEG so the
      // stored object is a real .jpg. Non-HEIC files pass through untouched.
      let body = file.buffer, ext = imageExt(file), contentType = file.mimetype;
      if (isHeic(file)) {
        try {
          body = await heicConvert({ buffer: file.buffer, format: 'JPEG', quality: 0.9 });
          ext = 'jpg';
          contentType = 'image/jpeg';
        } catch (e) {
          console.error('[service-images:heic]', e.message);
          return res.status(400).json({ error: 'แปลงรูป HEIC ไม่สำเร็จ — ลองรูป JPEG/PNG' });
        }
      }
      const key = `services/${req.params.id}/${randomUUID()}.${ext}`;
      await s3.send(new PutObjectCommand({
        Bucket: SPACES_BUCKET,
        Key: key,
        Body: body,
        ContentType: contentType,
        ACL: 'public-read',
      }));
      const url = `${SPACES_PUBLIC_BASE}/${key}`;
      await q(
        `INSERT INTO service_image (store_id, service_id, url, sort_order)
         VALUES ($1,$2,$3,$4)`,
        [req.user.storeId, req.params.id, url, nextOrder]);
      nextOrder += 1;
    }
    // §issue#31 — if this service still has no menu image (e.g. its very first
    // upload), promote the lowest-sort_order image so a service with images is
    // never menu-less. Store-scoped; no-op when a menu already exists.
    await q(
      `UPDATE service_image SET is_menu = true
        WHERE id = (
          SELECT id FROM service_image
           WHERE service_id=$1 AND store_id=$2
           ORDER BY sort_order, id LIMIT 1
        )
        AND NOT EXISTS (
          SELECT 1 FROM service_image
           WHERE service_id=$1 AND store_id=$2 AND is_menu = true
        )`,
      [req.params.id, req.user.storeId]);
    await audit(req.user.id, req.user.storeId, 'service_images_add', 'service', req.params.id,
      { count: files.length });
    res.json({ images: await imagesForService(req.params.id, req.user.storeId) });
  } catch (e) {
    console.error('[service-images:upload]', e.message);
    res.status(500).json({ error: 'failed to upload images' });
  }
});

// DELETE one image (store-scoped, owner only). Removes the S3 object + db row.
app.delete('/api/services/:id/images/:imageId', requireOwner, async (req, res) => {
  try {
    const svc = await serviceForStore(req.params.id, req.user.storeId);
    if (!svc) return res.status(404).json({ error: 'service not found' });
    const img = (await q(
      'SELECT * FROM service_image WHERE id=$1 AND service_id=$2 AND store_id=$3',
      [req.params.imageId, req.params.id, req.user.storeId])).rows[0];
    if (!img) return res.status(404).json({ error: 'image not found' });
    // Derive the S3 key by stripping the public base prefix from the stored url.
    const prefix = `${SPACES_PUBLIC_BASE}/`;
    const key = img.url.startsWith(prefix) ? img.url.slice(prefix.length) : null;
    if (key && SPACES_BUCKET) {
      try {
        await s3.send(new DeleteObjectCommand({ Bucket: SPACES_BUCKET, Key: key }));
      } catch (e) {
        // S3 delete failure must not block removing the db row (object may
        // already be gone). Log and continue.
        console.error('[service-images:delete s3]', e.message);
      }
    }
    await q('DELETE FROM service_image WHERE id=$1 AND store_id=$2',
      [req.params.imageId, req.user.storeId]);
    // §issue#31 — if we deleted the menu image and the service still has images,
    // promote the lowest-sort_order remaining one so a service with images is
    // never left menu-less. No-op if the deleted image wasn't the menu.
    if (img.is_menu) {
      await q(
        `UPDATE service_image SET is_menu = true
          WHERE id = (
            SELECT id FROM service_image
             WHERE service_id=$1 AND store_id=$2
             ORDER BY sort_order, id LIMIT 1
          )
          AND NOT EXISTS (
            SELECT 1 FROM service_image
             WHERE service_id=$1 AND store_id=$2 AND is_menu = true
          )`,
        [req.params.id, req.user.storeId]);
    }
    await audit(req.user.id, req.user.storeId, 'service_image_delete', 'service', req.params.id,
      { image_id: Number(req.params.imageId) });
    res.json({ images: await imagesForService(req.params.id, req.user.storeId) });
  } catch (e) {
    console.error('[service-images:delete]', e.message);
    res.status(500).json({ error: 'failed to delete image' });
  }
});

// §issue#31 — set an image as the service's MENU (cover) image. Owner only,
// store-scoped. Verifies the image belongs to service+store (else 404), unsets
// any other menu in this service+store, then marks this one is_menu=true
// (≤1-menu invariant via setMenuImage). Returns the full ordered image list.
app.put('/api/services/:id/images/:imageId/menu', requireOwner, async (req, res) => {
  try {
    const svc = await serviceForStore(req.params.id, req.user.storeId);
    if (!svc) return res.status(404).json({ error: 'service not found' });
    const img = (await q(
      'SELECT * FROM service_image WHERE id=$1 AND service_id=$2 AND store_id=$3',
      [req.params.imageId, req.params.id, req.user.storeId])).rows[0];
    if (!img) return res.status(404).json({ error: 'image not found' });
    await setMenuImage(req.params.id, req.params.imageId, req.user.storeId);
    await audit(req.user.id, req.user.storeId, 'service_image_set_menu', 'service', req.params.id,
      { image_id: Number(req.params.imageId) });
    res.json({ images: await imagesForService(req.params.id, req.user.storeId) });
  } catch (e) {
    console.error('[service-images:set-menu]', e.message);
    res.status(500).json({ error: 'failed to set menu image' });
  }
});

// §v0.7 — create a service. Owner only. name + base_price required.
app.post('/api/services', requireOwner, async (req, res) => {
  const { name, category, base_price, duration_min, description, active, staff_price, is_addon } = req.body || {};
  if (!name || base_price == null)
    return res.status(400).json({ error: 'name and base_price required' });
  // §issue#42 Part 3 — duration is now required (> 0).
  if (duration_min == null || Number(duration_min) <= 0)
    return res.status(400).json({ error: 'กรุณาระบุเวลา (นาที) มากกว่า 0' });
  // §v1.2 — staff_price is optional (null = no staff price, use base_price).
  const s = (await q(
    `INSERT INTO service (store_id, name, category, base_price, duration_min, description, active, staff_price, is_addon)
     VALUES ($1,$2,$3,$4, COALESCE($5,30), $6, COALESCE($7, TRUE), $8, $9)
     RETURNING *`,
    [req.user.storeId, name, category || null, base_price,
     duration_min == null ? null : duration_min, description || null,
     active === undefined ? null : !!active,
     staff_price == null || staff_price === '' ? null : staff_price,
     !!is_addon])).rows[0];
  await audit(req.user.id, req.user.storeId, 'service_create', 'service', s.id,
    { name: s.name, base_price: Number(s.base_price) });
  res.json(s);
});

// §v0.7 — Service catalog edit — owner only. Extends earlier price-only edit to
// also cover category / duration_min / description. Audits 'service_price_change'
// when base_price changes, else 'service_update'.
app.put('/api/services/:id', requireOwner, async (req, res) => {
  const existing = (await q(
    'SELECT * FROM service WHERE id=$1 AND store_id=$2',
    [req.params.id, req.user.storeId])).rows[0];
  if (!existing) return res.status(404).json({ error: 'service not found' });
  const { name, category, base_price, duration_min, description, active, staff_price, is_addon } = req.body || {};
  const next = {
    name: name === undefined ? existing.name : name,
    category: category === undefined ? existing.category : category,
    base_price: base_price === undefined ? existing.base_price : base_price,
    duration_min: duration_min === undefined ? existing.duration_min : duration_min,
    description: description === undefined ? existing.description : description,
    active: active === undefined ? existing.active : !!active,
    // §v1.2 — staff_price: undefined = leave as-is; '' / null = clear to NULL.
    staff_price: staff_price === undefined ? existing.staff_price
      : (staff_price === '' || staff_price === null ? null : staff_price),
    // §issue#42 — is_addon: undefined = leave as-is; else coerce to boolean.
    is_addon: is_addon === undefined ? existing.is_addon : !!is_addon,
  };
  // §issue#42 Part 3 — duration is required (> 0) after applying the update.
  if (next.duration_min == null || Number(next.duration_min) <= 0)
    return res.status(400).json({ error: 'กรุณาระบุเวลา (นาที) มากกว่า 0' });
  const s = (await q(
    `UPDATE service SET name=$2, category=$3, base_price=$4,
        duration_min=$5, description=$6, active=$7, staff_price=$9, is_addon=$10
      WHERE id=$1 AND store_id=$8 RETURNING *`,
    [req.params.id, next.name, next.category, next.base_price,
     next.duration_min, next.description, next.active, req.user.storeId,
     next.staff_price, next.is_addon])).rows[0];
  if (base_price !== undefined && Number(base_price) !== Number(existing.base_price)) {
    await audit(req.user.id, req.user.storeId, 'service_price_change', 'service', s.id,
      { old_price: Number(existing.base_price), new_price: Number(s.base_price) });
  } else {
    await audit(req.user.id, req.user.storeId, 'service_update', 'service', s.id,
      { name: s.name });
  }
  res.json(s);
});

// §v1.1 — service delete with migrate-on-delete (Nothing is Deleted, safely).
// Owner only. Behaviour depends on whether the service is referenced by any
// ticket_item and on the request body:
//  - not referenced → HARD delete (options + service). {mode:'hard'}.
//  - referenced + body.migrate_to → reassign every referencing ticket_item to
//    the target service (same store, active, != :id), then HARD delete the old
//    service (its refs are now safely moved). {mode:'migrate', migrated, migrate_to}.
//  - referenced + body.archive → SOFT archive (active=false) to keep bill
//    history. {mode:'soft', service}.
//  - referenced + neither → 409 {error:'in_use', needs_migrate:true, count}.
// Audits 'service_delete' with the matching {mode}.
app.delete('/api/services/:id', requireOwner, async (req, res) => {
  const existing = (await q(
    'SELECT * FROM service WHERE id=$1 AND store_id=$2',
    [req.params.id, req.user.storeId])).rows[0];
  if (!existing) return res.status(404).json({ error: 'service not found' });
  const { migrate_to, archive } = req.body || {};
  const count = (await q(
    'SELECT count(*)::int AS n FROM ticket_item WHERE service_id=$1',
    [req.params.id])).rows[0].n;
  // Not referenced anywhere → safe to remove the row and its options outright.
  if (count === 0) {
    await q('DELETE FROM service_option WHERE service_id=$1', [req.params.id]);
    await q('DELETE FROM service WHERE id=$1', [req.params.id]);
    await audit(req.user.id, req.user.storeId, 'service_delete', 'service', req.params.id,
      { mode: 'hard' });
    return res.json({ mode: 'hard' });
  }
  // Referenced + a migrate target → move the references, then hard delete.
  if (migrate_to != null && migrate_to !== '') {
    if (String(migrate_to) === String(req.params.id))
      return res.status(400).json({ error: 'migrate_to must differ from the service being deleted' });
    const target = (await q(
      'SELECT id FROM service WHERE id=$1 AND store_id=$2 AND active=true',
      [migrate_to, req.user.storeId])).rows[0];
    if (!target)
      return res.status(400).json({ error: 'invalid migrate_to (must be an active service in this store)' });
    const migrated = (await q(
      'UPDATE ticket_item SET service_id=$1 WHERE service_id=$2',
      [migrate_to, req.params.id])).rowCount;
    await q('DELETE FROM service_option WHERE service_id=$1', [req.params.id]);
    await q('DELETE FROM service WHERE id=$1', [req.params.id]);
    await audit(req.user.id, req.user.storeId, 'service_delete', 'service', req.params.id,
      { mode: 'migrate', migrate_to, migrated });
    return res.json({ mode: 'migrate', migrated, migrate_to });
  }
  // Referenced + explicit archive → soft delete (active=false), keep history.
  if (archive) {
    const s = (await q(
      'UPDATE service SET active=false WHERE id=$1 AND store_id=$2 RETURNING *',
      [req.params.id, req.user.storeId])).rows[0];
    await audit(req.user.id, req.user.storeId, 'service_delete', 'service', s.id,
      { mode: 'soft' });
    return res.json({ mode: 'soft', service: s });
  }
  // Referenced but the caller gave no instruction → ask them to choose.
  return res.status(409).json({ error: 'in_use', needs_migrate: true, count });
});

// §v0.7 — add an option (add-on) to a service. Owner only. store_id inherited
// from the service. Audits 'service_option_add' (best-effort).
app.post('/api/services/:id/options', requireOwner, async (req, res) => {
  const svc = (await q(
    'SELECT * FROM service WHERE id=$1 AND store_id=$2',
    [req.params.id, req.user.storeId])).rows[0];
  if (!svc) return res.status(404).json({ error: 'service not found' });
  const { name, price_delta, minute_delta } = req.body || {};
  if (!name) return res.status(400).json({ error: 'name required' });
  // §v0.8 — option inherits the (verified) parent service's store_id.
  const o = (await q(
    `INSERT INTO service_option (store_id, service_id, name, price_delta, minute_delta)
     VALUES ($1,$2,$3, COALESCE($4,0), COALESCE($5,0))
     RETURNING *`,
    [svc.store_id ?? req.user.storeId, svc.id, name,
     price_delta == null ? null : price_delta,
     minute_delta == null ? null : minute_delta])).rows[0];
  await audit(req.user.id, req.user.storeId, 'service_option_add', 'service_option', o.id,
    { service_id: svc.id, name: o.name });
  res.json(o);
});

// §v0.7 — partial update of an option. Owner only.
app.put('/api/services/:id/options/:oid', requireOwner, async (req, res) => {
  // §v0.8 — confirm the parent service is in this store before touching options.
  const svc = (await q(
    'SELECT id FROM service WHERE id=$1 AND store_id=$2',
    [req.params.id, req.user.storeId])).rows[0];
  if (!svc) return res.status(404).json({ error: 'service not found' });
  const existing = (await q(
    'SELECT * FROM service_option WHERE id=$1 AND service_id=$2',
    [req.params.oid, req.params.id])).rows[0];
  if (!existing) return res.status(404).json({ error: 'option not found' });
  const { name, price_delta, minute_delta, active } = req.body || {};
  const next = {
    name: name === undefined ? existing.name : name,
    price_delta: price_delta === undefined ? existing.price_delta : price_delta,
    minute_delta: minute_delta === undefined ? existing.minute_delta : minute_delta,
    active: active === undefined ? existing.active : !!active,
  };
  const o = (await q(
    `UPDATE service_option SET name=$3, price_delta=$4, minute_delta=$5, active=$6
      WHERE id=$1 AND service_id=$2 RETURNING *`,
    [req.params.oid, req.params.id, next.name, next.price_delta,
     next.minute_delta, next.active])).rows[0];
  res.json(o);
});

// §v0.7 — hard delete an option (config only, no ticket history). Owner only.
app.delete('/api/services/:id/options/:oid', requireOwner, async (req, res) => {
  // §v0.8 — confirm the parent service is in this store before deleting options.
  const svc = (await q(
    'SELECT id FROM service WHERE id=$1 AND store_id=$2',
    [req.params.id, req.user.storeId])).rows[0];
  if (!svc) return res.status(404).json({ error: 'service not found' });
  await q('DELETE FROM service_option WHERE id=$1 AND service_id=$2',
    [req.params.oid, req.params.id]);
  res.json({ ok: true });
});

app.get('/api/members', async (req, res) => {
  const term = (req.query.q || '').trim();
  if (term) {
    // §v0.8 — store-scoped search.
    const rows = (await q(
      `SELECT * FROM member
        WHERE store_id=$2 AND (name ILIKE $1 OR phone ILIKE $1)
        ORDER BY joined_at DESC`, [`%${term}%`, req.user.storeId])).rows;
    return res.json(rows);
  }
  res.json((await q(
    'SELECT * FROM member WHERE store_id=$1 ORDER BY joined_at DESC',
    [req.user.storeId])).rows);
});

app.post('/api/members', async (req, res) => {
  const { name, phone, line_user_id, notes } = req.body;
  if (!name) return res.status(400).json({ error: 'name required' });
  // §v0.8 — store_id derived from session (was hardcoded 1).
  const m = (await q(
    `INSERT INTO member (store_id, name, phone, line_user_id, notes)
     VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [req.user.storeId, name, phone || null, line_user_id || null, notes || null])).rows[0];
  res.json(m);
});

app.put('/api/members/:id', async (req, res) => {
  const existing = (await q(
    'SELECT * FROM member WHERE id=$1 AND store_id=$2',
    [req.params.id, req.user.storeId])).rows[0];
  if (!existing) return res.status(400).json({ error: 'member not found' });
  const { name, phone, line_user_id, notes } = req.body;
  const next = {
    name: name === undefined ? existing.name : name,
    phone: phone === undefined ? existing.phone : phone,
    line_user_id: line_user_id === undefined ? existing.line_user_id : line_user_id,
    notes: notes === undefined ? existing.notes : notes,
  };
  const m = (await q(
    `UPDATE member SET name=$2, phone=$3, line_user_id=$4, notes=$5
      WHERE id=$1 AND store_id=$6 RETURNING *`,
    [req.params.id, next.name, next.phone, next.line_user_id, next.notes,
     req.user.storeId])).rows[0];
  res.json(m);
});

app.get('/api/members/:id', async (req, res) => {
  const m = (await q(
    'SELECT * FROM member WHERE id=$1 AND store_id=$2',
    [req.params.id, req.user.storeId])).rows[0];
  if (!m) return res.status(404).json({ error: 'not found' });
  // §v0.8 — member is store-verified above; its tickets are scoped to the same
  // store too (defense-in-depth).
  const history = (await q(
    `SELECT t.id, t.status, t.created_at, t.closed_at,
            COALESCE(SUM(p.amount) FILTER (WHERE p.status='success'),0)::float AS spent
       FROM ticket t LEFT JOIN payment p ON p.ticket_id = t.id
      WHERE t.member_id=$1 AND t.store_id=$2 AND t.voided_at IS NULL
      GROUP BY t.id ORDER BY t.created_at DESC`,
    [req.params.id, req.user.storeId])).rows;
  res.json({ ...m, history });
});

app.get('/api/tickets', validateDateRange, async (req, res) => {
  // §v0.8 store-scoped · §v1.4 staff see only their own bills (assigned/created_by).
  // §issue#43 — filter: ?status=pending|closed|all (default pending) + ?from&?to (date
  //   range on created_at). The BARE default call (no params) = pending, no date — this
  //   still feeds the Dashboard "บิลที่เปิดอยู่" list + picker, so Dashboard is unaffected.
  // §issue#43 RBAC (server-enforced, never trust client): a STAFF making any FILTERED
  //   request is HARD-clamped to TODAY (from/to ignored). The bare default call is left
  //   un-clamped so staff still see their active open bills on the Dashboard.
  const staff = req.user.role !== 'owner';
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  const status = req.query.status === 'closed' ? 'closed'
    : req.query.status === 'all' ? 'all'
    : (req.query.all === '1' || req.query.all === 'true') ? 'all' // back-compat (#36)
    : 'pending';
  const statuses = status === 'closed' ? "('closed')"
    : status === 'all' ? "('open','in_progress','done','closed')"
    : "('open','in_progress','done')";
  let from = dateRe.test(req.query.from || '') ? req.query.from : null;
  let to = dateRe.test(req.query.to || '') ? req.query.to : null;
  const hasFilter = !!(req.query.status || req.query.from || req.query.to || req.query.all);
  let todayOnly = false;
  if (staff && hasFilter) { todayOnly = true; from = null; to = null; } // clamp staff → today

  const params = [req.user.storeId];
  let dateSql = '';
  if (todayOnly) {
    dateSql = "AND t.created_at::date = now()::date";
  } else {
    if (from) { params.push(from); dateSql += ` AND t.created_at >= $${params.length}::date`; }
    if (to) { params.push(to); dateSql += ` AND t.created_at < ($${params.length}::date + INTERVAL '1 day')`; }
  }
  let staffSql = '';
  if (staff) { params.push(req.user.id); staffSql = ` AND (t.assigned_user_id=$${params.length} OR t.created_by=$${params.length})`; }

  const rows = (await q(
    `SELECT t.*, m.name AS member_name,
            COALESCE(SUM(ti.quoted_price*ti.qty),0)::float AS total
       FROM ticket t
       LEFT JOIN member m ON m.id = t.member_id AND m.store_id = t.store_id
       LEFT JOIN ticket_item ti ON ti.ticket_id = t.id
      WHERE t.status IN ${statuses} AND t.store_id=$1 AND t.voided_at IS NULL
        ${dateSql}${staffSql}
      GROUP BY t.id, m.name ORDER BY (t.status='closed') ASC, t.created_at DESC`,
    params)).rows;
  res.json(rows);
});

app.post('/api/tickets', async (req, res) => {
  const { member_id, staff_name, assigned_user_id } = req.body;
  const locationId = await resolveLocationId(req.user.storeId, req.body.location_id);
  if (!locationId) return res.status(404).json({ error: 'location not found' });
  for (const [table, raw] of [['member', member_id], ['app_user', assigned_user_id]]) {
    if (raw == null) continue;
    const id = canonicalUserId(raw);
    if (id == null || !(await q(
      `SELECT id FROM ${table} WHERE id=$1 AND store_id=$2`,
      [id, req.user.storeId])).rows[0])
      return res.status(404).json({ error: `${table} not found` });
  }
  // §v0.8 — store_id derived from session (was hardcoded 1).
  // §v1.4 — record who opened the bill so staff can later see only their own.
  const t = (await q(
    `INSERT INTO ticket (store_id, member_id, staff_name, assigned_user_id, created_by, status, location_id)
     VALUES ($1,$2,$3,$4,$5,'open',$6) RETURNING *`,
    [req.user.storeId, member_id || null, staff_name || 'Front desk',
     assigned_user_id || null, req.user.id, locationId])).rows[0];
  // Never blocks or fails the bill: LINE problems only log.
  notifyNewTicket(req.user.storeId, t).catch((e) => console.error('[line notify]', e.message));
  res.json(await ticketDetail(t.id, req.user.storeId));
});

app.get('/api/tickets/:id', async (req, res) => {
  if (!(await guardTicket(req, res))) return; // §v1.4 staff → own bills only
  const d = await ticketDetail(req.params.id, req.user.storeId);
  if (!d) return res.status(404).json({ error: 'not found' });
  res.json(d);
});

app.post('/api/tickets/:id/items', async (req, res) => {
  // §v0.8 — verify the ticket is in this store before adding items.
  const ticket = await guardTicket(req, res); // §v1.4 staff → own bills only
  if (!ticket) return;
  const { service_id, qty, quoted_price, note, minutes, is_staff_price, override_pin } = req.body;
  if (!service_id || quoted_price == null)
    return res.status(400).json({ error: 'service_id and quoted_price required' });
  // §v0.8 — the chosen service must belong to this store too (no cross-tenant
  // service references). Doubles as the duration_min + staff_price lookup.
  const svc = (await q(
    'SELECT duration_min, staff_price, is_addon FROM service WHERE id=$1 AND store_id=$2',
    [service_id, req.user.storeId])).rows[0];
  if (!svc) return res.status(404).json({ error: 'service not found' });
  // §issue#42 Part 2 — add-on rule (server-enforced, anti-bypass). An add-on
  // service can only be added once the ticket already has a MAIN item: a real
  // service that is NOT an add-on, OR a custom item (service_id IS NULL). If no
  // such main item exists yet, reject before inserting the add-on.
  if (svc.is_addon === true) {
    const hasMain = (await q(
      `SELECT 1 FROM ticket_item ti
         LEFT JOIN service s ON s.id = ti.service_id
        WHERE ti.ticket_id=$1 AND (ti.service_id IS NULL OR s.is_addon IS NOT TRUE)
        LIMIT 1`,
      [req.params.id])).rows[0];
    if (!hasMain)
      return res.status(400).json({ error: 'ต้องเลือกบริการหลักก่อนจึงจะเพิ่มรายการเสริมได้' });
  }
  // §v1.2 — staff pricing. Only takes effect if the service actually has a
  // staff_price; otherwise the flag is ignored (normal price, is_staff_price
  // false). When a non-owner actually uses staff price, it costs a daily quota
  // slot; over quota requires an owner-PIN override (same 403 contract).
  let price = quoted_price;
  let useStaffPrice = false;
  if (is_staff_price && svc.staff_price != null) {
    useStaffPrice = true;
    price = svc.staff_price;
    if (req.user.role !== 'owner') {
      const { daily_staff_price_quota } = await getEffectiveSettings(req.user.storeId, req.user.id);
      const used = await todayUsage(req.user.storeId, req.user.id, 'staff_price');
      if (used < daily_staff_price_quota) {
        await bumpUsage(req.user.storeId, req.user.id, 'staff_price');
      } else if (!override_pin) {
        return res.status(403).json({ error: 'override_required', need_override: true, reason: 'quota' });
      } else if (!(await verifyOwnerPin(req.user.storeId, override_pin))) {
        return res.status(403).json({ error: 'override_failed', need_override: true });
      } else {
        await bumpUsage(req.user.storeId, req.user.id, 'override');
      }
    }
  }
  // §v0.6 — per-item minutes defaults to the service's duration_min when omitted,
  // so est_minutes is always meaningful even if the client never sends minutes.
  const mins = minutes == null ? svc.duration_min : minutes;
  await q(
    `INSERT INTO ticket_item (ticket_id, service_id, qty, quoted_price, note, minutes, is_staff_price)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [req.params.id, service_id, qty || 1, price, note || null, mins, useStaffPrice]);
  await recomputeEstMinutes(req.params.id);
  res.json(await ticketDetail(req.params.id, req.user.storeId));
});

// §v1.1 — free-style ("ตามสั่ง") line item: no service catalog entry. The
// cashier supplies the name + price (+ optional minutes). Stored with
// service_id NULL and the label in custom_name; rolls into the bill total and
// est_minutes exactly like a normal item.
app.post('/api/tickets/:id/custom-item', async (req, res) => {
  const ticket = await guardTicket(req, res); // §v1.4 staff → own bills only
  if (!ticket) return;
  const { name, quoted_price, qty, minutes } = req.body || {};
  if (!name || !String(name).trim() || quoted_price == null)
    return res.status(400).json({ error: 'name and quoted_price required' });
  await q(
    `INSERT INTO ticket_item (ticket_id, service_id, custom_name, qty, quoted_price, note, minutes)
     VALUES ($1, NULL, $2, $3, $4, NULL, $5)`,
    [req.params.id, String(name).trim(), qty || 1, quoted_price,
     minutes == null || minutes === '' ? null : minutes]);
  await recomputeEstMinutes(req.params.id);
  res.json(await ticketDetail(req.params.id, req.user.storeId));
});

// §v0.6 — partial update of a ticket item (minutes / quoted_price / qty), then
// recompute the ticket's est_minutes. Only the provided fields change.
app.put('/api/tickets/:id/items/:itemId', async (req, res) => {
  // §v0.8 — verify the ticket is in this store before touching its items.
  const ticket = await guardTicket(req, res); // §v1.4 staff → own bills only
  if (!ticket) return;
  const existing = (await q(
    'SELECT * FROM ticket_item WHERE id=$1 AND ticket_id=$2',
    [req.params.itemId, req.params.id])).rows[0];
  if (!existing) return res.status(404).json({ error: 'item not found' });
  const { minutes, quoted_price, qty } = req.body || {};
  const next = {
    minutes: minutes === undefined ? existing.minutes : minutes,
    quoted_price: quoted_price === undefined ? existing.quoted_price : quoted_price,
    qty: qty === undefined ? existing.qty : qty,
  };
  await q(
    `UPDATE ticket_item SET minutes=$3, quoted_price=$4, qty=$5
      WHERE id=$1 AND ticket_id=$2`,
    [req.params.itemId, req.params.id, next.minutes, next.quoted_price, next.qty]);
  await recomputeEstMinutes(req.params.id);
  res.json(await ticketDetail(req.params.id, req.user.storeId));
});

app.delete('/api/tickets/:id/items/:itemId', async (req, res) => {
  // §v0.8 — verify the ticket is in this store before deleting its items.
  const ticket = await guardTicket(req, res); // §v1.4 staff → own bills only
  if (!ticket) return;
  await q('DELETE FROM ticket_item WHERE id=$1 AND ticket_id=$2',
    [req.params.itemId, req.params.id]);
  await recomputeEstMinutes(req.params.id);
  res.json(await ticketDetail(req.params.id, req.user.storeId));
});

// §v1.2 — shared discount permission gate for staff. Returns:
//   { ok:true, overrode:bool }                → proceed (caller applies+audits)
//   { ok:false, status, body }                → reply with res.status(status).json(body)
// Owners always pass without override/quota. Staff: within ceiling AND quota →
// bump 'discount' and proceed; otherwise need an owner-PIN override (bumps
// 'override'). reason = 'limit' (over ceiling) else 'quota'.
async function checkDiscountPermission(user, type, value, override_pin) {
  if (user.role === 'owner') return { ok: true, overrode: false };
  const s = await getEffectiveSettings(user.storeId, user.id);
  const dailyCount = await todayUsage(user.storeId, user.id, 'discount');
  const withinCeiling = type === 'percent'
    ? Number(value) <= Number(s.max_discount_percent)
    : Number(value) <= Number(s.max_discount_baht);
  const withinQuota = dailyCount < Number(s.daily_discount_quota);
  if (withinCeiling && withinQuota) {
    await bumpUsage(user.storeId, user.id, 'discount');
    return { ok: true, overrode: false };
  }
  if (!override_pin) {
    return { ok: false, status: 403,
      body: { error: 'override_required', need_override: true, reason: !withinCeiling ? 'limit' : 'quota' } };
  }
  if (!(await verifyOwnerPin(user.storeId, override_pin))) {
    return { ok: false, status: 403, body: { error: 'override_failed', need_override: true } };
  }
  await bumpUsage(user.storeId, user.id, 'override');
  return { ok: true, overrode: true };
}

// §v1.2 — bill-level discount. CLEAR (falsy type or zero/NaN value) is always
// allowed for any role; SET requires a valid type + positive value and, for
// staff, passes the ceiling/quota/override gate.
app.put('/api/tickets/:id/discount', async (req, res) => {
  const ticket = await guardTicket(req, res); // §v1.4 staff → own bills only
  if (!ticket) return;
  const { discount_type, discount_value, override_pin } = req.body || {};
  const val = Number(discount_value);
  if (!discount_type || !val || Number.isNaN(val)) {
    await q('UPDATE ticket SET discount_type=NULL, discount_value=NULL WHERE id=$1 AND store_id=$2',
      [req.params.id, req.user.storeId]);
    await audit(req.user.id, req.user.storeId, 'discount_clear', 'ticket', req.params.id, { level: 'bill' });
    return res.json(await ticketDetail(req.params.id, req.user.storeId));
  }
  if (!['percent', 'baht'].includes(discount_type) || val <= 0)
    return res.status(400).json({ error: 'invalid discount' });
  const gate = await checkDiscountPermission(req.user, discount_type, val, override_pin);
  if (!gate.ok) return res.status(gate.status).json(gate.body);
  await q('UPDATE ticket SET discount_type=$3, discount_value=$4 WHERE id=$1 AND store_id=$2',
    [req.params.id, req.user.storeId, discount_type, val]);
  await audit(req.user.id, req.user.storeId, 'discount_apply', 'ticket', req.params.id,
    { level: 'bill', discount_type, discount_value: val, override: !!gate.overrode });
  res.json(await ticketDetail(req.params.id, req.user.storeId));
});

// §v1.2 — per-item discount. Same clear/set/quota/override flow as the bill
// discount; counts toward the SAME 'discount' daily quota.
app.put('/api/tickets/:id/items/:itemId/discount', async (req, res) => {
  if (!(await guardTicket(req, res))) return; // §v1.4 staff → own bills only
  const item = (await q(
    `SELECT ti.id FROM ticket_item ti JOIN ticket t ON t.id = ti.ticket_id
      WHERE ti.id=$1 AND ti.ticket_id=$2 AND t.store_id=$3`,
    [req.params.itemId, req.params.id, req.user.storeId])).rows[0];
  if (!item) return res.status(404).json({ error: 'not found' });
  const { discount_type, discount_value, override_pin } = req.body || {};
  const val = Number(discount_value);
  if (!discount_type || !val || Number.isNaN(val)) {
    await q('UPDATE ticket_item SET discount_type=NULL, discount_value=NULL WHERE id=$1 AND ticket_id=$2',
      [req.params.itemId, req.params.id]);
    await audit(req.user.id, req.user.storeId, 'discount_clear', 'ticket_item', req.params.itemId,
      { level: 'item', item_id: Number(req.params.itemId) });
    return res.json(await ticketDetail(req.params.id, req.user.storeId));
  }
  if (!['percent', 'baht'].includes(discount_type) || val <= 0)
    return res.status(400).json({ error: 'invalid discount' });
  const gate = await checkDiscountPermission(req.user, discount_type, val, override_pin);
  if (!gate.ok) return res.status(gate.status).json(gate.body);
  await q('UPDATE ticket_item SET discount_type=$3, discount_value=$4 WHERE id=$1 AND ticket_id=$2',
    [req.params.itemId, req.params.id, discount_type, val]);
  await audit(req.user.id, req.user.storeId, 'discount_apply', 'ticket_item', req.params.itemId,
    { level: 'item', item_id: Number(req.params.itemId), discount_type, discount_value: val, override: !!gate.overrode });
  res.json(await ticketDetail(req.params.id, req.user.storeId));
});

// §v1.2 — store settings (discount ceilings + daily quotas). GET: any role.
app.get('/api/settings', async (req, res) => {
  res.json(await getSettings(req.user.storeId));
});

// §v1.2 — owner-only upsert of store settings. Numbers coerced + clamped >=0;
// percent clamped 0..100.
app.put('/api/settings', requireOwner, async (req, res) => {
  const b = req.body || {};
  const num = (x) => { const n = Number(x); return Number.isFinite(n) ? n : 0; };
  const max_discount_percent = clamp(num(b.max_discount_percent), 0, 100);
  const max_discount_baht = Math.max(0, num(b.max_discount_baht));
  const daily_discount_quota = Math.max(0, Math.trunc(num(b.daily_discount_quota)));
  const daily_staff_price_quota = Math.max(0, Math.trunc(num(b.daily_staff_price_quota)));
  const row = (await q(
    `INSERT INTO store_settings
       (store_id, max_discount_percent, max_discount_baht, daily_discount_quota, daily_staff_price_quota)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (store_id) DO UPDATE SET
       max_discount_percent=$2, max_discount_baht=$3,
       daily_discount_quota=$4, daily_staff_price_quota=$5, updated_at=now()
     RETURNING *`,
    [req.user.storeId, max_discount_percent, max_discount_baht,
     daily_discount_quota, daily_staff_price_quota])).rows[0];
  await audit(req.user.id, req.user.storeId, 'settings_update', 'store_settings', req.user.storeId, row);
  res.json(row);
});

// §v1.3 — per-staff discount/quota overrides. Owner only. Lists every staff in
// the store with their override row (nulls where unset) + the effective values
// (override-or-store). The UI shows the store defaults as placeholders.
app.get('/api/settings/staff', requireOwner, async (req, res) => {
  const store = await getSettings(req.user.storeId);
  const staff = (await q(
    "SELECT id, name, role, active FROM app_user WHERE store_id=$1 AND role='staff' ORDER BY id",
    [req.user.storeId])).rows;
  const overrides = (await q(
    'SELECT * FROM staff_settings WHERE store_id=$1', [req.user.storeId])).rows;
  const byUser = new Map(overrides.map((o) => [o.user_id, o]));
  const FIELDS = ['max_discount_percent', 'max_discount_baht', 'daily_discount_quota', 'daily_staff_price_quota'];
  const list = staff.map((u) => {
    const ov = byUser.get(u.id) || {};
    const override = {}; const effective = {};
    for (const f of FIELDS) {
      override[f] = ov[f] == null ? null : Number(ov[f]);
      effective[f] = ov[f] == null ? Number(store[f]) : Number(ov[f]);
    }
    return { user_id: u.id, name: u.name, active: u.active, override, effective };
  });
  res.json({ store, staff: list });
});

// §v1.3 — owner upserts one staff's overrides. Each field: '' / null → NULL
// (fall back to the store value); a number → clamp (percent 0..100, others >=0).
app.put('/api/settings/staff/:userId', requireOwner, async (req, res) => {
  const u = (await q(
    "SELECT id FROM app_user WHERE id=$1 AND store_id=$2 AND role='staff'",
    [req.params.userId, req.user.storeId])).rows[0];
  if (!u) return res.status(404).json({ error: 'staff not found' });
  const b = req.body || {};
  // null/'' stays null (fallback); otherwise coerce + clamp.
  const opt = (x, max) => {
    if (x == null || x === '') return null;
    const n = Number(x);
    if (!Number.isFinite(n)) return null;
    return max != null ? clamp(n, 0, max) : Math.max(0, n);
  };
  const optInt = (x) => {
    const v = opt(x, null);
    return v == null ? null : Math.trunc(v);
  };
  const mp = opt(b.max_discount_percent, 100);
  const mb = opt(b.max_discount_baht, null);
  const dq = optInt(b.daily_discount_quota);
  const sq = optInt(b.daily_staff_price_quota);
  const row = (await q(
    `INSERT INTO staff_settings
       (store_id, user_id, max_discount_percent, max_discount_baht, daily_discount_quota, daily_staff_price_quota)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (store_id, user_id) DO UPDATE SET
       max_discount_percent=$3, max_discount_baht=$4,
       daily_discount_quota=$5, daily_staff_price_quota=$6, updated_at=now()
     RETURNING *`,
    [req.user.storeId, req.params.userId, mp, mb, dq, sq])).rows[0];
  await audit(req.user.id, req.user.storeId, 'staff_settings_update', 'staff_settings', req.params.userId, row);
  res.json({ user_id: Number(req.params.userId), override: { max_discount_percent: mp, max_discount_baht: mb, daily_discount_quota: dq, daily_staff_price_quota: sq },
    effective: await getEffectiveSettings(req.user.storeId, Number(req.params.userId)) });
});

// §v1.2 — current user's usage counts for today (for the UI to show remaining).
app.get('/api/usage/today', async (req, res) => {
  const [discount, staff_price, override] = await Promise.all([
    todayUsage(req.user.storeId, req.user.id, 'discount'),
    todayUsage(req.user.storeId, req.user.id, 'staff_price'),
    todayUsage(req.user.storeId, req.user.id, 'override'),
  ]);
  res.json({ discount, staff_price, override });
});

// §v1.5 — attendance (daily check-in/out). "Working today" = a CURRENT_DATE row
// with check_in_at set and check_out_at null. Only such staff appear in the queue
// + tech pickers and may be assigned/started.
//
// GET today's attendance: every authed user gets `me` (their own status) + the
// full `staff` list with each one's status (operational info within the store, so
// pickers can offer only checked-in staff). Owner uses the list for management.
app.get('/api/attendance/today', async (req, res) => {
  const storeId = req.user.storeId;
  const rows = (await q(
    `SELECT u.id AS user_id, u.name, u.active,
            a.check_in_at, a.check_out_at, a.location_id
       FROM app_user u
       LEFT JOIN attendance a
         ON a.user_id = u.id AND a.store_id = u.store_id AND a.day = CURRENT_DATE
      WHERE u.store_id=$1 AND u.role='staff' AND u.active
      ORDER BY u.name`, [storeId])).rows;
  const staff = rows.map(r => ({
    user_id: r.user_id, name: r.name,
    checked_in: !!(r.check_in_at && !r.check_out_at),
    check_in_at: r.check_in_at, check_out_at: r.check_out_at, location_id: r.location_id,
  }));
  const mine = staff.find(s => s.user_id === req.user.id) || null;
  res.json({ me: mine || { user_id: req.user.id, checked_in: false }, staff });
});

// Resolve the attendance target: staff may only act on themselves; an owner may
// pass user_id to check a staff member in/out on their behalf.
function attendanceTarget(req) {
  const bodyId = req.body && req.body.user_id;
  if (req.user.role === 'owner' && bodyId != null && bodyId !== '') return Number(bodyId);
  return req.user.id;
}

app.post('/api/attendance/check-in', async (req, res) => {
  const userId = attendanceTarget(req);
  // target must be a staff in this store (owner checks themselves in via no-op? —
  // owner doesn't take jobs, so attendance is for staff only).
  const u = (await q(
    "SELECT id FROM app_user WHERE id=$1 AND store_id=$2 AND role='staff' AND active",
    [userId, req.user.storeId])).rows[0];
  if (!u) return res.status(404).json({ error: 'staff not found' });
  const locationId = await resolveLocationId(req.user.storeId, req.body && req.body.location_id);
  if (!locationId) return res.status(404).json({ error: 'location not found' });
  await q(
    `INSERT INTO attendance (store_id, user_id, day, check_in_at, check_out_at, location_id)
     VALUES ($1,$2,CURRENT_DATE, now(), NULL, $3)
     ON CONFLICT (store_id, user_id, day)
       DO UPDATE SET check_in_at=now(), check_out_at=NULL,
         -- no branch given (iPad toggle) → keep the branch chosen earlier today
         location_id=CASE WHEN $4 THEN EXCLUDED.location_id
                          ELSE COALESCE(attendance.location_id, EXCLUDED.location_id) END`,
    [req.user.storeId, userId, locationId, req.body?.location_id != null && req.body.location_id !== '']);
  await audit(req.user.id, req.user.storeId, 'attendance_check_in', 'app_user', userId, null);
  res.json({ ok: true, user_id: userId, checked_in: true });
});

app.post('/api/attendance/check-out', async (req, res) => {
  const userId = attendanceTarget(req);
  const u = (await q(
    "SELECT id FROM app_user WHERE id=$1 AND store_id=$2 AND role='staff' AND active",
    [userId, req.user.storeId])).rows[0];
  if (!u) return res.status(404).json({ error: 'staff not found' });
  await q(
    `INSERT INTO attendance (store_id, user_id, day, check_in_at, check_out_at)
     VALUES ($1,$2,CURRENT_DATE, NULL, now())
     ON CONFLICT (store_id, user_id, day)
       DO UPDATE SET check_out_at=now()`,
    [req.user.storeId, userId]);
  await audit(req.user.id, req.user.storeId, 'attendance_check_out', 'app_user', userId, null);
  res.json({ ok: true, user_id: userId, checked_in: false });
});

// LINE confirm (mocked)
app.post('/api/tickets/:id/quote/send', async (req, res) => {
  if (!(await guardTicket(req, res))) return; // §v1.4 staff → own bills only
  // §v0.8 — ticketDetail is store-scoped; null → 404 (incl cross-tenant).
  const d = await ticketDetail(req.params.id, req.user.storeId);
  if (!d) return res.status(404).json({ error: 'not found' });
  if (!d.member?.line_user_id) return res.status(400).json({ error: 'member_has_no_line_id' });
  const { lineMsgId: msgId } = await lineAdapter.pushQuote({
    lineUserId: d.member?.line_user_id || null,
    ticketId: req.params.id,
    quotedTotal: d.total,
  });
  const qc = (await q(
    `INSERT INTO quote_confirm (ticket_id, channel, quoted_total, sent_at, line_msg_id)
     VALUES ($1,'line',$2, now(), $3) RETURNING *`,
    [req.params.id, d.total, msgId])).rows[0];
  res.json({ ...await ticketDetail(req.params.id, req.user.storeId), justSent: qc });
});

app.post('/api/tickets/:id/quote/confirm', async (req, res) => {
  // §v0.8 — verify the ticket is in this store before confirming its quote.
  const ticket = await guardTicket(req, res); // §v1.4 staff → own bills only
  if (!ticket) return;
  await q(
    `UPDATE quote_confirm SET confirmed_at = now()
      WHERE ticket_id=$1 AND id = (SELECT id FROM quote_confirm WHERE ticket_id=$1 ORDER BY id DESC LIMIT 1)`,
    [req.params.id]);
  res.json(await ticketDetail(req.params.id, req.user.storeId));
});

// Payment — cash / beam_edc / unpaid. EDC simulated (persist-before-send).
app.post('/api/tickets/:id/payments', async (req, res) => {
  // §v0.8 — store scope only: confirm the ticket belongs to this store before
  // taking payment. Lifecycle checks below are serialized; key semantics stay unchanged.
  const ticket = await guardTicket(req, res); // §v1.4 staff → own bills only
  if (!ticket) return;
  const { method, amount, simulate } = req.body;
  if (!validAmount(amount))
    return res.status(400).json({ error: 'amount must be a positive number with at most two decimal places' });
  if (!['cash', 'beam_edc', 'unpaid'].includes(method))
    return res.status(400).json({ error: 'bad method' });
  // beam.js is a legacy mock; real EDC must use Bolt.
  if (method === 'beam_edc' && !beamBoltAdapter.mock)
    return res.status(400).json({ error: 'use_bolt_intent' });

  const p = await withTicketLock(req.params.id, req.user.storeId, async (query, locked) => {
    const outstanding = await paymentBalance(query, locked, method !== 'unpaid');
    if (method !== 'unpaid' && amount > outstanding) throw conflict('amount_exceeds_outstanding');
    const seq = (await query(
      'SELECT COALESCE(MAX(payment_seq),0)+1 AS n FROM payment WHERE ticket_id=$1',
      [req.params.id])).rows[0].n;
    if (method === 'beam_edc') {
      const key = randomUUID();
      return (await query(
        `INSERT INTO payment (ticket_id, payment_seq, method, amount, beam_idempotency_key, status)
         VALUES ($1,$2,'beam_edc',$3,$4,'pending') RETURNING *`,
        [req.params.id, seq, amount, key])).rows[0];
    }
    await query(
      `INSERT INTO payment (ticket_id, payment_seq, method, amount, status)
       VALUES ($1,$2,$3,$4,$5)`,
      [req.params.id, seq, method, amount, method === 'cash' ? 'success' : 'pending']);
    await maybeCloseOnFullPayment(req.params.id, req.user.storeId, req.user.id, query);
  });
  if (p) {
    // Persist-before-send and the generated key are unchanged.
    const result = await beamAdapter.charge({
      idempotencyKey: p.beam_idempotency_key, amount, ticketId: req.params.id, simulate,
    });
    await q('UPDATE payment SET beam_charge_id=$2 WHERE id=$1', [p.id, result.beamChargeId || null]);
    await transitionPayment({ ...p, store_id: req.user.storeId }, result.status, req.user.id);
  }
  res.json(await ticketDetail(req.params.id, req.user.storeId));
});

// §4 INVARIANT 2 — retry an existing beam_edc payment reusing its stored key.
// Within 12h: idempotent re-charge with SAME key. Beyond 12h: key expired,
// mark failed, return 409 needs_reconcile (manual). Pure logic — mock Beam.
app.post('/api/tickets/:id/payments/:pid/retry', async (req, res) => {
  if (!(await guardTicket(req, res))) return; // §v1.4 staff → own bills only
  const { simulate } = req.body || {};
  // §v0.8 — scope the payment via its parent ticket's store. Cross-tenant pid →
  // not found (404). SACRED retry/idempotency logic below is UNCHANGED.
  const p = (await q(
    `SELECT p.* FROM payment p JOIN ticket t ON t.id = p.ticket_id
      WHERE p.id=$1 AND p.ticket_id=$2 AND t.store_id=$3`,
    [req.params.pid, req.params.id, req.user.storeId])).rows[0];
  if (!p) return res.status(404).json({ error: 'payment not found' });
  if (p.method !== 'beam_edc')
    return res.status(400).json({ error: 'not a beam_edc payment' });
  if (!['pending', 'failed'].includes(p.status))
    return res.status(409).json({ error: 'payment not retryable', status: p.status });
  // Bolt row → re-check its real status with Beam (same as the poll route).
  if (/^(bolti_|mock_bi_)/.test(p.beam_charge_id || ''))
    return res.json((await syncBoltPayment(p, req, simulate)).ticket);
  // Legacy beam.js mock may only "charge" in demo/mock mode.
  if (!beamBoltAdapter.mock)
    return res.status(400).json({ error: 'use_bolt_intent' });
  if (!p.beam_idempotency_key)
    return res.status(409).json({ error: 'no idempotency key on payment' });

  const ageMs = Date.now() - new Date(p.created_at).getTime();
  if (ageMs > IDEMPOTENCY_REUSE_WINDOW_MS) {
    // INVARIANT 2: key too old to reuse safely → do NOT call Beam.
    await q(`UPDATE payment SET status='failed' WHERE id=$1`, [p.id]);
    return res.status(409).json({ error: 'idempotency_key_expired', needs_reconcile: true });
  }

  // Within 12h → re-call Beam with the SAME stored key (idempotent).
  const result = await beamAdapter.charge({
    idempotencyKey: p.beam_idempotency_key,
    amount: p.amount,
    ticketId: req.params.id,
    simulate,
  });
  await q(
    `UPDATE payment SET status=$2, beam_charge_id=$3 WHERE id=$1`,
    [p.id, result.status, result.beamChargeId || null]);
  res.json(await ticketDetail(req.params.id, req.user.storeId));
});

// Void a payment (§3 'voided' enum). Safe on pending/success/failed.
// OWNER ONLY (sensitive). Audits 'payment_void'.
app.post('/api/tickets/:id/payments/:pid/void', requireOwner, async (req, res) => {
  // §v0.8 — verify the ticket (and thus the payment) is in this store.
  const ticket = await guardTicket(req, res); // §v1.4 staff → own bills only
  if (!ticket) return;
  await q(
    `UPDATE payment SET status='voided' WHERE id=$1 AND ticket_id=$2`,
    [req.params.pid, req.params.id]);
  await audit(req.user.id, req.user.storeId, 'payment_void', 'payment', req.params.pid,
    { ticket_id: req.params.id });
  res.json(await ticketDetail(req.params.id, req.user.storeId));
});

// ---- Beam Bolt "Deep Link" payments (PoC) ----
// Separate from the SACRED /payments endpoints above. Same idempotency-key
// pattern (randomUUID → stored on the payment row → used as the Bolt
// x-beam-idempotency-key header) and the same INVARIANT 1 persist-before-send.

// Create a Bolt Intent for a ticket. Persists a pending beam_edc payment row
// BEFORE calling Beam (INVARIANT 1), then creates the intent via the adapter.
app.post('/api/tickets/:id/bolt-intent', requireAuth, async (req, res) => {
  if (!(await guardTicket(req, res))) return; // §v1.4 staff → own bills only
  const ticket = await ticketDetail(req.params.id, req.user.storeId);
  if (!ticket) return res.status(404).json({ error: 'not found' });

  // Load this store's Bolt pairing so we can default the mode and supply the
  // boltConnectionId for PAIRING (physical EDC) intents.
  const store = (await q(
    'SELECT bolt_connection_id FROM store WHERE id=$1',
    [req.user.storeId])).rows[0] || {};

  // mode: explicit body.mode wins; else PAIRING when paired, DEEP_LINK otherwise.
  const mode =
    req.body?.mode || (store.bolt_connection_id ? 'PAIRING' : 'DEEP_LINK');

  // PAIRING requires a paired terminal — fail BEFORE persisting any row.
  if (mode === 'PAIRING' && !store.bolt_connection_id) {
    return res.status(400).json({ error: 'ร้านยังไม่ได้ pair เครื่องรูดบัตร' });
  }

  let amount, key;
  const p = await withTicketLock(req.params.id, req.user.storeId, async (query, locked) => {
    const outstanding = await paymentBalance(query, locked);
    amount = req.body?.amount === undefined ? outstanding : req.body.amount;
    if (!validAmount(amount)) throw Object.assign(new Error('invalid amount'), { status: 400 });
    if (amount > outstanding) throw conflict('amount_exceeds_outstanding');
    key = randomUUID();
    const seq = (await query(
      'SELECT COALESCE(MAX(payment_seq),0)+1 AS n FROM payment WHERE ticket_id=$1',
      [req.params.id])).rows[0].n;
    return (await query(
      `INSERT INTO payment (ticket_id, payment_seq, method, amount, beam_idempotency_key, status)
       VALUES ($1,$2,'beam_edc',$3,$4,'pending') RETURNING id`,
      [req.params.id, seq, amount, key])).rows[0];
  });
  // INVARIANT 1 satisfied: row durable. Now create the Bolt Intent.

  let intent;
  try {
    intent = await beamBoltAdapter.createBoltIntent({
      mode,
      amountBaht: amount,
      referenceId: 'tkt-' + req.params.id + '-pay-' + p.id,
      boltConnectionId: store.bolt_connection_id,
      // PAIRING (EDC device) accepts card OR an on-device QR — client picks via paymentMethodType.
      paymentMethodType: req.body?.paymentMethodType,
      returnUrl:
        (process.env.PUBLIC_BASE_URL || 'http://localhost:8090') +
        '/?ticket=' + req.params.id,
      idempotencyKey: key,
    });
  } catch (e) {
    await transitionPayment({ ...p, ticket_id: req.params.id, store_id: req.user.storeId }, 'failed', req.user.id);
    return res.status(502).json({ error: String(e.message || e) });
  }

  // PoC: reuse the beam_charge_id column to store the Bolt Intent id so the
  // poll endpoint (and webhook) can recover it without a schema change.
  await q(`UPDATE payment SET beam_charge_id=$2 WHERE id=$1`,
    [p.id, intent.boltIntentId || null]);

  res.json({
    payment_id: p.id,
    boltIntentId: intent.boltIntentId,
    deepLinkUrl: intent.deepLinkUrl,
    mode: intent.mode,
    // echo so the client panel can tell card-on-device vs QR-on-device (PAIRING)
    paymentMethodType: intent.paymentMethodType || (req.body?.paymentMethodType),
    mock: !!intent.mock,
  });
});

// Poll a Bolt Intent for a ticket's payment. ?simulate=success|fail drives the
// mock adapter. Maps the Bolt result enum onto the payment row status.
app.get('/api/tickets/:id/bolt-intent/:pid', requireAuth, async (req, res) => {
  if (!(await guardTicket(req, res))) return; // §v1.4 staff → own bills only
  // Scope the payment via its parent ticket's store — cross-tenant → 404.
  const p = (await q(
    `SELECT p.* FROM payment p JOIN ticket t ON t.id = p.ticket_id
      WHERE p.id=$1 AND p.ticket_id=$2 AND t.store_id=$3`,
    [req.params.pid, req.params.id, req.user.storeId])).rows[0];
  if (!p) return res.status(404).json({ error: 'payment not found' });
  res.json(await syncBoltPayment(p, req, req.query.simulate));
});

// Ask Beam for a Bolt payment's real outcome and persist it. Shared by the
// poll route above and by /retry on Bolt rows (which must never fall into the
// legacy always-success beam.js mock).
async function syncBoltPayment(p, req, simulate) {
  // boltIntentId was stored in beam_charge_id at creation time (PoC reuse).
  const boltIntentId = p.beam_charge_id;
  const { result } = await beamBoltAdapter.getBoltIntent(boltIntentId, { simulate });

  const FAILURES = [
    'CH_PROCESSING_FAILED', 'CH_INSUFFICIENT_FUNDS', 'CH_AUTHENTICATION_FAILED',
    'BI_EXPIRED', 'BI_CANCELED',
  ];
  const requested = result === 'CH_SUCCEEDED' ? 'success' : FAILURES.includes(result) ? 'failed' : null;
  const { status, applied } = await transitionPayment({ ...p, store_id: req.user.storeId }, requested, req.user.id);
  await audit(req.user.id, req.user.storeId, 'payment', 'payment', p.id,
    { bolt_result: result, status, applied });

  return {
    result,
    status,
    ticket: await ticketDetail(req.params.id, req.user.storeId),
  };
}

// Cancel an in-flight Bolt Intent for a ticket's payment. The cashier hit
// "ยกเลิก" on the POS — propagate the cancel to Beam so the paired EDC terminal
// stops waiting for a card tap, then void the (still-pending) payment row.
// requireAuth (staff drives checkout); store-scoped via the parent ticket.
app.post('/api/tickets/:id/bolt-intent/:pid/cancel', requireAuth, async (req, res) => {
  if (!(await guardTicket(req, res))) return; // §v1.4 staff → own bills only
  // Scope the payment via its parent ticket's store — cross-tenant → 404.
  const p = (await q(
    `SELECT p.* FROM payment p JOIN ticket t ON t.id = p.ticket_id
      WHERE p.id=$1 AND p.ticket_id=$2 AND t.store_id=$3`,
    [req.params.pid, req.params.id, req.user.storeId])).rows[0];
  if (!p) return res.status(404).json({ error: 'payment not found' });
  if (['success', 'voided'].includes(p.status)) {
    await audit(req.user.id, req.user.storeId, 'payment_void', 'payment', p.id,
      { reason: 'bolt_cancel', applied: false, status: p.status });
    return res.status(409).json({ error: 'payment_terminal', status: p.status });
  }


  // boltIntentId was stored in beam_charge_id at creation time (PoC reuse).
  const boltIntentId = p.beam_charge_id;
  let beamError = null;
  if (boltIntentId) {
    try {
      await beamBoltAdapter.cancelBoltIntent(boltIntentId);
    } catch (e) {
      // Best-effort: log + report, but still void our row so the POS isn't stuck.
      beamError = String(e.message || e);
      console.warn('[bolt-cancel]', beamError);
    }
  }

  // Void the pending row (§3 'voided' enum) — same void logic as the manual void.
  const transition = await transitionPayment({ ...p, store_id: req.user.storeId }, 'voided', req.user.id);
  await audit(req.user.id, req.user.storeId, 'payment_void', 'payment', p.id,
    { ticket_id: req.params.id, reason: 'bolt_cancel', bolt_intent_id: boltIntentId, beam_error: beamError, applied: transition.applied, status: transition.status });
  if (!transition.applied) return res.status(409).json({ error: 'payment_terminal', status: transition.status });

  res.json({
    ok: true,
    beamError, // null on success; a message if Beam cancel failed (row still voided)
    ticket: await ticketDetail(req.params.id, req.user.storeId),
  });
});

// §v0.6 — assign (or unassign) a technician to a ticket. Pass assigned_user_id
// null to unassign. Does not change status or start the clock.
app.put('/api/tickets/:id/assign', async (req, res) => {
  const t = await guardTicket(req, res); // §v1.4 staff → own bills only
  if (!t) return;
  const { assigned_user_id } = req.body || {};
  // §v0.8 — the technician must belong to this store too (no cross-tenant assign).
  if (assigned_user_id) {
    const tech = (await q(
      'SELECT id, role FROM app_user WHERE id=$1 AND store_id=$2',
      [assigned_user_id, req.user.storeId])).rows[0];
    if (!tech) return res.status(404).json({ error: 'user not found' });
    // owner = manager only, cannot take jobs.
    if (tech.role === 'owner')
      return res.status(400).json({ error: 'owner cannot take jobs / เจ้าของร้านรับงานไม่ได้' });
    // §v1.5 — can't assign a staff who hasn't checked in today.
    if (!(await isCheckedIn(req.user.storeId, assigned_user_id)))
      return res.status(400).json({ error: 'พนักงานยังไม่ได้เข้างานวันนี้' });
  }
  await q('UPDATE ticket SET assigned_user_id=$2 WHERE id=$1 AND store_id=$3',
    [req.params.id, assigned_user_id || null, req.user.storeId]);
  res.json(await ticketDetail(req.params.id, req.user.storeId));
});

// §v0.6 — start work: set status=in_progress, started_at=now(), recompute
// est_minutes, and (optionally) assign a technician. From now the assigned tech
// is busy/locked until started_at + est_minutes (derived busy_until).
app.post('/api/tickets/:id/start', async (req, res) => {
  const t = await guardTicket(req, res); // §v1.4 staff → own bills only
  if (!t) return;
  const { assigned_user_id } = req.body || {};
  const tech = assigned_user_id !== undefined && assigned_user_id !== null
    ? assigned_user_id
    : t.assigned_user_id;
  // §v0.8 — if a technician is being assigned, they must be in this store.
  if (tech) {
    const techRow = (await q(
      'SELECT id, role FROM app_user WHERE id=$1 AND store_id=$2',
      [tech, req.user.storeId])).rows[0];
    if (!techRow) return res.status(404).json({ error: 'user not found' });
    // owner = manager only, cannot take jobs.
    if (techRow.role === 'owner')
      return res.status(400).json({ error: 'owner cannot take jobs / เจ้าของร้านรับงานไม่ได้' });
    // §v1.5 — can't start a job on a staff who hasn't checked in today.
    if (!(await isCheckedIn(req.user.storeId, tech)))
      return res.status(400).json({ error: 'พนักงานยังไม่ได้เข้างานวันนี้' });
  }
  await recomputeEstMinutes(req.params.id);
  await q(
    `UPDATE ticket
        SET status='in_progress', started_at=now(), assigned_user_id=$2
      WHERE id=$1 AND store_id=$3`,
    [req.params.id, tech || null, req.user.storeId]);
  res.json(await ticketDetail(req.params.id, req.user.storeId));
});

// Work completion is separate from payment. Both actions remain ticket-scoped.
app.post('/api/tickets/:id/finish', async (req, res) => {
  if (!(await guardTicket(req, res))) return;
  const changed = await q("UPDATE ticket SET status='done' WHERE id=$1 AND store_id=$2 AND status='in_progress' AND voided_at IS NULL",
    [req.params.id, req.user.storeId]);
  if (!changed.rowCount) return res.status(409).json({ error: 'ticket_not_in_progress' });
  await audit(req.user.id, req.user.storeId, 'work_finish', 'ticket', req.params.id, null);
  res.json(await ticketDetail(req.params.id, req.user.storeId));
});
app.post('/api/tickets/:id/extend', async (req, res) => {
  if (!(await guardTicket(req, res))) return;
  const changed = await q("UPDATE ticket SET est_minutes=COALESCE(est_minutes,0)+10 WHERE id=$1 AND store_id=$2 AND status='in_progress' AND voided_at IS NULL",
    [req.params.id, req.user.storeId]);
  if (!changed.rowCount) return res.status(409).json({ error: 'ticket_not_in_progress' });
  await audit(req.user.id, req.user.storeId, 'work_extend', 'ticket', req.params.id, { minutes: 10 });
  res.json(await ticketDetail(req.params.id, req.user.storeId));
});

app.post('/api/tickets/:id/close', async (req, res) => {
  // §v0.8 — scope close to this store. §v1.4 staff → own bills only.
  const t = await guardTicket(req, res);
  if (!t) return;
  // §issue#31 Part 4 — share the close transition with auto-close (DRY).
  await closeTicketRow(req.params.id, req.user.storeId, req.user.id, 'ticket_close');
  res.json(await ticketDetail(req.params.id, req.user.storeId));
});

// §issue#37 — owner soft-deletes (voids) a bill. Sets voided_at; the row AND its
// payment rows are KEPT (Nothing is Deleted + payment/idempotency integrity). Every
// list/report/summary/queue/member-history query filters `voided_at IS NULL`, so a
// voided bill disappears everywhere. Owner-only, store-scoped (cross-tenant → 404).
app.delete('/api/tickets/:id', requireOwner, async (req, res) => {
  const t = (await q('SELECT id FROM ticket WHERE id=$1 AND store_id=$2',
    [req.params.id, req.user.storeId])).rows[0];
  if (!t) return res.status(404).json({ error: 'ticket not found' });
  await q('UPDATE ticket SET voided_at=now() WHERE id=$1 AND store_id=$2 AND voided_at IS NULL',
    [req.params.id, req.user.storeId]);
  await audit(req.user.id, req.user.storeId, 'ticket_void', 'ticket', req.params.id, null);
  res.json({ ok: true });
});

// §v0.6 — Queue board. Computed live from app_user + ticket. A technician is
// An assigned in_progress ticket keeps its technician busy until finished or paid.
// ETA is advisory: passing it marks an overrun without releasing the technician.
app.get('/api/queue', async (req, res) => {
  const now = Date.now();
  const storeId = req.user.storeId;
  // §LINE-1 — optional ?location_id narrows the board to one branch.
  const locId = req.query.location_id ? Number(req.query.location_id) : null;
  if (locId !== null && !Number.isInteger(locId)) return res.status(400).json({ error: 'bad location_id' });
  // §v0.8 — store-scoped technicians + tickets.
  // owner = manager only (cannot take jobs) → exclude from the queue board.
  // §v1.5 — only staff CHECKED IN today (and not checked out) appear in the queue.
  const techs = (await q(
    `SELECT u.id, u.name, u.role
       FROM app_user u
       JOIN attendance a ON a.user_id=u.id AND a.store_id=u.store_id AND a.day=CURRENT_DATE
      WHERE u.active AND u.store_id=$1 AND u.role <> 'owner'
        AND a.check_in_at IS NOT NULL AND a.check_out_at IS NULL
        AND ($2::int IS NULL OR a.location_id = $2)
      ORDER BY u.role, u.name`,
    [storeId, locId])).rows;
  // Live open/in_progress tickets with member name for labels.
  const tickets = (await q(
    `SELECT t.*, m.name AS member_name
       FROM ticket t LEFT JOIN member m ON m.id = t.member_id AND m.store_id = t.store_id
      WHERE t.status IN ('open','in_progress') AND t.store_id=$1 AND t.voided_at IS NULL
        AND ($2::int IS NULL OR t.location_id = $2)
      ORDER BY t.created_at`, [storeId, locId])).rows;

  const labelOf = (t) =>
    `บิล #${t.id} · ${t.member_name || 'ลูกค้าทั่วไป'}`;

  // The single active (busy-counted) ticket per technician, if any.
  const activeByTech = new Map();
  for (const t of tickets) {
    const bu = busyUntil(t);
    if (t.status === 'in_progress' && t.assigned_user_id != null) {
      const prev = activeByTech.get(t.assigned_user_id);
      // Keep the one finishing latest (the genuine current lock).
      if (!prev || (busyUntil(prev)?.getTime() || 0) < (bu?.getTime() || 0))
        activeByTech.set(t.assigned_user_id, t);
    }
  }

  const technicians = techs.map(tech => {
    const active = activeByTech.get(tech.id) || null;
    const bu = active ? busyUntil(active) : null;
    return {
      id: tech.id,
      name: tech.name,
      role: tech.role,
      status: active ? 'busy' : 'available',
      busy_until: bu ? bu.toISOString() : null,
      overrun: !!(active && bu && bu.getTime() < now),
      remaining_min: bu ? Math.max(0, Math.ceil((bu.getTime() - now) / 60000)) : 0,
      current_ticket_id: active ? active.id : null,
      current_ticket_label: active ? labelOf(active) : null,
    };
  });

  // Waiting = upcoming work: open/in_progress tickets that are NOT an actively
  // busy-counted lock (open, assigned-but-not-started, or in_progress whose
  // estimate has already elapsed).
  const activeTicketIds = new Set([...activeByTech.values()].map(t => t.id));
  const waiting = tickets
    .filter(t => !activeTicketIds.has(t.id))
    .map(t => ({
      ticket_id: t.id,
      member_name: t.member_name || null,
      assigned_user_id: t.assigned_user_id || null,
      assigned_name: null, // filled below
      est_minutes: t.est_minutes == null ? null : Number(t.est_minutes),
    }));

  // Resolve assigned_name for waiting rows (assignee may be an inactive user, so
  // look up any ids not covered by the active technician list — one batched query).
  const nameById = new Map(techs.map(u => [u.id, u.name]));
  const missing = [...new Set(
    waiting.map(w => w.assigned_user_id).filter(uid => uid != null && !nameById.has(uid)))];
  if (missing.length) {
    const extra = (await q(
      'SELECT id, name FROM app_user WHERE id = ANY($1) AND store_id=$2',
      [missing, storeId])).rows;
    for (const u of extra) nameById.set(u.id, u.name);
  }
  for (const w of waiting) {
    if (w.assigned_user_id != null) w.assigned_name = nameById.get(w.assigned_user_id) || null;
  }

  res.json({ technicians, waiting });
});

// ======================================================================
// §LINE-1 Platform features per store: locations, feature toggles, LINE.
// Two LINE sides:
//  - staff bot = ONE platform OA (owo), credentials in env, POST /line/staff/webhook,
//    groups mapped to store (+branch) by one-time bind codes. Owned here.
//  - customer CRM = each shop's own OA (store_line), POST /line/webhook/:code.
//    Handler logic lives in line-hooks.js (lazy-pos-crm desk).
// ======================================================================
const FEATURE_KEYS = ['line_attendance', 'appointments', 'line_booking', 'ai_call', 'line_notify'];
const box = secretBox(process.env.SETTINGS_ENC_KEY);
if (!box) console.log('[line] SETTINGS_ENC_KEY not set: per-store LINE secrets cannot be saved or used');
const STAFF_BOT_SECRET = process.env.LINE_STAFF_CHANNEL_SECRET || '';
const STAFF_BOT_TOKEN = process.env.LINE_STAFF_CHANNEL_ACCESS_TOKEN || '';
const staffBot = STAFF_BOT_TOKEN ? createLineClient({ accessToken: STAFF_BOT_TOKEN }) : null;
if (!staffBot) console.log('[line] staff bot not configured (LINE_STAFF_CHANNEL_*): no group posts');
// Free plan = 300 recipients/month, shared by every store on the owo OA.
const STAFF_PUSH_LIMIT = Number(process.env.LINE_STAFF_PUSH_LIMIT) || 300;
const LINE_AUTO_CHECKOUT_AT = process.env.LINE_AUTO_CHECKOUT_AT || '02:00';
const BIND_CODE_TTL_MIN = 15;
// One store may use at most this many recipients/month of the shared OA.
// ponytail: platform-wide env knob, not an owner setting (an owner could raise
// their own cap and drain everyone); per-store override when a paid plan exists.
const STAFF_STORE_PUSH_CAP = Number(process.env.LINE_STAFF_STORE_PUSH_CAP) || 150;
if (!process.env.PUBLIC_BASE_URL) console.warn('[crm] PUBLIC_BASE_URL not set: staff group gets no photo links (photos still on the iPad)');
crm.init({ pool, q, audit: (...a) => audit(...a), lineConfig: (id) => lineConfig(id), storeFeatures: (id) => storeFeatures(id), staffPush: (...a) => staffPush(...a), publicBaseUrl: process.env.PUBLIC_BASE_URL || null });

async function ensureDefaultLocations(query) {
  await query(`INSERT INTO location (store_id, name, is_default)
    SELECT s.id, 'สาขาหลัก', TRUE FROM store s
     WHERE NOT EXISTS (SELECT 1 FROM location l WHERE l.store_id = s.id AND l.is_default)
    ON CONFLICT DO NOTHING`);
}

async function storeLocations(storeId, query = q) {
  return (await query('SELECT * FROM location WHERE store_id=$1 ORDER BY is_default DESC, id', [storeId])).rows;
}

// Explicit id → must be an active location of this store (else null = 404);
// nothing given → the store's default location.
async function resolveLocationId(storeId, raw) {
  if (raw == null || raw === '') {
    return (await q('SELECT id FROM location WHERE store_id=$1 AND is_default', [storeId])).rows[0]?.id || null;
  }
  const id = Number(raw);
  if (!Number.isInteger(id)) return null;
  return (await q('SELECT id FROM location WHERE id=$1 AND store_id=$2 AND active', [id, storeId])).rows[0]?.id || null;
}

async function storeFeatures(storeId) {
  return (await q('SELECT features FROM store_settings WHERE store_id=$1', [storeId])).rows[0]?.features || {};
}

async function onDutyToday(storeId) {
  return (await q(
    `SELECT a.user_id, u.name, a.location_id, a.check_in_at
       FROM attendance a JOIN app_user u ON u.id = a.user_id AND u.store_id = a.store_id
      WHERE a.store_id=$1 AND a.day=CURRENT_DATE AND a.check_in_at IS NOT NULL AND a.check_out_at IS NULL
      ORDER BY a.check_in_at`, [storeId])).rows;
}

// ---- shared owo push quota ----
async function staffPushUsage(month, storeId) {
  const r = (await q('SELECT recipients, pushes FROM line_push_usage WHERE month=$1', [month])).rows[0];
  const st = storeId ? (await q('SELECT recipients FROM line_push_usage_store WHERE store_id=$1 AND month=$2', [storeId, month])).rows[0] : null;
  return { month, recipients: r?.recipients || 0, pushes: r?.pushes || 0, limit: STAFF_PUSH_LIMIT,
    store_recipients: st?.recipients || 0, store_limit: STAFF_STORE_PUSH_CAP };
}
const quotaError = (msg) => Object.assign(new Error(msg), { quota: true });

// Reserve n recipients against the shared month AND the store's own cap in one
// transaction (row locks serialise concurrent pushes); null = would exceed.
async function reservePush(storeId, month, n) {
  const client = await pool.connect();
  const query = (t, p) => client.query(t, p);
  try {
    await query('BEGIN');
    await query('INSERT INTO line_push_usage (month) VALUES ($1) ON CONFLICT DO NOTHING', [month]);
    await query('INSERT INTO line_push_usage_store (store_id, month) VALUES ($1,$2) ON CONFLICT DO NOTHING', [storeId, month]);
    const all = (await query(
      `UPDATE line_push_usage SET recipients = recipients + $2, pushes = pushes + 1
        WHERE month=$1 AND recipients + $2 <= $3 RETURNING recipients`, [month, n, STAFF_PUSH_LIMIT])).rows[0];
    const own = all && (await query(
      `UPDATE line_push_usage_store SET recipients = recipients + $3
        WHERE store_id=$1 AND month=$2 AND recipients + $3 <= $4 RETURNING recipients`,
      [storeId, month, n, STAFF_STORE_PUSH_CAP])).rows[0];
    if (!all || !own) { await query('ROLLBACK'); return { ok: false, which: all ? 'store' : 'platform' }; }
    await query('COMMIT');
    return { ok: true, recipients: all.recipients };
  } catch (e) { await query('ROLLBACK'); throw e; } finally { client.release(); }
}
const refundPush = (storeId, month, n) => Promise.all([
  q('UPDATE line_push_usage SET recipients = GREATEST(0, recipients - $2), pushes = GREATEST(0, pushes - 1) WHERE month=$1', [month, n]),
  q('UPDATE line_push_usage_store SET recipients = GREATEST(0, recipients - $3) WHERE store_id=$1 AND month=$2', [storeId, month, n]),
]);

// Push to one staff group, counted per recipient (group member count, as LINE
// bills it) against the shared monthly quota and the store's cap, reserved
// BEFORE sending. Over either limit → refused (err.quota). Prefer reply tokens
// everywhere else — replies are free.
async function staffPushToGroup(groupId, messages, retryKeyName, pushOpts) {
  if (!staffBot) throw new Error('staff bot not configured');
  const g = (await q('SELECT store_id FROM line_staff_group WHERE group_id=$1', [groupId])).rows[0];
  if (!g) throw new Error('staff group not bound');
  const month = businessClock().day.slice(0, 7);
  const used = await staffPushUsage(month, g.store_id);
  if (used.recipients >= STAFF_PUSH_LIMIT || used.store_recipients >= STAFF_STORE_PUSH_CAP)
    throw quotaError('staff push quota exhausted'); // full already: don't even ask LINE for the member count
  let n = 1;
  try { n = Number(await staffBot.groupMemberCount(groupId)) || 1; } catch {}
  const r = await reservePush(g.store_id, month, n);
  if (!r.ok) {
    console.warn(`[line staff quota] ${month} ${r.which} limit reached (store ${g.store_id}, +${n}); push skipped`);
    throw quotaError(`staff push quota exhausted (${r.which})`);
  }
  let duplicate;
  try {
    ({ duplicate } = await staffBot.push(groupId, messages, retryKeyName ? retryKeyFor(retryKeyName) : undefined, pushOpts));
  } catch (e) { await refundPush(g.store_id, month, n); throw e; } // not accepted (or unknown: a retry gets 409 and re-counts)
  // 409 = LINE already accepted this retry key (e.g. the first try timed out
  // after delivery and was refunded) → this reservation is the one that counts.
  if (duplicate) return { duplicate };
  if (r.recipients >= 0.8 * STAFF_PUSH_LIMIT && r.recipients - n < 0.8 * STAFF_PUSH_LIMIT)
    console.warn(`[line staff quota] ${month} at ${r.recipients}/${STAFF_PUSH_LIMIT} recipients (80%+)`);
  return { duplicate: false, recipients: n };
}

// Post to a store's staff group for a branch: the group bound to that branch,
// else the store-wide group. For other features (new booking, approvals).
async function staffPush(storeId, locationId, messages, retryKeyName) {
  const g = (await q(
    `SELECT g.group_id FROM line_staff_group g LEFT JOIN location l ON l.id = g.location_id
      WHERE g.store_id=$1 AND (g.location_id=$2 OR g.location_id IS NULL) AND (l.id IS NULL OR l.active)
      ORDER BY (g.location_id IS NULL), g.bound_at LIMIT 1`, [storeId, locationId ?? null])).rows[0];
  if (!g) throw new Error('no staff group bound');
  return staffPushToGroup(g.group_id, messages, retryKeyName);
}

// Wrong bind codes per group and per LINE user: 5 in 15 min → refused for the
// rest of the window, so a 4-digit code can't be walked.
// ponytail: in memory (one app instance; a restart resets it) — move to a
// table if the app ever runs several instances.
const BIND_FAIL_MAX = 5; const BIND_FAIL_WINDOW_MS = 15 * 60000;
const bindFails = new Map();
const bindKeys = (src) => [src.groupId && `g:${src.groupId}`, src.userId && `u:${src.userId}`].filter(Boolean);
function bindBlocked(src) {
  const now = Date.now();
  return bindKeys(src).some((k) => (bindFails.get(k) || []).filter((t) => now - t < BIND_FAIL_WINDOW_MS).length >= BIND_FAIL_MAX);
}
function bindFailed(src) {
  const now = Date.now();
  for (const k of bindKeys(src)) bindFails.set(k, [...(bindFails.get(k) || []).filter((t) => now - t < BIND_FAIL_WINDOW_MS), now]);
}
const BIND_BLOCKED_REPLY = 'ใส่รหัสผิดหลายครั้ง — รอ 15 นาทีแล้วลองใหม่';

// Consume a one-time bind code (single use, unexpired, right kind) and apply it
// in the same transaction, so a failed apply does not burn the code.
async function consumeBindCode(code, kind, apply) {
  const client = await pool.connect();
  const query = (t, p) => client.query(t, p);
  try {
    await query('BEGIN');
    const row = (await query(
      `UPDATE line_bind_code SET used_at=now()
        WHERE code=$1 AND kind=$2 AND used_at IS NULL AND expires_at > now() RETURNING *`, [code, kind])).rows[0];
    if (!row) { await query('ROLLBACK'); return null; }
    const result = await apply(row, query);
    await query('COMMIT');
    return { row, result };
  } catch (e) {
    await query('ROLLBACK');
    throw e;
  } finally { client.release(); }
}

// LINE path check-in: a second press keeps the first check-in time (only a
// return after check-out starts a new one); switching branch moves the row.
async function lineCheckIn(storeId, userId, locationId) {
  await q(
    `INSERT INTO attendance (store_id, user_id, day, check_in_at, check_out_at, location_id)
     VALUES ($1,$2,CURRENT_DATE, now(), NULL, $3)
     ON CONFLICT (store_id, user_id, day) DO UPDATE SET
       check_in_at = CASE WHEN attendance.check_out_at IS NULL
                          THEN COALESCE(attendance.check_in_at, now()) ELSE now() END,
       check_out_at = NULL, location_id = EXCLUDED.location_id`,
    [storeId, userId, locationId]);
}

// LINE path check-out: closes the open row, including yesterday's after midnight
// (before the 02:00 auto check-out). Never inserts a fresh row.
async function lineCheckOut(storeId, userId) {
  return (await q(
    `UPDATE attendance SET check_out_at = now()
      WHERE store_id=$1 AND user_id=$2 AND day >= CURRENT_DATE - 1
        AND check_in_at IS NOT NULL AND check_out_at IS NULL
      RETURNING day`, [storeId, userId])).rows[0] || null;
}

// ---- §LINE-5 notifications ----
async function notifyOptions(storeId) {
  const r = (await q('SELECT features, notify FROM store_settings WHERE store_id=$1', [storeId])).rows[0] || {};
  return { on: !!r.features?.line_notify, new_ticket: !!r.notify?.new_ticket };
}

// Opt-in (notify.new_ticket): every bill costs a push × group members.
async function notifyNewTicket(storeId, ticket) {
  const opts = await notifyOptions(storeId);
  if (!opts.on || !opts.new_ticket || !staffBot) return;
  const d = (await q(
    `SELECT m.name AS member_name, u.name AS staff_name, l.name AS branch_name,
            (SELECT count(*) FROM location WHERE store_id=$2 AND active) AS branches
       FROM ticket t
       LEFT JOIN member m ON m.id = t.member_id AND m.store_id = t.store_id
       LEFT JOIN app_user u ON u.id = t.assigned_user_id AND u.store_id = t.store_id
       LEFT JOIN location l ON l.id = t.location_id
      WHERE t.id=$1 AND t.store_id=$2`, [ticket.id, storeId])).rows[0];
  await staffPush(storeId, ticket.location_id, [{ type: 'text', text: newTicketText({
    id: ticket.id, member_name: d.member_name, staff_name: d.staff_name,
    branch_name: Number(d.branches) > 1 ? d.branch_name : null,
  }) }], `ticket:${ticket.id}:new`);
}

const textMsg = (msg) => (typeof msg === 'string' ? { type: 'text', text: msg } : msg);

async function handleStaffEvent(ev) {
  // LINE redelivers after timeouts; handle each webhookEventId once.
  if (ev.webhookEventId && !(await q(
    'INSERT INTO line_event_seen (event_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING event_id',
    [ev.webhookEventId])).rows[0]) return;
  const src = ev.source || {};
  const reply = async (msg) => { if (staffBot && ev.replyToken) await staffBot.reply(ev.replyToken, [textMsg(msg)]); };

  if (ev.type === 'join' && src.type === 'group') {
    return reply('สวัสดีค่ะ 🙏 เจ้าของร้าน: สร้าง "รหัสผูกกลุ่ม" ในหน้าตั้งค่า แล้วพิมพ์ ผูกกลุ่ม <รหัส> ในกลุ่มนี้');
  }
  const cmd = ev.type === 'message' && ev.message?.type === 'text' ? parseCommand(ev.message.text) : null;

  if (cmd?.kind === 'bind_group') {
    if (src.type !== 'group' || !src.groupId) return reply('พิมพ์รหัสผูกกลุ่มในกลุ่มช่างเท่านั้น');
    if (bindBlocked(src)) return reply(BIND_BLOCKED_REPLY);
    let done;
    try {
      done = await consumeBindCode(cmd.code, 'group', async (row, query) => {
        // A group bound to another store stays there until that owner unbinds it
        // (otherwise anyone in the group could sign up a shop and take it over).
        const cur = (await query('SELECT store_id FROM line_staff_group WHERE group_id=$1 FOR UPDATE', [src.groupId])).rows[0];
        if (cur && cur.store_id !== row.store_id)
          throw Object.assign(new Error('group bound elsewhere'), { bindReply: 'กลุ่มนี้ผูกกับร้านอื่นอยู่ — ให้เจ้าของร้านเดิมยกเลิกผูกก่อน' });
        // FOR UPDATE finds nothing when two shops bind an unbound group at the
        // same time; the conflict update below only applies to the same store,
        // so the loser gets 0 rows and is refused.
        const bound = await query(
          `INSERT INTO line_staff_group (group_id, store_id, location_id) VALUES ($1,$2,$3)
           ON CONFLICT (group_id) DO UPDATE SET location_id=EXCLUDED.location_id, bound_at=now()
            WHERE line_staff_group.store_id = EXCLUDED.store_id
           RETURNING group_id`,
          [src.groupId, row.store_id, row.location_id]);
        if (!bound.rowCount)
          throw Object.assign(new Error('group bound elsewhere'), { bindReply: 'กลุ่มนี้ผูกกับร้านอื่นอยู่ — ให้เจ้าของร้านเดิมยกเลิกผูกก่อน' });
      });
    } catch (e) {
      if (e.bindReply) return reply(e.bindReply);
      throw e;
    }
    if (!done) { bindFailed(src); return reply('รหัสไม่ถูกต้องหรือหมดอายุ — สร้างรหัสใหม่ในหน้าตั้งค่า'); }
    await audit(done.row.created_by, done.row.store_id, 'line_group_bind', 'line_staff_group', src.groupId,
      { location_id: done.row.location_id });
    const loc = done.row.location_id
      ? (await q('SELECT name FROM location WHERE id=$1', [done.row.location_id])).rows[0]?.name : null;
    return reply(`ผูกกลุ่มนี้เป็นกลุ่มช่างแล้ว ✅${loc ? ` (${loc})` : ''}\nช่าง: ขอรหัสจากเจ้าของร้าน แล้วพิมพ์ ผูกพนักงาน <รหัส>`);
  }

  if (cmd?.kind === 'bind_staff') {
    if (!src.userId) return reply('ระบบอ่านบัญชี LINE ของคุณไม่ได้ (ต้องใช้ LINE บนมือถือ)');
    if (bindBlocked(src)) return reply(BIND_BLOCKED_REPLY);
    let done;
    try {
      done = await consumeBindCode(cmd.code, 'staff', (row, query) => query(
        `UPDATE app_user SET line_user_id=$3 WHERE id=$1 AND store_id=$2 AND role='staff' AND active RETURNING name`,
        [row.user_id, row.store_id, src.userId]).then((r) => {
        if (!r.rows[0]) throw Object.assign(new Error('staff gone'), { bindReply: 'พนักงานคนนี้ถูกปิดใช้งานแล้ว' });
        return r.rows[0];
      }));
    } catch (e) {
      if (e.code === '23505') return reply('บัญชี LINE นี้ผูกกับพนักงานอีกคนในร้านนี้แล้ว');
      if (e.bindReply) return reply(e.bindReply);
      throw e;
    }
    if (!done) { bindFailed(src); return reply('รหัสไม่ถูกต้องหรือหมดอายุ — ขอรหัสใหม่จากเจ้าของร้าน'); }
    await audit(done.row.created_by, done.row.store_id, 'staff_line_link', 'app_user', done.row.user_id, { via: 'line' });
    return reply(`ผูก LINE กับ ${done.result.name} แล้ว ✅ กด "เข้างาน" ได้เลย`);
  }

  if (src.type !== 'group' || !src.groupId) return;
  const group = (await q('SELECT * FROM line_staff_group WHERE group_id=$1', [src.groupId])).rows[0];
  if (!group) return;
  const storeId = group.store_id;
  const staffUser = src.userId ? (await q(
    `SELECT id, name FROM app_user WHERE store_id=$1 AND line_user_id=$2 AND role='staff' AND active`,
    [storeId, src.userId])).rows[0] || null : null;

  if (cmd?.kind === 'in' || cmd?.kind === 'out') {
    if (!(await storeFeatures(storeId)).line_attendance) return;
    if (!src.userId) return reply('ระบบอ่านบัญชี LINE ของคุณไม่ได้ (ต้องใช้ LINE บนมือถือ)');
    if (!staffUser) return reply('ยังไม่ได้ผูก LINE กับพนักงาน — ขอรหัสจากเจ้าของร้าน แล้วพิมพ์ ผูกพนักงาน <รหัส>');
    const all = await storeLocations(storeId);
    // A group bound to a branch checks staff into that branch only.
    const locations = group.location_id ? all.filter((l) => l.id === group.location_id) : all;
    let head;
    if (cmd.kind === 'in') {
      if (!locations.some((l) => l.active)) return reply('สาขาของกลุ่มนี้ปิดใช้งานแล้ว — ให้เจ้าของร้านผูกกลุ่มใหม่');
      const pick = pickLocation(cmd.place, locations, businessClock());
      if (pick.ask) return reply(chooseLocationMessage(pick.choices));
      if (!pick.loc) return reply(`ไม่พบสาขา "${cmd.place}"`);
      await lineCheckIn(storeId, staffUser.id, pick.loc.id);
      await audit(staffUser.id, storeId, 'attendance_check_in', 'app_user', staffUser.id, { via: 'line', location_id: pick.loc.id });
      head = `✅ ${staffUser.name} เข้างาน${all.filter((l) => l.active).length > 1 ? ' ' + pick.loc.name : ''}`;
    } else {
      if (!(await lineCheckOut(storeId, staffUser.id))) return reply(`${staffUser.name} ยังไม่ได้เข้างาน`);
      await audit(staffUser.id, storeId, 'attendance_check_out', 'app_user', staffUser.id, { via: 'line' });
      head = `👋 ${staffUser.name} ออกงานแล้ว`;
    }
    return reply(summaryText(head, all, await onDutyToday(storeId)));
  }

  // Anything else in a bound staff group (postbacks, other text) → CRM hooks.
  await lineHooks.onStaffGroupEvent(
    { storeId, locationId: group.location_id, groupId: src.groupId, staffUser, q, audit, reply, staffPush }, ev);
}

// LINE webhooks: always 200 on a valid signature (also LINE's empty "verify"
// call) so LINE never redelivers; one bad event must not drop the rest.
async function runEvents(events, handle, tag) {
  for (const ev of Array.isArray(events) ? events : []) {
    try { await handle(ev); } catch (e) { console.error(tag, e.message); }
  }
}

app.post('/line/staff/webhook', async (req, res) => {
  if (!STAFF_BOT_SECRET || !verifyLineSignature(STAFF_BOT_SECRET, req.rawBody, req.get('x-line-signature')))
    return res.status(401).json({ error: 'bad signature' });
  await runEvents(req.body?.events, handleStaffEvent, '[line staff webhook]');
  res.json({ ok: true });
});

// ---- customer side: shop's own OA (owned by lazy-pos-crm from here) ----
async function lineConfig(storeId) {
  const row = (await q('SELECT * FROM store_line WHERE store_id=$1', [storeId])).rows[0];
  if (!row) return null;
  const open = (v) => { try { return v && box ? box.open(v) : null; } catch { return null; } };
  return { ...row, secret: open(row.channel_secret_enc), token: open(row.access_token_enc) };
}

app.post('/line/webhook/:code', async (req, res) => {
  const store = (await q('SELECT id FROM store WHERE code=$1', [req.params.code])).rows[0];
  if (!store) return res.status(404).json({ error: 'not found' });
  const cfg = await lineConfig(store.id);
  if (!cfg?.secret || !verifyLineSignature(cfg.secret, req.rawBody, req.get('x-line-signature')))
    return res.status(401).json({ error: 'bad signature' });
  const client = cfg.token ? createLineClient({ accessToken: cfg.token }) : null;
  await runEvents(req.body?.events, (ev) => lineHooks.onCustomerEvent({
    storeId: store.id, q, audit, client, staffPush,
    // msg or [msg, ...] (≤5): a reply token works once, so send everything in one reply.
    reply: async (msg) => { if (client && ev.replyToken) await client.reply(ev.replyToken, (Array.isArray(msg) ? msg : [msg]).map(textMsg)); },
  }, ev), '[line customer webhook]');
  res.json({ ok: true });
});

// ---- scheduler: morning attendance post per staff group + 02:00 auto check-out ----
let lineTickRunning = false;
async function lineTick(now = new Date()) {
  if (lineTickRunning) return;
  lineTickRunning = true;
  try {
    const clock = businessClock(now);
    const featureOn = `(ss.features->>'line_attendance')::boolean IS TRUE`;
    if (autoCheckoutDue(clock, LINE_AUTO_CHECKOUT_AT)) {
      await q(
        `UPDATE attendance a SET check_out_at = ((a.day + 1) + $1::time)::timestamptz
           FROM store_settings ss
          WHERE ss.store_id = a.store_id AND ${featureOn}
            AND a.day = $2::date - 1 AND a.check_in_at IS NOT NULL AND a.check_out_at IS NULL`,
        [LINE_AUTO_CHECKOUT_AT, clock.day]);
    }
    await q("DELETE FROM line_event_seen WHERE seen_at < now() - interval '2 days'");
    if (!staffBot) return;
    const groups = (await q(
      `SELECT g.* FROM line_staff_group g JOIN store_settings ss ON ss.store_id = g.store_id WHERE ${featureOn}`)).rows;
    for (const g of groups) {
      try {
        const all = await storeLocations(g.store_id);
        const { due, open } = morningPostDue(g.location_id ? all.filter((l) => l.id === g.location_id) : all, clock);
        if (!due) continue;
        const claimed = (await q(
          'INSERT INTO line_daily_post (group_id, day) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING group_id',
          [g.group_id, clock.day])).rows[0];
        if (!claimed) continue;
        try {
          await staffPushToGroup(g.group_id, [morningPostMessage(open)], `attendance:${g.group_id}:${clock.day}`);
        } catch (e) {
          // Transient failure → release the claim so the next tick retries (the
          // same retry key makes LINE drop a duplicate if the push did land).
          // Quota refused or LINE 429 → keep the claim: no post today, no
          // minute-by-minute retries.
          if (!e.quota && e.status !== 429)
            await q('DELETE FROM line_daily_post WHERE group_id=$1 AND day=$2', [g.group_id, clock.day]);
          throw e;
        }
      } catch (e) { console.error('[line tick]', g.group_id, e.message); }
    }
  } finally { lineTickRunning = false; }
}

// ---- locations (any role reads; owner writes) ----
function cleanHours(raw) {
  if (raw == null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!/^[0-6]$/.test(k)) return undefined;
    if (v == null) continue;
    if (!validHhmm(v.open) || (v.close != null && v.close !== '' && !validHhmm(v.close))) return undefined;
    out[k] = { open: v.open, close: v.close || null };
  }
  return out;
}
function cleanDates(raw) {
  if (raw == null) return [];
  if (!Array.isArray(raw) || !raw.every((d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d))) return undefined;
  return [...new Set(raw)].sort();
}

// Location status: open/online = at least one staff checked in there now.
app.get('/api/locations', async (req, res) => {
  const [locations, onDuty] = await Promise.all([storeLocations(req.user.storeId), onDutyToday(req.user.storeId)]);
  res.json(locations.map((l) => {
    const staff_on = onDuty.filter((r) => r.location_id === l.id).length;
    return { ...l, staff_on, online: staff_on > 0 };
  }));
});

// Booking mode per branch lives in the CRM's own location_booking table.
const NEW_LOCATION = { name: '', hours: {}, closed_dates: [], active: true };
function locationInput(b, cur = NEW_LOCATION) {
  const pick = (k, clean) => (b[k] === undefined ? cur[k] : clean(b[k]));
  const out = {
    name: pick('name', (v) => (typeof v === 'string' ? v.trim() : '')),
    hours: pick('hours', cleanHours),
    closed_dates: pick('closed_dates', cleanDates),
    active: pick('active', (v) => !!v),
  };
  const ok = out.name && out.hours !== undefined && out.closed_dates !== undefined;
  return ok ? out : null;
}

app.post('/api/locations', requireOwner, async (req, res) => {
  const v = locationInput(req.body || {});
  if (!v) return res.status(400).json({ error: 'invalid location' });
  const row = (await q(
    `INSERT INTO location (store_id, name, hours, closed_dates, active)
     VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [req.user.storeId, v.name, v.hours, JSON.stringify(v.closed_dates), v.active])).rows[0];
  await audit(req.user.id, req.user.storeId, 'location_create', 'location', row.id, v);
  res.json(row);
});

app.put('/api/locations/:id', requireOwner, async (req, res) => {
  const cur = (await q('SELECT * FROM location WHERE id=$1 AND store_id=$2', [req.params.id, req.user.storeId])).rows[0];
  if (!cur) return res.status(404).json({ error: 'location not found' });
  const v = locationInput(req.body || {}, cur);
  if (!v) return res.status(400).json({ error: 'invalid location' });
  if (cur.is_default && !v.active) return res.status(400).json({ error: 'default location cannot be deactivated' });
  const client = await pool.connect();
  const query = (t, p) => client.query(t, p);
  try {
    await query('BEGIN');
    if (cur.active && !v.active) {
      const gone = await query('DELETE FROM line_staff_group WHERE store_id=$1 AND location_id=$2 RETURNING group_id', [req.user.storeId, cur.id]);
      for (const g of gone.rows)
        await audit(req.user.id, req.user.storeId, 'line_group_unbind', 'line_staff_group', g.group_id, { reason: 'location_deactivated' }, query);
    }
    const row = (await query(
      `UPDATE location SET name=$3, hours=$4, closed_dates=$5, active=$6
        WHERE id=$1 AND store_id=$2 RETURNING *`,
      [cur.id, req.user.storeId, v.name, v.hours, JSON.stringify(v.closed_dates), v.active])).rows[0];
    await audit(req.user.id, req.user.storeId, 'location_update', 'location', row.id, v, query);
    await query('COMMIT');
    res.json(row);
  } catch (e) { await query('ROLLBACK'); throw e; } finally { client.release(); }
});

// ---- owner platform settings: features, staff bot groups/links, customer OA ----
// Never returns or audits the shop OA secret / token (not even sealed).
app.get('/api/platform', requireOwner, async (req, res) => {
  const storeId = req.user.storeId;
  const [store, features, locations, line, staff, groups, quota] = await Promise.all([
    q('SELECT id, code, name FROM store WHERE id=$1', [storeId]).then((r) => r.rows[0]),
    storeFeatures(storeId),
    storeLocations(storeId),
    q('SELECT channel_id, channel_secret_enc, access_token_enc FROM store_line WHERE store_id=$1', [storeId]).then((r) => r.rows[0] || {}),
    q("SELECT id, name, line_user_id IS NOT NULL AS line_linked FROM app_user WHERE store_id=$1 AND role='staff' AND active ORDER BY name", [storeId]).then((r) => r.rows),
    q('SELECT group_id, location_id, bound_at FROM line_staff_group WHERE store_id=$1 ORDER BY bound_at', [storeId]).then((r) => r.rows),
    staffPushUsage(businessClock().day.slice(0, 7), storeId),
  ]);
  res.json({
    store, feature_keys: FEATURE_KEYS,
    features: Object.fromEntries(FEATURE_KEYS.map((k) => [k, !!features[k]])),
    locations, staff, encryption_ready: !!box,
    notify: { new_ticket: (await notifyOptions(storeId)).new_ticket },
    staff_bot: { configured: !!staffBot, groups, quota },
    customer_line: {
      channel_id: line.channel_id || null,
      has_secret: !!line.channel_secret_enc, has_token: !!line.access_token_enc,
      webhook_path: `/line/webhook/${store.code}`,
    },
  });
});

app.put('/api/platform/features', requireOwner, async (req, res) => {
  const raw = (req.body && req.body.features) || {};
  const features = Object.fromEntries(FEATURE_KEYS.map((k) => [k, !!raw[k]]));
  await q(
    `INSERT INTO store_settings (store_id, features) VALUES ($1,$2)
     ON CONFLICT (store_id) DO UPDATE SET features=$2, updated_at=now()`, [req.user.storeId, features]);
  await audit(req.user.id, req.user.storeId, 'features_update', 'store_settings', req.user.storeId, features);
  res.json({ features });
});

app.put('/api/platform/notify', requireOwner, async (req, res) => {
  const b = req.body || {};
  const notify = { new_ticket: !!b.new_ticket };
  await q(
    `INSERT INTO store_settings (store_id, notify) VALUES ($1,$2)
     ON CONFLICT (store_id) DO UPDATE SET notify=$2, updated_at=now()`, [req.user.storeId, notify]);
  await audit(req.user.id, req.user.storeId, 'notify_update', 'store_settings', req.user.storeId, notify);
  res.json({ notify });
});

// Bind code for the owo staff bot: kind 'group' (+ optional location_id) or
// kind 'staff' (+ user_id). Single use, expires in BIND_CODE_TTL_MIN.
app.post('/api/platform/line/bind-code', requireOwner, async (req, res) => {
  const b = req.body || {};
  const storeId = req.user.storeId;
  let locationId = null; let userId = null;
  if (b.kind === 'group') {
    if (b.location_id != null && b.location_id !== '') {
      locationId = await resolveLocationId(storeId, b.location_id);
      if (!locationId) return res.status(404).json({ error: 'location not found' });
    }
  } else if (b.kind === 'staff') {
    userId = (await q("SELECT id FROM app_user WHERE id=$1 AND store_id=$2 AND role='staff' AND active",
      [b.user_id, storeId])).rows[0]?.id;
    if (!userId) return res.status(404).json({ error: 'staff not found' });
  } else return res.status(400).json({ error: 'kind must be group or staff' });
  // 4 digits (Tony 2026-12-19: easy to type). 10,000 codes: guessing is held
  // back by single use + 15 min expiry + bindGuard (5 wrong tries / 15 min per
  // group and per LINE user). A dead code (used or expired) may be issued again.
  let row = null;
  for (let attempt = 0; attempt < 30 && !row; attempt++) {
    const code = String(randomInt(10000)).padStart(4, '0');
    await q('DELETE FROM line_bind_code WHERE code=$1 AND (used_at IS NOT NULL OR expires_at < now())', [code]);
    row = (await q(
      `INSERT INTO line_bind_code (code, store_id, kind, location_id, user_id, created_by, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6, now() + make_interval(mins => $7)) ON CONFLICT (code) DO NOTHING RETURNING code, kind, expires_at`,
      [code, storeId, b.kind, locationId, userId, req.user.id, BIND_CODE_TTL_MIN])).rows[0];
  }
  if (!row) return res.status(503).json({ error: 'try_again' });
  await audit(req.user.id, storeId, 'line_bind_code', 'line_bind_code', null, { kind: b.kind, location_id: locationId, user_id: userId });
  res.json({ ...row, command: `${b.kind === 'group' ? 'ผูกกลุ่ม' : 'ผูกพนักงาน'} ${row.code}` });
});

app.delete('/api/platform/line/groups/:groupId', requireOwner, async (req, res) => {
  const r = await q('DELETE FROM line_staff_group WHERE group_id=$1 AND store_id=$2', [req.params.groupId, req.user.storeId]);
  if (!r.rowCount) return res.status(404).json({ error: 'group not found' });
  await audit(req.user.id, req.user.storeId, 'line_group_unbind', 'line_staff_group', req.params.groupId, null);
  res.json({ ok: true });
});

app.delete('/api/users/:id/line', requireOwner, async (req, res) => {
  const r = await q("UPDATE app_user SET line_user_id=NULL WHERE id=$1 AND store_id=$2 AND role='staff'", [req.params.id, req.user.storeId]);
  if (!r.rowCount) return res.status(404).json({ error: 'staff not found' });
  await audit(req.user.id, req.user.storeId, 'staff_line_unlink', 'app_user', req.params.id, null);
  res.json({ ok: true });
});

// Customer OA credentials (lazy-pos-crm owns this from here).
// Secrets: non-empty string = replace (sealed), omitted/'' = keep current.
app.put('/api/platform/line', requireOwner, async (req, res) => {
  const b = req.body || {};
  const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const secret = str(b.channel_secret); const token = str(b.access_token);
  if ((secret || token) && !box) return res.status(503).json({ error: 'settings_encryption_key_missing' });
  const row = (await q(
    `INSERT INTO store_line (store_id, channel_id, channel_secret_enc, access_token_enc)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT (store_id) DO UPDATE SET
       channel_id = CASE WHEN $5 THEN store_line.channel_id ELSE EXCLUDED.channel_id END,
       channel_secret_enc = COALESCE(EXCLUDED.channel_secret_enc, store_line.channel_secret_enc),
       access_token_enc = COALESCE(EXCLUDED.access_token_enc, store_line.access_token_enc),
       updated_at = now()
     RETURNING channel_id`,
    [req.user.storeId, str(b.channel_id), secret && box.seal(secret), token && box.seal(token), b.channel_id === undefined])).rows[0];
  await audit(req.user.id, req.user.storeId, 'line_settings_update', 'store_line', req.user.storeId,
    { ...row, secret_changed: !!secret, token_changed: !!token });
  res.json({ ...row, secret_changed: !!secret, token_changed: !!token });
});

// ---- static client ----
const clientDir = join(__dirname, '../client/dist');
// §CRM-1 reference photo links for the staff group (public, unguessable token).
app.use(crm.publicRouter);
app.use(express.static(clientDir));
app.get('*', (_req, res) => res.sendFile(join(clientDir, 'index.html')));

// express-async-errors forwards rejected route/middleware promises here too.
app.use((err, req, res, next) => {
  console.error('[request failed]', req.method, req.path, err);
  if (res.headersSent) return next(err);
  const status = [400, 404, 409].includes(err.status) ? err.status : 500;
  res.status(status).json({ error: status === 500 ? 'internal server error' : status === 400 ? 'bad request' : err.message });
});

withRetry(bootstrap).then(() => {
  app.listen(PORT, () => console.log(`[lazy-pos] listening on :${PORT}`));
  const tickMs = Number(process.env.LINE_TICK_MS) || 60_000;
  setInterval(() => lineTick().catch((e) => console.error('[line tick]', e.message)), tickMs).unref();
  // Own knob: tests that speed up LINE_TICK_MS don't also run the CRM queries every tick.
  setInterval(() => crm.tick().catch((e) => console.error('[crm tick]', e.message)), Number(process.env.CRM_TICK_MS) || 60_000).unref();
}).catch(e => { console.error(e); process.exit(1); });
