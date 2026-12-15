'use strict';
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money = v => '$' + Number(v || 0).toFixed(2);
const titleCase = v => String(v || '').replaceAll('_', ' ').toLowerCase().replace(/\b\w/g, c => c.toUpperCase());
const serviceIcons = {
  plumbing:'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.7 6.3a4.5 4.5 0 0 0-6 6L3 18l3 3 5.7-5.7a4.5 4.5 0 0 0 6-6l-3 3-2.5-.5-.5-2.5 3-3Z"/></svg>',
  hvac:'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2v20M4 6l16 12M20 6 4 18M12 2l-2 3m2-3 2 3M12 22l-2-3m2 3 2-3M4 6l3.6.4M4 6l.4 3.6M20 18l-3.6-.4m3.6.4-.4-3.6M20 6l-3.6.4M20 6l-.4 3.6M4 18l3.6-.4M4 18l.4-3.6"/></svg>',
  electrical:'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13 2 4 14h6l-1 8 9-12h-6l1-8Z"/></svg>',
  cleaning:'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 1.7 4.6L18 9l-4.3 1.4L12 15l-1.7-4.6L6 9l4.3-1.4L12 3Z"/><path d="m19 15 .8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15ZM5 16l.7 1.8L7.5 18.5l-1.8.7L5 21l-.7-1.8L2.5 18.5l1.8-.7L5 16Z"/></svg>',
  handyman:'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m14 7 3-3 4 4-3 3"/><path d="m13 8 3 3-8.5 8.5a2.1 2.1 0 0 1-3-3L13 8Z"/><path d="M5 5l4 4"/></svg>'
};
const serviceCopy = {
  plumbing:'Leaks, blocked drains, taps, toilets and pipe repairs.',
  hvac:'Heating and cooling faults, servicing and thermostat problems.',
  electrical:'Fault finding, lighting, sockets and breaker problems.',
  cleaning:'Regular home cleaning and one-off deep cleans.',
  handyman:'Small repairs, fittings, mounting and odd jobs around the house.'
};
const fallbackIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4 11 8-7 8 7"/><path d="M6.5 9.5V20h11V9.5"/><path d="M10 20v-6h4v6"/></svg>';
let token = sessionStorage.getItem('fixflow-token') || '';
// First-paint seed matching the static cards in index.html, so the booking
// summary works instantly. loadServices() refreshes from the API (the source
// of truth) in the background; a slow or failed API never blanks the page.
let services = [
  { id:'plumbing', label:'Plumbing', startingPrice:182.70, slaHours:24 },
  { id:'hvac', label:'HVAC', startingPrice:208.95, slaHours:24 },
  { id:'electrical', label:'Electrical', startingPrice:199.50, slaHours:24 },
  { id:'cleaning', label:'Cleaning', startingPrice:98.70, slaHours:72 },
  { id:'handyman', label:'Handyman', startingPrice:130.20, slaHours:72 }
];
let user = null, jobs = [], bookingKey = crypto.randomUUID(), toastTimer;

