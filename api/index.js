import { Hono } from 'hono';
import { secureHeaders } from 'hono/secure-headers';

const PASSWORD_ITERATIONS = 310_000;
const SESSION_DURATION_MS = 12 * 60 * 60 * 1000;
const MAX_STATE_BYTES = 850_000;
const MAX_RECORDS = 500;
const COLLECTIONS = new Set(['partners', 'activites', 'partenairesFiches', 'indicateurs', 'settings', 'multi', 'bi', 'hors']);
const COLLECTION_ALIASES = { 'partner-profiles': 'partenairesFiches', activities: 'activites', indicators: 'indicateurs' };
function resolveCollection(name) { return COLLECTION_ALIASES[name] || name; }
const ARRAY_COLLECTIONS = new Set(['partners', 'activites', 'partenairesFiches', 'multi', 'bi', 'hors']);
const encoder = new TextEncoder();

const app = new Hono();
app.use('*', secureHeaders());
app.use('/api/*', async (c, next) => {
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
  await next();
});

// Les mutations sont limitées à la même origine. Aucun CORS public n'est activé.
app.use('/api/*', async (c, next) => {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(c.req.method)) {
    const origin = c.req.header('Origin');
    if (origin && origin !== new URL(c.req.url).origin) return c.json({ error: 'Origine non autorisée.' }, 403);
  }
  await next();
});

function jsonError(c, message, status = 400) { return c.json({ ok: false, error: message }, status); }
function hexToBytes(hex) { return Uint8Array.from(hex.match(/.{1,2}/g) || [], (b) => parseInt(b, 16)); }
function bytesToHex(bytes) { return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(''); }
function bytesToBase64Url(bytes) {
  let binary = ''; for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/g, '');
}
function base64UrlToBytes(value) {
  const base64 = value.replaceAll('-', '+').replaceAll('_', '/');
  const binary = atob(base64 + '='.repeat((4 - base64.length % 4) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}
async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return bytesToHex(new Uint8Array(digest));
}
async function hashPassword(password, saltHex, iterations = PASSWORD_ITERATIONS) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: hexToBytes(saltHex), iterations, hash: 'SHA-256' }, key, 256);
  return bytesToHex(new Uint8Array(bits));
}
function constantTimeEqual(a, b) {
  const left = encoder.encode(String(a)); const right = encoder.encode(String(b));
  let diff = left.length ^ right.length; const max = Math.max(left.length, right.length);
  for (let i = 0; i < max; i++) diff |= (left[i] || 0) ^ (right[i] || 0);
  return diff === 0;
}
function randomHex(byteCount = 16) {
  const bytes = new Uint8Array(byteCount); crypto.getRandomValues(bytes); return bytesToHex(bytes);
}
function readCookie(request, cookieName) {
  const header = request.headers.get('Cookie') || '';
  for (const item of header.split(';')) {
    const [name, ...rest] = item.trim().split('=');
    if (name === cookieName) return rest.join('=');
  }
  return '';
}
function cookieName(request) { return new URL(request.url).protocol === 'https:' ? '__Host-matrice_session' : 'matrice_session'; }
function setSessionCookie(c, token, maxAge) {
  const secure = new URL(c.req.url).protocol === 'https:';
  const name = secure ? '__Host-matrice_session' : 'matrice_session';
  c.header('Set-Cookie', `${name}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`);
}
function clearSessionCookie(c) { setSessionCookie(c, '', 0); }
function safeUser(row) {
  return {
    id: row.id,
    username: row.username,
    role: row.role || 'utilisateur', permissions: row.permissions || {}, partnerName: row.partner_name || '',
    mustChangePassword: Boolean(row.must_change_password),
    profile: {
      firstName: row.first_name || '', lastName: row.last_name || '', ministry: row.ministry || '',
      department: row.department || '', position: row.position || '', phone: row.phone || '', email: row.email || ''
    }
  };
}
async function getRequestIpHash(request) {
  const ip = (request.headers.get('x-forwarded-for') || '').split(',')[0].trim() || request.headers.get('CF-Connecting-IP') || 'unknown';
  return sha256Hex(ip);
}
async function writeAudit(db, userId, action, ipHash, details = {}) {
  await db.prepare('INSERT INTO audit_log (user_id, action, ip_hash, details) VALUES (?, ?, ?, ?)')
    .bind(userId || null, action, ipHash || null, JSON.stringify(details)).run();
}

// Les anciennes bases Neon peuvent précéder les migrations V3. Cette vérification
// rend les colonnes nécessaires à l'authentification partenaire disponibles sans
// modifier les données existantes. Elle est mémorisée pendant la durée de
// l'instance afin de ne pas exécuter le DDL à chaque requête.
let partnerAuthSchemaReady;
async function ensurePartnerAuthSchema(db) {
  if (!partnerAuthSchemaReady) {
    partnerAuthSchemaReady = (async () => {
      await db.prepare('ALTER TABLE users ADD COLUMN IF NOT EXISTS partner_id TEXT').run();
      await db.prepare('ALTER TABLE users ADD COLUMN IF NOT EXISTS partner_name TEXT').run();
      await db.prepare('ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE').run();
      await db.prepare('ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMP').run();
      await db.prepare('ALTER TABLE users ADD COLUMN IF NOT EXISTS last_password_change_at TIMESTAMP').run();
    })().catch((error) => {
      partnerAuthSchemaReady = null;
      throw error;
    });
  }
  await partnerAuthSchemaReady;
}

let collaborationSchemaReady;
async function ensureCollaborationSchema(db) {
  if (!collaborationSchemaReady) {
    collaborationSchemaReady = (async () => {
      await db.prepare(`CREATE TABLE IF NOT EXISTS tasks (
        id BIGSERIAL PRIMARY KEY, title VARCHAR(180) NOT NULL, description TEXT NOT NULL DEFAULT '',
        assigned_to VARCHAR(100) REFERENCES users(id) ON DELETE SET NULL,
        created_by VARCHAR(100) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        activity_ref VARCHAR(180) NOT NULL DEFAULT '', priority VARCHAR(20) NOT NULL DEFAULT 'normale',
        status VARCHAR(24) NOT NULL DEFAULT 'a_faire',
        start_date DATE, due_date DATE, submitted_at TIMESTAMPTZ, validated_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`).run();
      await db.prepare('CREATE INDEX IF NOT EXISTS tasks_assigned_status_idx ON tasks(assigned_to,status)').run();
      await db.prepare('CREATE INDEX IF NOT EXISTS tasks_created_by_idx ON tasks(created_by)').run();
      await db.prepare(`CREATE TABLE IF NOT EXISTS task_comments (
        id BIGSERIAL PRIMARY KEY, task_id BIGINT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        user_id VARCHAR(100) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        comment TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`).run();
      await db.prepare(`CREATE TABLE IF NOT EXISTS internal_messages (
        id BIGSERIAL PRIMARY KEY, sender_id VARCHAR(100) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        recipient_id VARCHAR(100) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        subject VARCHAR(180) NOT NULL, body TEXT NOT NULL, read_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`).run();
      await db.prepare('CREATE INDEX IF NOT EXISTS internal_messages_recipient_idx ON internal_messages(recipient_id,read_at)').run();
      await db.prepare(`CREATE TABLE IF NOT EXISTS calendar_events (
        id BIGSERIAL PRIMARY KEY, title VARCHAR(180) NOT NULL, description TEXT NOT NULL DEFAULT '',
        start_at TIMESTAMPTZ NOT NULL, end_at TIMESTAMPTZ NOT NULL, location VARCHAR(250) NOT NULL DEFAULT '',
        created_by VARCHAR(100) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        owner_id VARCHAR(100) REFERENCES users(id) ON DELETE CASCADE,
        visibility VARCHAR(20) NOT NULL DEFAULT 'all', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`).run();
      await db.prepare(`CREATE TABLE IF NOT EXISTS notifications (
        id BIGSERIAL PRIMARY KEY, user_id VARCHAR(100) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        type VARCHAR(40) NOT NULL, title VARCHAR(180) NOT NULL, body TEXT NOT NULL DEFAULT '',
        link VARCHAR(120) NOT NULL DEFAULT '', read_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`).run();
      await db.prepare('CREATE INDEX IF NOT EXISTS notifications_user_read_idx ON notifications(user_id,read_at,created_at DESC)').run();
    })().catch((error) => {
      collaborationSchemaReady = null;
      throw error;
    });
  }
  await collaborationSchemaReady;
}

