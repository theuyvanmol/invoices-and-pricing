// Shared helpers for all API routes: database, sessions, JSON responses.
import { neon } from '@neondatabase/serverless';
import crypto from 'node:crypto';

const DB_URL = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.DATABASE_URL_UNPOOLED || '';
export const sql = DB_URL ? neon(DB_URL) : null;

export const VERSION = (process.env.VERCEL_GIT_COMMIT_SHA || process.env.VERCEL_DEPLOYMENT_ID || 'dev').slice(0, 12);
export const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-app-version': VERSION, ...headers } });
export const fail = (message, status = 400, extra = {}) => json({ error: message, ...extra }, status);

export const newId = (p) => p + Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
export const norm = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9฀-๿]+/g, ' ').trim();
export const round2 = (n) => Math.round(Number(n) * 100) / 100;

let schemaReady = false;
export async function ensureSchema() {
  if (!sql) throw Object.assign(new Error('No database connected'), { code: 'NO_DB' });
  if (schemaReady) return;
  await sql.transaction([
    sql`create table if not exists settings (id int primary key, data jsonb not null)`,
    sql`create table if not exists suppliers (id text primary key, name text not null, created_at timestamptz default now())`,
    sql`create table if not exists products (id text primary key, supplier_id text not null references suppliers(id) on delete cascade, name text not null, unit text not null, norm text not null, created_at timestamptz default now())`,
    sql`create index if not exists products_supplier_norm on products(supplier_id, norm)`,
    sql`create table if not exists invoices (id text primary key, supplier_id text not null references suppliers(id) on delete cascade, number text, date date not null, lines jsonb not null, total numeric not null, printed_total numeric, photos jsonb not null default '[]', source text, created_by text, created_at timestamptz default now())`,
    sql`create table if not exists price_points (id bigserial primary key, product_id text not null references products(id) on delete cascade, invoice_id text not null references invoices(id) on delete cascade, date date not null, price numeric not null, qty numeric, created_at timestamptz default now())`,
    sql`create index if not exists price_points_product on price_points(product_id, date)`,
    sql`create table if not exists alerts (id text primary key, product_id text not null references products(id) on delete cascade, supplier_id text not null, invoice_id text references invoices(id) on delete cascade, product_name text, unit text, from_price numeric, to_price numeric, diff numeric, pct numeric, qty numeric, invoice_number text, date date, status text not null default 'open', note text, created_at timestamptz default now(), reviewed_at timestamptz)`,
  ]);
  await sql`alter table invoices add column if not exists source_file text`;
  await sql`alter table price_points add column if not exists promo boolean default false`;
  await sql`create table if not exists drive_files (file_id text primary key, name text, mime text, created_time timestamptz, status text not null, message text, draft jsonb, photo text, invoice_id text, historic boolean default false, updated_at timestamptz default now())`;
  schemaReady = true;
}

export const RESTAURANT = 'Geisha Restaurant';
// Settings are created automatically. PIN sign-in stays off until the owner turns it on in Settings.
// First login, requested by the owner. Only a salted scrypt hash of the password is stored.
const SEED_USERS = [{ id: 'u_simone', username: 'Simone', email: 'simo8490@hotmail.it', role: 'owner', hash: 'aa7eed0f0d8714df9c8c8f0238010d75:4e47ac4893cfe31ce7a64105a9780d2ea95784ed661ea33a85833f67c060b7b8' },
  { id: 'u_zetas', username: 'Zetas', email: '', role: 'manager', hash: '05e534fdf18ebf98ba7e31c566c55049:7517d64fc1bb9f1683e4350adb04d99f47d75e789ea3bf1a2604b24adc439b98' }];
