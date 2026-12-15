'use strict';
const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money = v => '$' + Number(v || 0).toFixed(2);
const icons = {plumbing:'🔧',hvac:'❄️',electrical:'⚡',cleaning:'✨',handyman:'🛠️'};
let token = sessionStorage.getItem('fixflow-token') || '';
let user = null, jobs = [], bookingKey = crypto.randomUUID();

function toast(message) {
  const el = $('#toast'); el.textContent = message; el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 3600);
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
async function loadServices() {
  try {
    const {services} = await api('/api/public/services');
    $('#serviceGrid').innerHTML = services.map(s => `<article class="service-card">
      <div class="service-icon">${icons[s.id] || '🏠'}</div><h3>${esc(s.label)}</h3>
      <p>Qualified dispatch, tracked work and a clear invoice after completion.</p>
      <div class="price">${money(s.startingPrice)} <span>starting estimate</span></div>
      <p>${esc(s.slaHours)} hour standard SLA</p><a class="btn btn-light btn-small" href="#book" data-service="${esc(s.id)}">Book ${esc(s.label)}</a></article>`).join('');
    $('#serviceSelect').innerHTML = services.map(s => `<option value="${esc(s.id)}">${esc(s.label)}</option>`).join('');
    document.querySelectorAll('[data-service]').forEach(a => a.addEventListener('click', () => { $('#serviceSelect').value = a.dataset.service; }));
  } catch (e) { $('#serviceGrid').innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
}
$('#bookingForm').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget, btn = $('#bookingSubmit'), error = $('#bookingError'), success = $('#bookingSuccess');
  error.textContent = ''; success.hidden = true;
  if (!form.reportValidity()) return;
  btn.disabled = true; btn.textContent = 'Scheduling...';
  try {
    const body = Object.fromEntries(new FormData(form).entries());
    const data = await api('/api/public/leads', {method:'POST', headers:{'Idempotency-Key':bookingKey}, body:JSON.stringify(body)});
    const job = data.job;
    success.innerHTML = `<strong>${data.duplicate ? 'This request is already scheduled.' : 'Your technician request is scheduled.'}</strong>
      Job ${esc(job.id)} · ${esc(job.service)} · ${esc(job.status)}<br>
      Technician: ${esc(job.technician?.name || 'To be confirmed')}<br>
      Starting estimate: ${money(job.estimate?.total)}`;
    success.hidden = false; bookingKey = crypto.randomUUID(); form.reset(); loadServices();
    if (user) refreshDashboard();
  } catch (e) { error.textContent = e.message; }
  finally { btn.disabled = false; btn.textContent = 'Request technician'; }
});
$('#staffBtn').addEventListener('click', () => user ? $('#dashboard').scrollIntoView({behavior:'smooth'}) : $('#loginDialog').showModal());
$('#loginForm').addEventListener('submit', async event => {
  event.preventDefault();
  const btn = $('#loginSubmit'); btn.disabled = true; $('#loginError').textContent = '';
  try {
    const body = Object.fromEntries(new FormData(event.currentTarget).entries());
    const data = await api('/api/auth/login', {method:'POST', body:JSON.stringify(body)});
    token = data.token; user = data.user; sessionStorage.setItem('fixflow-token', token);
    $('#loginDialog').close(); await refreshDashboard();
    $('#dashboard').hidden = false; $('#dashboard').scrollIntoView({behavior:'smooth'});
    toast('Logged in as ' + user.email);
  } catch (e) { $('#loginError').textContent = e.message; }
  finally { btn.disabled = false; }
});
async function restoreSession() {
  if (!token) return;
  try { user = await api('/api/me'); $('#dashboard').hidden = false; await refreshDashboard(); }
  catch (_) { token = ''; user = null; sessionStorage.removeItem('fixflow-token'); }
}
async function refreshDashboard() {
  if (!user) return;
  $('#userLine').textContent = `${user.email} · ${user.role}`;
  $('#dashError').textContent = '';
  try {
    const [stats, jobData] = await Promise.all([
      user.role === 'technician' ? Promise.resolve(null) : api('/api/stats'),
      api('/api/jobs')
    ]);
    jobs = jobData.jobs;
    const values = stats || {jobs:jobs.length,openJobs:jobs.filter(j=>!['PAID','CANCELLED'].includes(j.status)).length,
      invoices:jobs.filter(j=>j.invoice).length,queued:0,dlq:0,pendingApproval:jobs.filter(j=>j.invoice?.status==='PENDING_APPROVAL').length};
    $('#stats').innerHTML = [['Total jobs',values.jobs],['Open jobs',values.openJobs],['Invoices',values.invoices],
      ['Queued messages',values.queued],['Dead letters',values.dlq],['Pending approval',values.pendingApproval]]
      .map(([label,value]) => `<div class="stat"><strong>${esc(value)}</strong><span>${esc(label)}</span></div>`).join('');
    renderJobs();
  } catch (e) { $('#dashError').textContent = e.message; }
}
function nextAction(job) {
  return {SCHEDULED:['DISPATCHED','Dispatch'],DISPATCHED:['IN_PROGRESS','Start work'],IN_PROGRESS:['COMPLETED','Complete job']}[job.status];
}
function renderJobs() {
  const q = $('#searchInput').value.trim().toLowerCase(), status = $('#statusFilter').value;
  const filtered = jobs.filter(j => (!status || j.status === status) &&
    (!q || [j.id,j.customer,j.service,j.status,j.technician?.name].join(' ').toLowerCase().includes(q)));
  $('#jobs').innerHTML = filtered.length ? filtered.map(job => {
    const next = nextAction(job);
    return `<article class="job"><div><span class="badge ${job.urgency==='emergency'?'urgent':''}">${esc(job.status)}</span>
      <h3>${esc(job.customer)} · ${esc(job.service)}</h3><p>${esc(job.description)}</p><p>${esc(job.id)} · ${esc(job.address)}</p></div>
      <div><p><strong>Technician:</strong> ${esc(job.technician?.name || 'Unassigned')}</p>
      <p><strong>Estimate:</strong> ${money(job.estimate?.total)}</p>
      <p><strong>Invoice:</strong> ${job.invoice ? esc(job.invoice.number)+' · '+money(job.invoice.totals?.total)+' · '+esc(job.invoice.status) : 'Not generated'}</p></div>
      <div class="job-actions"><button class="btn btn-light btn-small" data-detail="${esc(job.id)}">Details</button>
      ${next ? `<button class="btn btn-primary btn-small" data-advance="${esc(job.id)}" data-to="${next[0]}">${next[1]}</button>` : ''}
      ${job.status==='COMPLETED' ? `<button class="btn btn-primary btn-small" data-invoice="${esc(job.id)}">Generate invoice</button>` : ''}
      ${job.invoice?.status==='PENDING_APPROVAL' && user.role!=='technician' ? `<button class="btn btn-primary btn-small" data-approve="${esc(job.id)}">Approve invoice</button>` : ''}
      ${job.status==='INVOICED' && job.invoice?.status==='SENT' && user.role!=='technician' ? `<button class="btn btn-primary btn-small" data-paid="${esc(job.id)}">Mark paid</button>` : ''}</div></article>`;
  }).join('') : '<div class="empty">No jobs match this view.</div>';
  bindJobButtons();
}
function bindJobButtons() {
  document.querySelectorAll('[data-detail]').forEach(b => b.onclick = () => showJob(b.dataset.detail));
  document.querySelectorAll('[data-advance]').forEach(b => b.onclick = () => action(`/api/jobs/${b.dataset.advance}/advance`, {to:b.dataset.to}, 'Job updated.'));
  document.querySelectorAll('[data-approve]').forEach(b => b.onclick = () => action(`/api/jobs/${b.dataset.approve}/approve-invoice`, {}, 'Invoice approved.'));
  document.querySelectorAll('[data-paid]').forEach(b => b.onclick = () => action(`/api/jobs/${b.dataset.paid}/mark-paid`, {}, 'Job marked paid.'));
  document.querySelectorAll('[data-invoice]').forEach(b => b.onclick = () => showJob(b.dataset.invoice, true));
}
async function action(path, body, message) {
  try { await api(path, {method:'POST', body:JSON.stringify(body)}); toast(message); await refreshDashboard(); }
  catch (e) { toast(e.message); }
}
function showJob(id, invoiceMode=false) {
  const job = jobs.find(j => j.id === id); if (!job) return;
  $('#jobDetail').innerHTML = `<div class="detail"><button class="close" onclick="document.querySelector('#jobDialog').close()" aria-label="Close">×</button>
    <p class="eyebrow">${esc(job.id)}</p><h2>${esc(job.customer)}</h2><span class="badge">${esc(job.status)}</span>
    <div class="detail-grid">
      <div><span>Service</span>${esc(job.service)} · ${esc(job.urgency)}</div><div><span>Technician</span>${esc(job.technician?.name || 'Unassigned')}</div>
      <div><span>Contact</span>${esc(job.email)}<br>${esc(job.phone)}</div><div><span>Address</span>${esc(job.address)} · ${esc(job.zone)}</div>
      <div><span>Preferred time</span>${esc(job.preferredWindow)}</div><div><span>Estimate</span>${money(job.estimate?.total)}</div>
    </div><p>${esc(job.description)}</p>
    ${job.invoice ? `<div class="invoice-box"><h3>${esc(job.invoice.number)}</h3><p>Status ${esc(job.invoice.status)} · Total ${money(job.invoice.totals?.total)}</p></div>` : ''}
    ${invoiceMode && job.status==='COMPLETED' ? `<form id="invoiceForm" class="invoice-box form-grid">
      <label>Labor hours<input name="laborHours" type="number" min="0" max="100" step="0.25" value="1" required></label>
      <label>Discount %<input name="discountPct" type="number" min="0" max="50" step="1" value="0"></label>
      <label>Part name<input name="partName" placeholder="Optional"></label>
      <label>Part price<input name="partPrice" type="number" min="0" step="0.01" value="0"></label>
      <p class="error wide" id="invoiceError"></p><button class="btn btn-primary wide" type="submit">Generate invoice</button></form>` : ''}
    <h3>History</h3><p>${job.history.map(h => esc(h.to)+' · '+new Date(h.at).toLocaleString()).join('<br>')}</p></div>`;
  $('#jobDialog').showModal();
  const form = $('#invoiceForm');
  if (form) form.onsubmit = async e => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(form).entries());
    const parts = f.partName.trim() ? [{name:f.partName.trim(),qty:1,unitPrice:Number(f.partPrice||0)}] : [];
    try {
      await api(`/api/jobs/${id}/complete-invoice`, {method:'POST', body:JSON.stringify({
        laborHours:Number(f.laborHours),discountPct:Number(f.discountPct||0),parts})});
      $('#jobDialog').close(); toast('Invoice generated.'); await refreshDashboard();
    } catch (err) { $('#invoiceError').textContent = err.message; }
  };
}
$('#searchInput').addEventListener('input', renderJobs);
$('#statusFilter').addEventListener('change', renderJobs);
$('#refreshBtn').addEventListener('click', refreshDashboard);
$('#flushBtn').addEventListener('click', () => action('/api/outbox/flush', {}, 'Notification queue flushed.'));
$('#logoutBtn').addEventListener('click', async () => {
  try { await api('/api/auth/logout', {method:'POST', body:'{}'}); } catch (_) {}
  token=''; user=null; sessionStorage.removeItem('fixflow-token'); $('#dashboard').hidden=true; toast('Logged out.');
});
loadServices(); restoreSession();
