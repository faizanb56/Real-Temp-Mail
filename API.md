# Real Temp Mail API v1 — Telegram Bot ke liye

Base URL: `https://realtempmail.vercel.app` (ya `https://tempmail.faizansuper1.tech`)
Docs page: `/docs`

Website par ab **login / create account nahi hai** — site direct khulti hai.
Telegram users ke liye **user-id based cloud mail** hai: har Telegram user ki
saved emails, current email aur messages uski `telegram_user_id` ke naam par
Vercel storage mein save hote hain.

## Setup (ek dafa, Vercel dashboard)

1. **Storage connect karo (lazmi production ke liye):**
   Vercel project → Storage → Create / Connect **KV (Upstash Redis)**.
   `KV_REST_API_URL` + `KV_REST_API_TOKEN` env vars auto set ho jayenge.
   (Alternative: Vercel Blob — `BLOB_READ_WRITE_TOKEN`.)
   Storage connect na ho to API memory fallback par chalegi aur
   `/api/v1/health` mein `storage_persistent: false` warning aayegi —
   cold start par cloud data ja sakta hai.
2. **API key set karo:** Project → Settings → Environment Variables →
   `TEMPMAIL_API_KEY` = apni secret key. Phir har request mein
   header `X-API-Key: <key>` bhejna lazmi hoga (health/domains public).
   Key bot ke server par rakho, user ko kabhi na dikhao.
3. Redeploy karo. `GET /api/v1/health` se check karo:
   `storage: "vercel-kv-upstash"`, `storage_persistent: true`,
   `api_key_configured: true`.

## Telegram bot flow

```
/new     -> POST /api/v1/email/new {telegram_user_id}          -> email user ko do
/custom  -> POST /api/v1/email/new {telegram_user_id, custom_name, domain:"fexpost.com"}
/inbox   -> GET  /api/v1/inbox?telegram_user_id=ID              -> current email ka inbox
            (refresh = yehi call dobara; naya mail aaye to bot bhej de)
/otp     -> GET  /api/v1/otp?telegram_user_id=ID                -> latest OTP
/saved   -> GET  /api/v1/cloud?telegram_user_id=ID              -> saved emails list
/delete  -> DELETE /api/v1/email {telegram_user_id, email}
```
Bot har 5–10 second inbox poll kar sakta hai; response mein
`new_messages` count aata hai, aur har message mein `otp` field ready milta hai.

Har request mein `telegram_user_id` bhejo (body, query, ya header
`X-Telegram-User-Id`). Bina ID ke email ban jayega lekin cloud mein save nahi hoga.

## Endpoints — total 7 core + 2 cloud = 9

### 1. POST /api/v1/email/new — naya email
Body:
```json
{ "telegram_user_id": 123456789 }
{ "telegram_user_id": 123456789, "domain": "gmail.com", "style": "plus" }
{ "telegram_user_id": 123456789, "custom_name": "faizan123", "domain": "fexpost.com" }
```
- `domain` na do to random alias domain (gmail/outlook/hotmail/high.edu.pl).
- gmail/outlook/hotmail/high.edu.pl par address random banta hai, custom name nahi chalta.
- Custom name ke liye custom domains: fexpost.com, mailto.plus, fexbox.org,
  mailbox.in.ua, rover.info, chitthi.in, fextemp.com, any.pink, merepost.com.
- Email user ke cloud mein save + current ban jata hai.
Response `201`: `{success, email, provider_type, domain, custom_name_supported, saved_to_cloud, saved_emails_count, storage}`

### 2. GET /api/v1/inbox — inbox / refresh
`GET /api/v1/inbox?telegram_user_id=ID` (current email) ya
`GET /api/v1/inbox?email=ADDR&telegram_user_id=ID`
Refresh ke liye yehi call dobara karo. Messages cloud mein merge/save hote hain.
`&full=1` se body_html bhi aata hai.
Response: `{success, email, count, new_messages, messages:[{id, from, subject, preview, body_text, date, otp, attachments}], refreshed_at}`

### 3. GET /api/v1/message/:id — ek message full detail
`GET /api/v1/message/12345?telegram_user_id=ID&email=ADDR`
Pehle cloud mein dhoondta hai, phir provider se.
Response: `{success, email, source: "cloud"|"provider", message:{id, from, to, subject, preview, body_text, body_html, date, otp, attachments}}`

### 4. DELETE /api/v1/email — cloud se email delete
Body: `{ "telegram_user_id": 123456789, "email": "x@fexpost.com" }`
Saved list + uske messages cloud se hat jate hain. Current tha to agla saved current ban jata hai.

### 5. GET /api/v1/domains — domains list
Har domain ke saath `type` (alias/custom), `custom_name` true/false, `styles`.

### 6. GET /api/v1/health — API status
`{success, status:"online", storage, storage_persistent, api_key_configured, endpoints}`

### 7. GET /api/v1/otp — latest OTP extract
`GET /api/v1/otp?telegram_user_id=ID` ya `?email=ADDR`
Response: `{success, email, otp, from, subject, date, message_id}` —
OTP na mile to `otp: null` + note.

### 8. GET /api/v1/cloud — user ka saved data
`GET /api/v1/cloud?telegram_user_id=ID` — current email, saved emails (max 50),
har email ke messages_count. `&full=1` se saare saved messages bhi.

### 9. POST /api/v1/cloud/save — existing email save karo
Body: `{ "telegram_user_id": 123456789, "email": "x@fexpost.com" }`
Email saved list mein add + current ban jata hai. `settings` object bhi bhej sakte ho.

## Cloud data (per Telegram user)

```json
{
  "telegram_user_id": "123456789",
  "current_email": "faizan123@fexpost.com",
  "saved_emails": [{ "email": "...", "provider": "custom|alias", "domain": "...", "created_at": "...", "last_used_at": "..." }],
  "emails": { "addr": { "provider": "...", "messages": [ ...max 50 ] } },
  "settings": {},
  "created_at": "...", "updated_at": "..."
}
```
Limits: saved emails max 50/user, messages max 50/email, rate limit 120 req/min/user.

## Bot example (Python)

```python
import requests
BASE = "https://realtempmail.vercel.app/api/v1"
H = {"X-API-Key": "TUMHARI_KEY"}

def new_email(tg_id):
    r = requests.post(f"{BASE}/email/new", json={"telegram_user_id": tg_id}, headers=H)
    return r.json()["email"]

def inbox(tg_id):
    r = requests.get(f"{BASE}/inbox", params={"telegram_user_id": tg_id}, headers=H)
    return r.json()  # messages + new_messages + har message mein otp

def otp(tg_id):
    r = requests.get(f"{BASE}/otp", params={"telegram_user_id": tg_id}, headers=H)
    return r.json()["otp"]
```

## Errors
`{success:false, error:"..."}` — 400 galat input, 401 API key galat,
404 message/endpoint nahi mila, 429 rate limit, 502 provider fail.
