const states = [
  ['AL', 'Alabama'], ['AK', 'Alaska'], ['AZ', 'Arizona'], ['AR', 'Arkansas'], ['CA', 'California'],
  ['CO', 'Colorado'], ['CT', 'Connecticut'], ['DE', 'Delaware'], ['FL', 'Florida'], ['GA', 'Georgia'],
  ['HI', 'Hawaii'], ['ID', 'Idaho'], ['IL', 'Illinois'], ['IN', 'Indiana'], ['IA', 'Iowa'],
  ['KS', 'Kansas'], ['KY', 'Kentucky'], ['LA', 'Louisiana'], ['ME', 'Maine'], ['MD', 'Maryland'],
  ['MA', 'Massachusetts'], ['MI', 'Michigan'], ['MN', 'Minnesota'], ['MS', 'Mississippi'], ['MO', 'Missouri'],
  ['MT', 'Montana'], ['NE', 'Nebraska'], ['NV', 'Nevada'], ['NH', 'New Hampshire'], ['NJ', 'New Jersey'],
  ['NM', 'New Mexico'], ['NY', 'New York'], ['NC', 'North Carolina'], ['ND', 'North Dakota'], ['OH', 'Ohio'],
  ['OK', 'Oklahoma'], ['OR', 'Oregon'], ['PA', 'Pennsylvania'], ['RI', 'Rhode Island'], ['SC', 'South Carolina'],
  ['SD', 'South Dakota'], ['TN', 'Tennessee'], ['TX', 'Texas'], ['UT', 'Utah'], ['VT', 'Vermont'],
  ['VA', 'Virginia'], ['WA', 'Washington'], ['WV', 'West Virginia'], ['WI', 'Wisconsin'], ['WY', 'Wyoming'],
];

const $ = (selector, root = document) => root.querySelector(selector);
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));
let activeDialog = null;
let installPrompt = null;
let coverageFilter = null;

function toast(message, error = false) {
  const box = $('#toast');
  box.textContent = message;
  box.classList.toggle('is-error', error);
  box.classList.add('visible');
  window.setTimeout(() => box.classList.remove('visible'), 4200);
}

async function api(url, options = {}) {
  const headers = { ...(options.headers ?? {}) };
  if (!(options.body instanceof FormData)) headers['Content-Type'] = 'application/json';
  const response = await fetch(url, {
    credentials: 'same-origin',
    ...options,
    headers,
  });
  let data;
  try { data = await response.json(); } catch { data = {}; }
  if (!response.ok) throw new Error(data.error ?? 'Something went wrong. Please try again.');
  return data;
}

function openDialog(dialog) {
  activeDialog = dialog;
  if (!dialog.open) dialog.showModal();
}

function closeDialog(dialog) {
  dialog.close();
  if (activeDialog === dialog) activeDialog = null;
}

function statesSelect(name, initial = '') {
  return `<select name="${name}" required><option value="">Select state</option>${states.map(([code, label]) => `<option value="${code}" ${code === initial ? 'selected' : ''}>${label}</option>`).join('')}</select>`;
}

function showAuth(mode = 'login') {
  const content = $('#auth-content');
  if (mode === 'forgot') {
    content.innerHTML = `
      <p class="eyebrow">ACCOUNT RECOVERY</p><h2>Reset password.</h2>
      <p class="muted">Enter your account email. We do not reveal whether an account exists.</p>
      <form class="stack-form" data-form="password-reset-request">
        <label>Email<input name="email" type="email" autocomplete="email" required></label>
        <button class="button button-orange" type="submit">Send reset instructions</button>
      </form>
      <p class="form-hint"><button class="inline-link" type="button" data-auth-mode="login">Back to sign in</button></p>`;
  } else if (mode === 'reset') {
    content.innerHTML = `
      <p class="eyebrow">SECURE ACCOUNT RESET</p><h2>Choose a new password.</h2>
      <form class="stack-form" data-form="password-reset-confirm">
        <input type="hidden" name="token" value="${escapeHtml(new URLSearchParams(location.search).get('reset') ?? '')}">
        <label>New password (12+ characters)<input name="password" type="password" minlength="12" maxlength="128" autocomplete="new-password" required></label>
        <button class="button button-orange" type="submit">Update password</button>
      </form>`;
  } else if (mode === 'register') {
    content.innerHTML = `
      <p class="eyebrow">JOIN THE NETWORK</p><h2>Register your company.</h2>
      <p class="muted">Applications are reviewed before your company or inventory can appear publicly.</p>
      <form class="stack-form" data-form="register">
        <label>Legal business name<input name="legalName" required maxlength="180"></label>
        <div class="form-row"><label>Business phone<input name="phone" type="tel" required></label><label>Business email<input name="contactEmail" type="email" required></label></div>
        <label>Owner / administrator name<input name="fullName" required maxlength="120"></label>
        <label>Login email<input name="email" type="email" autocomplete="email" required></label>
        <label>Password (12+ characters)<input name="password" type="password" minlength="12" maxlength="128" autocomplete="new-password" required></label>
        <div class="form-row"><label>Primary state${statesSelect('state', 'SC')}</label><label>Service counties<input name="counties" required placeholder="Lexington, Richland"></label></div>
        <p class="form-hint">List the counties you serve, separated by commas. Coverage is published only after company approval.</p>
        <button class="button button-orange" type="submit">Submit application</button>
      </form>`;
  } else {
    content.innerHTML = `
      <p class="eyebrow">SECURE PORTAL</p><h2>Sign in.</h2>
      <p class="muted">Use your company, partner, or administrator account.</p>
      <form class="stack-form" data-form="login">
        <label>Email<input name="email" type="email" autocomplete="username" required></label>
        <label>Password<input name="password" type="password" autocomplete="current-password" required></label>
        <button class="button button-orange" type="submit">Sign in <span aria-hidden="true">→</span></button>
      </form>
      <p class="form-hint"><button class="inline-link" type="button" data-auth-mode="forgot">Forgot password?</button></p>
      <p class="form-hint">New towing company? <button class="inline-link" type="button" data-open="register">Apply for access</button></p>`;
  }
  openDialog($('#auth-dialog'));
}

function showRecoveryClaim(trackingNumber) {
  $('#auth-content').innerHTML = `
    <p class="eyebrow">VEHICLE RECOVERY CLAIM</p>
    <h2>Start ownership review.</h2>
    <p class="muted">This submits an attestation to the towing company. It does not prove ownership or authorize pickup or payment.</p>
    <form class="stack-form" data-form="recovery-claim">
      <label>WTF tracking number<input name="trackingNumber" value="${escapeHtml(trackingNumber)}" readonly></label>
      <label>Claimant full name<input name="fullName" autocomplete="name" required maxlength="120"></label>
      <label>Contact email<input name="email" type="email" autocomplete="email" required></label>
      <label>Contact phone (optional)<input name="phone" type="tel" autocomplete="tel"></label>
      <label>Your relationship to vehicle
        <select name="relationship" required>
          <option value="owner">Registered owner</option>
          <option value="co_owner">Co-owner</option>
          <option value="authorized_agent">Authorized agent</option>
          <option value="family_member">Family member</option>
        </select>
      </label>
      <label>Ownership evidence reference (optional)<input name="evidenceReference" maxlength="500" placeholder="Registration, title, or company case reference"></label>
      <label class="attestation"><input name="ownershipAttestation" type="checkbox" value="true" required> I attest that I am authorized to claim this vehicle and will provide requested evidence.</label>
      <button class="button button-orange" type="submit">Submit claim for review</button>
    </form>`;
  openDialog($('#auth-dialog'));
}

function showRecoveryPayment(claimReference, claimantEmail) {
  $('#auth-content').innerHTML = `
    <p class="eyebrow">SECURE VEHICLE RECOVERY PAYMENT</p>
    <h2>Pay the confirmed balance.</h2>
    <p class="muted">Payment is available only after company approval and completion of the readiness checklist. Successful payment does not automatically release the vehicle.</p>
    <form class="stack-form" data-form="recovery-payment">
      <label>Claim reference<input name="claimReference" value="${escapeHtml(claimReference)}" readonly></label>
      <label>Claimant email<input name="email" type="email" value="${escapeHtml(claimantEmail)}" autocomplete="email" required></label>
      <button class="button button-orange" type="submit">Continue to secure payment</button>
    </form>`;
  openDialog($('#auth-dialog'));
}

