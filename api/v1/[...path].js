// Real Temp Mail API v1 — Telegram bot ke liye
// Endpoints (7 core + cloud):
//  POST   /api/v1/email/new     naya email (random / custom name+domain)
//  GET    /api/v1/inbox         inbox + refresh (dobara call = refresh)
//  GET    /api/v1/message/:id   ek message full detail
//  DELETE /api/v1/email         cloud se email delete
//  GET    /api/v1/domains       domains list
//  GET    /api/v1/health        API + storage status
//  GET    /api/v1/otp           latest OTP extract
//  GET    /api/v1/cloud         Telegram user ka saved data
//  POST   /api/v1/cloud/save    existing email cloud mein save
// Auth: env TEMPMAIL_API_KEY set ho to header X-API-Key lazmi hai
//       (health/domains public). Telegram user: telegram_user_id
//       body/query/header X-Telegram-User-Id mein bhejo — usi ID ke
//       naam par saved emails + messages cloud mein save hote hain.
const cloud = require('../../lib/cloud');
const provider = require('../../lib/provider');

const hits = global.__rtmRate || (global.__rtmRate = new Map());
function rateLimited(key) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter(t => now - t < 60000);
  arr.push(now);
  hits.set(key, arr);
  return arr.length > 120; // 120 req/min per user/IP
}

function send(res, status, obj) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-API-Key, X-Telegram-User-Id');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string' && req.body) { try { return JSON.parse(req.body); } catch (e) { return {}; } }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try { return JSON.parse(raw); } catch (e) { return {}; }
}

function telegramUserId(req, body, query) {
  const v = (body && (body.telegram_user_id || body.user_id)) || query.telegram_user_id || query.user_id || req.headers['x-telegram-user-id'];
  if (v == null || v === '') return null;
  const s = String(v).trim();
  return /^\d{3,20}$/.test(s) ? s : 'INVALID';
}

function publicMessage(m, full) {
  if (full) return m;
  const { body_html, ...rest } = m;
  return rest;
}

