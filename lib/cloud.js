// Telegram user-id cloud storage.
// Priority: Vercel KV / Upstash Redis (private, recommended)
//        -> Vercel Blob (hashed pathname)
//        -> in-memory fallback (EPHEMERAL: cold start par data ja sakta hai;
//           production ke liye Vercel dashboard se KV/Upstash connect karo,
//           env vars KV_REST_API_URL + KV_REST_API_TOKEN auto set ho jayenge)
const crypto = require('crypto');

const memory = global.__rtmCloudMemory || (global.__rtmCloudMemory = new Map());

function kvConfig() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  return url && token ? { url: url.replace(/\/$/, ''), token } : null;
}
function blobToken() { return process.env.BLOB_READ_WRITE_TOKEN || null; }

function storageType() {
  if (kvConfig()) return 'vercel-kv-upstash';
  if (blobToken()) return 'vercel-blob';
  return 'memory-ephemeral';
}
function storagePersistent() { return storageType() !== 'memory-ephemeral'; }

const keyFor = (userId) => 'rtm:tg:' + userId;

async function kvCmd(cmd) {
  const { url, token } = kvConfig();
  const r = await fetch(url, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmd),
  });
  if (!r.ok) throw new Error('KV HTTP ' + r.status);
  const d = await r.json();
  return d.result;
}

// Blob pathname user-id se guess na ho: token ke saath hash
function blobPath(userId) {
  const h = crypto.createHash('sha256').update(userId + ':' + blobToken()).digest('hex');
  return 'rtm-cloud/' + h + '.json';
}
async function blobGet(userId) {
  const token = blobToken();
  const list = await fetch('https://blob.vercel-storage.com/?prefix=' + encodeURIComponent(blobPath(userId)), {
    headers: { Authorization: 'Bearer ' + token },
  });
  if (!list.ok) throw new Error('Blob list HTTP ' + list.status);
  const d = await list.json();
  const blob = (d.blobs || []).find(b => b.pathname === blobPath(userId));
  if (!blob) return null;
  const r = await fetch(blob.url + '?t=' + Date.now());
  if (!r.ok) return null;
  return await r.json();
}
async function blobPut(userId, data) {
  const token = blobToken();
  const r = await fetch('https://blob.vercel-storage.com/' + blobPath(userId), {
    method: 'PUT',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      'x-api-version': '7',
      'x-add-random-suffix': '0',
      'x-allow-overwrite': '1',
      'x-cache-control-max-age': '0',
    },
    body: JSON.stringify(data),
  });
  if (!r.ok) throw new Error('Blob put HTTP ' + r.status + ' ' + (await r.text()).slice(0, 200));
}
async function blobDel(userId) {
  const token = blobToken();
  const list = await fetch('https://blob.vercel-storage.com/?prefix=' + encodeURIComponent(blobPath(userId)), {
    headers: { Authorization: 'Bearer ' + token },
  });
  if (!list.ok) return;
  const d = await list.json();
  const urls = (d.blobs || []).map(b => b.url);
  if (!urls.length) return;
  await fetch('https://blob.vercel-storage.com/delete', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'x-api-version': '7' },
    body: JSON.stringify({ urls }),
  });
}

function emptyUser(userId) {
  const now = new Date().toISOString();
  return {
    telegram_user_id: String(userId),
    current_email: null,
    saved_emails: [],           // [{email, provider, domain, created_at, last_used_at}]
    emails: {},                 // email -> {provider, domain, created_at, updated_at, messages:[...]}
    settings: {},
    created_at: now,
    updated_at: now,
  };
}

async function getUser(userId) {
  userId = String(userId);
  let data = null;
  if (kvConfig()) {
    const raw = await kvCmd(['GET', keyFor(userId)]);
    data = raw ? JSON.parse(raw) : null;
  } else if (blobToken()) {
    data = await blobGet(userId);
  } else {
    data = memory.get(userId) || null;
  }
  return data || emptyUser(userId);
}

async function saveUser(data) {
  data.updated_at = new Date().toISOString();
  const userId = String(data.telegram_user_id);
  if (kvConfig()) {
    await kvCmd(['SET', keyFor(userId), JSON.stringify(data)]);
  } else if (blobToken()) {
    await blobPut(userId, data);
  } else {
    memory.set(userId, JSON.parse(JSON.stringify(data)));
  }
  return data;
}

async function deleteUser(userId) {
  userId = String(userId);
  if (kvConfig()) await kvCmd(['DEL', keyFor(userId)]);
  else if (blobToken()) await blobDel(userId);
  else memory.delete(userId);
}

const MAX_SAVED = 50;
const MAX_MESSAGES_PER_EMAIL = 50;

// Email ko user ke cloud mein save/current karo. Returns {user, saved_count}
function upsertEmail(user, email, provider) {
  email = String(email).toLowerCase();
  const now = new Date().toISOString();
  const domain = email.split('@')[1] || '';
  let row = user.saved_emails.find(s => s.email === email);
  if (!row) {
    row = { email, provider: provider || 'unknown', domain, created_at: now, last_used_at: now };
    user.saved_emails.unshift(row);
    if (user.saved_emails.length > MAX_SAVED) user.saved_emails = user.saved_emails.slice(0, MAX_SAVED);
  } else {
    row.last_used_at = now;
    if (provider) row.provider = provider;
  }
  if (!user.emails[email]) {
    user.emails[email] = { provider: provider || row.provider, domain, created_at: now, updated_at: now, messages: [] };
  } else if (provider) {
    user.emails[email].provider = provider;
  }
  user.current_email = email;
  return user;
}

// Fresh messages ko cloud mein merge karo (id se dedupe, newest first)
function mergeMessages(user, email, provider, fresh) {
  upsertEmail(user, email, provider);
  const box = user.emails[String(email).toLowerCase()];
  const byId = new Map(box.messages.map(m => [String(m.id), m]));
  let added = 0;
  for (const m of fresh || []) {
    const id = String(m.id);
    if (!byId.has(id)) added++;
    // naya version purane par (body aa gaya ho to update)
    byId.set(id, Object.assign({}, byId.get(id) || {}, m, { id }));
  }
  box.messages = [...byId.values()]
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
    .slice(0, MAX_MESSAGES_PER_EMAIL);
  box.updated_at = new Date().toISOString();
  return { user, messages: box.messages, added };
}

module.exports = { storageType, storagePersistent, getUser, saveUser, deleteUser, emptyUser, upsertEmail, mergeMessages, MAX_SAVED, MAX_MESSAGES_PER_EMAIL };