async function requireAuth(c, next) {
  const token = readCookie(c.req.raw, cookieName(c.req.raw));
  if (!token) return jsonError(c, 'Authentification requise.', 401);
  await ensurePartnerAuthSchema(c.env.DB);
  await ensureCollaborationSchema(c.env.DB);
  const tokenHash = await sha256Hex(token);
  const row = await c.env.DB.prepare(`
    SELECT u.id, u.username, u.first_name, u.last_name, u.ministry, u.department, u.position, u.phone, u.email, u.must_change_password,
      u.partner_id, u.partner_name,
      COALESCE(r.role, CASE WHEN u.id='admin-root-001' THEN 'admin' ELSE 'utilisateur' END) AS role,
      COALESCE(r.permissions_json,'{}') AS permissions_json, COALESCE(r.active,1) AS role_active
    FROM sessions s JOIN users u ON u.id = s.user_id LEFT JOIN user_roles r ON r.user_id=u.id
    WHERE s.token_hash = ? AND s.expires_at > datetime('now')
  `).bind(tokenHash).first();
  if (!row || !row.role_active) { clearSessionCookie(c); return jsonError(c, 'Session expirée ou compte désactivé.', 401); }
  try { row.permissions = JSON.parse(row.permissions_json || '{}'); } catch { row.permissions = {}; }
  c.set('user', row);
  if (row.role === 'partenaire') {
    const path = new URL(c.req.url).pathname;
    const allowed = path.startsWith('/api/partner/') || ['/api/auth/me', '/api/auth/logout', '/api/auth/change-password'].includes(path);
    if (!allowed) return jsonError(c, 'Accès non autorisé pour le profil Partenaire.', 403);
  }
  await next();
}
async function requirePasswordUpdated(c, next) {
  if (Boolean(c.get('user')?.must_change_password)) return jsonError(c, 'Changez votre mot de passe temporaire avant de continuer.', 403);
  await next();
}

const DATA_OWNER_ID = 'admin-root-001'; // espace de données commun à toute la plateforme
const ROLE_PERMISSIONS = {
  dashboard_read: ['dashboard'], matrix_read: ['matrix'], matrix_write: ['matrix'],
  partners_read: ['partners'], partners_write: ['partners'], activities_read: ['activities'], activities_write: ['activities'],
  indicators_read: ['indicators'], indicators_write: ['indicators'], exports: ['exports']
};
async function getRole(c) {
  const row = await c.env.DB.prepare('SELECT role, permissions_json, active FROM user_roles WHERE user_id=?').bind(c.get('user').id).first();
  if (!row || !row.active) return { role: 'utilisateur', permissions: {} };
  let permissions = {}; try { permissions = JSON.parse(row.permissions_json || '{}'); } catch {}
  return { role: row.role, permissions };
}
async function requirePermission(permission) {
  return async (c, next) => {
    const access = await getRole(c);
    if (access.role === 'admin') { c.set('access', access); return next(); }
    if (access.role !== 'utilisateur' || access.permissions[permission] !== true) return jsonError(c, 'Vous ne disposez pas des droits nécessaires.', 403);
    c.set('access', access); return next();
  };
}
function permissionForCollection(collection, mode='read') {
  if (collection === 'settings') return 'admin_only';
  const map = { partners:'partners', multi:'matrix', bi:'matrix', hors:'matrix', partenairesFiches:'partners', activites:'activities', indicateurs:'indicators' };
  const base = map[collection]; return base ? `${base}_${mode === 'write' ? 'write' : 'read'}` : 'admin_only';
}
async function checkCollectionAccess(c, collection, mode='read') {
  const permission = permissionForCollection(collection, mode);
  if (permission === 'admin_only') return (await getRole(c)).role === 'admin';
  const access = await getRole(c);
  return access.role === 'admin' || (access.role === 'utilisateur' && access.permissions[permission] === true);
}

app.get('/api/health', (c) => c.json({ ok: true, service: 'matrice-ptf-senegal-api', timestamp: new Date().toISOString() }));

app.post('/api/auth/login', async (c) => {
  await ensurePartnerAuthSchema(c.env.DB);
  await ensureCollaborationSchema(c.env.DB);
  let body;
  try { body = await c.req.json(); } catch { return jsonError(c, 'Corps JSON invalide.'); }
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  if (!username || !password || username.length > 80 || password.length > 200) return jsonError(c, 'Nom d’utilisateur ou mot de passe incorrect.', 401);

  const ipHash = await getRequestIpHash(c.req.raw);
  const attempts = await c.env.DB.prepare('SELECT failed_attempts, window_started_at, locked_until FROM login_attempts WHERE ip_hash = ?').bind(ipHash).first();
  if (attempts?.locked_until && new Date(attempts.locked_until + 'Z').getTime() > Date.now()) {
    return jsonError(c, 'Trop de tentatives. Réessayez dans quelques minutes.', 429);
  }

  const user = await c.env.DB.prepare('SELECT * FROM users WHERE LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?) ORDER BY CASE WHEN LOWER(username) = LOWER(?) THEN 0 ELSE 1 END LIMIT 1').bind(username, username, username).first();
  const candidateHash = user ? await hashPassword(password, user.password_salt, user.password_iterations) : await hashPassword(password, '00000000000000000000000000000000');
  const valid = Boolean(user && constantTimeEqual(candidateHash, user.password_hash));
  if (!valid) {
    const now = Date.now();
    const inWindow = attempts && now - new Date(attempts.window_started_at + 'Z').getTime() < 15 * 60 * 1000;
    const count = inWindow ? Number(attempts.failed_attempts) + 1 : 1;
    const windowStart = inWindow ? attempts.window_started_at : new Date().toISOString().slice(0, 19).replace('T', ' ');
    const lockUntil = count >= 5 ? new Date(now + 15 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ') : null;
    await c.env.DB.prepare(`INSERT INTO login_attempts (ip_hash, failed_attempts, window_started_at, locked_until)
      VALUES (?, ?, ?, ?) ON CONFLICT(ip_hash) DO UPDATE SET failed_attempts=excluded.failed_attempts,
      window_started_at=excluded.window_started_at, locked_until=excluded.locked_until`).bind(ipHash, count, windowStart, lockUntil).run();
    await writeAudit(c.env.DB, user?.id || null, 'login_failed', ipHash, { username });
    return jsonError(c, 'Nom d’utilisateur ou mot de passe incorrect.', 401);
  }

  await c.env.DB.prepare('DELETE FROM sessions WHERE expires_at <= datetime(\'now\')').run();
  await c.env.DB.prepare('DELETE FROM login_attempts WHERE ip_hash = ?').bind(ipHash).run();
  const token = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const tokenHash = await sha256Hex(token);
  const expiresAt = new Date(Date.now() + SESSION_DURATION_MS).toISOString().slice(0, 19).replace('T', ' ');
  await c.env.DB.prepare('INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)')
    .bind(crypto.randomUUID(), user.id, tokenHash, expiresAt).run();
  await c.env.DB.prepare('UPDATE users SET last_login_at = datetime(\'now\'), updated_at = datetime(\'now\') WHERE id = ?').bind(user.id).run();
  await writeAudit(c.env.DB, user.id, 'login_success', ipHash);
  setSessionCookie(c, token, SESSION_DURATION_MS / 1000);
  return c.json({ ok: true, user: safeUser(user) });
});

app.get('/api/auth/me', requireAuth, (c) => c.json({ ok: true, user: safeUser(c.get('user')) }));
app.post('/api/auth/logout', requireAuth, async (c) => {
  const token = readCookie(c.req.raw, cookieName(c.req.raw));
  if (token) await c.env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256Hex(token)).run();
  await writeAudit(c.env.DB, c.get('user').id, 'logout', await getRequestIpHash(c.req.raw));
  clearSessionCookie(c);
  return c.json({ ok: true });
});

