// سيرفر نظام البلاغات - بدون أي مكتبات خارجية (Node 16+)
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = process.env.PORT || 3000;
const ADMIN_PASS = process.env.ADMIN_PASS || 'admin123';
const PUB = fs.existsSync(path.join(__dirname, 'public')) ? path.join(__dirname, 'public') : __dirname;
const STATIC = new Set(['app.html', 'dashboard.html', 'manifest.json', 'sw.js', 'icon.svg', 'logo.svg']);
const DATA = path.join(__dirname, 'data.json');

let users = {}, alerts = [], sessions = {};
try { const d = JSON.parse(fs.readFileSync(DATA, 'utf8')); users = d.users || {}; alerts = d.alerts || []; sessions = d.sessions || {}; } catch {}
if (!Object.keys(users).length) users = { u1: { name: 'أحمد', code: '1111' }, u2: { name: 'خالد', code: '2222' }, u3: { name: 'عمر', code: '3333' } };
const save = () => fs.writeFile(DATA, JSON.stringify({ users, alerts: alerts.slice(-300), sessions }), () => {});

const loc = new Map();            // id -> {lat,lng,acc,ts}
const userStreams = new Map();    // id -> Set(res)
const adminStreams = new Set();
const rand = () => crypto.randomBytes(16).toString('hex');

const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
const body = req => new Promise(r => { let s = ''; req.on('data', c => { s += c; if (s.length > 1e5) req.destroy(); }); req.on('end', () => { try { r(JSON.parse(s || '{}')); } catch { r({}); } }); });
const send = (res, ev, data) => res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
const toAdmins = (ev, d) => adminStreams.forEach(r => send(r, ev, d));
const toUser = (id, ev, d) => (userStreams.get(id) || []).forEach(r => send(r, ev, d));
const online = id => (userStreams.get(id)?.size || 0) > 0;
const publicUsers = () => Object.entries(users).map(([id, u]) => ({ id, name: u.name, online: online(id), loc: loc.get(id) || null }));
const forUser = (a, id) => ({ id: a.id, title: a.title, message: a.message, priority: a.priority, lat: a.lat, lng: a.lng, ts: a.ts, status: a.targets[id]?.status, receivedAt: a.targets[id]?.receivedAt, arrivedAt: a.targets[id]?.arrivedAt, reported: !!a.targets[id]?.report, cancelled: a.cancelled });
const num = v => typeof v === 'number' && isFinite(v);

setInterval(() => { adminStreams.forEach(r => r.write(': ping\n\n')); userStreams.forEach(s => s.forEach(r => r.write(': ping\n\n'))); }, 20000);