function showRecoveryLookup(claimReference = '', claimantEmail = '') {
  $('#auth-content').innerHTML = `
    <p class="eyebrow">RECOVERY CLAIM</p>
    <h2>Check your claim status.</h2>
    <p class="muted">Enter the reference from your submission and the same email address used on the claim. This lookup does not reveal vehicle or facility details.</p>
    <form class="stack-form" data-form="recovery-status">
      <label>Claim reference<input name="claimReference" value="${escapeHtml(claimReference)}" required pattern="CLM-[A-F0-9]{10}" maxlength="14"></label>
      <label>Claimant email<input name="email" type="email" value="${escapeHtml(claimantEmail)}" autocomplete="email" required></label>
      <button class="button button-orange" type="submit">Check status</button>
    </form>
    <div id="claim-status-result" class="claim-status-result" aria-live="polite"></div>`;
  openDialog($('#auth-dialog'));
}

function renderRecoveryStatus(claim) {
  const result = $('#claim-status-result');
  if (!result) return;
  const statusText = ({
    submitted: 'Submitted — waiting for company review.',
    needs_evidence: 'The company needs more evidence. Contact the towing company using its verified contact information.',
    approved: 'Approved — final release checks are being completed.',
    rejected: 'The claim was not approved. Contact the towing company using its verified contact information.',
  })[claim.status] ?? 'Claim status is being reviewed.';
  let message = statusText;
  if (claim.released) {
    message = 'The vehicle is marked released. Contact the towing company if you need help with pickup arrangements.';
  } else if (claim.paymentStatus === 'paid') {
    message = 'Payment is confirmed. Contact the towing company to arrange pickup; payment does not automatically release a vehicle.';
  } else if (claim.paymentStatus === 'pending') {
    message = 'A payment session is awaiting confirmation. If you did not complete checkout, contact the towing company for assistance.';
  } else if (claim.paymentAvailable) {
    message = 'Your claim is approved and ready for secure payment.';
  } else if (claim.status === 'approved' && !claim.paymentConfigured) {
    message = 'Your claim is approved, but online payments are not configured here. Contact the towing company for next steps.';
  }
  result.innerHTML = `
    <article class="notice">
      <strong>${escapeHtml(claim.referenceNumber)} · ${escapeHtml(claim.status.replaceAll('_', ' '))}</strong>
      <p>${escapeHtml(message)}</p>
      ${claim.paymentAvailable ? '<button class="button button-orange" type="button" data-claim-pay>Continue to secure payment</button>' : ''}
    </article>`;
}

function formatStatus(status) {
  return ({
    awaiting_payment: 'Contact company for release balance',
    ready_for_pickup: 'Ready for pickup',
    released: 'Released',
  })[status] ?? status;
}

function formatTimelineStatus(status) {
  return ({
    awaiting_payment: 'Awaiting release balance confirmation',
    ready_for_pickup: 'Ready for pickup',
    released: 'Released',
  })[status] ?? status;
}

function renderActivity(events, isPublic = false) {
  return events.length
    ? `<div class="activity-list">${events.map((item) => {
      const description = item.event_type === 'status_changed'
        ? `${formatTimelineStatus(item.from_status)} → ${formatTimelineStatus(item.to_status)}`
        : item.to_status
          ? `Initial status: ${formatTimelineStatus(item.to_status)}`
          : 'Initial vehicle record added';
      return `<article class="activity-event"><span class="activity-mark" aria-hidden="true"></span><div><strong>${item.event_type === 'status_changed' ? 'Status updated' : 'Tow record created'}</strong><span>${escapeHtml(description)}</span><small>${escapeHtml(new Date(item.created_at).toLocaleString())}${!isPublic && item.actor_name ? ` · ${escapeHtml(item.actor_name)}` : ''}</small></div></article>`;
    }).join('')}</div>`
    : '<p class="muted">No activity is available for this record.</p>';
}

function renderInventoryItem(item, user) {
  const canDispatch = ['company_owner', 'dispatcher'].includes(user.role);
  const canSubmitTow = ['company_owner', 'dispatcher', 'driver'].includes(user.role);
  return `<article class="inventory-record">
    <div class="inventory-item">
      <div><strong>${escapeHtml(item.license_plate)} · ${escapeHtml(item.registration_state)}</strong><span>${escapeHtml([item.vehicle_year, item.vehicle_color, item.make, item.model].filter(Boolean).join(' '))}</span><small>${escapeHtml(item.tracking_number)} · ${escapeHtml(item.facility_name)} · ${escapeHtml(item.county_name)} County</small></div>
      <div class="inventory-controls"><span class="status-chip">${escapeHtml(formatStatus(item.release_status))}</span><span>Est. storage: $${(item.estimatedStorageCents / 100).toFixed(2)}</span>
        ${canDispatch ? `<select aria-label="Update vehicle release status" data-status-for="${escapeHtml(item.id)}"><option value="awaiting_payment" ${item.release_status === 'awaiting_payment' ? 'selected' : ''}>Awaiting payment</option><option value="ready_for_pickup" ${item.release_status === 'ready_for_pickup' ? 'selected' : ''}>Ready for pickup</option><option value="released">Released</option></select>` : ''}
      </div>
    </div>
    <details class="photo-disclosure"><summary>Photos · ${item.photos.length}</summary>
      ${canSubmitTow ? `<form class="photo-form" data-form="photos" data-tow-id="${escapeHtml(item.id)}">
        <label>Add vehicle photos<input name="photos" type="file" accept="image/jpeg,image/png,image/webp" multiple required></label>
        <button class="button button-dark button-small" type="submit">Upload photos</button>
      </form>` : ''}
      ${item.photos.length ? `<div class="photo-grid">${item.photos.map((photo) => `<a href="/api/tows/${escapeHtml(item.id)}/photos/${escapeHtml(photo.id)}" target="_blank" rel="noopener"><img src="/api/tows/${escapeHtml(item.id)}/photos/${escapeHtml(photo.id)}" alt="Tow vehicle record photo" loading="lazy"></a>`).join('')}</div>` : ''}
    </details>
    <details class="activity-disclosure" data-activity-url="/api/company/inventory/${escapeHtml(item.id)}/activity">
      <summary>Tow activity timeline</summary><div class="activity-content"><p class="muted">Open to load status history.</p></div>
    </details>
  </article>`;
}

function showSearchResults(data) {
  const target = $('#search-results');
  if (!data.results.length) {
    const hasUniqueId = $('#search-form [name=licensePlate]').value.trim() || $('#search-form [name=vin]').value.trim();
    target.innerHTML = `
      <div class="empty-state"><span class="empty-mark">?</span><div><h3>No matching record yet.</h3><p>Only current records from approved companies appear here. ${hasUniqueId ? 'Create a 30-day alert and we’ll email you if a match is submitted.' : 'Enter a plate and state or a full VIN to create a matching alert.'}</p></div></div>
      ${hasUniqueId ? `
      <form class="alert-form" data-form="alert">
        <label>Email for notification<input name="email" type="email" autocomplete="email" required placeholder="you@example.com"></label>
        <input type="hidden" name="licensePlate" value="${escapeHtml($('#search-form [name=licensePlate]').value)}">
        <input type="hidden" name="registrationState" value="${escapeHtml($('#search-form [name=registrationState]').value)}">
        <input type="hidden" name="vin" value="${escapeHtml($('#search-form [name=vin]').value)}">
        <button class="button button-dark" type="submit">Create missing vehicle alert</button>
      </form>` : ''}`;
    return;
  }
  target.innerHTML = `<div class="results-heading"><h3>${data.results.length} matching ${data.results.length === 1 ? 'record' : 'records'}</h3><span class="privacy-note">Private details protected</span></div>
    <div class="result-grid">${data.results.map((record) => `
      <article class="result-card">
        <div class="result-card-top"><span class="result-state">${escapeHtml(record.state)} · ${escapeHtml(record.county)} COUNTY</span><span class="status-chip">${escapeHtml(formatStatus(record.releaseStatus))}</span></div>
        <h3>${escapeHtml(record.vehicle || 'Vehicle record')}</h3>
        <p class="result-tracking">Tracking number <strong>${escapeHtml(record.trackingNumber)}</strong></p>
        <div class="result-details"><span><small>REPORTED</small>${escapeHtml(new Date(record.towDate).toLocaleDateString())}</span><span><small>PICKUP AREA</small>${escapeHtml(record.pickupArea)}</span></div>
        <div class="result-company"><div><small>CONTACT THE TOWING COMPANY</small><strong>${escapeHtml(record.company.name)}</strong></div><a class="button button-small button-orange" href="tel:${escapeHtml(record.company.phone)}">${escapeHtml(record.company.phone)}</a></div>
        <p class="recovery-note">Call the company to verify ownership, confirm release requirements, and arrange pickup. Payment is handled directly with the towing company.</p>
        <details class="activity-disclosure" data-activity-url="/api/recovery/${encodeURIComponent(record.trackingNumber)}/activity" data-public-activity>
          <summary>View tow status history</summary><div class="activity-content"><p class="muted">Open to load public status updates.</p></div>
        </details>
        <button class="button button-dark button-small recovery-claim-button" type="button" data-recovery-tracking="${escapeHtml(record.trackingNumber)}">Start recovery claim</button>
      </article>`).join('')}</div>
      <p class="search-disclaimer">No plate, VIN, facility address, or exact vehicle location is shown in public results.</p>`;
}

