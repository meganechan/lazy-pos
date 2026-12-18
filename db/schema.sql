-- lazy-pos schema (Postgres) — mirrors pm1 design spec v0.3 §3
-- store_id on every main table (future-proof; single store for now)

CREATE TABLE IF NOT EXISTS store (
  id           SERIAL PRIMARY KEY,
  name         TEXT NOT NULL
);

-- §v0.8 Multi-tenant SaaS — store = tenant. Each store gets a unique shop code
-- used by the shop-scoped login picker. Idempotent (bootstrap runs every start).
ALTER TABLE store ADD COLUMN IF NOT EXISTS code TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS store_code_uniq ON store(code);
ALTER TABLE store ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT now();

CREATE TABLE IF NOT EXISTS member (
  id           SERIAL PRIMARY KEY,
  store_id     INTEGER NOT NULL REFERENCES store(id),
  line_user_id TEXT,
  name         TEXT NOT NULL,
  phone        TEXT,
  notes        TEXT,
  joined_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS service (
  id           SERIAL PRIMARY KEY,
  store_id     INTEGER NOT NULL REFERENCES store(id),
  name         TEXT NOT NULL,
  category     TEXT,
  base_price   NUMERIC(10,2) NOT NULL DEFAULT 0,
  duration_min INTEGER NOT NULL DEFAULT 30,
  active       BOOLEAN NOT NULL DEFAULT TRUE,
  is_addon     BOOLEAN DEFAULT false
);

CREATE TABLE IF NOT EXISTS ticket (
  id           SERIAL PRIMARY KEY,
  store_id     INTEGER NOT NULL REFERENCES store(id),
  member_id    INTEGER REFERENCES member(id),
  staff_name   TEXT,
  status       TEXT NOT NULL DEFAULT 'open'
                 CHECK (status IN ('open','in_progress','done','closed')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at    TIMESTAMPTZ,
  voided_at    TIMESTAMPTZ   -- §issue#37 soft-delete: NULL=active, set=voided
);

CREATE TABLE IF NOT EXISTS ticket_item (
  id           SERIAL PRIMARY KEY,
  ticket_id    INTEGER NOT NULL REFERENCES ticket(id) ON DELETE CASCADE,
  service_id   INTEGER NOT NULL REFERENCES service(id),
  qty          INTEGER NOT NULL DEFAULT 1,
  quoted_price NUMERIC(10,2) NOT NULL,
  note         TEXT
);

CREATE TABLE IF NOT EXISTS quote_confirm (
  id           SERIAL PRIMARY KEY,
  ticket_id    INTEGER NOT NULL REFERENCES ticket(id) ON DELETE CASCADE,
  channel      TEXT NOT NULL DEFAULT 'line',
  quoted_total NUMERIC(10,2) NOT NULL,
  sent_at      TIMESTAMPTZ,
  confirmed_at TIMESTAMPTZ,
  line_msg_id  TEXT
);

CREATE TABLE IF NOT EXISTS payment (
  id                   SERIAL PRIMARY KEY,
  ticket_id            INTEGER NOT NULL REFERENCES ticket(id) ON DELETE CASCADE,
  payment_seq          INTEGER NOT NULL,
  method               TEXT NOT NULL CHECK (method IN ('cash','beam_edc','unpaid')),
  amount               NUMERIC(10,2) NOT NULL,
  beam_idempotency_key UUID,
  beam_charge_id       TEXT,
  status               TEXT NOT NULL DEFAULT 'pending'
                         CHECK (status IN ('pending','success','failed','voided')),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- §6 RBAC + audit (v0.4). pin_hash is an auth/password hash (scrypt), NOT an
-- idempotency hash. Demo users seeded from JS bootstrap (hashing lives in JS).
CREATE TABLE IF NOT EXISTS app_user (
  id           SERIAL PRIMARY KEY,
  store_id     INTEGER NOT NULL REFERENCES store(id),
  name         TEXT NOT NULL,
  role         TEXT NOT NULL CHECK (role IN ('owner','staff')),
  pin_hash     TEXT NOT NULL,
  active       BOOLEAN NOT NULL DEFAULT TRUE,
  created_at   TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS audit_log (
  id            SERIAL PRIMARY KEY,
  store_id      INTEGER,
  actor_user_id INTEGER,
  action        TEXT NOT NULL,
  entity        TEXT,
  entity_id     TEXT,
  detail        JSONB,
  created_at    TIMESTAMPTZ DEFAULT now()
);

-- §v1.0 Durable sessions — survive server restart / deploy (was in-memory).
-- Token is a random UUID; the row carries a denormalised snapshot of the user
-- so auth needs a single indexed lookup. expires_at gates validity (30-day TTL
-- set by the server). Idempotent — bootstrap() runs this file every startup.
CREATE TABLE IF NOT EXISTS app_session (
  token       TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES app_user(id),
  name        TEXT NOT NULL,
  role        TEXT NOT NULL,
  store_id    INTEGER NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_app_session_expires ON app_session (expires_at);

-- §v1.1 Free-style (custom) line items + safe service migrate-on-delete.
-- Non-destructive: existing ticket_item rows keep their service_id. A custom
-- item has service_id = NULL and carries its label in custom_name.
ALTER TABLE ticket_item ALTER COLUMN service_id DROP NOT NULL;
ALTER TABLE ticket_item ADD COLUMN IF NOT EXISTS custom_name TEXT;

-- §v1.2 Discounts (bill + per-item, % or ฿) + staff pricing + staff
-- permission ceilings / daily quota + owner-PIN override. All non-destructive.
-- Semantics: for a STAFF user, max_discount_percent / max_discount_baht are the
-- ceiling they may apply WITHOUT an owner override; daily_discount_quota /
-- daily_staff_price_quota are how many discount / staff-price actions they may
-- do per day WITHOUT override. 0 = none allowed without override. OWNER is
-- unlimited and never needs override.
ALTER TABLE service     ADD COLUMN IF NOT EXISTS staff_price NUMERIC(10,2);
ALTER TABLE ticket      ADD COLUMN IF NOT EXISTS discount_type TEXT;   -- 'percent' | 'baht' | NULL
ALTER TABLE ticket      ADD COLUMN IF NOT EXISTS discount_value NUMERIC(10,2);
ALTER TABLE ticket_item ADD COLUMN IF NOT EXISTS discount_type TEXT;
ALTER TABLE ticket_item ADD COLUMN IF NOT EXISTS discount_value NUMERIC(10,2);
ALTER TABLE ticket_item ADD COLUMN IF NOT EXISTS is_staff_price BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS store_settings (
  store_id                INTEGER PRIMARY KEY REFERENCES store(id),
  max_discount_percent    NUMERIC(5,2)  NOT NULL DEFAULT 0,
  max_discount_baht       NUMERIC(10,2) NOT NULL DEFAULT 0,
  daily_discount_quota    INTEGER NOT NULL DEFAULT 0,
  daily_staff_price_quota INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS staff_daily_usage (
  store_id INTEGER NOT NULL,
  user_id  INTEGER NOT NULL,
  day      DATE NOT NULL,
  kind     TEXT NOT NULL,            -- 'discount' | 'staff_price' | 'override'
  count    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (store_id, user_id, day, kind)
);

-- §v1.3 Per-staff discount/quota overrides. Each field is NULLABLE: a NULL means
-- "fall back to the store_settings value for this field". Non-destructive.
CREATE TABLE IF NOT EXISTS staff_settings (
  store_id                INTEGER NOT NULL,
  user_id                 INTEGER NOT NULL,
  max_discount_percent    NUMERIC(5,2),
  max_discount_baht       NUMERIC(10,2),
  daily_discount_quota    INTEGER,
  daily_staff_price_quota INTEGER,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, user_id)
);

-- §v0.6 Queue + per-item service time + technician lock.
-- Idempotent ADD COLUMN (Postgres) — bootstrap() runs this file every startup.
ALTER TABLE ticket_item ADD COLUMN IF NOT EXISTS minutes INTEGER;
ALTER TABLE ticket ADD COLUMN IF NOT EXISTS assigned_user_id INTEGER REFERENCES app_user(id);
-- §v1.4 — who opened the bill (for staff "see only my bills" RBAC). Non-destructive.
ALTER TABLE ticket ADD COLUMN IF NOT EXISTS created_by INTEGER REFERENCES app_user(id);

-- §v1.5 — daily staff attendance (check-in/out). "Working today" is derived from
-- the row for CURRENT_DATE (checked in AND not checked out) — resets naturally each
-- day, no cron. Only checked-in staff appear in the queue / tech pickers.
CREATE TABLE IF NOT EXISTS attendance (
  store_id     INTEGER NOT NULL,
  user_id      INTEGER NOT NULL,
  day          DATE NOT NULL,
  check_in_at  TIMESTAMPTZ,
  check_out_at TIMESTAMPTZ,
  PRIMARY KEY (store_id, user_id, day)
);
ALTER TABLE ticket ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ;
ALTER TABLE ticket ADD COLUMN IF NOT EXISTS est_minutes INTEGER;

-- §v0.7 Services full CRUD + deep detail (service description + add-on options).
-- Idempotent — bootstrap() runs this file every startup.
ALTER TABLE service ADD COLUMN IF NOT EXISTS description TEXT;

CREATE TABLE IF NOT EXISTS service_option (
  id           SERIAL PRIMARY KEY,
  store_id     INTEGER,
  service_id   INTEGER REFERENCES service(id),
  name         TEXT NOT NULL,
  price_delta  NUMERIC(10,2) DEFAULT 0,
  minute_delta INTEGER DEFAULT 0,
  active       BOOLEAN NOT NULL DEFAULT TRUE
);

-- §Beam Bolt PoC — per-store device pairing for the PAIRING (physical EDC) mode.
-- A store pairs once (POST /api/bolt/pair with a pairing code shown on the EDC),
-- storing the Bolt connection + device ids. Idempotent — bootstrap() runs this
-- file every startup.
ALTER TABLE store ADD COLUMN IF NOT EXISTS bolt_connection_id TEXT;
ALTER TABLE store ADD COLUMN IF NOT EXISTS bolt_device_id TEXT;

-- §issue#29 Multi-image upload for services (stored on DO Spaces / S3).
-- Each row is one uploaded image; ON DELETE CASCADE removes images when the
-- parent service is hard-deleted. Idempotent — bootstrap() runs this file every
-- startup. The matching CREATE also lives in index.js bootstrap for clarity.
CREATE TABLE IF NOT EXISTS service_image (
  id          SERIAL PRIMARY KEY,
  store_id    INT,
  service_id  INT REFERENCES service(id) ON DELETE CASCADE,
  url         TEXT NOT NULL,
  sort_order  INT DEFAULT 0,
  is_menu     BOOLEAN DEFAULT false,
  created_at  TIMESTAMPTZ DEFAULT now()
);

-- §issue#31 Menu vs gallery images. is_menu marks the single "menu" (cover)
-- image per service shown in the open-bill picker grid. Invariant: ≤1 is_menu
-- per service+store, and a service that HAS images never ends up menu-less.
-- Idempotent ADD COLUMN so already-deployed DBs migrate. The bootstrap runner
-- in index.js ALSO runs this ALTER + a one-time backfill.
ALTER TABLE service_image ADD COLUMN IF NOT EXISTS is_menu BOOLEAN DEFAULT false;

-- §issue#42 Add-on services. is_addon marks a service that can only be added to
-- a ticket that already has a main (non-add-on) item — enforced server-side in
-- POST /api/tickets/:id/items. Idempotent ADD COLUMN so deployed DBs migrate.
-- The bootstrap runner in index.js ALSO runs this ALTER.
ALTER TABLE service ADD COLUMN IF NOT EXISTS is_addon BOOLEAN DEFAULT false;

-- §LINE-1 Platform features per store: locations (branches), feature toggles,
-- per-store LINE channel, staff ↔ LINE link, LINE attendance. All idempotent —
-- bootstrap() runs this file every startup, including against existing prod data.
--
-- Hierarchy: store (tenant: members/points/CRM shared) → location (branch:
-- hours, closed days, tickets, queue, attendance). A future brand/org layer goes
-- ABOVE store (org table + store.org_id); nothing here keys on anything but
-- store_id / location_id, so it can be added without reshaping these tables.
CREATE TABLE IF NOT EXISTS location (
  id           SERIAL PRIMARY KEY,
  store_id     INTEGER NOT NULL REFERENCES store(id),
  name         TEXT NOT NULL,
  -- weekday (0=Sun..6=Sat, Asia/Bangkok) → {"open":"HH:MM","close":"HH:MM"|null};
  -- a missing weekday = closed that day.
  hours        JSONB NOT NULL DEFAULT '{}',
  closed_dates JSONB NOT NULL DEFAULT '[]',   -- ["YYYY-MM-DD", ...] one-off closures
  is_default   BOOLEAN NOT NULL DEFAULT FALSE,
  active       BOOLEAN NOT NULL DEFAULT TRUE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS location_one_default ON location(store_id) WHERE is_default;
-- Every store has exactly one default location (existing data lands there).
INSERT INTO location (store_id, name, is_default)
  SELECT s.id, 'สาขาหลัก', TRUE FROM store s
   WHERE NOT EXISTS (SELECT 1 FROM location l WHERE l.store_id = s.id AND l.is_default)
  ON CONFLICT DO NOTHING;
ALTER TABLE ticket     ADD COLUMN IF NOT EXISTS location_id INTEGER REFERENCES location(id);
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS location_id INTEGER REFERENCES location(id);
-- Any insert without a branch (iPad check-out with no check-in, old pods during
-- a rolling deploy, raw SQL) lands in the store's default branch. Created
-- before the backfill so no row slips between the two.
CREATE OR REPLACE FUNCTION fill_default_location() RETURNS trigger AS $$
BEGIN
  IF NEW.location_id IS NULL THEN
    SELECT id INTO NEW.location_id FROM location WHERE store_id = NEW.store_id AND is_default;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE OR REPLACE TRIGGER ticket_default_location BEFORE INSERT ON ticket
  FOR EACH ROW EXECUTE FUNCTION fill_default_location();
CREATE OR REPLACE TRIGGER attendance_default_location BEFORE INSERT ON attendance
  FOR EACH ROW EXECUTE FUNCTION fill_default_location();
UPDATE ticket t SET location_id = l.id FROM location l
 WHERE t.location_id IS NULL AND l.store_id = t.store_id AND l.is_default;
UPDATE attendance a SET location_id = l.id FROM location l
 WHERE a.location_id IS NULL AND l.store_id = a.store_id AND l.is_default;

-- Feature toggles per store: {"line_attendance":true,"appointments":false,...}.
ALTER TABLE store_settings ADD COLUMN IF NOT EXISTS features JSONB NOT NULL DEFAULT '{}';

-- Customer side: each shop's own LINE OA (chat + postback CRM). Secret + token
-- are AES-256-GCM ciphertext (server/secret-box.js, key SETTINGS_ENC_KEY) and
-- are never returned by the API or written to audit_log.
CREATE TABLE IF NOT EXISTS store_line (
  store_id           INTEGER PRIMARY KEY REFERENCES store(id),
  channel_id         TEXT,
  channel_secret_enc TEXT,
  access_token_enc   TEXT,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Staff side: ONE platform OA (owo, credentials in env) shared by every store.
-- Its staff groups map to a store (and optionally a branch).
CREATE TABLE IF NOT EXISTS line_staff_group (
  group_id    TEXT PRIMARY KEY,
  store_id    INTEGER NOT NULL REFERENCES store(id),
  location_id INTEGER REFERENCES location(id),   -- NULL = whole store
  bound_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS line_staff_group_store ON line_staff_group(store_id);

-- Staff ↔ LINE user under the owo provider (unique per store).
ALTER TABLE app_user ADD COLUMN IF NOT EXISTS line_user_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS app_user_line_uniq
  ON app_user(store_id, line_user_id) WHERE line_user_id IS NOT NULL;

-- One-time, expiring codes the owner makes in settings and someone types to
-- the owo bot: "ผูกกลุ่ม <code>" binds a group, "ผูกพนักงาน <code>" links the
-- sender to a staff. Typing a shop code can never claim a shop.
CREATE TABLE IF NOT EXISTS line_bind_code (
  code        TEXT PRIMARY KEY,
  store_id    INTEGER NOT NULL REFERENCES store(id),
  kind        TEXT NOT NULL CHECK (kind IN ('group','staff')),
  location_id INTEGER REFERENCES location(id),   -- kind=group: bind group to this branch
  user_id     INTEGER REFERENCES app_user(id),   -- kind=staff: staff to link
  created_by  INTEGER,
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ
);

-- One morning attendance post per staff group per business day (claimed
-- before the push so a restart or a second tick never posts twice).
CREATE TABLE IF NOT EXISTS line_daily_post (
  group_id  TEXT NOT NULL,
  day       DATE NOT NULL,
  posted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, day)
);

-- Shared owo push quota (counted per recipient, as LINE bills it).
CREATE TABLE IF NOT EXISTS line_push_usage (
  month      TEXT PRIMARY KEY,                 -- 'YYYY-MM' business time
  recipients INTEGER NOT NULL DEFAULT 0,
  pushes     INTEGER NOT NULL DEFAULT 0
);

-- Staff bot webhook events already handled (LINE redelivers on timeouts), so a
-- redelivered "เข้างาน" can never reopen a row closed since. Pruned after 2 days.
CREATE TABLE IF NOT EXISTS line_event_seen (
  event_id TEXT PRIMARY KEY,
  seen_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Per-store share of the owo quota (LINE_STAFF_STORE_PUSH_CAP), so one shop
-- cannot spend the whole month for everyone.
CREATE TABLE IF NOT EXISTS line_push_usage_store (
  store_id   INTEGER NOT NULL REFERENCES store(id),
  month      TEXT NOT NULL,
  recipients INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (store_id, month)
);

-- §LINE-5 New-bill notice to the staff group, opt-in per store under the
-- line_notify feature: {"new_ticket": false}.
ALTER TABLE store_settings ADD COLUMN IF NOT EXISTS notify JSONB NOT NULL DEFAULT '{}';

-- §CRM-1 Customer LINE booking + CRM on the store's own LINE OA (desk
-- lazy-pos-crm). All idempotent; nothing here alters tables owned elsewhere.
--
-- Verified LINE user of the store OA ↔ member. line_user_id only ever comes
-- from a webhook whose signature matched that store's channel secret (it is
-- per provider, so the same person has another id on the owo staff OA — not
-- merged on purpose). member.line_user_id (staff-editable) is NOT identity.
CREATE TABLE IF NOT EXISTS customer_line (
  store_id         INTEGER NOT NULL REFERENCES store(id),
  line_user_id     TEXT NOT NULL,
  member_id        INTEGER REFERENCES member(id),
  chat_state       JSONB NOT NULL DEFAULT '{}',   -- {step, intent, data}; ignored after state_expires_at
  state_expires_at TIMESTAMPTZ,
  pdpa_ack_at      TIMESTAMPTZ,                   -- privacy notice shown + registration completed
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, line_user_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS customer_line_member_uniq ON customer_line(member_id) WHERE member_id IS NOT NULL;

-- Marketing consent history (append-only): the latest row per member decides.
CREATE TABLE IF NOT EXISTS marketing_consent (
  id         SERIAL PRIMARY KEY,
  store_id   INTEGER NOT NULL REFERENCES store(id),
  member_id  INTEGER NOT NULL REFERENCES member(id),
  granted    BOOLEAN NOT NULL,
  source     TEXT NOT NULL,                       -- line_register | line_chat
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS marketing_consent_member ON marketing_consent(member_id, id DESC);

-- Booking mode per location (row missing = direct, 30 min).
CREATE TABLE IF NOT EXISTS location_booking (
  location_id      INTEGER PRIMARY KEY REFERENCES location(id),
  store_id         INTEGER NOT NULL REFERENCES store(id),
  mode             TEXT NOT NULL DEFAULT 'direct' CHECK (mode IN ('direct','approval')),
  approval_minutes INTEGER NOT NULL DEFAULT 30 CHECK (approval_minutes BETWEEN 5 AND 1440)
);

-- Notify the branch's staff group of direct bookings and customer cancels
-- (approval requests always post). Default on (Tony 2026-12-18). Each group
-- push counts once per group member against the shared owo 300/month quota.
ALTER TABLE location_booking ADD COLUMN IF NOT EXISTS notify_staff BOOLEAN NOT NULL DEFAULT TRUE;

CREATE TABLE IF NOT EXISTS store_crm (
  store_id       INTEGER PRIMARY KEY REFERENCES store(id),
  baht_per_point INTEGER NOT NULL DEFAULT 100 CHECK (baht_per_point > 0),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Appointments. A slot is held by confirmed rows and by pending rows until
-- expires_at. No-double-booking is enforced in one transaction under a
-- per-store advisory lock (server/crm.js book()), not by a btree_gist
-- exclusion constraint (needs an extension the managed DB user may lack).
-- Status changes are single conditional UPDATEs (pending → one outcome, once).
CREATE TABLE IF NOT EXISTS appointment (
  id            SERIAL PRIMARY KEY,
  store_id      INTEGER NOT NULL REFERENCES store(id),
  location_id   INTEGER NOT NULL REFERENCES location(id),
  member_id     INTEGER REFERENCES member(id),
  service_id    INTEGER REFERENCES service(id),
  staff_user_id INTEGER NOT NULL REFERENCES app_user(id),
  starts_at     TIMESTAMPTZ NOT NULL,
  ends_at       TIMESTAMPTZ NOT NULL CHECK (ends_at > starts_at),
  status        TEXT NOT NULL CHECK (status IN ('pending','confirmed','rejected','expired','cancelled')),
  source        TEXT NOT NULL DEFAULT 'line',
  expires_at    TIMESTAMPTZ,
  decided_by    INTEGER REFERENCES app_user(id),
  decided_at    TIMESTAMPTZ,
  reminded_at   TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS appointment_store_time ON appointment(store_id, starts_at);
CREATE INDEX IF NOT EXISTS appointment_pending ON appointment(expires_at) WHERE status='pending';

-- §CRM-1 review round 1 (2026-12-18).
-- Which outcome (confirmed/rejected/expired) the customer has been told; the
-- tick retries until it matches status (release-and-retry like reminders).
ALTER TABLE appointment ADD COLUMN IF NOT EXISTS notified_status TEXT;

-- Staff who take bookings at a branch (owner picks). No rows for a branch =
-- every active staff is bookable there.
CREATE TABLE IF NOT EXISTS staff_location (
  store_id    INTEGER NOT NULL REFERENCES store(id),
  user_id     INTEGER NOT NULL REFERENCES app_user(id),
  location_id INTEGER NOT NULL REFERENCES location(id),
  PRIMARY KEY (location_id, user_id)
);

-- Promotion recipients claimed per client idempotency key: a resend with the
-- same key never reaches someone twice.
CREATE TABLE IF NOT EXISTS crm_push_recipient (
  store_id     INTEGER NOT NULL REFERENCES store(id),
  idem_key     TEXT NOT NULL,
  line_user_id TEXT NOT NULL,
  sent_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, idem_key, line_user_id)
);

-- marketing_consent is append-only in the database, not just in code.
-- (A PDPA erasure request is a deliberate DBA step: disable this trigger,
-- delete the member's rows, re-enable.)
CREATE OR REPLACE FUNCTION marketing_consent_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'marketing_consent is append-only';
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS marketing_consent_append_only ON marketing_consent;
CREATE TRIGGER marketing_consent_append_only BEFORE UPDATE OR DELETE ON marketing_consent
  FOR EACH ROW EXECUTE FUNCTION marketing_consent_append_only();

-- §CRM-1 review round 2 (2026-12-18): outcome notice backoff (1, 5, 15, 60
-- min, then give up) and promo batches that keep their LINE retry key.
ALTER TABLE appointment ADD COLUMN IF NOT EXISTS notify_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE appointment ADD COLUMN IF NOT EXISTS notify_next_at TIMESTAMPTZ;
ALTER TABLE crm_push_recipient ADD COLUMN IF NOT EXISTS batch_id TEXT;
ALTER TABLE crm_push_recipient ADD COLUMN IF NOT EXISTS failed BOOLEAN NOT NULL DEFAULT FALSE;

-- §CRM-1 booking UX (2026-12-18): "ask the shop" requests have no technician
-- until someone confirms (the confirmer takes it).
ALTER TABLE appointment ALTER COLUMN staff_user_id DROP NOT NULL;

-- §CRM-1 booking by time + what the customer wants (2026-12-19): no service
-- menu; the customer's picked jobs + free text, and reference photos.
ALTER TABLE appointment ADD COLUMN IF NOT EXISTS note TEXT;
-- Reference photos a customer sends in the booking chat (PDPA: purged by the
-- CRM tick 1 day if never booked, 7 days after reject/expiry/cancel, 30 days
-- after the appointment). Served to the staff group at /r/<token>.
CREATE TABLE IF NOT EXISTS booking_ref_image (
  id             SERIAL PRIMARY KEY,
  store_id       INTEGER NOT NULL REFERENCES store(id),
  line_user_id   TEXT NOT NULL,
  appointment_id INTEGER REFERENCES appointment(id),
  token          TEXT NOT NULL UNIQUE,
  content_type   TEXT NOT NULL,
  data           BYTEA NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS booking_ref_image_appt ON booking_ref_image(appointment_id);