module.exports = async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const parts = url.pathname.replace(/^\/api\/v1\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  const route = parts.join('/');
  const query = Object.fromEntries(url.searchParams.entries());
  const method = req.method || 'GET';

  if (method === 'OPTIONS') return send(res, 200, { success: true });

  const body = (method === 'POST' || method === 'DELETE' || method === 'PUT') ? await readBody(req) : {};
  const tgId = telegramUserId(req, body, query);
  const rateKey = tgId && tgId !== 'INVALID' ? 'tg:' + tgId : 'ip:' + (req.headers['x-forwarded-for'] || 'unknown');
  if (rateLimited(rateKey)) return send(res, 429, { success: false, error: 'rate limit: 120 requests/minute' });

  const apiKey = process.env.TEMPMAIL_API_KEY || process.env.API_KEY || null;
  const publicRoute = route === 'health' || route === 'domains';
  if (apiKey && !publicRoute && req.headers['x-api-key'] !== apiKey) {
    return send(res, 401, { success: false, error: 'X-API-Key header galat ya missing hai' });
  }
  if (tgId === 'INVALID') return send(res, 400, { success: false, error: 'telegram_user_id sirf digits hona chahiye' });

  try {
    // ---- GET /health ----
    if (route === 'health' && method === 'GET') {
      return send(res, 200, {
        success: true,
        service: 'Real Temp Mail API',
        version: 'v1',
        status: 'online',
        storage: cloud.storageType(),
        storage_persistent: cloud.storagePersistent(),
        storage_note: cloud.storagePersistent()
          ? 'Telegram cloud data Vercel storage mein save hota hai.'
          : 'WARNING: abhi memory fallback hai — Vercel dashboard se KV/Upstash connect karo warna cold start par cloud data ja sakta hai.',
        api_key_configured: !!apiKey,
        endpoints: ['POST /api/v1/email/new', 'GET /api/v1/inbox', 'GET /api/v1/message/:id', 'DELETE /api/v1/email', 'GET /api/v1/domains', 'GET /api/v1/health', 'GET /api/v1/otp', 'GET /api/v1/cloud', 'POST /api/v1/cloud/save'],
        time: new Date().toISOString(),
      });
    }

    // ---- GET /domains ----
    if (route === 'domains' && method === 'GET') {
      return send(res, 200, { success: true, domains: provider.domainsList() });
    }

    // ---- POST /email/new ----
    if (route === 'email/new' && method === 'POST') {
      const created = await provider.createEmail(body);
      let savedToCloud = false, savedCount = null;
      if (tgId) {
        const user = await cloud.getUser(tgId);
        cloud.upsertEmail(user, created.email, created.provider);
        await cloud.saveUser(user);
        savedToCloud = true;
        savedCount = user.saved_emails.length;
      }
      return send(res, 201, {
        success: true,
        email: created.email,
        provider_type: created.provider,
        domain: created.domain,
        custom_name_supported: created.custom_name_supported,
        note: created.note || null,
        telegram_user_id: tgId,
        saved_to_cloud: savedToCloud,
        saved_emails_count: savedCount,
        storage: cloud.storageType(),
      });
    }

    // ---- GET /inbox?email=&telegram_user_id=  (refresh = dobara call) ----
    if (route === 'inbox' && method === 'GET') {
      let email = String(query.email || '').toLowerCase();
      let user = null;
      if (tgId) user = await cloud.getUser(tgId);
      if (!email && user) email = user.current_email || '';
      if (!email) return send(res, 400, { success: false, error: 'email query param do, ya telegram_user_id do jiska current email save ho' });
      const hint = user && user.emails[email] ? user.emails[email].provider : null;
      const { provider: prov, messages } = await provider.fetchInbox(email, hint);
      let added = null, total = messages.length, all = messages;
      if (user) {
        const merged = cloud.mergeMessages(user, email, prov, messages);
        await cloud.saveUser(merged.user);
        added = merged.added;
        all = merged.messages;
        total = all.length;
      }
      const full = query.full === '1';
      return send(res, 200, {
        success: true,
        email,
        telegram_user_id: tgId,
        count: total,
        new_messages: added,
        messages: all.map(m => publicMessage(m, full)),
        refreshed_at: new Date().toISOString(),
        storage: cloud.storageType(),
      });
    }

    // ---- GET /message/:id?email=&telegram_user_id= ----
    if (parts[0] === 'message' && parts[1] && method === 'GET') {
      const id = String(parts[1]);
      let email = String(query.email || '').toLowerCase();
      let user = null;
      if (tgId) user = await cloud.getUser(tgId);
      if (!email && user) email = user.current_email || '';
      // Pehle cloud mein dhoondo (sab saved emails mein)
      if (user) {
        const boxes = email && user.emails[email] ? [[email, user.emails[email]]] : Object.entries(user.emails);
        for (const [addr, box] of boxes) {
          const found = (box.messages || []).find(m => String(m.id) === id);
          if (found) return send(res, 200, { success: true, email: addr, source: 'cloud', message: found });
        }
      }
      if (!email) return send(res, 400, { success: false, error: 'email query param do ya telegram_user_id' });
      const hint = user && user.emails[email] ? user.emails[email].provider : null;
      const { provider: prov, messages } = await provider.fetchInbox(email, hint);
      if (user) { cloud.mergeMessages(user, email, prov, messages); await cloud.saveUser(user); }
      const found = messages.find(m => String(m.id) === id);
      if (!found) return send(res, 404, { success: false, error: 'message nahi mila (id galat hai ya mail expire ho gaya)' });
      return send(res, 200, { success: true, email, source: 'provider', message: found });
    }

    // ---- GET /otp?email=&telegram_user_id= ----
    if (route === 'otp' && method === 'GET') {
      let email = String(query.email || '').toLowerCase();
      let user = null;
      if (tgId) user = await cloud.getUser(tgId);
      if (!email && user) email = user.current_email || '';
      if (!email) return send(res, 400, { success: false, error: 'email query param do, ya telegram_user_id do' });
      const hint = user && user.emails[email] ? user.emails[email].provider : null;
      const { provider: prov, messages } = await provider.fetchInbox(email, hint);
      let all = messages;
      if (user) {
        const merged = cloud.mergeMessages(user, email, prov, messages);
        await cloud.saveUser(merged.user);
        all = merged.messages;
      }
      const withOtp = all.find(m => m.otp);
      if (!withOtp) return send(res, 200, { success: true, email, otp: null, note: 'abhi tak koi OTP wala mail nahi aaya, thodi dair baad refresh karo' });
      return send(res, 200, {
        success: true, email, otp: withOtp.otp,
        from: withOtp.from, subject: withOtp.subject, date: withOtp.date, message_id: withOtp.id,
      });
    }

    // ---- DELETE /email  {telegram_user_id, email} ----
    if (route === 'email' && method === 'DELETE') {
      const email = String(body.email || query.email || '').toLowerCase();
      if (!tgId) return send(res, 400, { success: false, error: 'telegram_user_id lazmi hai (cloud se delete hoga)' });
      if (!email) return send(res, 400, { success: false, error: 'email do jo delete karna hai' });
      const user = await cloud.getUser(tgId);
      const before = user.saved_emails.length;
      user.saved_emails = user.saved_emails.filter(s => s.email !== email);
      delete user.emails[email];
      if (user.current_email === email) user.current_email = user.saved_emails[0] ? user.saved_emails[0].email : null;
      await cloud.saveUser(user);
      return send(res, 200, {
        success: true, deleted: email, was_saved: before !== user.saved_emails.length,
        current_email: user.current_email, saved_emails_count: user.saved_emails.length,
      });
    }

    // ---- GET /cloud?telegram_user_id=&full=1 ----
    if (route === 'cloud' && method === 'GET') {
      if (!tgId) return send(res, 400, { success: false, error: 'telegram_user_id lazmi hai' });
      const user = await cloud.getUser(tgId);
      const full = query.full === '1';
      const emails = {};
      for (const [addr, box] of Object.entries(user.emails)) {
        emails[addr] = full ? box : {
          provider: box.provider, domain: box.domain,
          created_at: box.created_at, updated_at: box.updated_at,
          messages_count: (box.messages || []).length,
        };
      }
      return send(res, 200, {
        success: true,
        telegram_user_id: tgId,
        current_email: user.current_email,
        saved_emails: user.saved_emails,
        saved_emails_count: user.saved_emails.length,
        max_saved: cloud.MAX_SAVED,
        emails,
        settings: user.settings || {},
        created_at: user.created_at,
        updated_at: user.updated_at,
        storage: cloud.storageType(),
        storage_persistent: cloud.storagePersistent(),
      });
    }

    // ---- POST /cloud/save {telegram_user_id, email} ----
    if (route === 'cloud/save' && method === 'POST') {
      const email = String(body.email || '').toLowerCase().trim();
      if (!tgId) return send(res, 400, { success: false, error: 'telegram_user_id lazmi hai' });
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return send(res, 400, { success: false, error: 'valid email do' });
      const user = await cloud.getUser(tgId);
      if (!user.saved_emails.some(s => s.email === email) && user.saved_emails.length >= cloud.MAX_SAVED) {
        return send(res, 400, { success: false, error: 'saved limit ' + cloud.MAX_SAVED + ' full hai, pehle koi delete karo' });
      }
      cloud.upsertEmail(user, email, provider.providerForEmail(email, body.provider));
      if (body.settings && typeof body.settings === 'object') user.settings = Object.assign({}, user.settings, body.settings);
      await cloud.saveUser(user);
      return send(res, 200, {
        success: true, email, current_email: user.current_email,
        saved_emails: user.saved_emails, saved_emails_count: user.saved_emails.length,
        storage: cloud.storageType(),
      });
    }

    return send(res, 404, {
      success: false,
      error: 'endpoint nahi mila: ' + method + ' /api/v1/' + route,
      endpoints: ['POST /api/v1/email/new', 'GET /api/v1/inbox', 'GET /api/v1/message/:id', 'DELETE /api/v1/email', 'GET /api/v1/domains', 'GET /api/v1/health', 'GET /api/v1/otp', 'GET /api/v1/cloud', 'POST /api/v1/cloud/save'],
      docs: '/docs',
    });
  } catch (err) {
    return send(res, 502, { success: false, error: String(err && err.message || err) });
  }
};
