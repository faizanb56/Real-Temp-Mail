// Mail providers (server-side, CORS ka masla nahi):
//  - temp.tf style domains: gmail.com / outlook.com / hotmail.com / high.edu.pl
//    random plus/dot alias address banta hai, custom name NAHI chalta.
//  - custom-name domains (tempmail.plus): name@fexpost.com waghera,
//    address khud kaam karta hai, koi account create nahi hota.
// Provider ka naam API response mein generic rakha hai (domain hi pehchan hai),
// internal value sirf routing ke liye hai.

const ALIAS_DOMAINS = {
  'gmail.com': { provider: 'alias', upstream: 'gmail', styles: ['plus', 'dot', 'random'] },
  'outlook.com': { provider: 'alias', upstream: 'outlook', styles: ['plus'] },
  'hotmail.com': { provider: 'alias', upstream: 'hotmail', styles: ['plus'] },
  'high.edu.pl': { provider: 'alias', upstream: 'high.edu.pl', styles: ['random'] },
};
const CUSTOM_DOMAINS = ['fexpost.com', 'mailto.plus', 'fexbox.org', 'mailbox.in.ua', 'rover.info', 'chitthi.in', 'fextemp.com', 'any.pink', 'merepost.com'];

function domainsList() {
  const out = [];
  for (const [domain, cfg] of Object.entries(ALIAS_DOMAINS)) {
    out.push({ domain, type: 'alias', custom_name: false, styles: cfg.styles });
  }
  for (const domain of CUSTOM_DOMAINS) {
    out.push({ domain, type: 'custom', custom_name: true, styles: ['custom'] });
  }
  return out;
}

function providerForEmail(email, hint) {
  if (hint) return hint;
  const domain = String(email || '').split('@')[1] || '';
  if (ALIAS_DOMAINS[domain]) return 'alias';
  if (CUSTOM_DOMAINS.includes(domain)) return 'custom';
  return 'alias';
}

async function fetchJSON(url, opts, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms || 15000);
  try {
    const r = await fetch(url, Object.assign({ signal: ctrl.signal, headers: { Accept: 'application/json' } }, opts || {}));
    const text = await r.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { /* non-json */ }
    return { ok: r.ok, status: r.status, data, text };
  } finally { clearTimeout(t); }
}

function stripHtml(h) {
  let s = String(h || '');
  s = s.replace(/<style[\s\S]*?<\/style>/gi, ' ');
  s = s.replace(/<script[\s\S]*?<\/script>/gi, ' ');
  s = s.replace(/<head[\s\S]*?<\/head>/gi, ' ');
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<[^>]*>/g, ' ');
  s = s.replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<')
       .replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#0?39;/g, "'").replace(/&apos;/gi, "'");
  return s.replace(/\s+/g, ' ').trim();
}

