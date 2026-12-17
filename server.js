const express = require('express');
const session = require('express-session');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');
const USERS_FILE = path.join(DATA_DIR, 'users.json');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(PUBLIC_DIR, { recursive: true });

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

if (process.env.NODE_ENV === 'production') {
  app.set('trust proxy', 1);
}

app.use(
  session({
    name: 'portal.sid',
    secret: process.env.SESSION_SECRET || 'change-this-secret-in-railway-variables',
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: 1000 * 60 * 60 * 12
    }
  })
);

// SSE clients for live auto-updates
const sseClients = new Set();

function broadcastUpdate(payload) {
  const msg = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(msg);
    } catch {
      sseClients.delete(res);
    }
  }
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, originalHex] = storedHash.split(':');
  const derivedBuf = crypto.scryptSync(password, salt, 64);
  const originalBuf = Buffer.from(originalHex, 'hex');
  if (derivedBuf.length !== originalBuf.length) return false;
  return crypto.timingSafeEqual(derivedBuf, originalBuf);
}

function normalizeRole(rawRole) {
  const r = String(rawRole || '').trim().toLowerCase();
  if (r === 'management' || r === 'admin' || r === 'md') return 'Management';
  if (r === 'hod' || r === 'manager' || r === 'head') return 'HOD';
  return 'Staff';
}

function isManagement(user) {
  return Boolean(user && normalizeRole(user.role) === 'Management');
}

function resolveDashboardForUser(role, department) {
  const cleanRole = normalizeRole(role);
  const dept = String(department || '').trim().toLowerCase();

  if (cleanRole === 'Management') {
    return '/MDOfficeDashboard.html';
  }
  if (
    dept === 'customer relation' ||
    dept.includes('customer') ||
    dept.includes('crm') ||
    dept.includes('property')
  ) {
    return '/CustomerRelationDashboard.html';
  }
  if (dept === 'md office' || dept.includes('md')) {
    return '/MDOfficeDashboard.html';
  }
  return '/HrdDashboard.html';
}

function isDashboardAllowedForUser(role, department, fileName) {
  const cleanRole = normalizeRole(role);
  if (cleanRole === 'Management') return true;

  const target = String(fileName || '').toLowerCase();
  const dept = String(department || '').trim().toLowerCase();

  if (target === 'mdofficedashboard.html') {
    return dept === 'all' || dept === 'md office' || dept.includes('md');
  }
  if (target === 'customerrelationdashboard.html') {
    return (
      dept === 'all' ||
      dept === 'customer relation' ||
      dept.includes('customer') ||
      dept.includes('crm') ||
      dept.includes('property')
    );
  }
  if (target === 'hrddashboard.html') {
    const isCrm =
      dept === 'customer relation' ||
      dept.includes('customer') ||
      dept.includes('crm') ||
      dept.includes('property');
    const isMd = dept === 'md office' || dept.includes('md');
    return !isCrm && !isMd;
  }
  return true;
}

function getPermissionsForRole(role, department) {
  const cleanRole = normalizeRole(role);
  const dept = cleanRole === 'Management' ? 'ALL' : (department || 'HR');
  return {
    role: cleanRole,
    department: dept,
    canViewAllDepartments: cleanRole === 'Management',
    canManageData: cleanRole === 'Management' || cleanRole === 'HOD',
    canAssignTasks: cleanRole === 'Management' || cleanRole === 'HOD',
    canManageUsers: cleanRole === 'Management',
    defaultDashboard: resolveDashboardForUser(cleanRole, dept)
  };
}

function loadUsers() {
  const defaultUser = (process.env.ADMIN_USER || 'admin').trim();
  const defaultPass = process.env.ADMIN_PASS || 'Admin@12345';

  if (!fs.existsSync(USERS_FILE)) {
    const initial = {
      users: [
        {
          username: defaultUser,
          name: 'Executive Management',
          role: 'Management',
          department: 'ALL',
          enabled: true,
          passwordHash: hashPassword(defaultPass),
          updatedAt: new Date().toISOString()
        }
      ]
    };
    fs.writeFileSync(USERS_FILE, JSON.stringify(initial, null, 2), 'utf8');
    return initial;
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
    if (!Array.isArray(parsed.users) || parsed.users.length === 0) {
      throw new Error('Empty users list');
    }
    return parsed;
  } catch {
    const fallback = {
      users: [
        {
          username: defaultUser,
          name: 'Executive Management',
          role: 'Management',
          department: 'ALL',
          enabled: true,
          passwordHash: hashPassword(defaultPass),
          updatedAt: new Date().toISOString()
        }
      ]
    };
    fs.writeFileSync(USERS_FILE, JSON.stringify(fallback, null, 2), 'utf8');
    return fallback;
  }
}