document.addEventListener('toggle', async (event) => {
  const disclosure = event.target;
  if (!(disclosure instanceof HTMLDetailsElement) || !disclosure.open
    || !disclosure.matches('[data-activity-url]') || disclosure.dataset.loaded === 'true'
    || disclosure.dataset.loading === 'true') return;
  disclosure.dataset.loading = 'true';
  const content = $('.activity-content', disclosure);
  content.innerHTML = '<p class="muted">Loading activity…</p>';
  try {
    const data = await api(disclosure.dataset.activityUrl);
    content.innerHTML = renderActivity(data.events, disclosure.hasAttribute('data-public-activity'));
    disclosure.dataset.loaded = 'true';
  } catch (error) {
    content.innerHTML = `<p class="notice notice-error">${escapeHtml(error.message)}</p>`;
  } finally {
    delete disclosure.dataset.loading;
  }
}, true);

async function loadCoverage() {
  const target = $('#coverage-list');
  try {
    const data = await api('/api/coverage');
    if (!data.serviceAreas.length) {
      $('#coverage-markers').replaceChildren();
      coverageFilter = null;
      target.innerHTML = '<p>No approved service areas are listed yet. Coverage will appear as participating companies are verified.</p>';
      $('#coverage-map-status').textContent = 'No approved coverage yet';
      $('#facility-coverage-list').innerHTML = '<p>No approved storage facilities are listed yet.</p>';
      return;
    }
    const activeStates = [...new Set(data.serviceAreas.map((area) => area.state_code))];
    if (coverageFilter && !activeStates.includes(coverageFilter)) coverageFilter = null;
    $('#coverage-map-status').textContent = `${activeStates.length} states · ${data.serviceAreas.length} approved service areas`;
    const coordinates = {
      AL:[61,70], AK:[12,83], AZ:[18,65], AR:[53,62], CA:[11,48], CO:[36,45], CT:[87,31], DE:[83,39],
      FL:[70,84], GA:[67,70], HI:[22,91], ID:[22,28], IL:[58,44], IN:[63,43], IA:[53,39], KS:[47,50],
      KY:[65,51], LA:[55,70], ME:[89,12], MD:[81,39], MA:[89,27], MI:[64,29], MN:[51,25], MS:[57,66],
      MO:[55,50], MT:[35,17], NE:[44,39], NV:[16,47], NH:[86,20], NJ:[86,36], NM:[30,61], NY:[79,27],
      NC:[74,55], ND:[47,21], OH:[68,41], OK:[47,60], OR:[12,27], PA:[77,36], RI:[90,30], SC:[72,64],
      SD:[45,27], TN:[62,59], TX:[42,75], UT:[26,44], VT:[83,20], VA:[76,47], WA:[13,15], WV:[72,47],
      WI:[57,29], WY:[35,31],
    };
    const counts = data.serviceAreas.reduce((grouped, area) => {
      grouped[area.state_code] = (grouped[area.state_code] ?? 0) + 1;
      return grouped;
    }, {});
    const markerLayer = $('#coverage-markers');
    markerLayer.replaceChildren();
    activeStates.forEach((state) => {
      const position = coordinates[state];
      if (!position) return;
      const marker = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      marker.setAttribute('class', `map-marker${coverageFilter === state ? ' selected' : ''}`);
      marker.setAttribute('transform', `translate(${position[0]} ${position[1]})`);
      marker.setAttribute('tabindex', '0');
      marker.setAttribute('role', 'button');
      marker.setAttribute('aria-label', `${state}: ${counts[state]} approved service area${counts[state] === 1 ? '' : 's'}`);
      const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      dot.setAttribute('r', '3.2');
      const label = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      label.setAttribute('text-anchor', 'middle');
      label.setAttribute('y', '1.2');
      label.textContent = state;
      marker.append(dot, label);
      const filterState = () => {
        coverageFilter = coverageFilter === state ? null : state;
        loadCoverage();
        if (new URLSearchParams(location.search).get('reset')) {
          showAuth('reset');
        }
      };
      marker.addEventListener('click', filterState);
      marker.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          filterState();
        }
      });
      markerLayer.append(marker);
    });
    $('#coverage-map-status').textContent = coverageFilter ? `${coverageFilter} · ${counts[coverageFilter] ?? 0} areas` : `${activeStates.length} states · ${data.serviceAreas.length} approved areas`;
    const facilities = data.facilities ?? [];
    renderCoverageRows(data);
    const facilityContainer = $('#facility-coverage-list');
    facilityContainer.innerHTML = facilities.length
      ? facilities.map((facility) => `<div class="coverage-row"><span><strong>${escapeHtml(facility.facility_name)}</strong><small>FACILITY</small></span><span>${escapeHtml(facility.company_name)} · ${escapeHtml(facility.city)}, ${escapeHtml(facility.state_code)}</span></div>`).join('')
      : '<p>No approved storage facilities are listed yet.</p>';
  } catch (error) {
    target.innerHTML = `<p>${escapeHtml(error.message)}</p>`;
  }
}

function renderCoverageRows(data) {
  const areas = coverageFilter ? data.serviceAreas.filter((area) => area.state_code === coverageFilter) : data.serviceAreas;
  const target = $('#coverage-list');
  target.innerHTML = areas.map((area) => `
    <div class="coverage-row"><span><strong>${escapeHtml(area.county_name)} County</strong><small>${escapeHtml(area.state_code)}</small></span><span>${escapeHtml(area.company_name)}</span></div>`).join('');
}