// OTP extract: label wala pehle, phir letter+digit mix, phir 4-8 digits
function extractOtp(text) {
  const t = String(text || '');
  let m = t.match(/\b(?:otp|verification\s*code|verify\s*code|security\s*code|code|pin)(?:\s+is)?[\s:：\-]*([A-Za-z0-9]{4,8})/i);
  if (m && (/\d/.test(m[1]) || /^[A-Z]{4,8}$/.test(m[1]))) return m[1];
  m = t.match(/\b(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{4,8}\b/);
  if (m) return m[0];
  m = t.match(/\b\d{4,8}\b/);
  return m ? m[0] : null;
}

function normalizeMessage(m) {
  const bodyText = m.body_text != null ? m.body_text : stripHtml(m.body_html || m.body || '');
  const otp = extractOtp((m.subject || '') + ' ' + bodyText.slice(0, 1000));
  return {
    id: String(m.id),
    from: m.from || '',
    to: m.to || '',
    subject: m.subject || '(No Subject)',
    preview: bodyText.slice(0, 160),
    body_text: bodyText.slice(0, 50000),
    body_html: m.body_html ? String(m.body_html).slice(0, 50000) : null,
    date: m.date || new Date().toISOString(),
    otp: otp || null,
    attachments: m.attachments || [],
  };
}

// Naya email banao. opts: {domain, custom_name, style}
// Returns {email, provider, domain, custom_name_supported, note?}
async function createEmail(opts) {
  opts = opts || {};
  let domain = String(opts.domain || '').toLowerCase().trim();
  const customName = String(opts.custom_name || opts.name || '').toLowerCase().replace(/[^a-z0-9._-]/g, '');
  const style = String(opts.style || '').toLowerCase();

  // Custom name manga hai aur domain custom wala hai (ya domain diya hi nahi)
  if (customName && (!domain || CUSTOM_DOMAINS.includes(domain))) {
    domain = domain || CUSTOM_DOMAINS[0];
    const email = customName + '@' + domain;
    // Inbox check karke confirm karo address live hai
    const res = await fetchJSON('https://tempmail.plus/api/mails?email=' + encodeURIComponent(email));
    if (!res.ok || !res.data || res.data.result === false) throw new Error('custom domain inbox check fail HTTP ' + res.status);
    return { email, provider: 'custom', domain, custom_name_supported: true };
  }
  if (domain && CUSTOM_DOMAINS.includes(domain)) {
    const local = customName || Math.random().toString(36).slice(2, 12);
    const email = local + '@' + domain;
    const res = await fetchJSON('https://tempmail.plus/api/mails?email=' + encodeURIComponent(email));
    if (!res.ok || !res.data || res.data.result === false) throw new Error('custom domain inbox check fail HTTP ' + res.status);
    return { email, provider: 'custom', domain, custom_name_supported: true };
  }

  // Alias domains (gmail/outlook/hotmail/high.edu.pl) — random address
  if (!domain) {
    const keys = Object.keys(ALIAS_DOMAINS);
    domain = keys[Math.floor(Math.random() * keys.length)];
  }
  const cfg = ALIAS_DOMAINS[domain];
  if (!cfg) throw new Error('unknown domain: ' + domain + ' (GET /api/v1/domains se list lo)');
  let dot = '1', plus = '1';
  if (domain === 'gmail.com') {
    if (style === 'dot') { dot = '1'; plus = '0'; }
    else if (style === 'plus') { dot = '0'; plus = '1'; }
  } else { dot = '0'; plus = '1'; }
  const q = 'providers=' + encodeURIComponent(cfg.upstream) + '&dot=' + dot + '&plus=' + plus + '&_t=' + Date.now();
  const res = await fetchJSON('https://temp.tf/api/account?' + q);
  if (!res.ok || !res.data || !res.data.email) throw new Error('email create fail HTTP ' + res.status);
  const out = { email: String(res.data.email).toLowerCase(), provider: 'alias', domain: String(res.data.email).split('@')[1], custom_name_supported: false };
  if (customName) out.note = domain + ' par custom name nahi chalta, random address bana hai. Custom name ke liye fexpost.com jaisa domain use karo.';
  return out;
}

// Inbox lao (refresh = yehi dobara call). Returns normalized messages[]
async function fetchInbox(email, providerHint) {
  email = String(email).toLowerCase();
  const provider = providerForEmail(email, providerHint);
  if (provider === 'custom') {
    const res = await fetchJSON('https://tempmail.plus/api/mails?email=' + encodeURIComponent(email));
    if (!res.ok || !res.data) throw new Error('inbox fail HTTP ' + res.status);
    if (res.data.result === false) throw new Error('inbox fail: provider ne mana kiya');
    const list = res.data.mail_list || [];
    const out = [];
    for (const m of list.slice(0, 20)) {
      // Detail se full body lao (list mein body nahi hota)
      let detail = null;
      try {
        const d = await fetchJSON('https://tempmail.plus/api/mails/' + encodeURIComponent(m.mail_id) + '?email=' + encodeURIComponent(email));
        if (d.ok && d.data) detail = d.data;
      } catch (e) { /* list wala data hi use hoga */ }
      out.push(normalizeMessage({
        id: m.mail_id,
        from: m.from_mail || m.from_name || '',
        to: email,
        subject: m.subject,
        date: m.time || m.date,
        body_text: detail ? (detail.text || stripHtml(detail.html || '')) : '',
        body_html: detail ? (detail.html || null) : null,
        attachments: (detail && detail.attachments) || [],
      }));
    }
    return { provider, messages: out };
  }
  // alias provider: check endpoint full body deta hai
  const res = await fetchJSON('https://temp.tf/api/check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ email }),
  });
  if (!res.ok || !res.data) throw new Error('inbox fail HTTP ' + res.status + ' (address provider se issue hua hona chahiye)');
  const out = (res.data.data || []).map(m => {
    const isHtml = String(m.bodyContentType || 'text').toLowerCase() === 'html';
    return normalizeMessage({
      id: m.id,
      from: m.from || '',
      to: email,
      subject: m.subject,
      date: m.date,
      body_text: stripHtml(m.body || ''),
      body_html: isHtml ? (m.body || null) : null,
      attachments: m.attachments || [],
    });
  });
  return { provider, messages: out };
}

module.exports = { ALIAS_DOMAINS, CUSTOM_DOMAINS, domainsList, providerForEmail, createEmail, fetchInbox, extractOtp, stripHtml };