function toast(message, isError = false) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.toggle('error-toast', isError);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3800);
}
async function api(path, options = {}) {
  const res = await fetch(path, { ...options, headers: {
    'Content-Type':'application/json',
    ...(token ? {Authorization:'Bearer ' + token} : {}),
    ...(options.headers || {})
  }});
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Request failed. Please try again.');
  return data;
}
function setLoading(button, loading, label) {
  if (!button) return;
  if (loading) {
    button.dataset.originalLabel = button.innerHTML;
    button.disabled = true;
    button.classList.add('is-loading');
    button.innerHTML = `<span>${esc(label)}</span>`;
  } else {
    button.disabled = false;
    button.classList.remove('is-loading');
    if (button.dataset.originalLabel) button.innerHTML = button.dataset.originalLabel;
  }
}
function updateBookingSummary() {
  const select = $('#serviceSelect');
  const service = services.find(s => s.id === select.value);
  const zone = $('#zoneSelect').selectedOptions[0]?.textContent || 'Central';
  const windowText = $('#windowSelect').value;
  $('#bookingSummary').textContent = service
    ? `${service.label} in ${zone} · ${windowText} · from ${money(service.startingPrice)}`
    : 'Choose a service to see your booking summary.';
  $$('[data-service-card]').forEach(card => {
    const selected = card.dataset.serviceCard === select.value;
    card.classList.toggle('selected', selected);
    card.setAttribute('aria-current', selected ? 'true' : 'false');
  });
}
function renderServices() {
  const current = $('#serviceSelect').value;
  $('#serviceGrid').innerHTML = services.map(s => `<article class="service-card" data-service-card="${esc(s.id)}">
      <span class="selected-tag">Selected</span>
      <div class="service-icon">${serviceIcons[s.id] || fallbackIcon}</div>
      <h3>${esc(s.label)}</h3>
      <p>${esc(serviceCopy[s.id] || 'Home repair and maintenance work.')}</p>
      <div class="service-meta"><div class="price">${money(s.startingPrice)}<span>starting estimate</span></div><span class="sla">${esc(s.slaHours)}h SLA</span></div>
      <a class="btn btn-light btn-small" href="#book" data-service="${esc(s.id)}">Book ${esc(s.label.toLowerCase())}</a>
    </article>`).join('');
  $('#serviceSelect').innerHTML = services.map(s => `<option value="${esc(s.id)}">${esc(s.label)} · from ${money(s.startingPrice)}</option>`).join('');
  if (services.some(s => s.id === current)) $('#serviceSelect').value = current;
  $$('[data-service]').forEach(a => a.addEventListener('click', () => {
    $('#serviceSelect').value = a.dataset.service;
    updateBookingSummary();
    toast(`${a.textContent.trim()} selected. Complete the form to confirm.`);
  }));
  updateBookingSummary();
}
async function loadServices() {
  // Background refresh only: the seeded cards are already on screen, so a
  // serverless cold start here no longer blocks or blanks the page.
  try {
    const data = await api('/api/public/services');
    if (Array.isArray(data.services) && data.services.length) {
      services = data.services;
      renderServices();
    }
  } catch (_) { /* keep the seeded services; booking still validates server-side */ }
}
$('#serviceSelect').addEventListener('change', updateBookingSummary);
$('#zoneSelect').addEventListener('change', updateBookingSummary);
$('#windowSelect').addEventListener('change', updateBookingSummary);
$('#descriptionInput').addEventListener('input', event => {
  $('#descriptionCount').textContent = `${event.target.value.length} / 1000`;
});

$('#bookingForm').addEventListener('input', event => event.target.removeAttribute?.('aria-invalid'));
$('#bookingForm').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget, btn = $('#bookingSubmit'), error = $('#bookingError'), success = $('#bookingSuccess');
  error.textContent = ''; success.hidden = true;
  const body = Object.fromEntries(new FormData(form).entries());
  // Same validator the backend runs (shared /engine.js), so a fake phone or
  // junk field is stopped here with a clear message and again on the server.
  const problems = window.HomeServicesEngine
    ? window.HomeServicesEngine.validateLead(body, bookingKey) : [];
  form.querySelectorAll('[aria-invalid]').forEach(el => el.removeAttribute('aria-invalid'));
  if (problems.length || !form.reportValidity()) {
    const message = problems[0] ||
      'Please complete the highlighted fields and describe the problem in at least 10 characters.';
    error.textContent = message;
    const fieldName = /phone|country code/i.test(message) ? 'phone'
      : /email/i.test(message) ? 'email'
      : /name|customer/i.test(message) ? 'customer'
      : /address/i.test(message) ? 'address'
      : /describe|description/i.test(message) ? 'description' : null;
    const field = fieldName && form.elements[fieldName];
    if (field) { field.setAttribute('aria-invalid', 'true'); field.focus(); }
    toast(message, true);
    return;
  }
  setLoading(btn, true, 'Scheduling your technician...');
  try {
    const data = await api('/api/public/leads', {method:'POST', headers:{'Idempotency-Key':bookingKey}, body:JSON.stringify(body)});
    const job = data.job;
    success.innerHTML = `<strong>${data.duplicate ? 'This request is already scheduled.' : 'Your technician request is scheduled.'}</strong>
      <span>${data.duplicate ? 'We found the original booking, so no duplicate job was created.' : 'Your job is now in the operations queue.'}</span>
      <div class="success-grid">
        <div><span>Job ID</span>${esc(job.id)}</div>
        <div><span>Status</span>${esc(titleCase(job.status))}</div>
        <div><span>Technician</span>${esc(job.technician?.name || 'To be confirmed')}</div>
        <div><span>Starting estimate</span>${money(job.estimate?.total)}</div>
      </div>
      <button class="btn btn-light btn-small" type="button" id="copyJobBtn">Copy job ID</button>`;
    success.hidden = false;
    $('#copyJobBtn').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(job.id); toast('Job ID copied.'); }
      catch (_) { toast('Copy is not available in this browser.', true); }
    });
    bookingKey = crypto.randomUUID();
    form.reset();
    $('#descriptionCount').textContent = '0 / 1000';
    updateBookingSummary();
    success.scrollIntoView({behavior:'smooth', block:'nearest'});
    toast(data.duplicate ? 'Original booking returned. No duplicate created.' : 'Booking scheduled successfully.');
    if (user) { $('#statusFilter').value = ''; $('#searchInput').value = ''; refreshDashboard(); }
  } catch (e) {
    error.textContent = e.message;
    toast(e.message, true);
  } finally { setLoading(btn, false); }
});