app.put('/api/profile', requireAuth, requirePasswordUpdated, async (c) => {
  let body; try { body = await c.req.json(); } catch { return jsonError(c, 'Corps JSON invalide.'); }
  const username = String(body.username || '').trim();
  if (!username || username.length > 80) return jsonError(c, 'Le nom d’utilisateur est obligatoire (80 caractères maximum).');
  const clean = {
    firstName: String(body.firstName || '').trim().slice(0, 100), lastName: String(body.lastName || '').trim().slice(0, 100),
    ministry: String(body.ministry || '').trim().slice(0, 180), department: String(body.department || '').trim().slice(0, 180),
    position: String(body.position || '').trim().slice(0, 180), phone: String(body.phone || '').trim().slice(0, 50),
    email: String(body.email || '').trim().slice(0, 180)
  };
  try {
    await c.env.DB.prepare(`UPDATE users SET username=?, first_name=?, last_name=?, ministry=?, department=?, position=?, phone=?, email=?, updated_at=datetime('now') WHERE id=?`)
      .bind(username, clean.firstName, clean.lastName, clean.ministry, clean.department, clean.position, clean.phone, clean.email, c.get('user').id).run();
  } catch (error) {
    if (String(error).toLowerCase().includes('unique')) return jsonError(c, 'Ce nom d’utilisateur est déjà utilisé.', 409);
    throw error;
  }
  await writeAudit(c.env.DB, c.get('user').id, 'profile_updated', await getRequestIpHash(c.req.raw));
  const refreshed = await c.env.DB.prepare('SELECT * FROM users WHERE id=?').bind(c.get('user').id).first();
  return c.json({ ok: true, user: safeUser(refreshed) });
});

app.post('/api/auth/change-password', requireAuth, async (c) => {
  let body; try { body = await c.req.json(); } catch { return jsonError(c, 'Corps JSON invalide.'); }
  const currentPassword = String(body.currentPassword || '');
  const newPassword = String(body.newPassword || '');
  if (newPassword.length < 10 || newPassword.length > 200) return jsonError(c, 'Le nouveau mot de passe doit contenir au moins 10 caractères.');
  const user = await c.env.DB.prepare('SELECT id, password_hash, password_salt, password_iterations FROM users WHERE id=?').bind(c.get('user').id).first();
  const currentHash = await hashPassword(currentPassword, user.password_salt, user.password_iterations);
  if (!constantTimeEqual(currentHash, user.password_hash)) return jsonError(c, 'Le mot de passe actuel est incorrect.', 401);
  const salt = randomHex(16); const hash = await hashPassword(newPassword, salt, PASSWORD_ITERATIONS);
  await c.env.DB.prepare(`UPDATE users SET password_hash=?, password_salt=?, password_iterations=?, must_change_password=0, updated_at=datetime('now') WHERE id=?`)
    .bind(hash, salt, PASSWORD_ITERATIONS, user.id).run();
  await c.env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(user.id).run();
  await writeAudit(c.env.DB, user.id, 'password_changed', await getRequestIpHash(c.req.raw));
  clearSessionCookie(c);
  return c.json({ ok: true, message: 'Mot de passe modifié. Reconnectez-vous.' });
});

async function readState(db, userId) {
  const result = await db.prepare('SELECT collection, record_id, payload FROM platform_records WHERE user_id=? ORDER BY collection, record_id').bind(userId).all();
  const state = { partners: [], multi: [], bi: [], hors: [], activites: [], partenairesFiches: [], indicateurs: {}, settings: {} };
  for (const row of result.results || []) {
    let payload; try { payload = JSON.parse(row.payload); } catch { continue; }
    if (ARRAY_COLLECTIONS.has(row.collection)) state[row.collection].push(payload);
    else if (row.collection === 'indicateurs') state.indicateurs = payload;
    else if (row.collection === 'settings') state.settings = payload;
  }
  return state;
}
function flattenState(state) {
  const records = [];
  for (const collection of ARRAY_COLLECTIONS) {
    const items = Array.isArray(state[collection]) ? state[collection] : [];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const id = String(item.id ?? crypto.randomUUID());
      records.push({ collection, id, payload: JSON.stringify({ ...item, id: item.id ?? id }) });
    }
  }
  for (const collection of ['indicateurs', 'settings']) {
    const item = state[collection];
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const clean = { ...item };
      if (collection === 'settings') { delete clean.password; delete clean.currentPassword; delete clean.newPassword; }
      records.push({ collection, id: 'main', payload: JSON.stringify(clean) });
    }
  }
  return records;
}

app.get('/api/state', requireAuth, requirePasswordUpdated, async (c) => {
  const state = await readState(c.env.DB, DATA_OWNER_ID);
  const access = await getRole(c);
  if (access.role !== 'admin') {
    if (!access.permissions.matrix_read && !access.permissions.exports) { state.partners=[]; state.multi=[]; state.bi=[]; state.hors=[]; }
    if (!access.permissions.partners_read && !access.permissions.exports) state.partenairesFiches=[];
    if (!access.permissions.activities_read && !access.permissions.exports) state.activites=[];
    if (!access.permissions.indicators_read && !access.permissions.exports) state.indicateurs={};
    state.settings={};
  }
  const hasData = Boolean((state.partners.length + state.activites.length + state.partenairesFiches.length + state.multi.length + state.bi.length + state.hors.length) || Object.keys(state.indicateurs).length || Object.keys(state.settings).length);
  return c.json({ ok: true, state: hasData ? state : null });
});

