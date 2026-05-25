# Ask an RN — Deployment Guide
## Railway + GitHub + Your Domain

---

## Step 1 — Create your GitHub repo

1. Go to github.com → New repository
2. Name it `ask-an-rn` (private recommended)
3. Don't initialize with a README
4. Copy the files from this folder into the repo:
   ```
   ask-an-rn/
   ├── server.js
   ├── package.json
   ├── railway.toml
   ├── schema.sql
   ├── .gitignore
   ├── .env.example
   └── public/
       ├── index.html         ← copy your main site here
       ├── client-chat.html
       └── rn-dashboard.html
   ```
5. Push to GitHub:
   ```bash
   git init
   git add .
   git commit -m "Initial commit"
   git branch -M main
   git remote add origin https://github.com/YOURUSERNAME/ask-an-rn.git
   git push -u origin main
   ```

---

## Step 2 — Create Railway project

1. Go to railway.app → New Project
2. Choose **Deploy from GitHub repo** → select `ask-an-rn`
3. Railway auto-detects Node.js and uses `railway.toml`

---

## Step 3 — Add Postgres database

1. In your Railway project → **+ New** → **Database** → **PostgreSQL**
2. Railway auto-sets `DATABASE_URL` in your environment
3. Open the Postgres plugin → **Query** tab
4. Paste the contents of `schema.sql` and run it
   (This creates the sessions, messages, and nurse_notes tables)

---

## Step 4 — Set environment variables

In Railway → your app service → **Variables** tab, add:

```
NODE_ENV=production
CLIENT_ORIGIN=https://yourdomain.com
SESSION_SECRET=<generate at https://generate-secret.vercel.app/64>
STRIPE_SECRET_KEY=sk_live_...
STRIPE_PUBLISHABLE_KEY=pk_live_...
STRIPE_WEBHOOK_SECRET=whsec_...
RATE_CENTS_PER_MINUTE=150
MIN_SESSION_CENTS=750
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_USER=your@gmail.com
SMTP_PASS=your_gmail_app_password
EMAIL_FROM=Ask an RN <your@gmail.com>
NURSE_DASHBOARD_PASSWORD=choose_a_strong_password
MAX_CONCURRENT_SESSIONS=5
```

DATABASE_URL is set automatically by Railway — do not add it manually.

---

## Step 5 — Set up Stripe

1. Go to dashboard.stripe.com → Developers → API Keys
   - Copy Secret Key → STRIPE_SECRET_KEY
   - Copy Publishable Key → STRIPE_PUBLISHABLE_KEY

2. Go to Developers → Webhooks → Add endpoint:
   - URL: `https://yourdomain.com/webhook/stripe`
   - Events to listen for:
     - `payment_intent.succeeded`
     - `payment_intent.payment_failed`
     - `setup_intent.succeeded`
   - Copy the Signing Secret → STRIPE_WEBHOOK_SECRET

3. For Gmail app password (if using Gmail SMTP):
   - myaccount.google.com → Security → 2-Step Verification → App Passwords
   - Generate a password for "Mail" → use as SMTP_PASS

---

## Step 6 — Connect your domain

1. In Railway → your app → **Settings** → **Domains**
2. Add your custom domain (e.g. `askanrn.com`)
3. Railway gives you a CNAME target — copy it
4. In your domain registrar (GoDaddy, Namecheap, etc.) → DNS settings:
   ```
   Type: CNAME
   Name: @  (or www)
   Value: <the Railway CNAME target>
   TTL: 3600
   ```
5. Also add:
   ```
   Type: CNAME
   Name: www
   Value: <same Railway CNAME target>
   ```
6. SSL is automatic — Railway provisions it within a few minutes

---

## Step 7 — Verify deployment

1. Visit `https://yourdomain.com` — you should see your main site
2. Visit `https://yourdomain.com/client-chat.html` — client chat page
3. Visit `https://yourdomain.com/dashboard` — nurse dashboard (asks for password)
4. Visit `https://yourdomain.com/health` — should return `{"status":"ok"}`

---

## Day-to-day deploys

Every time you push to `main` on GitHub, Railway auto-deploys in ~60 seconds.
No manual steps needed after initial setup.

```bash
git add .
git commit -m "Update something"
git push
# Railway deploys automatically
```

---

## Testing Stripe payments locally

Install the Stripe CLI: https://stripe.com/docs/stripe-cli

```bash
# Forward webhooks to your local server
stripe listen --forward-to localhost:3000/webhook/stripe

# In another terminal, run your server
node server.js
```

Use test card: `4242 4242 4242 4242` · Any future date · Any CVC

---

## Accessing your dashboard securely

Your dashboard is at `/dashboard?token=YOUR_PASSWORD` or set the
`x-nurse-token` header. For production, consider adding basic auth
at the Railway level or a simple JWT — but the password approach
works well as a starting point.

---

## Monitoring & logs

- Railway → your app → **Logs** tab shows real-time server logs
- Set up Railway alerts for crash/restart notifications
- Stripe Dashboard shows all payments, failures, and disputes

---

## Cost estimate

| Service | Cost |
|---------|------|
| Railway Hobby plan | ~$5/month |
| Railway Postgres | ~$5/month |
| Stripe | 2.9% + 30¢ per transaction |
| Domain | ~$12/year |
| **Total fixed** | **~$10/month** |

At $1.50/min, a single 30-minute session ($45) covers your monthly infrastructure.