function saveUsers(data) {
  fs.writeFileSync(USERS_FILE, JSON.stringify(data, null, 2), 'utf8');
}

function requireAuthApi(req, res, next) {
  if (req.session && req.session.user) {
    return next();
  }
  return res.status(401).json({ ok: false, error: 'Unauthorized' });
}

function requireAuthPage(req, res, next) {
  if (req.session && req.session.user) {
    return next();
  }
  return res.redirect('/login.html');
}

// Normalize dashboard keys like "md_dashboard" -> "md", "crm_dashboard" -> "crm", "hr_dashboard" -> "hr"
function normalizeDashboardKey(rawKey) {
  const k = String(rawKey || '').trim().toLowerCase();
  if (k === 'md' || k === 'md_dashboard' || k === 'mdoffice' || k === 'md_office') return 'md';
  if (k === 'crm' || k === 'crm_dashboard' || k === 'customer_relation' || k === 'customerrelation') return 'crm';
  if (k === 'hr' || k === 'hr_dashboard' || k === 'hrd') return 'hr';
  return null;
}

app.get('/login.html', (req, res) => {
  if (req.session && req.session.user) {
    const perms = getPermissionsForRole(req.session.user.role, req.session.user.department);
    return res.redirect(perms.defaultDashboard || '/HrdDashboard.html');
  }
  res.sendFile(path.join(PUBLIC_DIR, 'login.html'));
});

app.post('/api/login', (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');

  if (!username || !password) {
    return res.status(400).json({ ok: false, error: 'Username နှင့် Password ထည့်ပါ။' });
  }

  const db = loadUsers();
  const found = db.users.find(
    (u) => u.username.toLowerCase() === username.toLowerCase()
  );

  if (found && found.enabled === false) {
    return res.status(403).json({ ok: false, error: 'ဤ Account Access ကို ပိတ်ထားပါသည် (OFF)။' });
  }

  if (!found || !verifyPassword(password, found.passwordHash)) {
    return res.status(401).json({ ok: false, error: 'Username သို့မဟုတ် Password မှားယွင်းနေပါသည်။' });
  }

  const role = normalizeRole(found.role);
  const department = role === 'Management' ? 'ALL' : (found.department || 'HR');
  const perms = getPermissionsForRole(role, department);

  req.session.user = {
    username: found.username,
    name: found.name || found.username,
    role,
    department,
    permissions: perms
  };

  return res.json({
    ok: true,
    user: req.session.user,
    redirectTo: perms.defaultDashboard
  });
});

app.post('/api/logout', (req, res) => {
  req.session.destroy(() => {
    res.clearCookie('portal.sid');
    res.json({ ok: true });
  });
});


app.get('/api/me', requireAuthApi, (req, res) => {
  const sessionUser = req.session.user;

  // users.json ထဲမှ လက်ရှိ Account အချက်အလက်ကို ပြန်ဖတ်မည်
  const db = loadUsers();

  const freshUser = db.users.find(
    (u) =>
      String(u.username || '').toLowerCase() ===
      String(sessionUser.username || '').toLowerCase()
  );

  // Account ဖျက်ထားခြင်း သို့မဟုတ် ပိတ်ထားခြင်းရှိပါက Login ပြန်ဝင်စေမည်
  if (!freshUser || freshUser.enabled === false) {
    return req.session.destroy(() => {
      res.clearCookie('portal.sid');
      res.setHeader('Cache-Control', 'no-store');
      return res.status(401).json({
        ok: false,
        error: 'Account unavailable'
      });
    });
  }

  // Account အသစ်အချက်အလက်အတိုင်း Permission ပြန်တွက်မည်
  const role = normalizeRole(freshUser.role);
  const department = role === 'Management'
    ? 'ALL'
    : (freshUser.department || 'HR');

  const perms = getPermissionsForRole(role, department);

  // Login Session ကိုလည်း အချက်အလက်အသစ်ဖြင့် ပြန်ပြင်မည်
  req.session.user = {
    username: freshUser.username,
    name: freshUser.name || freshUser.username,
    role,
    department,
    permissions: perms
  };

  res.setHeader('Cache-Control', 'no-store');

  req.session.save((err) => {
    if (err) {
      return res.status(500).json({
        ok: false,
        error: 'Session update failed'
      });
    }

    return res.json({
      ok: true,
      user: req.session.user
    });
  });
});