function companyPortalHtml(company, facilities, inventoryPage, billing, members, claims, incidents, user) {
  const isPending = company?.status !== 'approved';
  const canDispatch = ['company_owner', 'dispatcher'].includes(user.role);
  const canSubmitTow = ['company_owner', 'dispatcher', 'driver'].includes(user.role);
  const inventory = inventoryPage.inventory;
  const membership = billing.membership;
  const tierNames = { free: 'Free', professional: 'Professional', enterprise: 'Enterprise' };
  const paidPlan = ['professional', 'enterprise'].includes(membership.membership_tier);
  return `
    <div class="portal-header"><div><p class="eyebrow">${escapeHtml(user.role.replaceAll('_', ' ').toUpperCase())} PORTAL</p><h2>${escapeHtml(user.companyName ?? 'Company portal')}</h2></div>
      <button class="button button-outline" data-action="logout" type="button">Sign out</button></div>
    ${isPending ? `<div class="notice notice-warn"><strong>Application ${escapeHtml(company?.status ?? 'not available')}</strong><p>${escapeHtml(company?.review_note || 'You can sign in to check status. Inventory, facilities, and public search listings are enabled after administrator approval.')}</p></div>` : ''}
    <div class="portal-stats"><div><span>COMPANY STATUS</span><strong>${escapeHtml(company?.status ?? '—')}</strong></div><div><span>STORAGE FACILITIES</span><strong>${company?.facility_count ?? 0}</strong></div><div><span>ACTIVE INVENTORY</span><strong>${company?.inventory_count ?? 0}</strong></div></div>
    <section class="portal-section"><h3>Account security</h3><form class="compact-form" data-form="password-change">
      <label>Current password<input name="currentPassword" type="password" autocomplete="current-password" required></label>
      <label>New password (12+ characters)<input name="newPassword" type="password" minlength="12" maxlength="128" autocomplete="new-password" required></label>
      <button class="button button-dark" type="submit">Change password</button>
    </form></section>
    ${['company_owner', 'dispatcher'].includes(user.role) ? `<section class="portal-section"><div class="section-title-row"><h3>Recovery claims</h3><span class="privacy-note">${claims.length} claims</span></div>
      ${claims.length ? `<div class="claim-list">${claims.map((claim) => `<article class="claim-record">
        <div><strong>${escapeHtml(claim.reference_number)}</strong><span>${escapeHtml(claim.claimant_name)} · ${escapeHtml(claim.claimant_email)}${claim.claimant_phone ? ` · ${escapeHtml(claim.claimant_phone)}` : ''}</span>
          <small>${escapeHtml(claim.relationship.replaceAll('_', ' '))} · ${escapeHtml(claim.tracking_number)} · ${escapeHtml([claim.make, claim.model].filter(Boolean).join(' '))}</small>
          ${claim.evidence_reference ? `<p>Evidence reference: ${escapeHtml(claim.evidence_reference)}</p>` : ''}
          ${claim.review_note ? `<p>Review: ${escapeHtml(claim.review_note)}</p>` : ''}
          ${claim.readiness_review_note ? `<p>Readiness: ${escapeHtml(claim.readiness_review_note)}</p>` : ''}
          ${claim.release_balance_cents ? `<p>Confirmed balance: $${(claim.release_balance_cents / 100).toFixed(2)}</p>` : ''}
          <div class="readiness-checklist"><span class="${claim.ownership_evidence_verified ? 'complete' : ''}">Ownership evidence ${claim.ownership_evidence_verified ? 'verified' : 'not verified'}</span><span class="${claim.balance_confirmed ? 'complete' : ''}">Balance ${claim.balance_confirmed ? 'confirmed' : 'not confirmed'}</span><span class="${claim.release_authorized ? 'complete' : ''}">Release ${claim.release_authorized ? 'authorized' : 'not authorized'}</span></div>
        </div>
        <div class="claim-actions"><span class="status-chip">${escapeHtml(claim.status.replaceAll('_', ' '))}</span>
          <button class="button button-outline button-small" data-readiness="${escapeHtml(claim.id)}" type="button">Update readiness</button>
          ${claim.status === 'submitted' || claim.status === 'needs_evidence' ? `
            <button class="button button-dark button-small" data-claim-status="${escapeHtml(claim.id)}" data-next-status="needs_evidence" type="button">Request evidence</button>
            <button class="button button-orange button-small" data-claim-status="${escapeHtml(claim.id)}" data-next-status="approved" type="button">Approve claim</button>
            <button class="button button-outline button-small" data-claim-status="${escapeHtml(claim.id)}" data-next-status="rejected" type="button">Reject</button>` : ''}
        </div>
      </article>`).join('')}</div>` : '<p class="muted">No recovery claims have been submitted.</p>'}
    </section>` : ''}
    ${['property_manager', 'company_owner', 'dispatcher'].includes(user.role) ? `<section class="portal-section"><div class="section-title-row"><h3>Property tow incidents</h3><span class="privacy-note">${incidents.length} incidents</span></div>
      ${['property_manager', 'company_owner', 'dispatcher'].includes(user.role) ? `<form class="compact-form" data-form="property-incident">
        <label>Property name<input name="propertyName" required></label>
        <label>Property address<input name="propertyAddress" required></label>
        <label>License plate<input name="licensePlate" required></label>
        <label>Registration state${statesSelect('registrationState')}</label>
        <label>VIN (optional)<input name="vin"></label>
        <label>Incident date<input name="incidentDate" type="date" required></label>
        <label>Reason for tow<input name="reason" minlength="5" required></label>
        <button class="button button-dark" type="submit">Submit incident</button>
      </form>` : ''}
      ${incidents.length ? `<div class="incident-list">${incidents.map((incident) => `<article class="incident-record">
        <div><strong>${escapeHtml(incident.property_name)}</strong><span>${escapeHtml(incident.property_address)} · ${escapeHtml(incident.license_plate)} ${escapeHtml(incident.registration_state)}</span><small>${escapeHtml(incident.incident_date)} · ${escapeHtml(incident.reason)}</small><p>${escapeHtml(incident.status.replaceAll('_', ' '))}${incident.review_note ? ` · ${escapeHtml(incident.review_note)}` : ''}</p></div>
        ${['company_owner', 'dispatcher'].includes(user.role) && incident.status === 'submitted' ? `<div class="incident-actions"><button class="button button-orange button-small" data-property-status="${escapeHtml(incident.id)}" data-next-status="accepted" type="button">Accept</button><button class="button button-outline button-small" data-property-status="${escapeHtml(incident.id)}" data-next-status="declined" type="button">Decline</button></div>` : ''}
      </article>`).join('')}</div>` : '<p class="muted">No property incidents are recorded.</p>'}
    </section>` : ''}
    ${['law_enforcement', 'company_owner', 'dispatcher'].includes(user.role) ? `<section class="portal-section"><h3>Law-enforcement lookup</h3>
      <p class="form-hint">Authorized agency purpose only. Lookup activity is recorded in the company audit log.</p>
      <form class="compact-form" data-form="law-lookup">
        <label>Tracking number<input name="trackingNumber" placeholder="WTF-..."></label>
        <label>License plate<input name="licensePlate"></label>
        <label>Registration state${statesSelect('registrationState')}</label>
        <label>VIN<input name="vin"></label>
        <button class="button button-dark" type="submit">Lookup vehicle</button>
      </form>
      <div id="law-lookup-results"></div>
    </section>` : ''}
    ${user.role === 'company_owner' && !isPending ? `<section class="portal-section">
      <div class="section-title-row"><h3>Team access</h3><span class="privacy-note">${members.length} team members</span></div>
      ${members.length ? `<div class="team-list">${members.map((member) => `<article class="team-member">
        <div><strong>${escapeHtml(member.full_name)}</strong><span>${escapeHtml(member.email)}</span><small>${escapeHtml(member.role.replaceAll('_', ' '))} · ${escapeHtml(member.active ? 'Active' : 'Deactivated')}${['property_manager', 'law_enforcement'].includes(member.role) ? ` · ${member.partner_access_approved ? 'Partner access approved' : 'Awaiting administrator review'}` : ''}</small></div>
        <button class="button ${member.active ? 'button-outline' : 'button-dark'} button-small" data-user-active="${escapeHtml(member.id)}" data-next-active="${member.active ? 'false' : 'true'}" type="button">${member.active ? 'Deactivate' : 'Reactivate'}</button>
      </article>`).join('')}</div>` : '<p class="muted">No team members yet.</p>'}
      <h3>Add a team member</h3><form class="compact-form" data-form="add-user">
      <label>Name<input name="fullName" required></label><label>Email<input name="email" type="email" required></label>
      <label>Temporary password<input name="password" type="password" minlength="12" required></label>
      <label>Role<select name="role"><option value="dispatcher">Dispatcher</option><option value="driver">Driver</option><option value="property_manager">Property manager</option><option value="law_enforcement">Law enforcement</option></select></label>
      <button class="button button-orange" type="submit">Add member</button></form></section>` : ''}
    <section class="portal-section"><div class="section-title-row"><h3>Membership</h3>${membership.canManage && user.role === 'company_owner' ? '<button class="button button-outline button-small" data-billing-portal type="button">Manage billing</button>' : ''}</div>
      <div class="membership-current"><span>CURRENT PLAN</span><strong>${escapeHtml(tierNames[membership.membership_tier] ?? membership.membership_tier)}</strong><span>STATUS · ${escapeHtml(membership.membership_status)}</span>
        ${membership.subscription_period_end ? `<span>RENEWS / ENDS · ${escapeHtml(new Date(membership.subscription_period_end).toLocaleDateString())}</span>` : ''}
      </div>
      <div class="membership-grid">
        <article class="membership-card ${membership.membership_tier === 'free' ? 'current' : ''}"><span>CORE NETWORK ACCESS</span><h4>Free</h4><p>Company registration, approved coverage, and the core inventory workflow.</p><span>${membership.membership_tier === 'free' ? 'CURRENT PLAN' : 'No subscription required'}</span></article>
        ${['professional', 'enterprise'].map((plan) => `<article class="membership-card ${membership.membership_tier === plan ? 'current' : ''}"><span>COMPANY MEMBERSHIP</span><h4>${escapeHtml(tierNames[plan])}</h4><p>Subscription pricing and billing terms are shown by Stripe before checkout.</p>
          ${membership.membership_tier === plan ? '<span>CURRENT PLAN</span>' : billing.checkoutEnabled && membership.availablePlans.includes(plan) && user.role === 'company_owner'
            ? `<button class="button button-dark button-small" data-billing-plan="${plan}" type="button">View pricing &amp; subscribe</button>`
            : '<span>Unavailable until configured</span>'}
        </article>`).join('')}
      </div>
      ${paidPlan && ['past_due', 'unpaid'].includes(membership.membership_status) ? '<div class="notice notice-warn">Your membership payment needs attention. Open the billing portal to update your payment method.</div>' : ''}
      ${!membership.checkoutEnabled ? '<p class="form-hint">Stripe checkout is not configured in this environment. No subscription will be charged.</p>' : ''}
    </section>
    ${!isPending ? `
    <section class="portal-section"><h3>Storage facilities</h3>
      ${facilities.length ? `<div class="facility-list">${facilities.map((facility) => `<div><strong>${escapeHtml(facility.name)}</strong><span>${escapeHtml(facility.city)}, ${escapeHtml(facility.state_code)} · ${escapeHtml(facility.postal_code)}</span></div>`).join('')}</div>` : '<p class="muted">Add a facility before submitting tow records.</p>'}
      ${canDispatch ? `<details class="form-disclosure"><summary>Register a storage facility</summary><form class="compact-form" data-form="facility">
        <label>Facility name<input name="name" required></label><label>Street address<input name="address" required></label>
        <label>City<input name="city" required></label><label>State${statesSelect('state')}</label>
        <label>ZIP / postal code<input name="postalCode" required></label><label>Public phone<input name="phone" type="tel" required></label>
        <button class="button button-dark" type="submit">Save facility</button></form></details>` : ''}
    </section>
    ${canSubmitTow ? `<section class="portal-section"><h3>Submit a tow</h3>
      ${facilities.length ? `<form class="compact-form tow-form" data-form="tow">
        <label>Storage facility<select name="facilityId" required><option value="">Select facility</option>${facilities.map((facility) => `<option value="${escapeHtml(facility.id)}">${escapeHtml(facility.name)} — ${escapeHtml(facility.city)}</option>`).join('')}</select></label>
        <label>License plate<input name="licensePlate" required></label><label>Registration state${statesSelect('registrationState')}</label>
        <label>VIN (optional)<input name="vin" maxlength="30"></label><label>Make<input name="make" required></label><label>Model<input name="model" required></label>
        <label>Color<input name="color"></label><label>Year<input name="year" type="number" min="1886" max="2200"></label>
        <label>County<input name="county" required></label><label>Tow date<input name="towDate" type="date" required></label>
        <label>Daily storage rate (USD)<input name="dailyRate" type="number" min="0" step="0.01" value="0" required></label>
        <label>Reason for tow<input name="reason" minlength="5" required></label>
        <button class="button button-orange" type="submit">Create tow record</button></form>` : '<p class="muted">Ask an owner or dispatcher to add a storage facility before submitting a tow.</p>'}
    </section>` : ''}
    <section class="portal-section"><div class="section-title-row"><h3>Vehicle inventory</h3><span class="privacy-note">Visible to your company only</span></div>
      ${inventory.length ? `<div class="inventory-list" id="company-inventory">${inventory.map((item) => renderInventoryItem(item, user)).join('')}</div>` : '<div class="inventory-list" id="company-inventory"></div><p class="muted">No vehicle records yet. Submit a tow to start your inventory.</p>'}
      ${inventoryPage.hasMore ? `<button class="button button-dark load-more-button" data-load-inventory data-role="${escapeHtml(user.role)}" data-before-date="${escapeHtml(inventoryPage.nextCursor.beforeDate)}" data-before-id="${escapeHtml(inventoryPage.nextCursor.beforeId)}" type="button">Load more vehicles</button>` : ''}
    </section>` : ''}
    <p class="form-hint">Estimates are informational only. Final release balances and payments are confirmed directly with your company.</p>`;
}

