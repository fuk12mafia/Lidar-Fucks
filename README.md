# WTF Towed

[![WTF Towed CI](https://github.com/fuk12mafia/Lidar-Fucks/actions/workflows/ci.yml/badge.svg)](https://github.com/fuk12mafia/Lidar-Fucks/actions/workflows/ci.yml)

WTF Towed is a mobile-first vehicle recovery registry and towing-operations PWA. This repository starts with the public finder, company enrollment and review, private company inventory, tow submissions, photo evidence, and an administrator review desk.

## Run locally

Requirements: Node.js 22+ and PostgreSQL 14+.

1. Create a PostgreSQL database and copy `.env.example` to `.env`.
2. Set `DATABASE_URL` and a random `SESSION_SECRET` of at least 32 characters.
3. Install packages with `npm install`.
4. Apply the schema with `npm run db:migrate`.
5. Create the first administrator using `ADMIN_EMAIL`, `ADMIN_PASSWORD` (14+ characters), and optionally `ADMIN_NAME`, then run `npm run admin:create`.
6. Start the server with `npm start` and open `http://localhost:3000`.

## Local staging with Docker

Docker Compose is available for a disposable PostgreSQL and application staging stack:

1. Set at least `SESSION_SECRET` and `POSTGRES_PASSWORD` in the shell or in `.env`.
2. Run `npm run staging:up`.
3. Open `http://localhost:3000`.
4. Run `npm run db:migrate` is automatic during container startup.
5. Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` in `.env` before starting, then create an administrator: `docker compose -f docker-compose.yml -f docker-compose.staging.yml exec app npm run admin:create`.
6. Stop and remove containers with `npm run staging:down`. Add `-v` to the Docker command only if you intentionally want to erase the local staging database.

The staging stack does not seed companies or vehicles. `docker-compose.staging.yml` explicitly disables test-data seeding. The local PostgreSQL volume may contain staging records; treat it as sensitive and never copy real vehicle data into it.

No sample companies, vehicle records, users, or credentials are inserted by the migration. The first operator, including Mr. Biggs Towing and Automotive LLC, must submit genuine business and service-area details, then be approved by an administrator before public coverage or vehicle records appear.

## Included workflows

- Search by exact license plate and state or VIN, or by three or more descriptive fields; approximate tow dates match within seven days.
- Public results reveal the approved company's contact information, a city/state pickup area, release status, and tracking number—but never a plate, VIN, facility street address, or exact individual vehicle location.
- Create 30-day missing-vehicle alerts by plate/state or VIN. Matching records enter a durable PostgreSQL notification outbox.
- Public recovery claims require an active WTF tracking number and an ownership attestation. Approved companies review claims by evidence reference and can mark submitted claims as needing evidence, approved, or rejected. Claim approval does not charge a payment or authorize pickup.
- Claimants can return from the homepage's Claim status control with their claim reference and matching email to see review/payment progress. The status response reveals no vehicle, plate, address, balance, or facility details; it offers checkout only after the server confirms readiness.
- Approved towing-company staff can maintain a recovery-readiness checklist for claims: ownership evidence verified, release balance confirmed, and release authorized. Release authorization requires an approved claim plus confirmed evidence and balance; no payment or vehicle status change occurs automatically.
- When SMTP is configured, claim status changes, payment-ready readiness, and confirmed recovery payments queue privacy-safe claimant email notifications. The queue retries failed deliveries and never includes vehicle location or facility address details.
- Property-manager accounts submit property tow incidents for company review. Law-enforcement accounts can perform company-scoped tracking/plate/VIN lookups, receive facility details, and have each lookup recorded in the audit log. Partner accounts created by a company owner cannot sign in until a network administrator reviews and approves access; approval is an internal review, not external agency or identity verification.
- Tow submissions are checked for same-company active duplicate plate/state records within a 30-day window. Possible duplicates create a high-severity fraud event for the master administrator; submission is not silently blocked. Administrators can investigate, clear, or confirm the event.
- The administrator Command Center reports aggregate company, tow, claim, incident, and fraud counts. CSV exports contain aggregate status counts only and do not export plates, VINs, addresses, or individual vehicle records.
- Account sign-in includes password-reset request and confirmation flows. Reset instructions are delivered only when SMTP is configured; unknown-account responses remain generic. Reset links expire after 30 minutes and revoke existing sessions.
- Signed-in users can change their password by first supplying the current password. A successful change keeps the active browser session and revokes other sessions.
- Company owners submit an application and can check review status. After approval they can add facilities, create company-scoped team accounts, view team access, and deactivate/reactivate accounts. Property-manager and law-enforcement members remain blocked until a network administrator approves them. Deactivation revokes active sessions immediately; reactivated members must sign in again.
- Suspended companies cannot create new sign-in sessions. Administrator suspension revokes all active company-user sessions and requires a reason recorded in the audit log.
- Tow records keep an append-only activity timeline for record creation and release-status changes. A tow cannot be marked released unless it has an approved claim with ownership evidence verified, the release balance confirmed, and release authorization recorded. Company staff can see who made an update; public search results expose only timestamps and status milestones for current records at approved companies. Released records and exact vehicle or facility locations are excluded.
- Owners, dispatchers, and drivers can submit tow events, upload up to five private JPEG/PNG/WebP evidence photos (5 MB each), and see inventory. Owners and dispatchers can update release status. Inventory queries always scope records by the signed-in company.
- Inventory is served in 50-record keyset pages (up to 100 per request); drivers see only their own tow records. Driver photo access and upload authorization also verify tow ownership.
- Administrators can approve, reject, or suspend companies and inspect the audit log and alert-delivery queue.
- The service-area view uses only approved company coverage and facility records. Map markers are approximate state positions; county-level coverage is shown in the list. It does not expose vehicle locations.
- The PWA caches only its static application shell. Search/API responses and private inventory are never cached by the service worker.

## Production setup and current limits

- **Email:** Configure `SMTP_HOST`, `SMTP_PORT`, `SMTP_FROM`, and optional `SMTP_USER`/`SMTP_PASSWORD` to send queued alert emails. Without SMTP, alert records persist but email delivery is unavailable; the alert form reports this. Monitor the administrator alert queue.
- **Company memberships:** Apply the latest database migrations and configure `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `APP_BASE_URL`, and your Stripe recurring Price IDs (`STRIPE_PROFESSIONAL_PRICE_ID`, `STRIPE_ENTERPRISE_PRICE_ID`) to enable owner-only Stripe Checkout and the hosted billing portal. Configure Stripe to send subscription and checkout-session events to `/api/billing/webhook`. Without a valid key, webhook secret, URL, and plan IDs, subscriptions stay disabled. Prices are configured in Stripe and displayed there before checkout; no prices or paid access are invented here. Stripe webhooks are signature-verified and idempotent. This stage records membership tiers/statuses; plan-specific feature entitlements are not enforced yet.
- **Subscription event setup:** At minimum, subscribe the Stripe webhook endpoint to `checkout.session.completed` and `customer.subscription.created`, `customer.subscription.updated`, and `customer.subscription.deleted`. Stripe Price IDs are allow-listed per plan in server configuration. Webhook events are persisted transactionally and stale events for replaced subscriptions are ignored.
- **Recovery payments:** Inactive until Stripe and matching webhook credentials are configured. Recovery balances are estimates only until a claimant, evidence, balance, and release authorization pass the server readiness checks.
- **Secure recovery payments:** Optional Stripe one-time Checkout can be enabled with the existing Stripe configuration. A claimant enters the claim reference and matching email; the server requires an approved claim, verified ownership evidence, a confirmed positive balance, and recorded release authorization before creating Checkout. Stripe marks the recovery payment paid through the signed webhook. Payment confirmation does not change tow status or automatically release the vehicle.
- **Photo storage:** Images are access-controlled and stored as PostgreSQL `BYTEA` in this starter. For larger production fleets, move the storage adapter to a private object store with encryption, retention controls, and malware scanning.
- **Coverage:** Review each company's legal identity and claimed service areas before approval. No company or coverage is pre-seeded.
- **Operations:** Apply migrations as a deployment step, keep secrets in a managed secret store, terminate TLS at a trusted proxy, set `NODE_ENV=production`, and set `PGSSL=true` for a PostgreSQL endpoint requiring TLS. Public vehicle-search throttling is stored in PostgreSQL so all app instances share the same 20-search-per-15-minute IP quota; expired counters are pruned with the routine retention job. Other request limiters remain process-local, so configure gateway throttling for them when running multiple app instances. Configure `DB_POOL_SIZE` to suit database limits.
- **Authentication:** Passwords use salted scrypt hashes; opaque 12-hour sessions are stored as keyed hashes in PostgreSQL and use HttpOnly/SameSite cookies. Mutating browser requests validate their Origin. Elevated law-enforcement/property access remains company-scoped and administrator-reviewed; external identity/agency verification is not integrated.
- **PWA install:** Android/Chrome browsers can show the install action when available. On iPhone, use Safari's Share menu and choose **Add to Home Screen**.

## Checks

Run `npm test` for focused domain and API privacy/authentication checks. `npm run check` also performs JavaScript syntax checks.

Run `npm run preflight:staging` after migrations to validate a staging environment. Run `npm run preflight:production` before release to require HTTPS, SMTP, Stripe, and core database configuration.