app.put('/api/state', requireAuth, requirePasswordUpdated, async (c) => {
  const raw = await c.req.text();
  if (encoder.encode(raw).length > MAX_STATE_BYTES) return jsonError(c, 'Sauvegarde trop volumineuse (limite 850 Ko).', 413);
  let state; try { state = JSON.parse(raw); } catch { return jsonError(c, 'État JSON invalide.'); }
  if (!state || typeof state !== 'object' || !Array.isArray(state.partners)) return jsonError(c, 'Structure des données invalide.');
  const access = await getRole(c);
  const userId = DATA_OWNER_ID;
  const existing = await readState(c.env.DB, userId);
  const merged = access.role === 'admin' ? state : {
    partners: access.permissions.matrix_write ? state.partners : existing.partners,
    multi: access.permissions.matrix_write ? state.multi : existing.multi, bi: access.permissions.matrix_write ? state.bi : existing.bi, hors: access.permissions.matrix_write ? state.hors : existing.hors,
    partenairesFiches: access.permissions.partners_write ? state.partenairesFiches : existing.partenairesFiches,
    activites: access.permissions.activities_write ? state.activites : existing.activites,
    indicateurs: access.permissions.indicators_write ? state.indicateurs : existing.indicateurs, settings: existing.settings
  };
  if (access.role !== 'admin' && !Object.values(access.permissions).some(Boolean)) return jsonError(c, 'Aucun droit de modification ne vous a été attribué.', 403);
  const records = flattenState(merged);
  if (records.length > MAX_RECORDS) return jsonError(c, `La sauvegarde dépasse la limite de ${MAX_RECORDS} enregistrements.`, 413);
  const statements = [c.env.DB.prepare('DELETE FROM platform_records WHERE user_id=?').bind(userId)];
  for (const record of records) {
    if (record.payload.length > 250_000) return jsonError(c, 'Un enregistrement dépasse la taille autorisée.', 413);
    statements.push(c.env.DB.prepare(`INSERT INTO platform_records (user_id, collection, record_id, payload, updated_at)
      VALUES (?, ?, ?, ?, datetime('now'))`).bind(userId, record.collection, record.id, record.payload));
  }
  await c.env.DB.batch(statements);
  return c.json({ ok: true, records: records.length, updatedAt: new Date().toISOString() });
});

// Endpoints REST génériques pour les collections. Ils utilisent les mêmes enregistrements PostgreSQL que /api/state.
app.get('/api/collections/:collection', requireAuth, requirePasswordUpdated, async (c) => {
  const collection = resolveCollection(c.req.param('collection'));
  if (!COLLECTIONS.has(collection)) return jsonError(c, 'Collection inconnue.', 404);
  if (!(await checkCollectionAccess(c, collection, 'read'))) return jsonError(c, 'Consultation non autorisée.', 403);
  if (collection === 'settings' || collection === 'indicateurs') {
    const row = await c.env.DB.prepare('SELECT payload FROM platform_records WHERE user_id=? AND collection=? AND record_id=\'main\'').bind(DATA_OWNER_ID, collection).first();
    return c.json({ ok: true, item: row ? JSON.parse(row.payload) : {} });
  }
  const rows = await c.env.DB.prepare('SELECT record_id, payload FROM platform_records WHERE user_id=? AND collection=? ORDER BY updated_at DESC').bind(DATA_OWNER_ID, collection).all();
  return c.json({ ok: true, items: (rows.results || []).map((row) => JSON.parse(row.payload)) });
});
app.put('/api/collections/:collection', requireAuth, requirePasswordUpdated, async (c) => {
  const collection = resolveCollection(c.req.param('collection'));
  if (!['settings', 'indicateurs'].includes(collection)) return jsonError(c, 'Utilisez POST pour ajouter un élément à cette collection.', 405);
  if (!(await checkCollectionAccess(c, collection, 'write'))) return jsonError(c, 'Modification non autorisée.', 403);
  let item; try { item = await c.req.json(); } catch { return jsonError(c, 'Corps JSON invalide.'); }
  if (!item || typeof item !== 'object' || Array.isArray(item)) return jsonError(c, 'Objet invalide.');
  const clean = { ...item };
  if (collection === 'settings') { delete clean.password; delete clean.currentPassword; delete clean.newPassword; }
  await c.env.DB.prepare(`INSERT INTO platform_records (user_id,collection,record_id,payload,updated_at) VALUES (?,?,?,?,datetime('now'))
    ON CONFLICT(user_id,collection,record_id) DO UPDATE SET payload=excluded.payload,updated_at=datetime('now')`)
    .bind(DATA_OWNER_ID, collection, 'main', JSON.stringify(clean)).run();
  return c.json({ ok: true, item: clean });
});

app.post('/api/collections/:collection', requireAuth, requirePasswordUpdated, async (c) => {
  const collection = resolveCollection(c.req.param('collection'));
  if (!ARRAY_COLLECTIONS.has(collection)) return jsonError(c, 'Cette collection se modifie via PUT.', 405);
  if (!(await checkCollectionAccess(c, collection, 'write'))) return jsonError(c, 'Modification non autorisée.', 403);
  let item; try { item = await c.req.json(); } catch { return jsonError(c, 'Corps JSON invalide.'); }
  if (!item || typeof item !== 'object' || Array.isArray(item)) return jsonError(c, 'Enregistrement invalide.');
  const id = String(item.id ?? crypto.randomUUID()); const payload = JSON.stringify({ ...item, id: item.id ?? id });
  await c.env.DB.prepare(`INSERT INTO platform_records (user_id,collection,record_id,payload,updated_at) VALUES (?,?,?,?,datetime('now'))
    ON CONFLICT(user_id,collection,record_id) DO UPDATE SET payload=excluded.payload,updated_at=datetime('now')`)
    .bind(DATA_OWNER_ID, collection, id, payload).run();
  return c.json({ ok: true, item: JSON.parse(payload) }, 201);
});
app.put('/api/collections/:collection/:id', requireAuth, requirePasswordUpdated, async (c) => {
  const collection = resolveCollection(c.req.param('collection')); const id = c.req.param('id');
  if (!COLLECTIONS.has(collection)) return jsonError(c, 'Collection inconnue.', 404);
  if (!(await checkCollectionAccess(c, collection, 'write'))) return jsonError(c, 'Modification non autorisée.', 403);
  let item; try { item = await c.req.json(); } catch { return jsonError(c, 'Corps JSON invalide.'); }
  const recordId = collection === 'settings' || collection === 'indicateurs' ? 'main' : id;
  const clean = { ...item, ...(recordId === 'main' ? {} : { id: item.id ?? recordId }) };
  if (collection === 'settings') { delete clean.password; delete clean.currentPassword; delete clean.newPassword; }
  await c.env.DB.prepare(`INSERT INTO platform_records (user_id,collection,record_id,payload,updated_at) VALUES (?,?,?,?,datetime('now'))
    ON CONFLICT(user_id,collection,record_id) DO UPDATE SET payload=excluded.payload,updated_at=datetime('now')`)
    .bind(DATA_OWNER_ID, collection, recordId, JSON.stringify(clean)).run();
  return c.json({ ok: true, item: clean });
});
app.delete('/api/collections/:collection/:id', requireAuth, requirePasswordUpdated, async (c) => {
  const collection = resolveCollection(c.req.param('collection')); const id = c.req.param('id');
  if (!ARRAY_COLLECTIONS.has(collection)) return jsonError(c, 'Suppression non autorisée pour cette collection.', 405);
  if (!(await checkCollectionAccess(c, collection, 'write'))) return jsonError(c, 'Suppression non autorisée.', 403);
  const result = await c.env.DB.prepare('DELETE FROM platform_records WHERE user_id=? AND collection=? AND record_id=?').bind(DATA_OWNER_ID, collection, id).run();
  return c.json({ ok: true, deleted: result.meta.changes > 0 });
});