async function openPortal() {
  try {
    const { user } = await api('/api/auth/me');
    const target = $('#portal-content');
    target.innerHTML = '<p class="muted">Loading your secure portal…</p>';
    openDialog($('#portal-dialog'));
    if (user.role === 'administrator') {
      const [companiesData, auditData, alertData, fraudData, reportingData, partnerAccountsData] = await Promise.all([
        api('/api/admin/companies'),
        api('/api/admin/audit'),
        api('/api/admin/alerts'),
        api('/api/admin/fraud-events'),
        api('/api/admin/reporting'),
        api('/api/admin/partner-access'),
      ]);
      renderAdminPortal(companiesData.companies, auditData.auditLog, alertData.deliveryQueue, fraudData.fraudEvents, reportingData.reporting, partnerAccountsData.partnerAccounts, target);
      return;
    }
    const [companyData, facilitiesData, inventoryData, billingData, membersData, claimsData, incidentsData] = await Promise.all([
      api('/api/company/status'),
      api('/api/company/facilities'),
      api('/api/company/inventory'),
      api('/api/billing/status'),
      user.role === 'company_owner' ? api('/api/company/users') : Promise.resolve({ users: [] }),
      ['company_owner', 'dispatcher'].includes(user.role) ? api('/api/company/recovery-claims') : Promise.resolve({ claims: [] }),
      ['property_manager', 'company_owner', 'dispatcher'].includes(user.role) ? api('/api/property/incidents') : Promise.resolve({ incidents: [] }),
    ]);
    target.innerHTML = companyPortalHtml(companyData.company, facilitiesData.facilities, inventoryData, billingData, membersData.users, claimsData.claims, incidentsData.incidents, user);
  } catch (error) {
    closeDialog($('#portal-dialog'));
    toast(error.message, true);
  }
}

