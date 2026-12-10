# Production Deployment Guide (GitHub + Vercel + Supabase)

Follow these exact steps to publish **LOST & FOUND** to a public HTTPS URL with automatic deployments on every push.

> **Important before you start:** If you previously placed real `GEMINI_API_KEY` or `RESEND_API_KEY` values in `.env.example` or `supabase/.env.production` before running `git init`, rotate those keys in Google AI Studio and Resend before going live. Never commit `.env.local` or `supabase/.env.production` (both are excluded by `.gitignore`).

---

## Step 1 — GitHub

1. Create a new empty repository on GitHub (for example, `lost-and-found-web-application`). Do **not** initialize it with a README or `.gitignore` (this repo already has them).
2. Run a quick pre-push security & build check locally:
   ```bash
   npm install
   npm run check
   ```
3. Initialize Git (if not already initialized), commit, and push to GitHub:
   ```bash
   git init
   git branch -M main
   git add .
   git status
   ```
   Verify that `git status` does **not** list `.env`, `.env.local`, `supabase/.env.production`, `supabase/.temp/`, `dist/`, or `node_modules/`. Then commit and push:
   ```bash
   git commit -m "Prepare LOST & FOUND for production deployment"
   git remote add origin https://github.com/<YOUR_USERNAME>/<YOUR_REPO>.git
   git push -u origin main
   ```

---

## Step 2 — Vercel

