# MeterGuard on Cloudflare

This folder contains the new MeterGuard backend that replaces Supabase:

| Piece | Cloudflare product | Replaces |
|---|---|---|
| API (login, data, files, user admin) | **Worker** `meterguard` (`src/index.ts`) | Supabase REST, Auth, Edge Function |
| Database (25 tables, 3 views) | **D1** database `meterguard` | Supabase Postgres |
| Meter photos and bill PDFs | **R2** bucket `meterguard-files` | Supabase Storage |
| Web app hosting | The same Worker serves `dist/` | Vercel |

The web app does not need to be rewritten. `meterguardClient.ts` (repo root) speaks the same
`from().select().eq()…`, `storage.from().upload()` and `auth.*` calls that the app already uses,
and `backend.ts` chooses Supabase or Cloudflare at build time (`--mode cloudflare`).

## What this fixes

| Problem | Cause in Supabase | Now |
|---|---|---|
| Statement timeouts (57014) on dashboards | A regional security rule ran a nested site lookup **for every row** of every table | One indexed `site_scope` lookup per request |
| RMs C2–C5 see nothing | Only Central-1/Central-6 sites have been loaded | Unchanged until their site lists are imported; scope then works automatically from `meter_sites` or `mg_site_master` |
| ~850 C-1/C-6 sites invisible to RMs | Site master writes `C-1`, RM accounts use `Central-1` | Region names are normalised (`Central-1` = `C-1` = `C1`) |
| Frequent logouts | Session refresh failing on weak mobile networks | 12-hour access token, 30-day refresh token, retried when back online; a network error never signs the user out |
| Field staff using the administrator account | The `meter` login was the admin account | Migration splits it into `admin` (admin) and `meter` (field-only) |
| No `sbrm` account | Not in the edge function list | `sbrm` (Muhammad Usman, SB) included |

Evidence rules are unchanged: readings are immutable, a reading lower than the previous one is refused,
photos cannot be overwritten, and users only see and submit sites in their own sub-regions.

## Accounts and roles

| Role | Can do |
|---|---|
| `admin` | Everything, all regions, user management, HQ billing and replacement uploads |
| `rm` | Read their regions, open/update case register, submit readings and bill baselines |
| `field` | Submit readings, photos, bill PDFs and investigations for their regions (`*` = all) |
| `viewer` | Read-only |

Usernames: `admin`, `c1rm` … `c5rm`, `sbrm`, `meter` (shared field login), plus any you create.
The old `c1rm@meterguard.invalid` form still works. Eight wrong passwords lock an account for 15 minutes.

Admin actions (`POST /api/functions/meter-rm-management`): `list-users`, `create-user`
(`username, full_name, role, regions[], password`), `reset-password`, `set-active`, `set-regions`,
`create-rm-users`, `list-rm-users`. New and reset accounts must change password at first login.

## Cost

* **Workers Paid plan: USD 5 per month** for the whole account (covers Worker, D1 and R2 included usage).
  Recommended: on the Free plan D1 stops answering for the rest of the day once 5 million rows have
  been read; each full dashboard load reads up to ~30,000 rows, so a few hundred loads a day reach it.
* Today's data (about 70,000 rows) and photos (about 1.1 GB) are well inside the included allowance.
* No charge for data transfer.

## One-time setup (Windows, macOS or Linux)

Needs Node.js 22+. Run in a terminal from the repository root.

```bash
git checkout feature/cloudflare-backend
npm ci
cd cloudflare
npm ci
npx wrangler login                                   # opens the browser; approve access to your Cloudflare account
npx wrangler d1 create meterguard                    # copy the database_id it prints into wrangler.toml
npx wrangler r2 bucket create meterguard-files
npx wrangler secret put JWT_SECRET                   # paste 64 random characters (see below)
npx wrangler secret put SETUP_TOKEN                  # any long random text; only used once
npm run deploy                                       # builds the web app, creates tables, deploys
```

Random secret: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`

`npm run deploy` prints the address, e.g. `https://meterguard.<your-subdomain>.workers.dev`.
Check it with `https://…/api/health` → `{"ok":true,"db":true,…}`.

## Moving the data from Supabase (cut-over day)

1. Tell field teams to pause submissions for about 30 minutes.
2. Export the database (Supabase → Project Settings → Database → Connection string → *Session pooler*):
   ```bash
   SUPABASE_DB_URL="postgresql://postgres.jwgtnlfyaoxtadgtuxpi:<DB-PASSWORD>@aws-0-ap-south-1.pooler.supabase.com:5432/postgres" npm run export
   npx wrangler d1 execute meterguard --remote --file=export/data.sql
   npx wrangler d1 execute meterguard --remote --file=export/users.sql
   ```
   (Windows PowerShell: `$env:SUPABASE_DB_URL="…"; npm run export`)
   Everyone keeps their current password. `export/` holds password hashes: it is git-ignored, delete it afterwards.
3. Copy photos and bill PDFs (about 810 files):
   ```bash
   SUPABASE_URL=https://jwgtnlfyaoxtadgtuxpi.supabase.co SUPABASE_SERVICE_ROLE_KEY=<secret key> \
   MG_API=https://meterguard.<your-subdomain>.workers.dev MG_ADMIN_USER=admin MG_ADMIN_PASSWORD=<admin password> \
   npm run copy-files
   ```
4. Sign in as `admin`, then **change the admin password** (the field `meter` login was sharing it).
5. Share the new address with RMs and field teams. Keep Supabase and Vercel running, untouched, for two
   weeks as a fallback; switching back is just using the old address.

No data migration? For a brand-new installation instead of step 2, create the first administrator:
`curl -X POST https://…/api/setup/bootstrap -H "X-Setup-Token: <SETUP_TOKEN>" -H "Content-Type: application/json" -d "{\"username\":\"admin\",\"password\":\"<password>\"}"`

## Automatic deploys from GitHub

Cloudflare dashboard → Workers & Pages → `meterguard` → Settings → Builds → Connect repository
`irfanlink4u786/MeterGuard`, branch `feature/cloudflare-backend` (later `main`):

* Root directory: `cloudflare`
* Build command: `npm ci && npm --prefix .. ci && npm run build:web`
* Deploy command: `npx wrangler d1 migrations apply meterguard --remote && npx wrangler deploy`

## Mobile app (Capacitor)

Set `VITE_API_URL=https://meterguard.<your-subdomain>.workers.dev` in `.env.cloudflare` before the mobile
build. `capacitor://localhost` and `https://localhost` are already allowed in `wrangler.toml`.

## Developing and testing locally

```bash
cd cloudflare
cp .dev.vars.example .dev.vars        # then put a random JWT_SECRET in it
test/reset-local.sh                   # empty local database (add a .sql file of sample rows as argument)
npm run dev                           # http://localhost:8787 with local D1 + R2
npm test                              # 78 end-to-end checks through the same client the app uses
```

`src/tables.ts` is the single definition of tables, columns and access rules. After changing it run
`npm run schema` and add the change as a new numbered file in `migrations/`.

Backups: D1 keeps 30 days of point-in-time history on the paid plan
(`npx wrangler d1 time-travel restore meterguard --timestamp=…`). For an offline copy:
`npx wrangler d1 export meterguard --remote --output=backup.sql`.