function sanitizePermissions(input = {}) {
  const p = { dashboard_read: input.dashboard_read===true, matrix_read: input.matrix_read===true, matrix_write: input.matrix_write===true, partners_read: input.partners_read===true, partners_write: input.partners_write===true, activities_read: input.activities_read===true, activities_write: input.activities_write===true, indicators_read: input.indicators_read===true, indicators_write: input.indicators_write===true, exports: input.exports===true };
  if (p.matrix_write) p.matrix_read=true; if (p.partners_write) p.partners_read=true; if (p.activities_write) p.activities_read=true; if (p.indicators_write) p.indicators_read=true;
  return p;
}

// Gestion des comptes : uniquement administrateur. Le compte admin initial est protégé.
app.get('/api/admin/users', requireAuth, requirePasswordUpdated, async c => {
  if ((await getRole(c)).role !== 'admin') return jsonError(c, 'Réservé à l’administrateur.', 403);
  const { results=[] } = await c.env.DB.prepare(`SELECT u.id,u.username,u.first_name,u.last_name,u.position,u.email,COALESCE(r.role,CASE WHEN u.id='admin-root-001' THEN 'admin' ELSE 'utilisateur' END) role,COALESCE(r.permissions_json,'{}') permissions_json,COALESCE(r.active,1) active FROM users u LEFT JOIN user_roles r ON r.user_id=u.id ORDER BY u.username`).all();
  return c.json({ok:true,users:results.map(x=>({...x,permissions:(()=>{try{return JSON.parse(x.permissions_json)}catch{return {}}})(),permissions_json:undefined}))});
});
app.post('/api/admin/users', requireAuth, requirePasswordUpdated, async c => {
  if ((await getRole(c)).role !== 'admin') return jsonError(c, 'Réservé à l’administrateur.', 403);
  let b; try { b=await c.req.json(); } catch { return jsonError(c,'Corps JSON invalide.'); }
  const email=String(b.email||'').trim().toLowerCase(), password=String(b.password||'');
  const emailValid=/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length<=180;
  if (!emailValid || password.length<10 || password.length>200) return jsonError(c,'Adresse email invalide ou mot de passe inférieur à 10 caractères.');
  // L'adresse email devient le nom d'utilisateur unique du compte.
  const username=email;
  const salt=randomHex(16), hash=await hashPassword(password,salt,PASSWORD_ITERATIONS), id=crypto.randomUUID();
  try { await c.env.DB.prepare(`INSERT INTO users(id,username,password_hash,password_salt,password_iterations,first_name,last_name,position,email,must_change_password) VALUES(?,?,?,?,?,?,?,?,?,1)`).bind(id,username,hash,salt,PASSWORD_ITERATIONS,String(b.firstName||'').slice(0,100),String(b.lastName||'').slice(0,100),String(b.position||'').slice(0,160),email).run(); }
  catch (error) { console.error('Création utilisateur impossible:', error); return jsonError(c,'Cette adresse email est déjà utilisée ou le compte ne peut pas être créé.',409); }
  await c.env.DB.prepare(`INSERT INTO user_roles(user_id,role,permissions_json,active) VALUES(?,?,?,1)`).bind(id,'utilisateur',JSON.stringify(sanitizePermissions(b.permissions||{}))).run();
  await writeAudit(c.env.DB,c.get('user').id,'user_created',await getRequestIpHash(c.req.raw),{username});
  return c.json({ok:true,id,username},201);
});
app.put('/api/admin/users/:id', requireAuth, requirePasswordUpdated, async c => {
  if ((await getRole(c)).role !== 'admin') return jsonError(c, 'Réservé à l’administrateur.', 403);
  const id=c.req.param('id'); if(id==='admin-root-001') return jsonError(c,'Le compte administrateur principal ne peut pas être désactivé ici.',400);
  let b; try{b=await c.req.json()}catch{return jsonError(c,'Corps JSON invalide.');}
  const role=b.role==='admin'?'admin':'utilisateur', active=b.active===false?0:1, permissions=role==='admin'?{}:sanitizePermissions(b.permissions||{});
  const exists=await c.env.DB.prepare('SELECT id FROM users WHERE id=?').bind(id).first(); if(!exists)return jsonError(c,'Utilisateur introuvable.',404);
  const cur=await c.env.DB.prepare('SELECT role FROM user_roles WHERE user_id=?').bind(id).first(); if(cur?.role==='partenaire') return jsonError(c,'Gérez ce compte depuis « Comptes partenaires ».',400);
  if (typeof b.position === 'string') await c.env.DB.prepare('UPDATE users SET position=? WHERE id=?').bind(b.position.trim().slice(0,160),id).run();
  await c.env.DB.prepare(`INSERT INTO user_roles(user_id,role,permissions_json,active,updated_at) VALUES(?,?,?,?,datetime('now')) ON CONFLICT(user_id) DO UPDATE SET role=excluded.role,permissions_json=excluded.permissions_json,active=excluded.active,updated_at=datetime('now')`).bind(id,role,JSON.stringify(permissions),active).run();
  if(!active) await c.env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(id).run();
  await writeAudit(c.env.DB,c.get('user').id,'user_permissions_updated',await getRequestIpHash(c.req.raw),{target:id,role,active});
  return c.json({ok:true});
});
// Formulaire de contact public : les messages sont conservés dans Neon et consultables par l'administrateur.
app.post('/api/public/contact', async c => {
  let b; try { b = await c.req.json(); } catch { return jsonError(c, 'Formulaire invalide.'); }
  if (String(b.website || '').trim()) return c.json({ ok: true, message: 'Votre message a été envoyé.' }, 201); // honeypot anti-robot
  const firstName = String(b.firstName || '').trim();
  const lastName = String(b.lastName || '').trim();
  const email = String(b.email || '').trim().toLowerCase();
  const contact = String(b.contact || '').trim();
  const message = String(b.message || '').trim();
  if (!firstName || !lastName || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !contact || !message) return jsonError(c, 'Veuillez renseigner tous les champs obligatoires avec une adresse email valide.');
  if (firstName.length > 100 || lastName.length > 100 || email.length > 180 || contact.length > 60 || message.length > 5000) return jsonError(c, 'Un champ dépasse la longueur autorisée.');
  const id = crypto.randomUUID();
  await c.env.DB.prepare(`INSERT INTO contact_messages (id, first_name, last_name, email, contact, message, status) VALUES (?, ?, ?, ?, ?, ?, 'nouveau')`)
    .bind(id, firstName, lastName, email, contact, message).run();
  return c.json({ ok: true, message: 'Votre message a bien été transmis à l’administration.' }, 201);
});
app.get('/api/admin/contact-messages', requireAuth, requirePasswordUpdated, async c => {
  if ((await getRole(c)).role !== 'admin') return jsonError(c, 'Réservé à l’administrateur.', 403);
  const { results = [] } = await c.env.DB.prepare(`SELECT id, first_name, last_name, email, contact, message, status, created_at FROM contact_messages ORDER BY created_at DESC LIMIT 300`).all();
  return c.json({ ok: true, messages: results });
});
app.patch('/api/admin/contact-messages/:id', requireAuth, requirePasswordUpdated, async c => {
  if ((await getRole(c)).role !== 'admin') return jsonError(c, 'Réservé à l’administrateur.', 403);
  let b; try { b = await c.req.json(); } catch { return jsonError(c, 'Corps JSON invalide.'); }
  const status = ['nouveau', 'lu', 'traite'].includes(b.status) ? b.status : null;
  if (!status) return jsonError(c, 'Statut de message invalide.');
  await c.env.DB.prepare(`UPDATE contact_messages SET status=?, updated_at=NOW()::timestamp::text WHERE id=?`).bind(status, c.req.param('id')).run();
  return c.json({ ok: true });
});

