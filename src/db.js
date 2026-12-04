// PostgreSQL pool + automatic schema creation (raw SQL, no ORM)
const { Pool } = require('pg');
const crypto = require('crypto');
const config = require('../config');

const pool = new Pool({ connectionString: config.DATABASE_URL, max: 20 });

const q = (text, params) => pool.query(text, params);
const one = async (text, params) => (await pool.query(text, params)).rows[0] || null;
const many = async (text, params) => (await pool.query(text, params)).rows;

async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await fn(client);
    await client.query('COMMIT');
    return r;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

const SCHEMA = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$ BEGIN
  CREATE TYPE user_role AS ENUM ('owner','admin','supervisor','agent');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE conversation_status AS ENUM ('open','pending','resolved','closed');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE conversation_priority AS ENUM ('low','normal','high','urgent');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE sender_type AS ENUM ('customer','agent','system');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE message_type AS ENUM ('text','image','file','audio','internal_note','system');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE agent_presence AS ENUM ('online','away','busy','offline');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS settings (
  key VARCHAR(100) PRIMARY KEY,
  value JSONB NOT NULL DEFAULT '{}',
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(150) NOT NULL,
  email VARCHAR(255) UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role user_role NOT NULL DEFAULT 'agent',
  is_active BOOLEAN DEFAULT TRUE,
  display_name VARCHAR(150),
  avatar_url TEXT,
  max_concurrent_chats INTEGER DEFAULT 5,
  presence agent_presence DEFAULT 'offline',
  last_seen_at TIMESTAMPTZ,
  token_version INTEGER DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS customers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  player_id VARCHAR(150) UNIQUE NOT NULL,
  name VARCHAR(150),
  email VARCHAR(255),
  metadata JSONB DEFAULT '{}',
  notes TEXT,
  is_blocked BOOLEAN DEFAULT FALSE,
  first_seen_at TIMESTAMPTZ DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS customer_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  verified BOOLEAN DEFAULT FALSE,
  ip VARCHAR(64),
  user_agent TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS faq_categories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title VARCHAR(200) NOT NULL,
  sort_order INTEGER DEFAULT 0,
  is_active BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS faqs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  category_id UUID NOT NULL REFERENCES faq_categories(id) ON DELETE CASCADE,
  question TEXT NOT NULL,
  answer TEXT NOT NULL,
  sort_order INTEGER DEFAULT 0,
  is_active BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- guided requests: a question can ask the customer for details, then send them to the agents
ALTER TABLE faqs ADD COLUMN IF NOT EXISTS fields JSONB DEFAULT '[]';
ALTER TABLE faqs ADD COLUMN IF NOT EXISTS priority VARCHAR(10) DEFAULT 'high';
ALTER TABLE faqs ADD COLUMN IF NOT EXISTS auto_reply TEXT;
ALTER TABLE faqs ADD COLUMN IF NOT EXISTS notify_agent BOOLEAN DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS faq_related (
  faq_id UUID NOT NULL REFERENCES faqs(id) ON DELETE CASCADE,
  related_faq_id UUID NOT NULL REFERENCES faqs(id) ON DELETE CASCADE,
  PRIMARY KEY (faq_id, related_faq_id)
);

CREATE TABLE IF NOT EXISTS faq_analytics (
  id BIGSERIAL PRIMARY KEY,
  faq_id UUID REFERENCES faqs(id) ON DELETE CASCADE,
  event_type VARCHAR(30) NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS conversations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  session_id UUID REFERENCES customer_sessions(id) ON DELETE SET NULL,
  assigned_agent_id UUID REFERENCES users(id) ON DELETE SET NULL,
  status conversation_status DEFAULT 'open',
  priority conversation_priority DEFAULT 'normal',
  subject VARCHAR(255),
  last_message_at TIMESTAMPTZ DEFAULT NOW(),
  last_message_preview TEXT,
  unread_agent INTEGER DEFAULT 0,
  first_response_at TIMESTAMPTZ,
  resolved_at TIMESTAMPTZ,
  rating INTEGER,
  rating_comment TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS conversation_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  agent_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  assigned_by UUID REFERENCES users(id) ON DELETE SET NULL,
  assigned_at TIMESTAMPTZ DEFAULT NOW(),
  ended_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS conversation_events (
  id BIGSERIAL PRIMARY KEY,
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  actor_id UUID,
  event_type VARCHAR(100) NOT NULL,
  metadata JSONB DEFAULT '{}',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tags (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(60) UNIQUE NOT NULL,
  color VARCHAR(20) DEFAULT '#64748b'
);

CREATE TABLE IF NOT EXISTS conversation_tags (
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  tag_id UUID NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (conversation_id, tag_id)
);

CREATE TABLE IF NOT EXISTS messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_type sender_type NOT NULL,
  sender_id UUID,
  message_type message_type DEFAULT 'text',
  content TEXT,
  client_message_id VARCHAR(100),
  delivered_at TIMESTAMPTZ,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (conversation_id, client_message_id)
);

-- reply / quote (WhatsApp style)
ALTER TABLE messages ADD COLUMN IF NOT EXISTS reply_to_id UUID REFERENCES messages(id) ON DELETE SET NULL;
-- structured details of a guided request (topic + answers)
ALTER TABLE messages ADD COLUMN IF NOT EXISTS meta JSONB;

CREATE TABLE IF NOT EXISTS message_attachments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id UUID REFERENCES messages(id) ON DELETE CASCADE,
  conversation_id UUID REFERENCES conversations(id) ON DELETE CASCADE,
  uploaded_by_type VARCHAR(20) NOT NULL,
  uploaded_by_id UUID,
  file_name VARCHAR(255) NOT NULL,
  mime_type VARCHAR(100) NOT NULL,
  file_size BIGINT NOT NULL,
  storage_key TEXT NOT NULL,
  duration_ms INTEGER,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
ALTER TABLE message_attachments ADD COLUMN IF NOT EXISTS duration_ms INTEGER;
ALTER TABLE message_attachments ADD COLUMN IF NOT EXISTS thumb_key TEXT;

CREATE TABLE IF NOT EXISTS canned_responses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shortcut VARCHAR(100) UNIQUE NOT NULL,
  title VARCHAR(200) NOT NULL,
  content TEXT NOT NULL,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id BIGSERIAL PRIMARY KEY,
  actor_id UUID,
  actor_name VARCHAR(150),
  action VARCHAR(150) NOT NULL,
  metadata JSONB DEFAULT '{}',
  ip VARCHAR(64),
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_conv_inbox ON conversations(status, last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_conv_agent ON conversations(assigned_agent_id, status);
CREATE INDEX IF NOT EXISTS idx_conv_customer ON conversations(customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_msg_history ON messages(conversation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_faq_active ON faqs(category_id, is_active, sort_order);
CREATE INDEX IF NOT EXISTS idx_faq_an ON faq_analytics(faq_id, event_type);
CREATE INDEX IF NOT EXISTS idx_audit ON audit_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_customer ON customer_sessions(customer_id);
-- only one active assignment per conversation
CREATE UNIQUE INDEX IF NOT EXISTS uq_active_assignment
  ON conversation_assignments(conversation_id) WHERE ended_at IS NULL;
`;

const DEFAULT_SETTINGS = {
  widget: {
    title: 'Customer Support',
    welcome_message: 'Hi there 👋 How can we help?',
    primary_color: '#16A34A',
    secondary_color: '#0F172A',
    header_text: 'We usually reply in a few minutes',
    logo_url: '',
    launcher_icon: 'chat',
    position: 'right',
    width: 380,
    height: 600,
    language: 'en',
    show_faq: true,
    require_player_id: true,
    player_id_label: 'Player ID',
    offline_message: 'We are currently offline. Leave a message and we will get back to you.',
    show_launcher: true,
    enable_rating: true,
    enable_attachments: true,
  },
  general: {
    company_name: 'My Company',
    auto_assign: true,
    reopen_resolved_within_hours: 24, // customer message within N hours of resolve reopens chat; else new chat
    sound_notifications: true,
  },
  business_hours: {
    enabled: false,
    timezone: 'Asia/Dhaka',
    days: {
      0: { enabled: true, open: '09:00', close: '18:00' },
      1: { enabled: true, open: '09:00', close: '18:00' },
      2: { enabled: true, open: '09:00', close: '18:00' },
      3: { enabled: true, open: '09:00', close: '18:00' },
      4: { enabled: true, open: '09:00', close: '18:00' },
      5: { enabled: false, open: '09:00', close: '18:00' },
      6: { enabled: true, open: '09:00', close: '18:00' },
    },
  },
  security: {
    allowed_domains: [], // empty = widget works on any site (set this in production!)
    identity_secret: '',  // optional HMAC secret for verified Player IDs
  },
};

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}
function verifyPassword(pw, stored) {
  try {
    const [, saltHex, keyHex] = stored.split('$');
    const key = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), 64, { N: 16384, r: 8, p: 1 });
    return crypto.timingSafeEqual(key, Buffer.from(keyHex, 'hex'));
  } catch { return false; }
}

async function migrate() {
  await q(SCHEMA);
  // upgrade databases created before voice messages existed
  await q(`ALTER TYPE message_type ADD VALUE IF NOT EXISTS 'audio'`);
  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    await q(`INSERT INTO settings(key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`, [key, value]);
  }
  const { c } = await one(`SELECT COUNT(*)::int AS c FROM users`);
  if (c === 0) {
    const o = config.DEFAULT_OWNER;
    await q(`INSERT INTO users(name, email, password_hash, role, display_name) VALUES ($1,$2,$3,'owner',$1)`,
      [o.name, o.email.toLowerCase(), hashPassword(o.password)]);
    console.log(`[setup] Owner account created: ${o.email} / ${o.password}  (change it after login)`);
  }
  const { f } = await one(`SELECT COUNT(*)::int AS f FROM faq_categories`);
  if (f === 0) {
    const cat = await one(`INSERT INTO faq_categories(title, sort_order) VALUES ('Account', 1) RETURNING id`);
    const cat2 = await one(`INSERT INTO faq_categories(title, sort_order) VALUES ('Deposit & Withdraw', 2) RETURNING id`);
    await q(`INSERT INTO faqs(category_id, question, answer, sort_order) VALUES
      ($1, 'How do I find my Player ID?', 'Open your profile page. Your Player ID is shown under your username.', 1),
      ($1, 'How do I reset my password?', 'Tap "Forgot password" on the login page and follow the steps sent to your phone or email.', 2),
      ($2, 'How long does a withdrawal take?', 'Most withdrawals are processed within 15–30 minutes. During peak hours it can take up to 2 hours.', 1),
      ($2, 'My deposit is not showing', 'Please wait 5 minutes and refresh. If it still does not show, start a live chat and share your transaction ID.', 2)`,
      [cat.id, cat2.id]);
  }
  await seedGuidedTopics();
  await oneChatPerNumber();
}

// Ready-made guided topics (added once, only if they were never added before).
async function seedGuidedTopics() {
  const done = await one(`SELECT 1 FROM settings WHERE key='seed_guided_topics_v1'`);
  if (done) return;
  const cat = await one(`INSERT INTO faq_categories(title, sort_order) VALUES ('ডিপোজিট ও উইথড্র সমস্যা', 0) RETURNING id`);
  const methods = ['bKash', 'Nagad', 'Rocket', 'Upay', 'Bank', 'অন্যান্য'];
  const topics = [
    {
      q: 'ডিপোজিট করেছি কিন্তু টাকা পাইনি',
      a: 'চিন্তা করবেন না, আমরা দ্রুত চেক করে দিচ্ছি। নিচের তথ্যগুলো দিন।',
      priority: 'high',
      reply: '✅ আপনার ডিপোজিট সমস্যার তথ্য আমরা পেয়েছি। একজন এজেন্ট খুব দ্রুত চেক করে আপনাকে এখানেই জানাবে।',
      fields: [
        { id: 'player_id', label: 'Player ID', type: 'player_id', required: true },
        { id: 'method', label: 'কোন মাধ্যমে টাকা পাঠিয়েছেন?', name: 'মাধ্যম', type: 'select', options: methods, required: true },
        { id: 'amount', label: 'কত টাকা পাঠিয়েছেন?', name: 'টাকার পরিমাণ', type: 'number', required: true },
        { id: 'trx_id', label: 'Transaction ID (TrxID)', name: 'TrxID', type: 'text', required: true },
        { id: 'sender', label: 'যে নম্বর থেকে টাকা পাঠিয়েছেন', name: 'প্রেরকের নম্বর', type: 'phone', required: true },
        { id: 'screenshot', label: 'পেমেন্টের স্ক্রিনশট দিন', name: 'স্ক্রিনশট', type: 'image', required: false },
      ],
    },
    {
      q: 'উইথড্র দিয়েছি কিন্তু টাকা পাইনি',
      a: 'আপনার উইথড্র চেক করতে নিচের তথ্যগুলো দিন।',
      priority: 'high',
      reply: '✅ আপনার উইথড্র সমস্যার তথ্য আমরা পেয়েছি। একজন এজেন্ট চেক করে আপনাকে এখানেই জানাবে।',
      fields: [
        { id: 'player_id', label: 'Player ID', type: 'player_id', required: true },
        { id: 'method', label: 'কোন মাধ্যমে উইথড্র দিয়েছেন?', name: 'মাধ্যম', type: 'select', options: methods, required: true },
        { id: 'amount', label: 'কত টাকা উইথড্র দিয়েছেন?', name: 'টাকার পরিমাণ', type: 'number', required: true },
        { id: 'receive_number', label: 'যে নম্বরে টাকা নেবেন', name: 'গ্রহণের নম্বর', type: 'phone', required: true },
        { id: 'w_code', label: 'W-Code (যদি থাকে)', name: 'W-Code', type: 'text', required: false },
        { id: 'screenshot', label: 'স্ক্রিনশট দিন (যদি থাকে)', type: 'image', required: false },
      ],
    },
    {
      q: 'অন্য কোনো সমস্যা',
      a: 'আপনার সমস্যাটি জানান, আমরা সাহায্য করব।',
      priority: 'normal',
      reply: '✅ আপনার বার্তা আমরা পেয়েছি। একজন এজেন্ট শীঘ্রই উত্তর দেবে।',
      fields: [
        { id: 'player_id', label: 'Player ID', type: 'player_id', required: true },
        { id: 'details', label: 'আপনার সমস্যাটি লিখুন', name: 'সমস্যা', type: 'textarea', required: true },
        { id: 'screenshot', label: 'স্ক্রিনশট দিন (যদি থাকে)', type: 'image', required: false },
      ],
    },
  ];
  let i = 1;
  for (const t of topics) {
    await q(`INSERT INTO faqs(category_id, question, answer, sort_order, fields, priority, auto_reply, notify_agent)
             VALUES ($1,$2,$3,$4,$5,$6,$7,TRUE)`, [cat.id, t.q, t.a, i++, JSON.stringify(t.fields), t.priority, t.reply]);
  }
  await q(`INSERT INTO settings(key, value) VALUES ('seed_guided_topics_v1', '{"done":true}') ON CONFLICT (key) DO NOTHING`);
}

// Bangladeshi mobile → 01XXXXXXXXX (same rule as the server), else null
function normPhone(v) {
  const d = String(v || '').trim().replace(/[০-৯]/g, (c) => String('০১২৩৪৫৬৭৮৯'.indexOf(c))).replace(/[\s\-().]/g, '').replace(/^\+?880(?=1)/, '0');
  return /^01[3-9]\d{8}$/.test(d) ? d : null;
}

// One mobile number = one customer = ONE chat, enforced by the database itself.
// Runs once (until the unique index exists): numbers saved in other formats (+880…, spaces) are merged into
// the 01XXXXXXXXX customer, then every customer's chats are merged into their newest chat — all messages,
// photos, voice notes, notes, tags and history move over in time order. Everything happens in one
// transaction inside this app's own database: if anything fails, nothing is changed.
async function oneChatPerNumber() {
  const has = await one(`SELECT 1 FROM pg_indexes WHERE indexname='uq_conversation_per_customer'`);
  if (has) return;
  const stats = await tx(async (c) => {
    const st = { customers: 0, chats: 0 };
    // 1) same number written differently → one customer
    const { rows: custs } = await c.query(`SELECT id, player_id, is_blocked FROM customers`);
    const byId = new Map(custs.map((x) => [x.player_id, x]));
    for (const cu of custs) {
      const n = normPhone(cu.player_id);
      if (!n || n === cu.player_id) continue;
      const target = byId.get(n);
      if (target && target.id !== cu.id) {
        await c.query(`UPDATE conversations SET customer_id=$1 WHERE customer_id=$2`, [target.id, cu.id]);
        await c.query(`UPDATE customer_sessions SET customer_id=$1 WHERE customer_id=$2`, [target.id, cu.id]);
        if (cu.is_blocked) await c.query(`UPDATE customers SET is_blocked=TRUE WHERE id=$1`, [target.id]);
        await c.query(`DELETE FROM customers WHERE id=$1`, [cu.id]);
        st.customers++;
      } else {
        await c.query(`UPDATE customers SET player_id=$1 WHERE id=$2`, [n, cu.id]);
        byId.delete(cu.player_id); byId.set(n, { ...cu, player_id: n });
      }
    }
    // 2) every customer's chats → their newest chat
    const { rows: groups } = await c.query(`
      SELECT customer_id, array_agg(id ORDER BY last_message_at DESC NULLS LAST, created_at DESC) AS ids
      FROM conversations GROUP BY customer_id HAVING COUNT(*) > 1`);
    for (const g of groups) {
      const keep = g.ids[0]; const dups = g.ids.slice(1);
      await c.query(`UPDATE conversation_assignments SET ended_at=NOW() WHERE conversation_id=ANY($1) AND ended_at IS NULL`, [dups]);
      await c.query(`UPDATE conversation_assignments SET conversation_id=$1 WHERE conversation_id=ANY($2)`, [keep, dups]);
      await c.query(`UPDATE conversation_events SET conversation_id=$1 WHERE conversation_id=ANY($2)`, [keep, dups]);
      await c.query(`INSERT INTO conversation_tags(conversation_id, tag_id) SELECT $1, tag_id FROM conversation_tags WHERE conversation_id=ANY($2) ON CONFLICT DO NOTHING`, [keep, dups]);
      await c.query(`UPDATE messages SET client_message_id=NULL WHERE conversation_id=ANY($1) AND client_message_id IS NOT NULL`, [dups]);
      await c.query(`UPDATE messages SET conversation_id=$1 WHERE conversation_id=ANY($2)`, [keep, dups]);
      await c.query(`UPDATE message_attachments SET conversation_id=$1 WHERE conversation_id=ANY($2)`, [keep, dups]);
      await c.query(`
        UPDATE conversations k SET
          created_at = LEAST(k.created_at, d.created_at),
          first_response_at = LEAST(k.first_response_at, d.first_response_at),
          unread_agent = k.unread_agent + d.unread,
          priority = GREATEST(k.priority, d.priority),
          subject = COALESCE(k.subject, d.subject),
          status = CASE WHEN k.status IN ('resolved','closed') AND d.any_open THEN 'open'::conversation_status ELSE k.status END,
          assigned_agent_id = COALESCE(k.assigned_agent_id, d.agent),
          updated_at = NOW()
        FROM (SELECT MIN(created_at) AS created_at, MIN(first_response_at) AS first_response_at,
                     COALESCE(SUM(unread_agent),0)::int AS unread, MAX(priority) AS priority,
                     (array_agg(subject ORDER BY last_message_at DESC) FILTER (WHERE subject IS NOT NULL))[1] AS subject,
                     BOOL_OR(status IN ('open','pending')) AS any_open,
                     (array_agg(assigned_agent_id ORDER BY last_message_at DESC) FILTER (WHERE assigned_agent_id IS NOT NULL))[1] AS agent
              FROM conversations WHERE id=ANY($2)) d
        WHERE k.id=$1`, [keep, dups]);
      await c.query(`DELETE FROM conversations WHERE id=ANY($1)`, [dups]);
      // the kept chat's assignee needs an active assignment row
      await c.query(`INSERT INTO conversation_assignments(conversation_id, agent_id)
                     SELECT id, assigned_agent_id FROM conversations k WHERE id=$1 AND assigned_agent_id IS NOT NULL
                       AND NOT EXISTS (SELECT 1 FROM conversation_assignments a WHERE a.conversation_id=k.id AND a.ended_at IS NULL)`, [keep]);
      st.chats += dups.length;
    }
    await c.query(`CREATE UNIQUE INDEX uq_conversation_per_customer ON conversations(customer_id)`);
    return st;
  });
  console.log(`  One chat per number: merged ${stats.chats} duplicate chat(s) and ${stats.customers} duplicate customer(s).`);
}

async function getSetting(key) {
  const r = await one(`SELECT value FROM settings WHERE key=$1`, [key]);
  return { ...(DEFAULT_SETTINGS[key] || {}), ...(r ? r.value : {}) };
}
async function setSetting(key, value) {
  await q(`INSERT INTO settings(key, value, updated_at) VALUES ($1,$2,NOW())
           ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=NOW()`, [key, value]);
}

module.exports = { pool, q, one, many, tx, migrate, getSetting, setSetting, hashPassword, verifyPassword, DEFAULT_SETTINGS };