$('#staffBtn').addEventListener('click', () => user ? $('#dashboard').scrollIntoView({behavior:'smooth'}) : $('#loginDialog').showModal());
// CSP is script-src 'self', so inline onclick handlers never run.
// Close buttons are wired here instead, plus backdrop click to dismiss.
$('#loginClose').addEventListener('click', () => $('#loginDialog').close());
document.addEventListener('click', event => {
  const btn = event.target.closest('[data-close-dialog]');
  if (btn) btn.closest('dialog')?.close();
});
for (const dialog of [$('#loginDialog'), $('#jobDialog')]) {
  dialog.addEventListener('click', event => {
    if (event.target === dialog) dialog.close();
  });
}
$('#loginForm').addEventListener('submit', async event => {
  event.preventDefault();
  const btn = $('#loginSubmit');
  $('#loginError').textContent = '';
  setLoading(btn, true, 'Logging in...');
  try {
    const body = Object.fromEntries(new FormData(event.currentTarget).entries());
    const data = await api('/api/auth/login', {method:'POST', body:JSON.stringify(body)});
    token = data.token; user = data.user; sessionStorage.setItem('fixflow-token', token);
    $('#loginDialog').close();
    $('#dashboard').hidden = false;
    await refreshDashboard();
    $('#dashboard').scrollIntoView({behavior:'smooth'});
    toast('Logged in as ' + user.email);
  } catch (e) { $('#loginError').textContent = e.message; }
  finally { setLoading(btn, false); }
});
async function restoreSession() {
  if (!token) return;
  try {
    user = await api('/api/me');
    $('#dashboard').hidden = false;
    $('#staffBtn').textContent = 'Dashboard';
    await refreshDashboard();
  } catch (_) {
    token = ''; user = null; sessionStorage.removeItem('fixflow-token');
  }
}
async function refreshDashboard() {
  if (!user) return;
  $('#staffBtn').textContent = 'Dashboard';
  $('#userLine').textContent = `${user.email} · ${titleCase(user.role)}`;
  $('#dashError').textContent = '';
  const refreshBtn = $('#refreshBtn');
  setLoading(refreshBtn, true, 'Refreshing...');
  try {
    // Single dashboard request: parallel stats+jobs calls can hit different
    // ephemeral serverless instances and show 0 jobs / auth errors.
    const dash = await api('/api/dashboard');
    const stats = dash.stats;
    jobs = dash.jobs;
    const values = stats || {jobs:jobs.length,openJobs:jobs.filter(j=>!['PAID','CANCELLED'].includes(j.status)).length,
      invoices:jobs.filter(j=>j.invoice).length,queued:0,dlq:0,pendingApproval:jobs.filter(j=>j.invoice?.status==='PENDING_APPROVAL').length};
    $('#stats').innerHTML = [['Total jobs',values.jobs],['Open jobs',values.openJobs],['Invoices',values.invoices],
      ['Queued messages',values.queued],['Dead letters',values.dlq],['Pending approval',values.pendingApproval]]
      .map(([label,value]) => `<div class="stat"><strong>${esc(value)}</strong><span>${esc(label)}</span></div>`).join('');
    renderJobs();
  } catch (e) { $('#dashError').textContent = e.message; }
  finally { setLoading(refreshBtn, false); }
}
function nextAction(job) {
  return {SCHEDULED:['DISPATCHED','Dispatch'],DISPATCHED:['IN_PROGRESS','Start work'],IN_PROGRESS:['COMPLETED','Complete job']}[job.status];
}
function statusClass(status) {
  return 'status-' + String(status || '').toLowerCase().replaceAll('_', '-');
}
function renderJobs() {
  const q = $('#searchInput').value.trim().toLowerCase(), status = $('#statusFilter').value;
  const filtered = jobs.filter(j => (!status || j.status === status) &&
    (!q || [j.id,j.customer,j.service,j.status,j.technician?.name,j.address].join(' ').toLowerCase().includes(q)));
  $('#jobs').innerHTML = filtered.length ? filtered.map(job => {
    const next = nextAction(job);
    return `<article class="job">
      <div>
        <span class="badge ${statusClass(job.status)} ${job.urgency==='emergency'?'urgent':''}">${esc(titleCase(job.status))}${job.urgency==='emergency' ? ' · Emergency' : ''}</span>
        <h3>${esc(job.customer)} · ${esc(titleCase(job.service))}</h3>
        <p>${esc(job.description)}</p>
        <p class="job-id">${esc(job.id)} · ${esc(job.address)}</p>
      </div>
      <div class="job-meta">
        <p><strong>Technician</strong><span>${esc(job.technician?.name || 'Unassigned')}</span></p>
        <p><strong>Estimate</strong><span>${money(job.estimate?.total)}</span></p>
        <p><strong>Invoice</strong><span>${job.invoice ? esc(job.invoice.number)+' · '+money(job.invoice.totals?.total) : 'Not generated'}</span></p>
        ${job.invoice ? `<p><strong>Invoice status</strong><span>${esc(titleCase(job.invoice.status))}</span></p>` : ''}
      </div>
      <div class="job-actions">
        <button class="btn btn-light btn-small" data-detail="${esc(job.id)}">Details</button>
        ${next ? `<button class="btn btn-primary btn-small" data-advance="${esc(job.id)}" data-to="${next[0]}">${next[1]}</button>` : ''}
        ${job.status==='COMPLETED' ? `<button class="btn btn-primary btn-small" data-invoice="${esc(job.id)}">Generate invoice</button>` : ''}
        ${job.invoice?.status==='PENDING_APPROVAL' && user.role!=='technician' ? `<button class="btn btn-primary btn-small" data-approve="${esc(job.id)}">Approve invoice</button>` : ''}
        ${job.status==='INVOICED' && job.invoice?.status==='SENT' && user.role!=='technician' ? `<button class="btn btn-primary btn-small" data-paid="${esc(job.id)}">Mark paid</button>` : ''}
      </div>
    </article>`;
  }).join('') : `<div class="empty"><strong>No jobs match this view.</strong>Try a different search or status filter.</div>`;
  bindJobButtons();
}
function bindJobButtons() {
  $$('[data-detail]').forEach(b => b.onclick = () => showJob(b.dataset.detail));
  $$('[data-advance]').forEach(b => b.onclick = () => action(`/api/jobs/${b.dataset.advance}/advance`, {to:b.dataset.to}, 'Job updated.', b));
  $$('[data-approve]').forEach(b => b.onclick = () => action(`/api/jobs/${b.dataset.approve}/approve-invoice`, {}, 'Invoice approved.', b));
  $$('[data-paid]').forEach(b => b.onclick = () => action(`/api/jobs/${b.dataset.paid}/mark-paid`, {}, 'Job marked paid.', b));
  $$('[data-invoice]').forEach(b => b.onclick = () => showJob(b.dataset.invoice, true));
}
async function action(path, body, message, button) {
  setLoading(button, true, 'Working...');
  try {
    await api(path, {method:'POST', body:JSON.stringify(body)});
    toast(message);
    // The job just changed status (e.g. COMPLETED -> INVOICED); a leftover
    // status filter would hide the result the user is looking for.
    $('#statusFilter').value = ''; $('#searchInput').value = '';
    await refreshDashboard();
  } catch (e) {
    toast(e.message, true);
    setLoading(button, false);
  }
}
function showJob(id, invoiceMode=false) {
  const job = jobs.find(j => j.id === id); if (!job) return;
  $('#jobDetail').innerHTML = `<div class="detail">
    <button class="close" type="button" data-close-dialog aria-label="Close">×</button>
    <p class="eyebrow">${esc(job.id)}</p><h2>${esc(job.customer)}</h2>
    <span class="badge ${statusClass(job.status)}">${esc(titleCase(job.status))}</span>
    <div class="detail-grid">
      <div><span>Service</span>${esc(titleCase(job.service))} · ${esc(titleCase(job.urgency))}</div>
      <div><span>Technician</span>${esc(job.technician?.name || 'Unassigned')}</div>
      <div><span>Contact</span>${esc(job.email)}<br>${esc(job.phone)}</div>
      <div><span>Address</span>${esc(job.address)} · ${esc(titleCase(job.zone))}</div>
      <div><span>Preferred time</span>${esc(job.preferredWindow)}</div>
      <div><span>Estimate</span>${money(job.estimate?.total)}</div>
    </div>
    <h3>Problem description</h3><p>${esc(job.description)}</p>
    ${job.invoice ? `<div class="invoice-box"><h3>${esc(job.invoice.number)}</h3><p>Status ${esc(titleCase(job.invoice.status))} · Total ${money(job.invoice.totals?.total)}</p></div>` : ''}
    ${invoiceMode && job.status==='COMPLETED' ? `<form id="invoiceForm" class="invoice-box form-grid">
      <label>Labor hours<input name="laborHours" type="number" min="0" max="100" step="0.25" value="1" required></label>
      <label>Discount %<input name="discountPct" type="number" min="0" max="50" step="1" value="0"></label>
      <label>Part name<input name="partName" placeholder="Optional"></label>
      <label>Part price<input name="partPrice" type="number" min="0" step="0.01" value="0"></label>
      <p class="error wide" id="invoiceError"></p>
      <button class="btn btn-primary wide" id="invoiceSubmit" type="submit">Generate invoice</button>
    </form>` : ''}
    <div class="invoice-box"><h3>History</h3>
      <ul class="history-list">${job.history.map(h => `<li><strong>${esc(titleCase(h.to))}</strong><span>${esc(new Date(h.at).toLocaleString())}</span></li>`).join('')}</ul>
    </div>
  </div>`;
  $('#jobDialog').showModal();
  const form = $('#invoiceForm');
  if (form) form.onsubmit = async e => {
    e.preventDefault();
    const btn = $('#invoiceSubmit');
    const f = Object.fromEntries(new FormData(form).entries());
    const parts = f.partName.trim() ? [{name:f.partName.trim(),qty:1,unitPrice:Number(f.partPrice||0)}] : [];
    setLoading(btn, true, 'Generating...');
    try {
      await api(`/api/jobs/${id}/complete-invoice`, {method:'POST', body:JSON.stringify({
        laborHours:Number(f.laborHours),discountPct:Number(f.discountPct||0),parts})});
      $('#jobDialog').close(); toast('Invoice generated.');
      $('#statusFilter').value = ''; $('#searchInput').value = '';
      await refreshDashboard();
    } catch (err) {
      $('#invoiceError').textContent = err.message;
      setLoading(btn, false);
    }
  };
}
$('#searchInput').addEventListener('input', renderJobs);
$('#statusFilter').addEventListener('change', renderJobs);
$('#refreshBtn').addEventListener('click', refreshDashboard);
$('#flushBtn').addEventListener('click', event => action('/api/outbox/flush', {}, 'Notification queue flushed.', event.currentTarget));
$('#logoutBtn').addEventListener('click', async () => {
  try { await api('/api/auth/logout', {method:'POST', body:'{}'}); } catch (_) {}
  token=''; user=null; jobs=[];
  sessionStorage.removeItem('fixflow-token');
  $('#dashboard').hidden=true;
  $('#staffBtn').textContent='Staff login';
  toast('Logged out.');
  window.scrollTo({top:0, behavior:'smooth'});
});

function initChrome() {
  const topbar = $('#topbar');
  const onScroll = () => topbar.classList.toggle('scrolled', window.scrollY > 12);
  onScroll();
  window.addEventListener('scroll', onScroll, {passive:true});

  const revealItems = $$('.reveal');
  if (!('IntersectionObserver' in window)) {
    revealItems.forEach(el => el.classList.add('visible'));
    return;
  }
  const observer = new IntersectionObserver(entries => {
    entries.forEach(entry => {
      if (entry.isIntersecting) {
        entry.target.classList.add('visible');
        observer.unobserve(entry.target);
      }
    });
  }, {threshold:.12, rootMargin:'0px 0px -40px'});
  revealItems.forEach(el => observer.observe(el));
}
initChrome();
renderServices();
loadServices();
restoreSession();