app.get('/api/public/showcase', async c => {
  const {results=[]}=await c.env.DB.prepare(`SELECT id,content_type,title,summary,payload_json,published_at FROM public_publications WHERE is_published=1 ORDER BY published_at DESC`).all();
  const items=results.map(r=>{let payload={};try{payload=JSON.parse(r.payload_json||'{}')}catch{}return {...r,payload,payload_json:undefined}});
  const count=t=>items.filter(x=>x.content_type===t).length;
  return c.json({ok:true,title:'Matrice Partenaire et PTF Sénégal',stats:{partenaires:count('partner'),activites:count('activity'),plansAction:count('action_plan'),realisations:count('achievement')},items});
});
app.get('/api/admin/publications', requireAuth, requirePasswordUpdated, async c=>{
  if((await getRole(c)).role!=='admin')return jsonError(c,'Réservé à l’administrateur.',403);
  const {results=[]}=await c.env.DB.prepare('SELECT id,content_type,title,summary,is_published,published_at FROM public_publications ORDER BY updated_at DESC').all();
  return c.json({ok:true,items:results});
});
app.post('/api/admin/publications', requireAuth, requirePasswordUpdated, async c=>{
  if((await getRole(c)).role!=='admin')return jsonError(c,'Réservé à l’administrateur.',403);
  let b;try{b=await c.req.json()}catch{return jsonError(c,'Corps JSON invalide.');}
  const types=['presentation','partner','activity','action_plan','achievement','statistic'];
  if(!types.includes(b.content_type)||!String(b.title||'').trim())return jsonError(c,'Type ou titre invalide.');
  const allowed=['name','category','country','domain','axis','zone','activity','startDate','endDate','status','budgetPublic','deliverables','beneficiaries','region','urban','rural','value','unit','year','description'];
  const payload=Object.fromEntries(Object.entries(b.payload||{}).filter(([k,v])=>allowed.includes(k)&&['string','number','boolean'].includes(typeof v)).map(([k,v])=>[k,typeof v==='string'?v.slice(0,1000):v]));
  const id=crypto.randomUUID();await c.env.DB.prepare(`INSERT INTO public_publications(id,content_type,title,summary,payload_json,is_published,published_by,published_at) VALUES(?,?,?,?,?,1,?,datetime('now'))`).bind(id,b.content_type,String(b.title).slice(0,180),String(b.summary||'').slice(0,1500),JSON.stringify(payload),c.get('user').id).run();
  return c.json({ok:true,id},201);
});
app.patch('/api/admin/publications/:id', requireAuth, requirePasswordUpdated, async c=>{
  if((await getRole(c)).role!=='admin')return jsonError(c,'Réservé à l’administrateur.',403);
  const b=await c.req.json();const published=b.is_published===true?1:0;
  await c.env.DB.prepare(`UPDATE public_publications SET is_published=?,updated_at=datetime('now') WHERE id=?`).bind(published,c.req.param('id')).run();return c.json({ok:true});
});


// --- Collaboration professionnelle V2 ---
async function collaborationAdmin(c) {
  const access = await getRole(c);
  return access.role === 'admin';
}
function validText(value, max=3000) { return String(value ?? '').trim().slice(0, max); }
async function notifyUser(db, userId, type, title, body, link='') {
  if (!userId) return;
  await db.prepare('INSERT INTO notifications (user_id, type, title, body, link) VALUES (?, ?, ?, ?, ?)')
    .bind(userId, type, title, body, link).run();
}

app.get('/api/collaboration/overview', requireAuth, requirePasswordUpdated, async c => {
  const db=c.env.DB, user=c.get('user'), admin=await collaborationAdmin(c);
  const tasks=admin
    ? await db.prepare("SELECT status, COUNT(*)::int AS count FROM tasks GROUP BY status").all()
    : await db.prepare("SELECT status, COUNT(*)::int AS count FROM tasks WHERE assigned_to=? OR created_by=? GROUP BY status").bind(user.id,user.id).all();
  const messages=await db.prepare('SELECT COUNT(*)::int AS count FROM internal_messages WHERE recipient_id=? AND read_at IS NULL').bind(user.id).first();
  const notifications=await db.prepare('SELECT COUNT(*)::int AS count FROM notifications WHERE user_id=? AND read_at IS NULL').bind(user.id).first();
  const pending=admin?await db.prepare("SELECT COUNT(*)::int AS count FROM tasks WHERE status='a_valider'").first():{count:0};
  return c.json({ok:true,tasks:tasks.results||[],unreadMessages:messages?.count||0,unreadNotifications:notifications?.count||0,pendingValidation:pending?.count||0});
});