1. Sign in to [vercel.com](https://vercel.com) and click **Add New… → Project**.
2. Import your GitHub repository (`<YOUR_USERNAME>/<YOUR_REPO>`).
3. Verify the Build & Output Settings (already pre-configured in `vercel.json`):
   - **Framework Preset:** `Other`
   - **Install Command:** `npm install`
   - **Build Command:** `npm run build`
   - **Output Directory:** `dist`
4. Open **Environment Variables** and add ONLY these two **public** variables (apply to **Production** and **Preview**):
   - `SUPABASE_URL` = `https://YOUR_PROJECT_REF.supabase.co`
   - `SUPABASE_ANON_KEY` = your Supabase `anon` / `publishable` key (from Supabase Dashboard → Settings → API)

   > **Do NOT add `SUPABASE_SERVICE_ROLE_KEY`, `GEMINI_API_KEY`, or `RESEND_API_KEY` to Vercel.** Those private secrets belong exclusively in Supabase Edge Function secrets (Step 3).
5. Click **Deploy** and wait for the deployment to finish. Copy your production URL (e.g. `https://your-app.vercel.app`).

---

## Step 3 — Supabase

1. **Configure Authentication URLs:**
   In Supabase Dashboard → **Authentication → URL Configuration**:
   - **Site URL:** `https://your-app.vercel.app`
   - **Redirect URLs:** add:
     - `https://your-app.vercel.app`
     - `https://your-app.vercel.app/**`
     - `https://*-your-vercel-username.vercel.app/**` *(optional, if you want email verification links to work on Vercel Preview deployments)*
     - `http://localhost:3000` *(for local testing)*

2. **Deploy database migrations:**
   ```bash
   supabase login
   supabase link --project-ref YOUR_PROJECT_REF
   supabase db push --remote
   ```
   *(Alternatively, paste `supabase/migrations/001_init.sql`, `002_auth_limits_and_email_idempotency.sql`, and `003_mutual_contact_exchange.sql` in order into the Supabase SQL Editor and run them.)*

3. **Verify private Storage buckets & policies:**
   In Supabase Dashboard → **Storage**, confirm both `lost-evidence` and `found-photos` exist and are marked **Private** (not Public), with the three `lf_storage_*` RLS policies active on `storage.objects`.

4. **Configure production Edge Function secrets:**
   Copy `supabase/.env.production.example` to `supabase/.env.production`, fill in your rotated keys and production URL:
   ```env
   GEMINI_API_KEY=<YOUR_GEMINI_API_KEY>
   GEMINI_MODEL=gemini-3.5-flash-lite
   GEMINI_FALLBACK_MODELS=gemini-3.5-flash,gemini-3.6-flash,gemini-flash-lite-latest,gemini-flash-latest,gemini-3.8-flash
   GEMINI_DAILY_BUDGET=100
   GEMINI_USER_HOURLY=20
   GEMINI_COMPARE_LIMIT=4

   RESEND_API_KEY=<YOUR_RESEND_API_KEY>
   RESEND_FROM=Lost & Found <noreply@yourdomain.com>
   EMAIL_DAILY_LIMIT=90
   APP_URL=https://your-app.vercel.app

   MAX_DISTANCE_KM=25
   LOCATION_SCALE_KM=3
   CANDIDATE_LIMIT=30
   SCORE_WEIGHTS={"visual":0.30,"brand":0.25,"features":0.20,"location":0.20,"time":0.05}

   ALLOWED_ORIGIN=https://your-app.vercel.app,http://localhost:3000
   ```
   Push the secrets to Supabase:
   ```bash
   supabase secrets set --env-file supabase/.env.production
   ```

5. **Deploy all Edge Functions:**
   ```bash
   supabase functions deploy analyze-photo process-report recovery auth-guard --use-api
   ```

6. **Configure Email Delivery (No Custom Domain Required via Brevo, or Resend with Domain):**
   - **Option A — Brevo (no custom domain needed, 300 emails/day free):**
     1. Create a free account at [brevo.com](https://www.brevo.com) and verify your personal email (e.g. Gmail) under **Senders, Domains & Dedicated IPs → Senders**.
     2. In Brevo **SMTP & API**:
        - Copy your **SMTP Login** & **SMTP Key** (for Supabase Auth).
        - Generate an **API Key** (`xkeysib-...`, for Edge Functions).
     3. In Supabase Dashboard → **Authentication → Providers → Email**: keep **Enable Email provider** and **Confirm email** turned ON.
     4. In Supabase Dashboard → **Authentication → SMTP Settings**: enable **Custom SMTP**:
        - **Host:** `smtp-relay.brevo.com`
        - **Port:** `587`
        - **Username:** your Brevo SMTP login email
        - **Password:** your Brevo SMTP key
        - **Sender email:** your verified Gmail/sender address
        - **Sender name:** `LOST & FOUND`
     5. In `supabase/.env.production`, uncomment and set `BREVO_API_KEY` and `BREVO_FROM=Lost & Found <your-verified-sender@gmail.com>`, then run `supabase secrets set --env-file supabase/.env.production`.
   - **Option B — Resend (requires a verified custom domain for external recipients):**
     - In [Resend](https://resend.com/domains), add and verify your sending domain (DNS TXT/DKIM/SPF records). *Note: `onboarding@resend.dev` can only deliver to your own Resend account email.*
     - Configure Supabase **Custom SMTP** (`smtp.resend.com`, port `465`, user `resend`, password = `RESEND_API_KEY`, sender = `noreply@yourdomain.com`) and set `RESEND_FROM=Lost & Found <noreply@yourdomain.com>`.
   - **Email Templates (both options):** In Supabase Dashboard → **Authentication → Email Templates**, paste `supabase/templates/confirm_email.html` into both **Confirm signup** and **Magic Link** (subject: `Confirm your email — LOST & FOUND`).

---

## Step 4 — Go Live Verification

Open `https://your-app.vercel.app` and verify every flow end-to-end:

1. **Auth & Email Verification:**
   - Register a new account → verify confirmation email arrives.
   - Test **Resend verification email** (confirm 30s cooldown & rate-limit handling).
   - Confirm unverified sessions cannot open `#/lost`, `#/found`, or `#/dashboard`.
   - Click the verification link → verify redirect back to `https://your-app.vercel.app/#/dashboard` and session persists across page refresh.
   - Test direct navigation to `https://your-app.vercel.app/dashboard` and `https://your-app.vercel.app/#/dashboard` (no 404).
   - Test **Sign out** and **Sign in** with 6-digit OTP code.
2. **FOUND Flow:**
   - Upload 1–4 photos → click **Upload & read photos** → verify Gemini analysis populates fields (or shows fallback message if quota exhausted while keeping form editable).
   - Pin location on Leaflet map (search + tap + Confirm location) → submit → verify processing screen transitions to results.
3. **LOST Flow (with a second account):**
   - Submit a matching lost report with photo/invoice, map pin, and date → verify report confirmation email, matching results, and match notification emails.
4. **Verification & Recovery:**
   - Start verification as claimant → answer questions → approve as finder → confirm recovery on both sides.
5. **Desktop & Mobile:**
   - Check layout, map interaction, modals, and dashboard filters on both desktop and mobile viewports.

---

## Step 5 — Automatic Deployments

1. In Vercel **Project Settings → Git**, confirm **Production Branch** is set to `main`.
2. **Production deployments:** Every `git push origin main` (or merged Pull Request into `main`) automatically triggers a fresh Vercel build (`npm run build`) and deploys to your production domain.
3. **Preview deployments:** Pushing to any other branch (e.g. `git checkout -b feat/something && git push -u origin feat/something`) or opening a Pull Request automatically generates an isolated **Preview URL** (`https://...-username.vercel.app`).
   - *Tip:* If you test auth or Edge Functions on a Preview URL, ensure that preview URL (or wildcard) is included in Supabase **Redirect URLs** and `ALLOWED_ORIGIN`.
