# LOST & FOUND

A private, calm web application that connects people who lost something with people who found it. Reports, private evidence photos, exact locations, and contact details are never listed publicly — both parties only ever see sanitised summaries until ownership is verified.

## Technology Stack

- **Frontend:** Vanilla HTML/CSS/JavaScript (`index.html`, hash-routed SPA) + Leaflet + OpenStreetMap / Nominatim
- **Build & Hosting:** Node.js build script (`scripts/build.mjs` → `dist/index.html`) deployed on **Vercel** (`vercel.json`)
- **Backend & Database:** **Supabase** (Postgres with Row Level Security, Auth, Private Storage Buckets, Deno Edge Functions)
- **AI Analysis & Comparison:** **Google Gemini** (called strictly server-side from Supabase Edge Functions)
- **Email Delivery:** **Brevo** (free 300/day with single verified email, no domain needed) or **Resend** (transactional notifications via Edge Functions + Custom SMTP for Supabase Auth)

## Folder Structure

```text
.
├── index.html                          # Complete frontend SPA (UI, wizards, Leaflet map, dashboard)
├── package.json                        # Dev, build, preview, and pre-deploy check scripts
├── vercel.json                         # Vercel build settings, SPA rewrite, and security headers
├── .env.example                        # Complete environment variable reference
├── .gitignore                          # Excludes node_modules, dist, .env*, and supabase/.temp
├── README.md                           # Project overview, setup, and troubleshooting
├── DEPLOYMENT.md                       # Step-by-step GitHub + Vercel + Supabase deployment guide
├── scripts/
│   ├── build.mjs                       # Injects public Supabase config into dist/index.html
│   ├── dev.mjs                         # Local dev & production-preview HTTP server
│   └── check.mjs                       # Validates built JS syntax and scans for leaked secrets
└── supabase/
    ├── config.toml                     # Supabase CLI configuration (Auth, SMTP, Edge Functions)
    ├── .env.production.example         # Edge Function secrets template for `supabase secrets set`
    ├── migrations/
    │   ├── 001_init.sql                # Schema, RLS policies, triggers, private storage buckets
    │   ├── 002_auth_limits_and_email_idempotency.sql  # Auth rate limits & notification idempotency
    │   └── 003_mutual_contact_exchange.sql            # Profile phone & mutual contact sharing after approval
    ├── templates/
    │   └── confirm_email.html          # Verification & magic-link email template
    └── functions/
        ├── _shared/
        │   ├── common.ts               # Auth guard, CORS, Gemini client, Resend sender, photo analysis
        │   ├── emails.ts               # Responsive HTML & plain-text email templates
        │   ├── scoring.ts              # Deterministic Haversine + attribute + AI match scoring
        │   └── scoring_test.ts         # Deno unit tests for scoring
        ├── analyze-photo/index.ts      # Analyses private found-item photos via Gemini
        ├── auth-guard/index.ts         # Server-side IP & email rate limits for signup/OTP/resend
        ├── process-report/index.ts     # SQL candidate filtering, Gemini batch compare, match persistence
        └── recovery/index.ts           # Verification questions, claim review, handover confirmation
```

## Local Setup (Fresh Machine)

### Prerequisites