async function api(req, res, u, p) {
  const token = (req.headers.authorization || '').replace('Bearer ', '') || u.searchParams.get('token');
  const s = sessions[token];

  if (req.method === 'POST' && p === '/api/login') {
    const b = await body(req);
    const id = Object.keys(users).find(k => users[k].name === String(b.name || '').trim() && users[k].code === String(b.code || '').trim());
    if (!id) return json(res, 401, { error: 'الاسم أو الرمز غير صحيح' });
    const t = rand(); sessions[t] = { role: 'user', id }; save();
    return json(res, 200, { token: t, me: { id, name: users[id].name } });
  }
  if (req.method === 'POST' && p === '/api/admin/login') {
    const b = await body(req);
    if (b.pass !== ADMIN_PASS) return json(res, 401, { error: 'كلمة المرور غير صحيحة' });
    const t = rand(); sessions[t] = { role: 'admin' }; save();
    return json(res, 200, { token: t });
  }
  if (!s) return json(res, 401, { error: 'unauthorized' });
  const admin = s.role === 'admin';

  if (p === '/api/stream') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 3000\n\n');
    if (admin) {
      adminStreams.add(res);
      send(res, 'snapshot', { users: publicUsers(), alerts: alerts.slice(-100) });
      req.on('close', () => adminStreams.delete(res));
    } else {
      if (!users[s.id]) { res.end(); return; }
      let set = userStreams.get(s.id); if (!set) userStreams.set(s.id, set = new Set());
      set.add(res);
      send(res, 'hello', { alerts: alerts.filter(a => a.targets[s.id]).slice(-30).map(a => forUser(a, s.id)) });
      toAdmins('presence', { id: s.id, online: true });
      req.on('close', () => { set.delete(res); if (!set.size) toAdmins('presence', { id: s.id, online: false }); });
    }
    return;
  }

  if (req.method !== 'POST') return json(res, 404, { error: 'not found' });
  const b = await body(req);

  // ---- من التطبيق ----
  if (p === '/api/location' && !admin) {
    if (!num(b.lat) || !num(b.lng)) return json(res, 400, { error: 'bad' });
    const l = { lat: b.lat, lng: b.lng, acc: num(b.acc) ? b.acc : null, ts: Date.now() };
    loc.set(s.id, l); toAdmins('location', { id: s.id, ...l });
    return json(res, 200, { ok: true });
  }
  if (p === '/api/ack' && !admin) {
    const a = alerts.find(x => x.id === b.alertId);
    if (!a || !a.targets[s.id]) return json(res, 404, { error: 'not found' });
    if (!['received', 'arrived', 'rejected'].includes(b.status)) return json(res, 400, { error: 'bad' });
    const now = Date.now(), t = a.targets[s.id];
    t.status = b.status; t.at = now;
    if (b.status === 'received' && !t.receivedAt) t.receivedAt = now;
    if (b.status === 'arrived' && !t.arrivedAt) t.arrivedAt = now;
    save();
    toAdmins('alert_update', a);
    return json(res, 200, { ok: true });
  }
  if (p === '/api/report' && !admin) {
    const a = alerts.find(x => x.id === b.alertId), t = a && a.targets[s.id];
    if (!t) return json(res, 404, { error: 'not found' });
    if (!['done', 'need_support', 'nothing', 'false_alarm', 'other'].includes(b.outcome)) return json(res, 400, { error: 'اختر حالة البلاغ' });
    t.report = { outcome: b.outcome, notes: String(b.notes || '').slice(0, 1000), distance: num(b.distance) ? b.distance : null, ts: Date.now() };
    save();
    toAdmins('alert_update', a);
    toAdmins('report', { alertId: a.id, userId: s.id, title: a.title, name: users[s.id].name, ...t.report });
    return json(res, 200, { ok: true });
  }
  if (p === '/api/sos' && !admin) {
    if (!num(b.lat) || !num(b.lng)) return json(res, 400, { error: 'الموقع غير متاح' });
    const reason = String(b.reason || '').trim().slice(0, 300);
    if (!reason) return json(res, 400, { error: 'اكتب السبب أولاً' });
    toAdmins('sos', { id: s.id, name: users[s.id].name, type: b.type === 'support' ? 'support' : 'sos', reason, lat: b.lat, lng: b.lng, ts: Date.now() });
    return json(res, 200, { ok: true });
  }

  // ---- من لوحة التحكم ----
  if (!admin) return json(res, 403, { error: 'forbidden' });

  if (p === '/api/admin/alert') {
    const ids = b.to === 'all' ? Object.keys(users) : (Array.isArray(b.to) ? b.to : []).filter(i => users[i]);
    if (!ids.length) return json(res, 400, { error: 'اختر مستلماً' });
    if (!num(b.lat) || !num(b.lng)) return json(res, 400, { error: 'حدد موقع البلاغ على الخريطة' });
    const a = { id: rand().slice(0, 8), title: String(b.title || 'بلاغ جديد').slice(0, 100), message: String(b.message || '').slice(0, 500),
      priority: ['normal', 'urgent', 'critical'].includes(b.priority) ? b.priority : 'normal', lat: b.lat, lng: b.lng, ts: Date.now(), targets: {}, cancelled: false };
    ids.forEach(i => a.targets[i] = { status: 'sent' });
    alerts.push(a); save();
    ids.forEach(i => toUser(i, 'alert', forUser(a, i)));
    toAdmins('alert', a);
    return json(res, 200, { ok: true, alert: a });
  }
  if (p === '/api/admin/cancel') {
    const a = alerts.find(x => x.id === b.alertId);
    if (!a) return json(res, 404, { error: 'not found' });
    a.cancelled = true; save();
    Object.keys(a.targets).forEach(i => toUser(i, 'cancel', { id: a.id }));
    toAdmins('alert_update', a);
    return json(res, 200, { ok: true });
  }
  if (p === '/api/admin/user') {
    const name = String(b.name || '').trim(), code = String(b.code || '').trim();
    if (!name || !code) return json(res, 400, { error: 'الاسم والرمز مطلوبان' });
    if (Object.values(users).some(x => x.name === name)) return json(res, 400, { error: 'الاسم موجود مسبقاً' });
    users['u' + Date.now().toString(36)] = { name, code }; save();
    toAdmins('users', publicUsers());
    return json(res, 200, { ok: true });
  }
  if (p === '/api/admin/user/delete') {
    if (!users[b.id]) return json(res, 404, { error: 'not found' });
    delete users[b.id]; loc.delete(b.id); save();
    (userStreams.get(b.id) || []).forEach(r => r.end());
    toAdmins('users', publicUsers());
    return json(res, 200, { ok: true });
  }
  json(res, 404, { error: 'not found' });
}

const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.css': 'text/css' };
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'), p = u.pathname;
  if (p.startsWith('/api/')) return api(req, res, u, p).catch(e => { console.error(e); if (!res.headersSent) json(res, 500, { error: 'server' }); });
  const f = p === '/' ? '/app.html' : p === '/admin' ? '/dashboard.html' : p;
  const fp = path.join(PUB, path.normalize(f));
  if (!fp.startsWith(PUB) || !STATIC.has(path.basename(fp)) || path.dirname(fp) !== PUB) { res.writeHead(404); return res.end('not found'); }
  fs.readFile(fp, (e, d) => {
    if (e) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': mime[path.extname(fp)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(d);
  });
}).listen(PORT, () => console.log(`\nالتطبيق:      http://localhost:${PORT}/\nلوحة التحكم: http://localhost:${PORT}/admin  (كلمة المرور: ${ADMIN_PASS})\n`));