app.get('/api/collaboration/tasks', requireAuth, requirePasswordUpdated, async c=>{
 const db=c.env.DB,user=c.get('user'),admin=await collaborationAdmin(c);
 const result=admin?await db.prepare('SELECT t.*, u.first_name AS assignee_first_name, u.last_name AS assignee_last_name FROM tasks t LEFT JOIN users u ON u.id=t.assigned_to ORDER BY t.created_at DESC LIMIT 300').all():await db.prepare('SELECT t.*, u.first_name AS assignee_first_name, u.last_name AS assignee_last_name FROM tasks t LEFT JOIN users u ON u.id=t.assigned_to WHERE t.assigned_to=? OR t.created_by=? ORDER BY t.created_at DESC LIMIT 300').bind(user.id,user.id).all();
 return c.json({ok:true,tasks:result.results||[]});
});
app.post('/api/collaboration/tasks', requireAuth, requirePasswordUpdated, async c=>{
 const db=c.env.DB,user=c.get('user'),admin=await collaborationAdmin(c); let b;try{b=await c.req.json()}catch{return jsonError(c,'Données invalides.');}
 const title=validText(b.title,180), assignee=validText(b.assigned_to,100); if(!title)return jsonError(c,'Le titre de la tâche est obligatoire.');
 if(!admin && assignee && assignee!==user.id)return jsonError(c,'Seul un administrateur peut attribuer une tâche à un autre utilisateur.',403);
 const assigned=admin?(assignee||user.id):user.id;
 const row=await db.prepare('INSERT INTO tasks (title, description, assigned_to, created_by, activity_ref, priority, status, start_date, due_date) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *')
 .bind(title,validText(b.description),assigned,user.id,validText(b.activity_ref,180),['basse','normale','haute','urgente'].includes(b.priority)?b.priority:'normale','a_faire',b.start_date||null,b.due_date||null).first();
 await notifyUser(db,assigned,'task_assigned','Nouvelle tâche',`Une tâche vous a été attribuée : ${title}`,'tasks');
 return c.json({ok:true,task:row},201);
});
app.patch('/api/collaboration/tasks/:id', requireAuth, requirePasswordUpdated, async c=>{
 const db=c.env.DB,user=c.get('user'),admin=await collaborationAdmin(c),id=c.req.param('id');let b;try{b=await c.req.json()}catch{return jsonError(c,'Données invalides.');}
 const task=await db.prepare('SELECT * FROM tasks WHERE id=?').bind(id).first();if(!task)return jsonError(c,'Tâche introuvable.',404);
 if(!admin && task.assigned_to!==user.id && task.created_by!==user.id)return jsonError(c,'Accès interdit.',403);
 let status=task.status;
 if(b.action==='submit'){if(task.assigned_to!==user.id&&!admin)return jsonError(c,'Seul le responsable peut soumettre le travail.',403);status='a_valider';}
 else if(b.action==='validate'){if(!admin)return jsonError(c,'Validation réservée à l’administrateur.',403);status='termine';}
 else if(b.action==='reject'){if(!admin)return jsonError(c,'Action réservée à l’administrateur.',403);status='en_cours';}
 else if(b.status && ['a_faire','en_cours','en_attente'].includes(b.status)){if(admin||task.assigned_to===user.id)status=b.status;else return jsonError(c,'Accès interdit.',403);}
 const comment=validText(b.comment,2000);
 const updated=await db.prepare("UPDATE tasks SET status=?, updated_at=NOW(), submitted_at=CASE WHEN ?='a_valider' THEN NOW() ELSE submitted_at END, validated_at=CASE WHEN ?='termine' THEN NOW() ELSE validated_at END WHERE id=? RETURNING *").bind(status,status,status,id).first();
 if(comment)await db.prepare('INSERT INTO task_comments (task_id,user_id,comment) VALUES (?,?,?)').bind(id,user.id,comment).run();
 const target=admin?task.assigned_to:task.created_by;
 if(target && target!==user.id)await notifyUser(db,target,'task_update','Mise à jour d’une tâche',`La tâche « ${task.title} » est maintenant : ${status}.`,'tasks');
 return c.json({ok:true,task:updated});
});
app.get('/api/collaboration/tasks/:id/comments',requireAuth,requirePasswordUpdated,async c=>{
 const db=c.env.DB,user=c.get('user'),admin=await collaborationAdmin(c),id=c.req.param('id');const task=await db.prepare('SELECT * FROM tasks WHERE id=?').bind(id).first();if(!task)return jsonError(c,'Tâche introuvable.',404);if(!admin&&task.assigned_to!==user.id&&task.created_by!==user.id)return jsonError(c,'Accès interdit.',403);
 const r=await db.prepare('SELECT tc.*,u.first_name,u.last_name FROM task_comments tc LEFT JOIN users u ON u.id=tc.user_id WHERE tc.task_id=? ORDER BY tc.created_at').bind(id).all();return c.json({ok:true,comments:r.results||[]});
});

app.get('/api/collaboration/messages',requireAuth,requirePasswordUpdated,async c=>{const db=c.env.DB,u=c.get('user');const r=await db.prepare('SELECT m.*,s.first_name AS sender_first_name,s.last_name AS sender_last_name,r.first_name AS recipient_first_name,r.last_name AS recipient_last_name FROM internal_messages m LEFT JOIN users s ON s.id=m.sender_id LEFT JOIN users r ON r.id=m.recipient_id WHERE m.sender_id=? OR m.recipient_id=? ORDER BY m.created_at DESC LIMIT 300').bind(u.id,u.id).all();return c.json({ok:true,messages:r.results||[]});});
app.post('/api/collaboration/messages',requireAuth,requirePasswordUpdated,async c=>{const db=c.env.DB,u=c.get('user');let b;try{b=await c.req.json()}catch{return jsonError(c,'Données invalides.');}const recipient=validText(b.recipient_id,100),subject=validText(b.subject,180),body=validText(b.body,5000);if(!recipient||!subject||!body)return jsonError(c,'Destinataire, objet et message sont obligatoires.');const exists=await db.prepare('SELECT id FROM users WHERE id=?').bind(recipient).first();if(!exists)return jsonError(c,'Destinataire introuvable.');const row=await db.prepare('INSERT INTO internal_messages (sender_id,recipient_id,subject,body) VALUES (?,?,?,?) RETURNING *').bind(u.id,recipient,subject,body).first();await notifyUser(db,recipient,'message','Nouveau message interne',`Vous avez reçu : ${subject}`,'messages');return c.json({ok:true,message:row},201);});
app.patch('/api/collaboration/messages/:id/read',requireAuth,requirePasswordUpdated,async c=>{const db=c.env.DB,u=c.get('user');const r=await db.prepare('UPDATE internal_messages SET read_at=NOW() WHERE id=? AND recipient_id=? RETURNING id').bind(c.req.param('id'),u.id).first();if(!r)return jsonError(c,'Message introuvable.',404);return c.json({ok:true});});

app.get('/api/collaboration/events',requireAuth,requirePasswordUpdated,async c=>{const db=c.env.DB,u=c.get('user'),admin=await collaborationAdmin(c);const r=admin?await db.prepare('SELECT * FROM calendar_events ORDER BY start_at LIMIT 300').all():await db.prepare("SELECT * FROM calendar_events WHERE visibility='all' OR owner_id=? ORDER BY start_at LIMIT 300").bind(u.id).all();return c.json({ok:true,events:r.results||[]});});
app.post('/api/collaboration/events',requireAuth,requirePasswordUpdated,async c=>{const db=c.env.DB,u=c.get('user');if(!(await collaborationAdmin(c)))return jsonError(c,'Création réservée à l’administrateur.',403);let b;try{b=await c.req.json()}catch{return jsonError(c,'Données invalides.');}const title=validText(b.title,180);if(!title||!b.start_at||!b.end_at)return jsonError(c,'Titre, début et fin sont obligatoires.');const r=await db.prepare('INSERT INTO calendar_events (title,description,start_at,end_at,location,created_by,owner_id,visibility) VALUES (?,?,?,?,?,?,?,?) RETURNING *').bind(title,validText(b.description),b.start_at,b.end_at,validText(b.location,250),u.id,b.owner_id||null,b.visibility==='private'?'private':'all').first();return c.json({ok:true,event:r},201);});
app.get('/api/collaboration/notifications',requireAuth,requirePasswordUpdated,async c=>{const db=c.env.DB,u=c.get('user');const r=await db.prepare('SELECT * FROM notifications WHERE user_id=? ORDER BY created_at DESC LIMIT 100').bind(u.id).all();return c.json({ok:true,notifications:r.results||[]});});
app.patch('/api/collaboration/notifications/:id/read',requireAuth,requirePasswordUpdated,async c=>{const db=c.env.DB,u=c.get('user');await db.prepare('UPDATE notifications SET read_at=NOW() WHERE id=? AND user_id=?').bind(c.req.param('id'),u.id).run();return c.json({ok:true});});

