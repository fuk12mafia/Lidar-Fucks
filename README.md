# WTF Towed

WTF Towed is a mobile-first vehicle recovery registry and towing-operations PWA. This repository starts with the public finder, company enrollment and review, private company inventory, tow submissions, photo evidence, and an administrator review desk.

## Run locally

Requirements: Node.js 22+ and PostgreSQL 14+.

1. Create a PostgreSQL database and copy `.env.example` to `.env`.
2. Set `DATABASE_URL` and a random `SESSION_SECRET` of at least 32 characters.
3. Install packages with `npm install`.
4. Apply the schema with `npm run db:migrate`.
5. Create the first administrator using `ADMIN_EMAIL`, `ADMIN_PASSWORD` (14+ characters), and optionally `ADMIN_NAME`, then run `npm run admin:create`.
6. Start the server with `npm start` and open `http://localhost:3000`.

No sample companies, vehicle records, users, or credentials are inserted by the migration. The first operator, including Mr. Biggs Towing and Automotive LLC, must submit genuine business and service-area details, then be approved by an administrator before public coverage or vehicle records appear.

## Included workflows

- Search by exact license plate and state or VIN, or by three or more descriptive fields; approximate tow dates match within seven days.
- Public results reveal the approved company's contact information, a city/state pickup area, release status, and tracking number—but never a plate, VIN, facility street address, or exact individual vehicle location.
- Create 30-day missing-vehicle alerts by plate/state or VIN. Matching records enter a durable PostgreSQL notification outbox.
- Company owners submit an application and can check review status. After approval they can add facilities and company-scoped team accounts.
- Owners, dispatchers, and drivers can submit tow events, upload up to five private JPEG/PNG/WebP evidence photos (5 MB each), and see inventory. Owners and dispatchers can update release status. Inventory queries always scope records by the signed-in company.
- Administrators can approve, reject, or suspend companies and inspect the audit log and alert-delivery queue.
- The service-area view uses only approved company coverage and facility records. Map markers are approximate state positions; county-level coverage is shown in the list. It does not expose vehicle locations.
- The PWA caches only its static application shell. Search/API responses and private inventory are never cached by the service worker.

## Production setup and current limits

- **Email:** Configure `SMTP_HOST`, `SMTP_PORT`, `SMTP_FROM`, and optional `SMTP_USER`/`SMTP_PASSWORD` to send queued alert emails. Without SMTP, alert records persist but email delivery is unavailable; the alert form reports this. Monitor the administrator alert queue.
- **Payments/subscriptions:** Stripe and membership plans are not wired up in this initial stage. Release balances are estimates only; customers arrange and pay the towing company directly. Do not represent Stripe or automated billing as active.
- **Photo storage:** Images are access-controlled and stored as PostgreSQL `BYTEA` in this starter. For larger production fleets, move the storage adapter to a private object store with encryption, retention controls, and malware scanning.
- **Coverage:** Review each company's legal identity and claimed service areas before approval. No company or coverage is pre-seeded.
- **Operations:** Apply migrations as a deployment step, keep secrets in a managed secret store, terminate TLS at a trusted proxy, set `NODE_ENV=production`, set `PGSSL=true` for a PostgreSQL endpoint requiring TLS, and use a shared rate-limit store (or gateway throttling) when running multiple application instances. Configure `DB_POOL_SIZE` to suit database limits.
- **Authentication:** Passwords use salted scrypt hashes; opaque 12-hour sessions are stored as keyed hashes in PostgreSQL and use HttpOnly/SameSite cookies. Mutating browser requests validate their Origin. Elevated law-enforcement/property access remains company-scoped; external identity/agency verification is not integrated.
- **PWA install:** Android/Chrome browsers can show the install action when available. On iPhone, use Safari's Share menu and choose **Add to Home Screen**.

## Checks

Run `npm test` for focused domain and API privacy/authentication checks. `npm run check` also performs JavaScript syntax checks.