function renderAdminPortal(companies, auditLog, deliveryQueue, fraudEvents, reporting, partnerAccounts, target) {
  const notificationCount = deliveryQueue.reduce((sum, item) => sum + item.count, 0);
  target.innerHTML = `
    <div class="portal-header"><div><p class="eyebrow">NETWORK CONTROL</p><h2>Administrator command center</h2></div>
      <button class="button button-outline" data-action="logout" type="button">Sign out</button></div>
    <section class="portal-section"><h3>Account security</h3><form class="compact-form" data-form="password-change">
      <label>Current password<input name="currentPassword" type="password" autocomplete="current-password" required></label>
      <label>New password (12+ characters)<input name="newPassword" type="password" minlength="12" maxlength="128" autocomplete="new-password" required></label>
      <button class="button button-dark" type="submit">Change password</button>
    </form></section>
    <section class="portal-section"><div class="section-title-row"><h3>Network reporting</h3><button class="button button-dark button-small" data-download-report type="button">Download CSV</button></div>
      <div class="report-grid">
        <div><span>COMPANIES</span><strong>${companies.length}</strong></div>
        <div><span>TOW RECORDS</span><strong>${reporting.tows.total}</strong></div>
        <div><span>TOWS · 30 DAYS</span><strong>${reporting.tows.last_30_days}</strong></div>
        <div><span>RELEASED VEHICLES</span><strong>${reporting.tows.released}</strong></div>
        <div><span>RECOVERY CLAIMS</span><strong>${reporting.claimsByStatus.reduce((sum, row) => sum + row.count, 0)}</strong></div>
        <div><span>FRAUD EVENTS</span><strong>${reporting.fraudByStatus.reduce((sum, row) => sum + row.count, 0)}</strong></div>
      </div>
      <p class="form-hint">Snapshot generated ${escapeHtml(new Date(reporting.generatedAt).toLocaleString())}. The CSV contains aggregate counts, not individual vehicle records.</p>
    </section>
    <section class="portal-section"><div class="section-title-row"><h3>Company applications</h3><span class="privacy-note">${companies.length} records</span></div>
      ${companies.length ? `<div class="admin-list">${companies.map((company) => `<article class="admin-company">
        <div><strong>${escapeHtml(company.legal_name)}</strong><span>${escapeHtml(company.owner_name)} · ${escapeHtml(company.contact_email)} · ${escapeHtml(company.phone)}</span><small>${company.service_areas.map((area) => `${escapeHtml(area.county)}, ${escapeHtml(area.state)}`).join(' · ') || 'No service areas'}</small><span class="status-chip">${escapeHtml(company.status)}</span><small>Membership: ${escapeHtml(company.membership_tier)} · ${escapeHtml(company.membership_status)}</small>${company.review_note ? `<p>${escapeHtml(company.review_note)}</p>` : ''}</div>
        <div class="admin-actions">${company.status !== 'approved' ? `<button class="button button-orange button-small" data-review="${escapeHtml(company.id)}" data-status="approved" type="button">Approve</button>` : `<button class="button button-outline button-small" data-review="${escapeHtml(company.id)}" data-status="suspended" type="button">Suspend</button>`}${company.status !== 'rejected' ? `<button class="button button-outline button-small" data-review="${escapeHtml(company.id)}" data-status="rejected" type="button">Reject</button>` : ''}</div>
      </article>`).join('')}</div>` : '<p class="muted">No company applications have been submitted.</p>'}
    </section>
    <section class="portal-section"><div class="section-title-row"><h3>Partner account access</h3><span class="privacy-note">${partnerAccounts.filter((account) => !account.partner_access_approved).length} pending review</span></div>
      <p class="form-hint">Review property-manager and law-enforcement accounts before they can use partner workflows. Approval is an internal review, not external identity verification.</p>
      ${partnerAccounts.length ? `<div class="admin-list">${partnerAccounts.map((account) => `<article class="admin-company">
        <div><strong>${escapeHtml(account.full_name)} · ${escapeHtml(account.role.replaceAll('_', ' '))}</strong><span>${escapeHtml(account.email)} · ${escapeHtml(account.company_name)}</span>
          <small>Created ${escapeHtml(new Date(account.created_at).toLocaleDateString())}</small>
          <span class="status-chip">${account.partner_access_approved ? 'access approved' : 'awaiting review'}</span>
          ${account.partner_access_review_note ? `<p>${escapeHtml(account.partner_access_review_note)}</p>` : ''}
        </div>
        <div class="admin-actions"><button class="button ${account.partner_access_approved ? 'button-outline' : 'button-orange'} button-small" data-partner-access="${escapeHtml(account.id)}" data-approved="${account.partner_access_approved ? 'false' : 'true'}" type="button">${account.partner_access_approved ? 'Revoke access' : 'Approve access'}</button></div>
      </article>`).join('')}</div>` : '<p class="muted">No partner accounts have been created.</p>'}
    </section>
    <section class="portal-section"><h3>Missing vehicle alerts</h3>
      ${notificationCount ? `<div class="coverage-list">${deliveryQueue.map((item) => `<div class="coverage-row"><span><strong>${escapeHtml(item.status)}</strong></span><span>${item.count} notifications</span></div>`).join('')}</div>` : '<p class="muted">No matching alert notifications are queued.</p>'}
    </section>
    <section class="portal-section"><div class="section-title-row"><h3>Fraud review queue</h3><span class="privacy-note">${fraudEvents.length} events</span></div>
      ${fraudEvents.length ? `<div class="fraud-list">${fraudEvents.map((event) => `<article class="fraud-record">
        <div><strong>${escapeHtml(event.type.replaceAll('_', ' '))}</strong><span>${escapeHtml(event.company_name)} · ${escapeHtml(event.severity)} severity · ${escapeHtml(event.status)}</span><small>${escapeHtml(new Date(event.created_at).toLocaleString())}${event.reviewed_by_email ? ` · Reviewed by ${escapeHtml(event.reviewed_by_email)}` : ''}</small>${event.review_note ? `<p>${escapeHtml(event.review_note)}</p>` : ''}</div>
        ${event.status === 'open' || event.status === 'investigating' ? `<div class="fraud-actions"><button class="button button-outline button-small" data-fraud-status="${escapeHtml(event.id)}" data-next-status="investigating" type="button">Investigate</button><button class="button button-dark button-small" data-fraud-status="${escapeHtml(event.id)}" data-next-status="cleared" type="button">Clear</button><button class="button button-orange button-small" data-fraud-status="${escapeHtml(event.id)}" data-next-status="confirmed" type="button">Confirm</button></div>` : ''}
      </article>`).join('')}</div>` : '<p class="muted">No suspicious events have been recorded.</p>'}
    </section>
    <section class="portal-section"><h3>Recent audit log</h3>
      ${auditLog.length ? `<div class="audit-list">${auditLog.slice(0, 40).map((entry) => `<div><strong>${escapeHtml(entry.action)}</strong><span>${escapeHtml(entry.actor_email ?? 'System')} · ${escapeHtml(entry.company_name ?? 'Network')}</span><small>${escapeHtml(new Date(entry.created_at).toLocaleString())} · ${escapeHtml(entry.entity_type)} ${escapeHtml(entry.entity_id ?? '')}</small></div>`).join('')}</div>` : '<p class="muted">Audit events will appear here as company and inventory activity occurs.</p>'}
    </section>`;
}

async function formDataToObject(form) {
  const values = Object.fromEntries(new FormData(form).entries());
  if (values.counties) values.counties = values.counties.split(',').map((county) => county.trim()).filter(Boolean);
  if (form.dataset.form === 'recovery-claim') {
    values.ownershipAttestation = new FormData(form).get('ownershipAttestation') === 'true';
  }
  if (values.dailyRate !== undefined) values.dailyRateCents = Math.round(Number(values.dailyRate) * 100);
  delete values.dailyRate;
  if (values.year === '') delete values.year;
  return values;
}

$('#year').textContent = new Date().getFullYear();
const stateSelect = $('#search-form [name=registrationState]');
stateSelect.innerHTML += states.map(([code, label]) => `<option value="${code}">${label}</option>`).join('');
$('#search-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const values = await formDataToObject(event.currentTarget);
  Object.keys(values).forEach((key) => { if (!values[key]) delete values[key]; });
  const target = $('#search-results');
  target.innerHTML = '<div class="loading-state"><span></span>Searching approved company records…</div>';
  try {
    showSearchResults(await api('/api/search', { method: 'POST', body: JSON.stringify(values) }));
  } catch (error) {
    target.innerHTML = `<div class="notice notice-error">${escapeHtml(error.message)}</div>`;
  }
});