app.all('/api/*', (c) => c.json({ ok: false, error: 'Route API introuvable.' }, 404));
app.notFound((c) => c.json({ ok: false, error: 'Ressource introuvable.' }, 404));
app.onError((error, c) => {
  console.error('Erreur API', error);
  return c.json({ ok: false, error: 'Une erreur interne est survenue.' }, 500);
});


// ================= V3 : PARTENAIRES =================
const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
async function readCollectionItems(db, collection) {
  const rows = await db.prepare('SELECT payload FROM platform_records WHERE user_id=? AND collection=?').bind(DATA_OWNER_ID, collection).all();
  return (rows.results || []).map((r) => { try { return JSON.parse(r.payload); } catch { return null; } }).filter(Boolean);
}
const needAdmin = async (c) => (await getRole(c)).role === 'admin';

app.get('/api/admin/partner-directory', requireAuth, requirePasswordUpdated, async (c) => {
  if (!(await needAdmin(c))) return jsonError(c, 'Réservé à l’administrateur.', 403);
  const fiches = await readCollectionItems(c.env.DB, 'partenairesFiches');
  return c.json({ ok: true, items: fiches.filter((f) => f.nom).map((f) => ({ id: String(f.id), nom: f.nom })) });
});
app.get('/api/admin/partner-accounts', requireAuth, requirePasswordUpdated, async (c) => {
  if (!(await needAdmin(c))) return jsonError(c, 'Réservé à l’administrateur.', 403);
  const { results = [] } = await c.env.DB.prepare(`SELECT u.id,u.username,u.partner_id,u.partner_name,u.last_login_at,u.updated_at,r.active FROM users u JOIN user_roles r ON r.user_id=u.id WHERE r.role='partenaire' ORDER BY u.username`).all();
  return c.json({ ok: true, items: results });
});
app.post('/api/admin/partner-accounts', requireAuth, requirePasswordUpdated, async (c) => {
  if (!(await needAdmin(c))) return jsonError(c, 'Réservé à l’administrateur.', 403);
  let b; try { b = await c.req.json(); } catch { return jsonError(c, 'Corps JSON invalide.'); }
  const fiches = await readCollectionItems(c.env.DB, 'partenairesFiches');
  const fiche = fiches.find((f) => String(f.id) === String(b.ficheId));
  if (!fiche || !String(fiche.nom || '').trim()) return jsonError(c, 'Fiche partenaire introuvable.', 404);
  const name = String(fiche.nom).trim().slice(0, 80);
  const id = crypto.randomUUID(), salt = randomHex(16);
  const hash = await hashPassword(name.toUpperCase(), salt, PASSWORD_ITERATIONS);
  try {
    await c.env.DB.prepare('INSERT INTO users(id,username,password_hash,password_salt,password_iterations,position,must_change_password,partner_id,partner_name) VALUES(?,?,?,?,?,?,1,?,?)')
      .bind(id, name, hash, salt, PASSWORD_ITERATIONS, 'Partenaire', String(fiche.id), name).run();
  } catch (e) { console.error(e); return jsonError(c, 'Un compte existe déjà pour ce partenaire ou ce nom est déjà utilisé.', 409); }
  await c.env.DB.prepare("INSERT INTO user_roles(user_id,role,permissions_json,active) VALUES(?,?,?,1)").bind(id, 'partenaire', '{}').run();
  await writeAudit(c.env.DB, c.get('user').id, 'partner_account_created', await getRequestIpHash(c.req.raw), { partner: name });
  return c.json({ ok: true, id, username: name }, 201);
});
async function partnerTarget(c) {
  const row = await c.env.DB.prepare("SELECT u.id,u.partner_name,r.active FROM users u JOIN user_roles r ON r.user_id=u.id WHERE u.id=? AND r.role='partenaire'").bind(c.req.param('id')).first();
  return row;
}
app.post('/api/admin/partner-accounts/:id/reset-password', requireAuth, requirePasswordUpdated, async (c) => {
  if (!(await needAdmin(c))) return jsonError(c, 'Réservé à l’administrateur.', 403);
  const t = await partnerTarget(c); if (!t) return jsonError(c, 'Compte partenaire introuvable.', 404);
  const salt = randomHex(16), hash = await hashPassword(String(t.partner_name).toUpperCase(), salt, PASSWORD_ITERATIONS);
  await c.env.DB.prepare("UPDATE users SET password_hash=?,password_salt=?,password_iterations=?,must_change_password=1,updated_at=datetime('now') WHERE id=?").bind(hash, salt, PASSWORD_ITERATIONS, t.id).run();
  await c.env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(t.id).run();
  await writeAudit(c.env.DB, c.get('user').id, 'partner_password_reset', await getRequestIpHash(c.req.raw), { target: t.id });
  return c.json({ ok: true });
});
app.post('/api/admin/partner-accounts/:id/toggle', requireAuth, requirePasswordUpdated, async (c) => {
  if (!(await needAdmin(c))) return jsonError(c, 'Réservé à l’administrateur.', 403);
  const t = await partnerTarget(c); if (!t) return jsonError(c, 'Compte partenaire introuvable.', 404);
  const active = Number(t.active) ? 0 : 1;
  await c.env.DB.prepare("UPDATE user_roles SET active=?,updated_at=datetime('now') WHERE user_id=?").bind(active, t.id).run();
  if (!active) await c.env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(t.id).run();
  await writeAudit(c.env.DB, c.get('user').id, 'partner_account_toggled', await getRequestIpHash(c.req.raw), { target: t.id, active });
  return c.json({ ok: true, active: Boolean(active) });
});
// Données du partenaire connecté : le partenaire est TOUJOURS pris dans la session serveur.
app.get('/api/partner/data', requireAuth, requirePasswordUpdated, async (c) => {
  const u = c.get('user');
  if (u.role !== 'partenaire' || !u.partner_id) return jsonError(c, 'Réservé au profil Partenaire.', 403);
  const me = norm(u.partner_name);
  const fiches = (await readCollectionItems(c.env.DB, 'partenairesFiches')).filter((f) => String(f.id) === String(u.partner_id) || norm(f.nom) === me);
  const activites = (await readCollectionItems(c.env.DB, 'activites'))
    .filter((a) => String(a.partenaire || '').split('|').some((p) => norm(p) === me))
    .map((a) => ({ id: a.id, nom: a.nom, axe: a.axe, budget: a.budget, contribution: a.contribution, dateDebut: a.dateDebut, dateFin: a.dateFin, objectifs: a.objectifs, zone: a.zone, execution: a.execution, livrables: a.livrables, respectDelais: a.respectDelais, partenaire: u.partner_name }));
  const safeFiches = fiches.map((f) => ({ id: f.id, nom: f.nom, categorie: f.categorie, pays: f.pays, axe: f.axe, secteur: f.secteur, dateDebut: f.dateDebut, dateFin: f.dateFin, zone: f.zone, typeContribution: f.typeContribution, financement: f.financement, montant: f.montant, typeLivrable: f.typeLivrable }));
  return c.json({ ok: true, partner: { id: u.partner_id, nom: u.partner_name }, fiches: safeFiches, activites });
});

export default app;