app.get('/api/users', requireAuthApi, (req, res) => {
  if (!isManagement(req.session.user)) {
    return res.status(403).json({ ok: false, error: 'Management သာ Account Settings ကြည့်ခွင့်ရှိပါသည်။' });
  }
  const db = loadUsers();
  const safeUsers = db.users.map((u) => {
    const role = normalizeRole(u.role);
    const department = role === 'Management' ? 'ALL' : (u.department || 'HR');
    return {
      username: u.username,
      name: u.name || u.username,
      role,
      department,
      enabled: u.enabled !== false,
      updatedAt: u.updatedAt || null
    };
  });
  res.json({ ok: true, users: safeUsers });
});

app.post('/api/users/password', requireAuthApi, (req, res) => {
  if (!isManagement(req.session.user)) {
    return res.status(403).json({
      ok: false,
      error: 'Account များကို Management သာ စီမံခွင့်ရှိပါသည်။'
    });
  }

  const targetUsername = String(req.body.username || '').trim();
  const newPassword = String(req.body.newPassword || '');
  const nextRole = normalizeRole(req.body.role || 'Staff');
  const nextDept = nextRole === 'Management' ? 'ALL' : String(req.body.department || 'HR').trim();
  const nextName = String(req.body.name || targetUsername).trim();
  const nextEnabled = req.body.enabled === false ? false : true;

  if (!targetUsername) {
    return res.status(400).json({ ok: false, error: 'Username ထည့်ပါ။' });
  }

  const db = loadUsers();
  const idx = db.users.findIndex(
    (u) => u.username.toLowerCase() === targetUsername.toLowerCase()
  );

  if (idx >= 0) {
    if (newPassword && newPassword.length < 3) {
      return res.status(400).json({ ok: false, error: 'Password ကို အနည်းဆုံး ၃ လုံး ထည့်ပါ။' });
    }
    if (newPassword) {
      db.users[idx].passwordHash = hashPassword(newPassword);
    }
    if (req.body.name !== undefined) db.users[idx].name = nextName;
    if (req.body.role !== undefined) db.users[idx].role = nextRole;
    if (req.body.department !== undefined || nextRole === 'Management') db.users[idx].department = nextDept;
    if (req.body.enabled !== undefined) db.users[idx].enabled = nextEnabled;
    db.users[idx].updatedAt = new Date().toISOString();
  } else {
    if (!newPassword || newPassword.length < 3) {
      return res.status(400).json({ ok: false, error: 'Account အသစ်အတွက် Password အနည်းဆုံး ၃ လုံး ထည့်ပါ။' });
    }
    db.users.push({
      username: targetUsername,
      name: nextName,
      role: nextRole,
      department: nextDept,
      enabled: nextEnabled,
      passwordHash: hashPassword(newPassword),
      updatedAt: new Date().toISOString()
    });
  }

  saveUsers(db);
  broadcastUpdate({
    type: 'settings-updated',
    username: targetUsername,
    updatedAt: new Date().toISOString(),
    updatedBy: req.session.user.username
  });
  return res.json({ ok: true, message: `${targetUsername} Account ကို သိမ်းဆည်းပြီးပါပြီ။` });
});

