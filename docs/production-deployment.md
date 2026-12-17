# Production deployment and owner setup

## Browser/API origin layout

Prefer serving the Dashboard and API from the same site, for example:

- Dashboard: `https://app.example.com`
- API: `https://api.example.com`

These are separate origins but share the same registrable site. Keep the session cookie as `HttpOnly; Secure; SameSite=Strict`. Configure the Dashboard build variable `VITE_API_BASE_URL=https://api.example.com` and the backend `CORS_ORIGIN=https://app.example.com` (exact origin, no trailing slash).

If the Dashboard and API are on different registrable sites, do not assume this cookie setup will work. Cross-site cookies require a deliberate `SameSite=None; Secure` design plus stronger CSRF controls and browser compatibility testing. Do not change the cookie policy casually.

## Required backend secrets

Set these only in the backend hosting provider's secret/environment settings:

- `NODE_ENV=production`
- `DATABASE_URL`: production PostgreSQL connection string
- `CORS_ORIGIN`: exact Dashboard origin (or comma-separated exact origins)
- `OWNER_SETUP_SECRET`: a long, randomly generated one-time setup secret

Never put `OWNER_SETUP_SECRET` in the Dashboard, a `VITE_*` variable, Git, screenshots, or client-side code. Keep production database credentials out of Git as well.

## First owner account

After migrations are deliberately applied and the API reports ready, call `POST /api/v1/auth/setup` once from a trusted administrative environment. Send JSON `{"email":"owner@example.com","password":"a-long-unique-password"}` and the `x-owner-setup-secret` header. Use HTTPS. The endpoint is single-use: once the owner row exists, it returns `409 setup_completed`. Do not expose this secret through a public setup form.

Then sign in through the Dashboard. The owner password must be unique and at least 12 characters. Store it in a password manager.

## Verification checklist

1. Confirm `/health` returns status ok.
2. Confirm `/ready` returns database available.
3. Verify an unapproved browser Origin receives `403 origin_not_allowed` on mutations.
4. Verify login sets an HttpOnly, Secure, SameSite=Strict cookie in production.
5. Verify `/api/v1/auth/me` works from the approved Dashboard origin and logout invalidates the session.
6. Verify the owner setup endpoint rejects missing/wrong secrets and cannot create a second owner.

Production migrations and deployment must be run only after reviewing the target database and backups.