document.addEventListener('click', async (event) => {
  const openButton = event.target.closest('[data-open]');
  if (openButton) {
    showAuth(openButton.dataset.open === 'register' ? 'register' : 'login');
    return;
  }
  const authModeButton = event.target.closest('[data-auth-mode]');
  if (authModeButton) {
    showAuth(authModeButton.dataset.authMode);
    return;
  }
  if (event.target.closest('.modal-close')) {
    closeDialog(event.target.closest('dialog'));
    return;
  }
  const loginButton = event.target.closest('#open-login, #open-login-company, #open-login-partner, #open-login-admin');
  if (loginButton) {
    showAuth('login');
    return;
  }
  if (event.target.closest('#check-claim-status')) {
    showRecoveryLookup();
    return;
  }
  const payClaim = event.target.closest('[data-claim-pay]');
  if (payClaim) {
    const form = $('#auth-content form[data-form="recovery-status"]');
    showRecoveryPayment(form.elements.claimReference.value, form.elements.email.value);
    return;
  }
  const recoveryButton = event.target.closest('[data-recovery-tracking]');
  if (recoveryButton) {
    showRecoveryClaim(recoveryButton.dataset.recoveryTracking);
    return;
  }
  const billingPlanButton = event.target.closest('[data-billing-plan]');
  if (billingPlanButton) {
    try {
      const { url } = await api('/api/billing/checkout', {
        method: 'POST',
        body: JSON.stringify({ plan: billingPlanButton.dataset.billingPlan }),
      });
      window.location.assign(url);
    } catch (error) {
      toast(error.message, true);
    }
    return;
  }
  if (event.target.closest('[data-billing-portal]')) {
    try {
      const { url } = await api('/api/billing/portal', { method: 'POST', body: JSON.stringify({}) });
      window.location.assign(url);
    } catch (error) {
      toast(error.message, true);
    }
    return;
  }
  if (event.target.closest('[data-action="logout"]')) {
    try {
      await api('/api/auth/logout', { method: 'POST' });
      closeDialog($('#portal-dialog'));
      toast('You have signed out.');
    } catch (error) { toast(error.message, true); }
    return;
  }
  if (event.target.closest('[data-download-report]')) {
    try {
      const response = await fetch('/api/admin/reporting.csv', { credentials: 'same-origin' });
      if (!response.ok) throw new Error('The network report could not be downloaded.');
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'wtf-towed-network-report.csv';
      document.body.append(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      toast('Aggregate network report downloaded.');
    } catch (error) { toast(error.message, true); }
    return;
  }
  const claimReview = event.target.closest('[data-claim-status]');
  if (claimReview) {
    const status = claimReview.dataset.nextStatus;
    const reviewNote = window.prompt(
      status === 'needs_evidence'
        ? 'Describe the evidence needed:'
        : status === 'approved'
          ? 'Approval note for the claim:'
          : 'Reason for rejection:',
      '',
    );
    if (!reviewNote || reviewNote.trim().length < 3) {
      toast('A review note of at least 3 characters is required.', true);
      return;
    }
    const readinessReview = event.target.closest('[data-readiness]');
    if (readinessReview) {
      const ownershipEvidenceVerified = window.confirm('Confirm that ownership evidence was verified by the towing company?');
      const balanceConfirmed = window.confirm('Confirm that the release balance was verified? This does not process a payment.');
      let releaseBalanceCents;
      if (balanceConfirmed) {
        const balanceInput = window.prompt('Confirmed release balance in USD:', '');
        const balanceAmount = Number(balanceInput);
        if (!Number.isFinite(balanceAmount) || balanceAmount <= 0) {
          toast('A positive release balance in USD is required.', true);
          return;
        }
        releaseBalanceCents = Math.round(balanceAmount * 100);
      }
      const releaseAuthorized = ownershipEvidenceVerified && balanceConfirmed
        ? window.confirm('Authorize release? This confirms readiness only and must still be followed by company procedures.')
        : false;
      const reviewNote = window.prompt('Recovery readiness review note:', '');
      if (!reviewNote || reviewNote.trim().length < 3) {
        toast('A readiness review note of at least 3 characters is required.', true);
        return;
      }
      try {
        await api(`/api/company/recovery-claims/${readinessReview.dataset.readiness}/readiness`, {
          method: 'PATCH',
          body: JSON.stringify({ ownershipEvidenceVerified, balanceConfirmed, releaseAuthorized, releaseBalanceCents, reviewNote }),
        });
        await openPortal();
        toast('Recovery readiness checklist updated.');
      } catch (error) { toast(error.message, true); }
      return;
    }
    try {
      await api(`/api/company/recovery-claims/${claimReview.dataset.claimStatus}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status, reviewNote }),
      });
      await openPortal();
      toast(`Recovery claim ${status.replaceAll('_', ' ')}.`);
    } catch (error) { toast(error.message, true); }
    return;
  }
  const propertyReview = event.target.closest('[data-property-status]');
  if (propertyReview) {
    const status = propertyReview.dataset.nextStatus;
    const reviewNote = window.prompt(status === 'accepted' ? 'Acceptance note:' : 'Decline reason:', '');
    if (!reviewNote || reviewNote.trim().length < 3) {
      toast('A review note of at least 3 characters is required.', true);
      return;
    }
    try {
      await api(`/api/property/incidents/${propertyReview.dataset.propertyStatus}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status, reviewNote }),
      });
      await openPortal();
      toast(`Property incident ${status}.`);
    } catch (error) { toast(error.message, true); }
    return;
  }
  const fraudReview = event.target.closest('[data-fraud-status]');
  if (fraudReview) {
    const status = fraudReview.dataset.nextStatus;
    const reviewNote = window.prompt(
      status === 'confirmed'
        ? 'Confirmation findings:'
        : status === 'cleared'
          ? 'Reason for clearing this event:'
          : 'Investigation note:',
      '',
    );
    if (!reviewNote || reviewNote.trim().length < 3) {
      toast('A review note of at least 3 characters is required.', true);
      return;
    }
    try {
      await api(`/api/admin/fraud-events/${fraudReview.dataset.fraudStatus}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status, reviewNote }),
      });
      await openPortal();
      toast(`Fraud event marked ${status}.`);
    } catch (error) { toast(error.message, true); }
    return;
  }
  const partnerAccess = event.target.closest('[data-partner-access]');
  if (partnerAccess) {
    const approved = partnerAccess.dataset.approved === 'true';
    const reviewNote = window.prompt(approved ? 'Why should this account receive partner access?' : 'Why is partner access being revoked?', '');
    if (!reviewNote || reviewNote.trim().length < 3) {
      toast('A review note of at least 3 characters is required.', true);
      return;
    }
    try {
      await api(`/api/admin/partner-access/${partnerAccess.dataset.partnerAccess}`, {
        method: 'PATCH',
        body: JSON.stringify({ approved, reviewNote }),
      });
      await openPortal();
      toast(approved ? 'Partner access approved.' : 'Partner access revoked; active sessions were ended.');
    } catch (error) { toast(error.message, true); }
    return;
  }
  const loadMore = event.target.closest('[data-load-inventory]');
  if (loadMore) {
    loadMore.disabled = true;
    try {
      const params = new URLSearchParams({
        beforeDate: loadMore.dataset.beforeDate,
        beforeId: loadMore.dataset.beforeId,
      });
      const page = await api(`/api/company/inventory?${params}`);
      $('#company-inventory').insertAdjacentHTML('beforeend', page.inventory.map((item) => renderInventoryItem(item, { role: loadMore.dataset.role })).join(''));
      if (page.hasMore) {
        loadMore.dataset.beforeDate = page.nextCursor.beforeDate;
        loadMore.dataset.beforeId = page.nextCursor.beforeId;
        loadMore.disabled = false;
      } else {
        loadMore.remove();
      }
    } catch (error) {
      loadMore.disabled = false;
      toast(error.message, true);
    }
    return;
  }
  const memberToggle = event.target.closest('[data-user-active]');
  if (memberToggle) {
    const active = memberToggle.dataset.nextActive === 'true';
    if (!active && !window.confirm('Deactivate this team member and revoke all active sessions?')) return;
    try {
      await api(`/api/company/users/${memberToggle.dataset.userActive}/active`, {
        method: 'PATCH',
        body: JSON.stringify({ active }),
      });
      await openPortal();
      toast(active ? 'Team member reactivated. They must sign in again.' : 'Team member deactivated and sessions revoked.');
    } catch (error) { toast(error.message, true); }
    return;
  }
  const review = event.target.closest('[data-review]');
  if (review) {
    const status = review.dataset.status;
    const action = status === 'approved' ? 'Approve' : status === 'suspended' ? 'Suspend' : 'Reject';
    if (!window.confirm(`${action} this company?`)) return;
    const note = status === 'suspended'
      ? window.prompt('Required reason for suspension:')
      : status === 'rejected'
        ? window.prompt('Optional reason for rejection:')
        : '';
    if (note === null) return;
    if (status === 'suspended' && note.trim().length < 3) {
      toast('A suspension reason of at least 3 characters is required.', true);
      return;
    }
    try {
      await api(`/api/admin/companies/${review.dataset.review}/review`, {
        method: 'PATCH',
        body: JSON.stringify({ status, note }),
      });
      await openPortal();
      toast(`Company ${status}.`);
    } catch (error) { toast(error.message, true); }
  }
});

document.addEventListener('change', async (event) => {
  const statusControl = event.target.closest('[data-status-for]');
  if (!statusControl) return;
  if (statusControl.value === 'released' && !window.confirm('Mark this vehicle as released?')) {
    await openPortal();
    return;
  }
  try {
    await api(`/api/company/inventory/${statusControl.dataset.statusFor}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ releaseStatus: statusControl.value }),
    });
    toast('Vehicle release status updated.');
    await openPortal();
  } catch (error) { toast(error.message, true); }
});