app.delete('/api/users/:username', requireAuthApi, (req, res) => {
  if (!isManagement(req.session.user)) {
    return res.status(403).json({ ok: false, error: 'Account ဖျက်ရန် Management ခွင့်ပြုချက် လိုအပ်ပါသည်။' });
  }

  const target = String(req.params.username || '').trim();
  if (!target) {
    return res.status(400).json({ ok: false, error: 'Username မမှန်ပါ။' });
  }
  if (target.toLowerCase() === req.session.user.username.toLowerCase()) {
    return res.status(400).json({ ok: false, error: 'လက်ရှိ Login ဝင်ထားသော Account ကို ဖျက်၍မရပါ။' });
  }

  const db = loadUsers();
  const filtered = db.users.filter((u) => u.username.toLowerCase() !== target.toLowerCase());
  if (filtered.length === 0) {
    return res.status(400).json({ ok: false, error: 'အနည်းဆုံး Account တစ်ခု ကျန်ရှိနေရပါမည်။' });
  }

  db.users = filtered;
  saveUsers(db);
  broadcastUpdate({
    type: 'settings-updated',
    username: target,
    deleted: true,
    updatedAt: new Date().toISOString(),
    updatedBy: req.session.user.username
  });
  return res.json({ ok: true, message: `${target} ကို ဖျက်ပြီးပါပြီ။` });
});

// Live SSE stream for auto-updating open dashboards
app.get('/api/stream', requireAuthApi, (req, res) => {
 res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('X-Accel-Buffering', 'no');
 
  res.flushHeaders?.();

  res.write(`data: ${JSON.stringify({ type: 'connected', ts: Date.now() })}\n\n`);
  sseClients.add(res);

  const keepAlive = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(keepAlive);
      sseClients.delete(res);
    }
  }, 20000);

  req.on('close', () => {
    clearInterval(keepAlive);
    sseClients.delete(res);
  });
});

app.get('/api/data/:key', requireAuthApi, (req, res) => {
  const key = normalizeDashboardKey(req.params.key);
  if (!key) {
    return res.status(404).json({ ok: false, error: 'Unknown dashboard key' });
  }

  const filePath = path.join(DATA_DIR, `${key}-data.json`);
  if (!fs.existsSync(filePath)) {
    return res.json({ ok: true, key, data: null });
  }

  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return res.json({
      ok: true,
      key,
      updatedAt: parsed.updatedAt || null,
      updatedBy: parsed.updatedBy || null,
      data: parsed.data !== undefined ? parsed.data : parsed
    });
  } catch {
    return res.status(500).json({ ok: false, error: 'Failed to read stored data' });
  }
});

app.post('/api/data/:key', requireAuthApi, (req, res) => {
  const rawKey = String(req.params.key || '').trim().toLowerCase();
  const key = normalizeDashboardKey(rawKey);
  if (!key) {
    return res.status(404).json({ ok: false, error: 'Unknown dashboard key' });
  }

  const u = req.session.user;
  const perms = getPermissionsForRole(u.role, u.department);
  if (!perms.canManageData) {
    return res.status(403).json({
      ok: false,
      error: 'Staff အနေဖြင့် Data သိမ်းဆည်း/ပြင်ဆင်ခြင်းနှင့် Task Assign ခွင့် မရှိပါ။'
    });
  }

  const filePath = path.join(DATA_DIR, `${key}-data.json`);
  const payload = {
    updatedAt: new Date().toISOString(),
    updatedBy: u.username,
    role: perms.role,
    department: perms.department,
    data: req.body && Object.prototype.hasOwnProperty.call(req.body, 'data') ? req.body.data : req.body
  };

  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8');

  broadcastUpdate({
    type: 'data-updated',
    key,
    requestedKey: rawKey,
    updatedAt: payload.updatedAt,
    updatedBy: payload.updatedBy
  });

  return res.json({
    ok: true,
    key,
    updatedAt: payload.updatedAt,
    data: payload.data
  });
});

app.get('/', requireAuthPage, (req, res) => {
  const perms = getPermissionsForRole(req.session.user.role, req.session.user.department);
  return res.redirect(perms.defaultDashboard || '/HrdDashboard.html');
});

app.get('/*.html', requireAuthPage, (req, res, next) => {
  const safeName = path.basename(req.path);
  const fullPath = path.join(PUBLIC_DIR, safeName);
  if (fs.existsSync(fullPath)) {
    const u = req.session.user;
    if (!isDashboardAllowedForUser(u.role, u.department, safeName)) {
      const target = resolveDashboardForUser(u.role, u.department);
      if (target !== '/' + safeName.toLowerCase()) {
        return res.redirect(target);
      }
    }
    return res.sendFile(fullPath);
  }
  return next();
});

app.use(requireAuthPage, express.static(PUBLIC_DIR));

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on http://0.0.0.0:${PORT}`);
  console.log(`Data directory: ${DATA_DIR}`);
});