- **Node.js 20+** (built-in modules only — no external npm packages required)
- A **Supabase** project ([supabase.com](https://supabase.com)) + [Supabase CLI](https://supabase.com/docs/guides/cli)
- A **Google AI Studio** API key ([aistudio.google.com](https://aistudio.google.com)) for Gemini
- A **Resend** API key ([resend.com](https://resend.com)) for email delivery

### 1. Install dependencies & configure local frontend environment

```bash
git clone <your-repo-url>
cd lost-and-found-web-application
npm install
```

Create `.env.local` from `.env.example` and fill in your **public** Supabase frontend values:

```env
SUPABASE_URL=https://YOUR_PROJECT_REF.supabase.co
SUPABASE_ANON_KEY=YOUR_SUPABASE_ANON_OR_PUBLISHABLE_KEY
```

> **Security rule:** Never place `SUPABASE_SERVICE_ROLE_KEY`, `GEMINI_API_KEY`, or `RESEND_API_KEY` in `.env.local` if you don't need them locally, and never expose them to frontend JavaScript. `scripts/build.mjs` only injects `SUPABASE_URL` and `SUPABASE_ANON_KEY` and aborts if any `service_role` / `sb_secret_` key or private secret is detected in the browser bundle.

### 2. Run locally

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

### 3. Build for production & preview locally

```bash
npm run build
npm run check
npm run preview
```

`npm run build` outputs the production bundle to `dist/index.html`. `npm run preview` serves `dist/` at [http://localhost:4173](http://localhost:4173).

## Supabase Setup

1. **Database migrations:** Link your project and push all migrations (`001_init.sql`, `002_auth_limits_and_email_idempotency.sql`, and `003_mutual_contact_exchange.sql`):
   ```bash
   supabase link --project-ref YOUR_PROJECT_REF
   supabase db push --remote
   ```
   *(Or run both SQL files in order inside the Supabase Dashboard → SQL Editor.)*

2. **Private storage buckets & RLS:** `001_init.sql` creates private buckets `lost-evidence` and `found-photos` (`public = false`, 5 MB limit) and restricts `SELECT`/`INSERT`/`DELETE` to `${auth.uid()}/...` paths. All tables have RLS enabled; `api_usage`, `ai_cache`, and `auth_rate_limits` are locked to `service_role` only.

3. **Edge Function secrets:** Copy `supabase/.env.production.example` to `supabase/.env.production`, fill in your values, and push secrets:
   ```bash
   supabase secrets set --env-file supabase/.env.production
   ```
   *(Do not include `SUPABASE_URL`, `SUPABASE_ANON_KEY`, or `SUPABASE_SERVICE_ROLE_KEY` in `supabase/.env.production` — Supabase injects them automatically into Edge Functions.)*

4. **Deploy Edge Functions:**
   ```bash
   supabase functions deploy analyze-photo process-report recovery auth-guard --use-api
   ```
   `supabase/config.toml` sets `verify_jwt = false` on all four functions because each authenticated function validates the caller JWT directly via `requireUser()` (compatible with both legacy HS256 and new ECC signing keys) and `auth-guard` is a public pre-auth rate limiter.

5. **Authentication & Custom SMTP:**
   - **Authentication → Providers → Email:** Enabled, **Confirm email** ON.
   - **Authentication → SMTP Settings:** Enable Custom SMTP with Resend (`smtp.resend.com`, port `465`, user `resend`, password = your `RESEND_API_KEY`, sender = `onboarding@resend.dev` for self-testing or your verified domain email in production). Supabase's built-in mailer is capped at ~2 emails/hour.
   - **Authentication → Email Templates:** Paste `supabase/templates/confirm_email.html` into both **Confirm signup** and **Magic Link** (subject: `Confirm your email — LOST & FOUND`).
   - **Authentication → URL Configuration:** Set **Site URL** to your production Vercel URL (`https://your-app.vercel.app`) and add `https://your-app.vercel.app/**` (plus `http://localhost:3000/**` for local dev) to **Redirect URLs**.
   - **Authentication → Rate Limits:** Keep `email_sent` >= `30`/hour when Custom SMTP is enabled.

6. **Optional admin reviewer:**
   ```sql
   update public.profiles set is_admin = true where email = 'you@example.com';
   ```

## Deploying to Vercel

See [DEPLOYMENT.md](./DEPLOYMENT.md) for the complete step-by-step GitHub, Vercel, and Supabase production launch checklist.

## How Matching & Verification Work

1. **Report saved first (`submitted`)** — even if Gemini or Resend later fails, the report is preserved in Postgres.
2. **SQL pre-filter** — opposite report type, active status, different user, same category (or `other`), within `MAX_DISTANCE_KM` bounding box, plausible date window, max `CANDIDATE_LIMIT` rows.
3. **Deterministic + Gemini comparison** — deterministic pre-score picks the top `GEMINI_COMPARE_LIMIT` candidates for one batched Gemini call (cached in `ai_cache`).
4. **Backend final scoring (`_shared/scoring.ts`)** — combines visual (30%), brand/model (25%), distinctive features/colour (20%), Haversine location (20%), and time (5%), renormalising if visual is unavailable, and subtracting contradiction penalties. Thresholds: `80–100` strong, `60–79` possible, `40–59` weak, `< 40` discarded.
5. **Privacy & ownership verification** — only sanitised summaries (`category`, `colour`, `brand`, `distance_band`) are visible before approval. Claimants start verification, answer questions generated from the finder's private notes, the finder approves/declines, and upon approval both sides' email addresses and phone numbers are shared on their match screens so they can coordinate handover and confirm recovery.

## Tests

- **Backend scoring unit tests** (requires [Deno](https://deno.com)):
  ```bash
  deno test supabase/functions/_shared/scoring_test.ts
  ```
- **Frontend build & security sanity checks:**
  ```bash
  npm run check
  ```

## Troubleshooting

- **"Backend not connected" banner after deploying:** Make sure `SUPABASE_URL` and `SUPABASE_ANON_KEY` are set in Vercel Environment Variables for Production/Preview and trigger a new deployment (variables are injected at build time).
- **CORS error when calling Edge Functions:** Ensure `ALLOWED_ORIGIN` in Supabase secrets matches your exact Vercel origin (e.g. `https://your-app.vercel.app`, no trailing slash; multiple origins can be comma-separated).
- **Verification link redirects to `localhost:3000`:** Update **Site URL** and **Redirect URLs** in Supabase Dashboard → Authentication → URL Configuration to include your Vercel domain.
- **Verification link opened on another device says expired/invalid:** PKCE links require the browser that initiated sign-in; users can enter the **6-digit code** from the same email on the verification screen.
- **Emails not arriving for other users:** Without a verified sending domain in Resend, `onboarding@resend.dev` can only deliver to your own Resend account email. Verify a domain in Resend and update `RESEND_FROM` + Supabase Custom SMTP sender.

## Honest Limitations

- Phone and WhatsApp notifications are **not** implemented (those buttons show a "coming soon" modal; no phone numbers are collected).
- Password reset is not implemented because authentication is passwordless (verification link + 6-digit email OTP).
- Found-item AI analysis JSON is persisted by the client after `analyze-photo` returns it, so a tampering client can only affect their own report's fields.
- No in-app real-time chat; after approval, the finder can leave a handover note and optionally share their email.
- Homepage counts are aggregate open-report counts, capped visually at `100+`.