document.addEventListener('submit', async (event) => {
  const form = event.target.closest('[data-form]');
  if (!form) return;
  event.preventDefault();
  try {
    const values = await formDataToObject(form);
    const formType = form.dataset.form;
    if (formType === 'register') {
      await api('/api/auth/register-company', { method: 'POST', body: JSON.stringify(values) });
      closeDialog($('#auth-dialog'));
      toast('Application submitted. You can sign in to check its review status.');
    } else if (formType === 'login') {
      await api('/api/auth/login', { method: 'POST', body: JSON.stringify(values) });
      closeDialog($('#auth-dialog'));
      await openPortal();
    } else if (formType === 'password-change') {
      const result = await api('/api/auth/password/change', { method: 'POST', body: JSON.stringify(values) });
      toast(result.message);
    } else if (formType === 'password-reset-request') {
      const result = await api('/api/auth/password-reset/request', { method: 'POST', body: JSON.stringify(values) });
      closeDialog($('#auth-dialog'));
      toast(result.message);
    } else if (formType === 'password-reset-confirm') {
      const result = await api('/api/auth/password-reset/confirm', { method: 'POST', body: JSON.stringify(values) });
      closeDialog($('#auth-dialog'));
      history.replaceState(null, '', `${location.pathname}${location.hash}`);
      toast(result.message);
    } else if (formType === 'alert') {
      Object.keys(values).forEach((key) => { if (!values[key]) delete values[key]; });
      const result = await api('/api/alerts', { method: 'POST', body: JSON.stringify(values) });
      form.outerHTML = `<div class="notice notice-success">${escapeHtml(result.message)}</div>`;
    } else if (formType === 'recovery-claim') {
      Object.keys(values).forEach((key) => { if (values[key] === '') delete values[key]; });
      const result = await api('/api/recovery-claims', { method: 'POST', body: JSON.stringify(values) });
      toast(`Claim ${result.claim.referenceNumber} submitted for towing-company review.`);
      showRecoveryLookup(result.claim.referenceNumber, values.email);
      const status = await api(`/api/recovery-claims/${encodeURIComponent(result.claim.referenceNumber)}/status`, {
        method: 'POST',
        body: JSON.stringify({ email: values.email }),
      });
      renderRecoveryStatus(status.claim);
    } else if (formType === 'recovery-status') {
      const status = await api(`/api/recovery-claims/${encodeURIComponent(values.claimReference)}/status`, {
        method: 'POST',
        body: JSON.stringify({ email: values.email }),
      });
      renderRecoveryStatus(status.claim);
    } else if (formType === 'recovery-payment') {
      const result = await api(`/api/recovery-claims/${encodeURIComponent(values.claimReference)}/payment`, {
        method: 'POST',
        body: JSON.stringify({ email: values.email }),
      });
      closeDialog($('#auth-dialog'));
      if (result.url) window.location.assign(result.url);
    } else if (formType === 'facility') {
      await api('/api/company/facilities', { method: 'POST', body: JSON.stringify(values) });
      toast('Storage facility saved.');
      await openPortal();
    } else if (formType === 'tow') {
      await api('/api/tows', { method: 'POST', body: JSON.stringify(values) }).then((result) => {
        toast(`Tow record created · ${result.tow.tracking_number}`);
      });
      await openPortal();
    } else if (formType === 'add-user') {
      await api('/api/company/users', { method: 'POST', body: JSON.stringify(values) });
      toast('Team member added.');
      await openPortal();
    } else if (formType === 'property-incident') {
      Object.keys(values).forEach((key) => { if (!values[key]) delete values[key]; });
      await api('/api/property/incidents', { method: 'POST', body: JSON.stringify(values) });
      toast('Property incident submitted.');
      await openPortal();
    } else if (formType === 'law-lookup') {
      Object.keys(values).forEach((key) => { if (!values[key]) delete values[key]; });
      const result = await api('/api/law-enforcement/lookup', { method: 'POST', body: JSON.stringify(values) });
      const target = $('#law-lookup-results');
      target.innerHTML = result.records.length
        ? `<div class="lookup-list">${result.records.map((record) => `<article class="lookup-record"><strong>${escapeHtml(record.tracking_number)} · ${escapeHtml(record.license_plate)} ${escapeHtml(record.registration_state)}</strong><span>${escapeHtml([record.vehicle_year, record.vehicle_color, record.make, record.model].filter(Boolean).join(' '))}</span><span>${escapeHtml(record.facility_name)} · ${escapeHtml(record.facility_address)}, ${escapeHtml(record.facility_city)}, ${escapeHtml(record.facility_state)} ${escapeHtml(record.postal_code)}</span><small>Released status: ${escapeHtml(record.release_status)} · ${escapeHtml(record.authorizationNotice)}</small></article>`).join('')}</div>`
        : '<p class="muted">No matching company record was found.</p>';
    } else if (formType === 'photos') {
      const body = new FormData(form);
      await api(`/api/tows/${form.dataset.towId}/photos`, { method: 'POST', body });
      toast('Vehicle photos uploaded securely.');
      await openPortal();
    }
  } catch (error) {
    toast(error.message, true);
  }
});

$('#menu-toggle').addEventListener('click', (event) => {
  const expanded = event.currentTarget.getAttribute('aria-expanded') === 'true';
  event.currentTarget.setAttribute('aria-expanded', String(!expanded));
  $('.main-nav').classList.toggle('nav-open', !expanded);
});

document.querySelectorAll('.main-nav a').forEach((link) => link.addEventListener('click', () => {
  $('.main-nav').classList.remove('nav-open');
  $('#menu-toggle').setAttribute('aria-expanded', 'false');
}));

document.querySelectorAll('dialog').forEach((dialog) => dialog.addEventListener('click', (event) => {
  if (event.target === dialog) closeDialog(dialog);
}));

window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  installPrompt = event;
  const button = $('#install-app');
  if (button) button.hidden = false;
});
$('#install-app').addEventListener('click', async () => {
  if (!installPrompt) return;
  await installPrompt.prompt();
  installPrompt = null;
  $('#install-app').hidden = true;
});
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch((error) => console.warn('PWA setup unavailable:', error)));
}

loadCoverage();
const billingReturn = new URLSearchParams(location.search).get('billing');
if (billingReturn) {
  const billingMessages = {
    success: 'Checkout completed. Your membership status will refresh after Stripe confirms the subscription.',
    cancelled: 'Checkout was cancelled. No subscription was started.',
    returned: 'You returned from the billing portal. Your billing details are up to date.',
  };
  if (billingMessages[billingReturn]) toast(billingMessages[billingReturn]);
  history.replaceState(null, '', `${location.pathname}${location.hash}`);
}
const recoveryReturn = new URLSearchParams(location.search).get('recovery');
const recoveryReference = new URLSearchParams(location.search).get('claim') ?? '';
if (recoveryReturn && /^CLM-[A-F0-9]{10}$/.test(recoveryReference)) {
  toast(recoveryReturn === 'success'
    ? 'Checkout returned. Confirm your claim status below; payment updates after Stripe confirms it.'
    : 'Checkout was cancelled. You can check your claim status or contact the towing company.');
  showRecoveryLookup(recoveryReference);
  history.replaceState(null, '', `${location.pathname}${location.hash}`);
}