export async function getSettings() {
  await ensureSchema();
  const rows = await sql`select data from settings where id = 1`;
  // Adds each requested login once. If the owner later removes one in Settings, it is not added back.
  const d0 = rows[0]?.data;
  if (d0) {
    const seeded = new Set(d0.seededUsers || (d0.usersSeeded ? ['u_simone'] : []));
    const todo = SEED_USERS.filter((u) => !seeded.has(u.id));
    if (todo.length) {
      const users = [...(d0.users || [])];
      const hadUsers = users.length > 0;
      for (const u of todo) if (!users.some((x) => x.id === u.id || x.username.toLowerCase() === u.username.toLowerCase())) users.push(u);
      const next = { ...d0, users, usersSeeded: true, seededUsers: [...seeded, ...todo.map((u) => u.id)] };
      if (!hadUsers) next.secret = crypto.randomBytes(32).toString('hex'); // turning sign-in on signs everyone out
      await saveSettings(next);
      return next;
    }
  }
  if (rows[0]?.data) return rows[0].data;
  const data = { restaurant: RESTAURANT, currency: '£', threshold: 0, alertEmail: '', pinsEnabled: false, secret: crypto.randomBytes(32).toString('hex') };
  await saveSettings(data);
  return data;
}
export async function saveSettings(data) {
  await sql`insert into settings (id, data) values (1, ${JSON.stringify(data)}::jsonb) on conflict (id) do update set data = excluded.data`;
}

// PINs are stored as scrypt hashes, never in plain text.
export function hashPin(pin) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(String(pin), salt, 32).toString('hex');
}
export function checkPin(pin, stored) {
  if (!stored) return false;
  const [salt, hash] = stored.split(':');
  const test = crypto.scryptSync(String(pin), salt, 32);
  const real = Buffer.from(hash, 'hex');
  return real.length === test.length && crypto.timingSafeEqual(real, test);
}

const COOKIE = 'ip_session';
export function makeSession(role, secret, uid = '') {
  const exp = Date.now() + 1000 * 60 * 60 * 24 * 90; // 90 days
  const body = uid ? `${role}.${exp}.${uid}` : `${role}.${exp}`;
  const sig = crypto.createHmac('sha256', secret).update(body).digest('hex');
  return `${COOKIE}=${body}.${sig}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${60 * 60 * 24 * 90}`;
}
export const clearSession = () => `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

// Who is signed in: role plus, for name-and-password logins, which person.
export async function getUser(request, settings) {
  settings = settings || (await getSettings());
  if (!settings?.pinsEnabled && !(settings?.users || []).length) return { role: 'owner', uid: '', name: '' };
  if (!settings?.secret) return null;
  const raw = (request.headers.get('cookie') || '').split(/;\s*/).find((c) => c.startsWith(COOKIE + '='));
  if (!raw) return null;
  const parts = raw.slice(COOKIE.length + 1).split('.');
  if (parts.length < 3) return null;
  const sig = parts.pop(), body = parts.join('.');
  const [role, exp, uid = ''] = parts;
  const good = crypto.createHmac('sha256', settings.secret).update(body).digest('hex');
  if (good.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(good), Buffer.from(sig))) return null;
  if (Number(exp) < Date.now()) return null;
  if (role !== 'owner' && role !== 'manager') return null;
  const u = uid ? (settings.users || []).find((x) => x.id === uid) : null;
  if (uid && !u) return null; // that login was removed
  return { role: u ? u.role : role, uid, name: u ? u.username : '' };
}
export async function getRole(request, settings) {
  const u = await getUser(request, settings);
  return u ? u.role : null;
}

// Wraps a route: database check, login check, error handling.
export function route(handler, { needs = 'any' } = {}) {
  return async (request) => {
    try {
      const settings = await getSettings();
      if (needs !== 'none') {
        if (!settings) return fail('Setup is not finished.', 409, { code: 'SETUP' });
        const user = await getUser(request, settings);
        const role = user?.role;
        if (!role) return fail('Please sign in.', 401, { code: 'AUTH' });
        if (needs === 'owner' && role !== 'owner') return fail('Only the owner can do this.', 403);
        return await handler(request, { role, user, settings });
      }
      return await handler(request, { role: null, settings });
    } catch (e) {
      if (e.code === 'NO_DB') return fail('The database is not connected yet. Add a Neon Postgres database to this Vercel project.', 503, { code: 'NO_DB' });
      console.error(e);
      return fail('Something went wrong on the server. Try again.', 500);
    }
  };
}

export function publicSettings(s) {
  if (!s) return null;
  return { restaurant: s.restaurant || RESTAURANT, currency: '£', threshold: Number(s.threshold || 0), alertEmail: s.alertEmail || '', pinsEnabled: !!s.pinsEnabled, loginOn: !!(s.users || []).length };
}
