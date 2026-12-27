const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');

const PORT = process.env.PORT || 3000;
const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET_KEY || '';
const REGISTRATION_FEE = 5000;
const MONTHLY_FEE = 5000;
const WELCOME_BONUS = 4000;
const DAILY_CLAIM = 2000;
const ADMIN_TOKEN = 'admin-token-zbyte-2026-permanent';
const RAPIDOREACH_APP_ID = 'nPNXIV3kbXL';
const RAPIDOREACH_APP_KEY = '725e6a89146b09b1cdbbfb42fc3602ba';

let pool = null;
let dbReady = false;

try {
  const { Pool } = require('pg');
  pool = new Pool({ 
    connectionString: process.env.DATABASE_URL || 'postgresql://postgres:takrQQjimfvKIJNptRDtqetURbBNPsdP@postgres.railway.internal:5432/railway',
    connectionTimeoutMillis: 5000
  });
  pool.on('error', function(err) { console.log('DB error:', err.message); });
} catch (e) {
  console.log('pg not available');
}

let memData = { 
  users: [{
    email: 'admin@zbyte.com.ng',
    name: 'MBF',
    salt: '',
    hash: '',
    token: ADMIN_TOKEN,
    taskWallet: 0,
    referralWallet: 0,
    referralCode: 'ADMIN01',
    bio: '',
    profilePicture: '',
    phone: '09010289211',
    isAdmin: true,
    paid: true,
    completedTasks: [],
    lastTaskReset: new Date().toISOString().split('T')[0],
    lastFeeDate: new Date().toISOString().split('T')[0],
    lastClaimDate: ''
  }], 
  withdrawals: [], 
  notifications: [] 
};

function getToday() {
  return new Date().toISOString().split('T')[0];
}

async function initDb() {
  if (!pool) return false;
  try {
    await pool.query('SELECT 1');
    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        email TEXT PRIMARY KEY, name TEXT, phone TEXT, salt TEXT, hash TEXT, token TEXT,
        task_wallet INTEGER DEFAULT 0, referral_wallet INTEGER DEFAULT 0, referral_code TEXT,
        bio TEXT, profile_picture TEXT, referred_by TEXT,
        paid BOOLEAN DEFAULT false, is_admin BOOLEAN DEFAULT false,
        completed_tasks TEXT DEFAULT '[]', last_task_reset TEXT DEFAULT '',
        last_fee_date TEXT DEFAULT '', last_claim_date TEXT DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS withdrawals (
        id TEXT PRIMARY KEY, user_id TEXT, amount INTEGER, bank_name TEXT,
        account_number TEXT, account_name TEXT, status TEXT DEFAULT 'pending', date TEXT
      );
      CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY, user_id TEXT, title TEXT, message TEXT, date TEXT, read BOOLEAN DEFAULT false
      );
    `);
    console.log('Database connected');
    dbReady = true;
    return true;
  } catch (e) {
    console.log('Database not available:', e.message);
    dbReady = false;
    return false;
  }
}

function send(res, status, data) {
  res.writeHead(status, { 
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization'
  });
  res.end(JSON.stringify(data));
}

function sanitize(str) {
  if (typeof str !== 'string') return '';
  return str.trim().slice(0, 500).replace(/[<>]/g, '');
}

async function getAuthUser(req) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7);
  if (!token || token.length < 5) return null;
  
  if (token === ADMIN_TOKEN) {
    if (dbReady && pool) {
      try {
        const result = await pool.query('SELECT * FROM users WHERE email = $1', ['admin@zbyte.com.ng']);
        if (result.rows.length > 0) return result.rows[0];
      } catch (e) {}
    }
    return memData.users.find(function(u) { return u.email === 'admin@zbyte.com.ng'; });
  }
  
  if (dbReady && pool) {
    try {
      const result = await pool.query('SELECT * FROM users WHERE token = $1', [token]);
      if (result.rows.length > 0) return result.rows[0];
    } catch (e) {}
  }
  return memData.users.find(function(u) { return u.token === token; }) || null;
}

function getReferralReward() {
  return 500;
}

async function ensureAdmin() {
  const adminEmail = 'admin@zbyte.com.ng';
  if (dbReady && pool) {
    try {
      const existing = await pool.query('SELECT * FROM users WHERE email = $1', [adminEmail]);
      if (existing.rows.length === 0) {
        const salt = crypto.randomBytes(16).toString('hex');
        const hash = crypto.pbkdf2Sync('admin', salt, 100000, 64, 'sha512').toString('hex');
        await pool.query('INSERT INTO users (email, name, salt, hash, token, referral_code, phone, is_admin, paid, task_wallet, completed_tasks, last_task_reset, last_fee_date, last_claim_date) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)',
          [adminEmail, 'MBF', salt, hash, ADMIN_TOKEN, 'ADMIN01', '09010289211', true, true, 0, '[]', getToday(), getToday(), '']);
      } else {
        await pool.query('UPDATE users SET token = $1, is_admin = true, paid = true WHERE email = $2', [ADMIN_TOKEN, adminEmail]);
      }
    } catch (e) {}
  }
}

function paystackInitialize(email, amount, callback) {
  if (!PAYSTACK_SECRET) return callback(new Error('No Paystack key'));
  const postData = JSON.stringify({ 
    email: email, 
    amount: amount * 100, 
    callback_url: 'https://zbyte-production.up.railway.app/api/paystack/verify?email=' + encodeURIComponent(email)
  });
  const options = { hostname: 'api.paystack.co', path: '/transaction/initialize', method: 'POST', headers: { Authorization: 'Bearer ' + PAYSTACK_SECRET, 'Content-Type': 'application/json', 'Content-Length': postData.length } };
  const req = https.request(options, function(res) {
    var body = '';
    res.on('data', function(chunk) { body += chunk; });
    res.on('end', function() { try { callback(null, JSON.parse(body)); } catch (e) { callback(e); } });
  });
  req.on('error', callback);
  req.write(postData);
  req.end();
}

async function checkAndResetTasks(email) {
  const today = getToday();
  if (dbReady && pool) {
    try {
      const result = await pool.query('SELECT last_task_reset FROM users WHERE email = $1', [email]);
      if (result.rows.length > 0 && result.rows[0].last_task_reset !== today) {
        await pool.query('UPDATE users SET completed_tasks = $1, last_task_reset = $2 WHERE email = $3', ['[]', today, email]);
        return true;
      }
    } catch (e) {}
  }
  var user = memData.users.find(function(u) { return u.email === email; });
  if (user && user.lastTaskReset !== today) {
    user.completedTasks = [];
    user.lastTaskReset = today;
    return true;
  }
  return false;
}

const server = http.createServer(async function(req, res) {
  if (req.method === 'OPTIONS') {
    res.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type,Authorization' });
    res.end();
    return;
  }

  const url = new URL(req.url, 'http://' + req.headers.host);
  const pathname = url.pathname;

  if (pathname === '/' || pathname.endsWith('.html') || pathname.endsWith('.js') || pathname.endsWith('.css')) {
    const filePath = pathname === '/' ? '/public/index.html' : '/public' + pathname;
    const fullPath = path.join(__dirname, filePath);
    if (fs.existsSync(fullPath)) {
      const ext = path.extname(fullPath);
      const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[ext] || 'text/plain';
      res.writeHead(200, { 'Content-Type': mime });
      fs.createReadStream(fullPath).pipe(res);
      return;
    }
  }

  if (pathname === '/api/admin/make-admin' && req.method === 'GET') {
    const email = (url.searchParams.get('email') || '').toLowerCase();
    if (!email) return send(res, 400, { error: 'Email required' });

    if (dbReady && pool) {
      try {
        await pool.query('UPDATE users SET is_admin = true, paid = true, token = $1 WHERE email = $2', [ADMIN_TOKEN, email]);
      } catch (e) {}
    }

    var memUser = memData.users.find(function(u) { return u.email === email; });
    if (memUser) {
      memUser.isAdmin = true;
      memUser.paid = true;
      memUser.token = ADMIN_TOKEN;
    }

    send(res, 200, { success: true, message: email + ' is now admin' });
    return;
  }

  if (pathname === '/api/reset-claim' && req.method === 'GET') {
    const email = (url.searchParams.get('email') || 'admin@zbyte.com.ng').toLowerCase();

    if (dbReady && pool) {
      try {
        await pool.query('UPDATE users SET last_claim_date = $1, task_wallet = 0, completed_tasks = $2 WHERE email = $3', ['', '[]', email]);
      } catch (e) {}
    }

    var memUser = memData.users.find(function(u) { return u.email === email; });
    if (memUser) {
      memUser.lastClaimDate = '';
      memUser.taskWallet = 0;
      memUser.completedTasks = [];
    }

    send(res, 200, { success: true, message: 'Claim reset for ' + email });
    return;
  }

  if (pathname === '/api/force-reset' && req.method === 'GET') {
    if (dbReady && pool) {
      try { await pool.query("UPDATE users SET completed_tasks = '[]', last_task_reset = $1", [getToday()]); } catch (e) {}
    }
    memData.users.forEach(function(u) { u.completedTasks = []; u.lastTaskReset = getToday(); });
    send(res, 200, { success: true, message: 'All tasks reset' });
    return;
  }

  if (pathname === '/api/admin/force-activate' && req.method === 'GET') {
    const email = (url.searchParams.get('email') || '').toLowerCase();
    if (!email) return send(res, 400, { error: 'Email required' });

    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.pbkdf2Sync('password123', salt, 100000, 64, 'sha512').toString('hex');

    if (dbReady && pool) {
      try {
        const existing = await pool.query('SELECT email FROM users WHERE email = $1', [email]);
        if (existing.rows.length === 0) {
          const refCode = 'USER' + Date.now().toString().slice(-6);
          await pool.query('INSERT INTO users (email, name, salt, hash, referral_code, paid, last_task_reset, last_fee_date, last_claim_date) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
            [email, 'User', salt, hash, refCode, true, getToday(), getToday(), '']);
        } else {
          await pool.query('UPDATE users SET paid = true, salt = $1, hash = $2 WHERE email = $3', [salt, hash, email]);
        }
      } catch (e) {}
    }

    var memUser = memData.users.find(function(u) { return u.email === email; });
    if (!memUser) {
      memData.users.push({
        email: email, name: 'User', salt: salt, hash: hash, token: null,
        taskWallet: 0, referralWallet: 0, referralCode: 'USER' + Date.now().toString().slice(-6),
        bio: '', profilePicture: '', paid: true, completedTasks: [],
        lastTaskReset: getToday(), lastFeeDate: getToday(), lastClaimDate: ''
      });
    } else {
      memUser.paid = true;
      memUser.salt = salt;
      memUser.hash = hash;
    }

    send(res, 200, { success: true, message: 'Account activated. Password set to password123 for ' + email });
    return;
  }

  if (pathname === '/api/paystack/verify' && req.method === 'GET') {
    const email = (url.searchParams.get('email') || '').toLowerCase();
    const reference = url.searchParams.get('reference') || url.searchParams.get('trxref') || '';

    if (email && reference && PAYSTACK_SECRET) {
      const options = {
        hostname: 'api.paystack.co',
        path: '/transaction/verify/' + encodeURIComponent(reference),
        method: 'GET',
        headers: { Authorization: 'Bearer ' + PAYSTACK_SECRET }
      };
      const verifyReq = https.request(options, function(payRes) {
        var body = '';
        payRes.on('data', function(chunk) { body += chunk; });
        payRes.on('end', async function() {
          try {
            const result = JSON.parse(body);
            if (result.status && result.data && result.data.status === 'success') {
              if (dbReady && pool) {
                try { await pool.query('UPDATE users SET paid = true WHERE email = $1', [email]); } catch (e) {}
              }
              var memUser = memData.users.find(function(u) { return u.email === email; });
              if (memUser) memUser.paid = true;
            }
          } catch (e) {}
          res.writeHead(302, { Location: '/login.html' });
          res.end();
        });
      });
      verifyReq.on('error', function() {
        res.writeHead(302, { Location: '/login.html' });
        res.end();
      });
      verifyReq.end();
    } else if (email) {
      if (dbReady && pool) {
        try { await pool.query('UPDATE users SET paid = true WHERE email = $1', [email]); } catch (e) {}
      }
      var memUser = memData.users.find(function(u) { return u.email === email; });
      if (memUser) memUser.paid = true;
      res.writeHead(302, { Location: '/login.html' });
      res.end();
    } else {
      res.writeHead(302, { Location: '/login.html' });
      res.end();
    }
    return;
  }

  if (pathname === '/api/rapidoreach/callback' && req.method === 'GET') {
    const userId = url.searchParams.get('user_id') || url.searchParams.get('uid') || '';
    const status = url.searchParams.get('status') || '';
    if (userId && (status === '1' || status === 'completed' || url.searchParams.get('amount'))) {
      const rewardNaira = 500;
      if (dbReady && pool) {
        try {
          const result = await pool.query('SELECT * FROM users WHERE email = $1', [userId.toLowerCase()]);
          if (result.rows.length > 0) {
            const user = result.rows[0];
            var completed = [];
            try { completed = JSON.parse(user.completed_tasks || '[]'); } catch (e) { completed = []; }
            completed.push('rapidoreach_' + Date.now());
            await pool.query('UPDATE users SET task_wallet = COALESCE(task_wallet, 0) + $1, completed_tasks = $2 WHERE email = $3', [rewardNaira, JSON.stringify(completed), user.email]);
          }
        } catch (e) {}
      }
      var memUser = memData.users.find(function(u) { return u.email === userId.toLowerCase(); });
      if (memUser) {
        memUser.taskWallet = (memUser.taskWallet || 0) + rewardNaira;
        memUser.completedTasks = memUser.completedTasks || [];
        memUser.completedTasks.push('rapidoreach_' + Date.now());
      }
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('OK');
    return;
  }

  var body = '';
  req.on('data', function(chunk) { body += chunk; if (body.length > 100000) req.destroy(); });

  if (pathname === '/api/auth/login' && req.method === 'POST') {
    req.on('end', async function() {
      try {
        const parsed = JSON.parse(body);
        const cleanEmail = sanitize(parsed.email).toLowerCase();
        const password = parsed.password || '';

        if (cleanEmail === 'admin@zbyte.com.ng' && password === 'admin') {
          if (dbReady && pool) {
            try { await pool.query('UPDATE users SET token = $1 WHERE email = $2', [ADMIN_TOKEN, cleanEmail]); } catch (e) {}
          }
          var memUser = memData.users.find(function(u) { return u.email === cleanEmail; });
          if (memUser) memUser.token = ADMIN_TOKEN;
          return send(res, 200, { token: ADMIN_TOKEN, name: 'MBF' });
        }

        const token = crypto.randomBytes(32).toString('hex');
        let user = null;

        if (dbReady && pool) {
          try {
            const result = await pool.query('SELECT * FROM users WHERE email = $1', [cleanEmail]);
            if (result.rows.length > 0) user = result.rows[0];
          } catch (e) {}
        }

        if (!user) {
          user = memData.users.find(function(u) { return u.email === cleanEmail; });
        }

        if (!user) return send(res, 401, { error: 'Invalid credentials' });
        if (!user.paid) return send(res, 403, { error: 'Payment required' });

        const hash = crypto.pbkdf2Sync(password, user.salt || '', 100000, 64, 'sha512').toString('hex');
        if (hash !== user.hash) return send(res, 401, { error: 'Invalid credentials' });

        if (dbReady && pool) {
          try { await pool.query('UPDATE users SET token = $1 WHERE email = $2', [token, cleanEmail]); } catch (e) {}
        }
        var memUser = memData.users.find(function(u) { return u.email === cleanEmail; });
        if (memUser) memUser.token = token;

        send(res, 200, { token: token, name: user.name || 'User' });
      } catch (e) { send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/auth/forgot-password' && req.method === 'POST') {
    req.on('end', async function() {
      try {
        const parsed = JSON.parse(body);
        const email = sanitize(parsed.email).toLowerCase();
        if (!email) return send(res, 400, { error: 'Email required' });

        const salt = crypto.randomBytes(16).toString('hex');
        const newPassword = 'reset' + Math.floor(1000 + Math.random() * 9000);
        const hash = crypto.pbkdf2Sync(newPassword, salt, 100000, 64, 'sha512').toString('hex');

        let updated = false;
        if (dbReady && pool) {
          try {
            const result = await pool.query('UPDATE users SET salt = $1, hash = $2 WHERE email = $3 RETURNING email', [salt, hash, email]);
            if (result.rowCount > 0) updated = true;
          } catch (e) {}
        }

        var memUser = memData.users.find(function(u) { return u.email === email; });
        if (memUser) {
          memUser.salt = salt;
          memUser.hash = hash;
          updated = true;
        }

        if (!updated) return send(res, 404, { error: 'Email not found' });

        send(res, 200, { success: true, message: 'Password reset. New temporary password is: ' + newPassword });
      } catch (e) { send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/auth/register' && req.method === 'POST') {
    req.on('end', async function() {
      try {
        const parsed = JSON.parse(body);
        const name = sanitize(parsed.name);
        const email = sanitize(parsed.email).toLowerCase();
        const password = parsed.password;
        const phone = sanitize(parsed.phone);
        const referral = sanitize(parsed.referral);
        if (!name || !email || !password) return send(res, 400, { error: 'Missing fields' });

        const salt = crypto.randomBytes(16).toString('hex');
        const hash = crypto.pbkdf2Sync(password, salt, 100000, 64, 'sha512').toString('hex');
        const refCode = 'USER' + Date.now().toString().slice(-6);

        if (dbReady && pool) {
          try {
            const existing = await pool.query('SELECT email FROM users WHERE email = $1', [email]);
            if (existing.rows.length > 0) return send(res, 400, { error: 'Email already registered' });

            await pool.query(
              'INSERT INTO users (email, name, phone, salt, hash, referral_code, referred_by, paid, task_wallet, last_task_reset, last_fee_date, last_claim_date) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)',
              [email, name, phone || '', salt, hash, refCode, referral || '', false, WELCOME_BONUS, getToday(), getToday(), '']
            );

            if (referral) {
              await pool.query(
                'UPDATE users SET referral_wallet = COALESCE(referral_wallet, 0) + $1 WHERE referral_code = $2',
                [getReferralReward(), referral]
              );
            }
          } catch (e) {
            console.log('Register error:', e.message);
          }
        }

        if (!memData.users.find(function(u) { return u.email === email; })) {
          memData.users.push({
            email: email,
            name: name,
            phone: phone || '',
            salt: salt,
            hash: hash,
            token: null,
            taskWallet: WELCOME_BONUS,
            referralWallet: 0,
            referralCode: refCode,
            bio: '',
            profilePicture: '',
            referredBy: referral || '',
            paid: false,
            completedTasks: [],
            lastTaskReset: getToday(),
            lastFeeDate: getToday(),
            lastClaimDate: ''
          });
        }

        if (referral) {
          var referrer = memData.users.find(function(u) { return u.referralCode === referral; });
          if (referrer) {
            referrer.referralWallet = (referrer.referralWallet || 0) + getReferralReward();
          }
        }

        paystackInitialize(email, REGISTRATION_FEE, function(err, result) {
          if (err || !result || !result.status) return send(res, 200, { success: true });
          send(res, 200, { success: true, authorization_url: result.data.authorization_url });
        });
      } catch (e) { send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/daily-claim' && req.method === 'POST') {
    const user = await getAuthUser(req);
    if (!user) return send(res, 401, { error: 'Unauthorized' });

    const today = getToday();
    let alreadyClaimed = false;

    if (dbReady && pool) {
      try {
        const result = await pool.query('SELECT last_claim_date FROM users WHERE email = $1', [user.email]);
        if (result.rows.length > 0 && result.rows[0].last_claim_date === today) {
          alreadyClaimed = true;
        }
      } catch (e) {}
    }

    var memUser = memData.users.find(function(u) { return u.email === user.email; });
    if (memUser && memUser.lastClaimDate === today) {
      alreadyClaimed = true;
    }

    if (alreadyClaimed) {
      return send(res, 400, { error: 'You already claimed today' });
    }

    if (dbReady && pool) {
      try {
        await pool.query('UPDATE users SET task_wallet = COALESCE(task_wallet, 0) + $1, last_claim_date = $2 WHERE email = $3', [DAILY_CLAIM, today, user.email]);
      } catch (e) {
        console.log('Daily claim DB error:', e.message);
      }
    }

    if (memUser) {
      memUser.taskWallet = (memUser.taskWallet || 0) + DAILY_CLAIM;
      memUser.lastClaimDate = today;
    }

    send(res, 200, { success: true, amount: DAILY_CLAIM });
    return;
  }

  if (pathname === '/api/user/me' && req.method === 'GET') {
    try {
      const user = await getAuthUser(req);
      if (!user) return send(res, 401, { error: 'Unauthorized' });
      await checkAndResetTasks(user.email);
      var freshUser = null;
      if (dbReady && pool) {
        try {
          const result = await pool.query('SELECT * FROM users WHERE email = $1', [user.email]);
          if (result.rows.length > 0) freshUser = result.rows[0];
        } catch (e) {}
      }
      if (!freshUser) freshUser = memData.users.find(function(u) { return u.email === user.email; }) || user;
      var completed = [];
      try { completed = JSON.parse(freshUser.completed_tasks || '[]'); } catch (e) { completed = freshUser.completedTasks || []; }
      send(res, 200, {
        name: freshUser.name || 'User',
        email: freshUser.email,
        bio: freshUser.bio || '',
        profilePicture: freshUser.profile_picture || freshUser.profilePicture || '',
        taskWallet: parseInt(freshUser.task_wallet || freshUser.taskWallet) || 0,
        referralWallet: parseInt(freshUser.referral_wallet || freshUser.referralWallet) || 0,
        referralCode: freshUser.referral_code || freshUser.referralCode || '',
        phone: freshUser.phone || '',
        isAdmin: !!(freshUser.is_admin || freshUser.isAdmin),
        completedTasks: completed,
        paid: !!(freshUser.paid),
        tasksDone: completed.length,
        lastClaimDate: freshUser.last_claim_date || freshUser.lastClaimDate || ''
      });
    } catch (e) { send(res, 500, { error: 'Server error' }); }
    return;
  }

  if (pathname === '/api/user/update' && req.method === 'POST') {
    const user = await getAuthUser(req);
    if (!user) return send(res, 401, { error: 'Unauthorized' });
    req.on('end', async function() {
      try {
        const updates = JSON.parse(body);
        if (dbReady && pool) {
          try {
            if (updates.name) await pool.query('UPDATE users SET name = $1 WHERE email = $2', [sanitize(updates.name), user.email]);
            if (updates.bio !== undefined) await pool.query('UPDATE users SET bio = $1 WHERE email = $2', [sanitize(updates.bio), user.email]);
            if (updates.profilePicture) await pool.query('UPDATE users SET profile_picture = $1 WHERE email = $2', [sanitize(updates.profilePicture), user.email]);
            if (updates.phone) await pool.query('UPDATE users SET phone = $1 WHERE email = $2', [sanitize(updates.phone), user.email]);
          } catch (e) {}
        }
        var memUser = memData.users.find(function(u) { return u.email === user.email; });
        if (memUser) {
          if (updates.name) memUser.name = sanitize(updates.name);
          if (updates.bio !== undefined) memUser.bio = sanitize(updates.bio);
          if (updates.profilePicture) memUser.profilePicture = sanitize(updates.profilePicture);
          if (updates.phone) memUser.phone = sanitize(updates.phone);
        }
        send(res, 200, { success: true });
      } catch (e) { send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/survey/link' && req.method === 'GET') {
    const user = await getAuthUser(req);
    if (!user) return send(res, 401, { error: 'Unauthorized' });
    const internalUserId = user.email;
    const stringToHash = internalUserId + '-' + RAPIDOREACH_APP_ID + '-' + RAPIDOREACH_APP_KEY;
    const checksum = crypto.createHash('md5').update(stringToHash).digest('hex');
    const uid = encodeURIComponent(internalUserId + '-' + RAPIDOREACH_APP_ID + '-' + checksum);
    const surveyUrl = 'https://www.rapidoreach.com/ofw/?user_id=' + uid;
    return send(res, 200, { url: surveyUrl });
  }

  if (pathname === '/api/withdraw' && req.method === 'POST') {
    req.on('end', async function() {
      try {
        const parsed = JSON.parse(body);
        const user = await getAuthUser(req);
        if (!user) return send(res, 401, { error: 'Unauthorized' });
        const walletType = sanitize(parsed.walletType);
        const amount = parseFloat(parsed.amount);
        const bankName = sanitize(parsed.bankName);
        const accountNumber = sanitize(parsed.accountNumber);
        const accountName = sanitize(parsed.accountName);
        if (!amount || amount <= 0) return send(res, 400, { error: 'Invalid amount' });
        const balance = walletType === 'referral' ? (parseInt(user.referral_wallet || user.referralWallet) || 0) : (parseInt(user.task_wallet || user.taskWallet) || 0);
        const minAmount = walletType === 'referral' ? 10000 : 50000;
        if (amount < minAmount) return send(res, 400, { error: 'Minimum is ₦' + minAmount.toLocaleString() });
        if (amount > balance) return send(res, 400, { error: 'Insufficient balance' });
        if (dbReady && pool) {
          try {
            if (walletType === 'referral') {
              await pool.query('UPDATE users SET referral_wallet = referral_wallet - $1 WHERE email = $2', [amount, user.email]);
            } else {
              await pool.query('UPDATE users SET task_wallet = task_wallet - $1 WHERE email = $2', [amount, user.email]);
            }
            await pool.query('INSERT INTO withdrawals (id, user_id, amount, bank_name, account_number, account_name, status, date) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
              [Date.now().toString(), user.email, amount, bankName, accountNumber, accountName, 'pending', new Date().toISOString()]);
          } catch (e) {}
        }
        var memUser = memData.users.find(function(u) { return u.email === user.email; });
        if (memUser) {
          if (walletType === 'referral') memUser.referralWallet = (memUser.referralWallet || 0) - amount;
          else memUser.taskWallet = (memUser.taskWallet || 0) - amount;
        }
        memData.withdrawals.push({ id: Date.now().toString(), userId: user.email, amount: amount, bankName: bankName, accountNumber: accountNumber, accountName: accountName, status: 'pending', date: new Date().toISOString() });
        send(res, 200, { success: true });
      } catch (e) { send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/notifications' && req.method === 'GET') {
    const user = await getAuthUser(req);
    if (!user) return send(res, 401, { error: 'Unauthorized' });
    
    let notifications = [];
    if (dbReady && pool) {
      try {
        const result = await pool.query('SELECT * FROM notifications WHERE user_id = $1 ORDER BY date DESC', [user.email]);
        notifications = result.rows;
      } catch (e) {}
    }
    if (notifications.length === 0) {
      notifications = memData.notifications.filter(n => n.user_id === user.email);
    }
    
    if (notifications.length === 0) {
      notifications = [{ id: 'welcome', title: 'Welcome to ZBYTE!', message: 'Start earning by completing surveys. Good luck!', date: new Date().toISOString(), read: false }];
    }
    
    send(res, 200, notifications);
    return;
  }

  if (pathname === '/api/admin/users' && req.method === 'GET') {
    try {
      let users = [];
      if (dbReady && pool) {
        const result = await pool.query('SELECT email, name, phone, task_wallet, referral_wallet, paid, is_admin, referral_code, completed_tasks FROM users');
        users = result.rows.map(function(u) {
          var completed = [];
          try { completed = JSON.parse(u.completed_tasks || '[]'); } catch (e) { completed = []; }
          return {
            name: u.name || 'User',
            email: u.email,
            phone: u.phone || '',
            taskWallet: parseInt(u.task_wallet) || 0,
            referralWallet: parseInt(u.referral_wallet) || 0,
            tasksDone: completed.length,
            paid: !!u.paid,
            isAdmin: !!u.is_admin,
            referralCode: u.referral_code || ''
          };
        });
      } else {
        users = memData.users.map(function(u) {
          return {
            name: u.name || 'User',
            email: u.email,
            phone: u.phone || '',
            taskWallet: u.taskWallet || 0,
            referralWallet: u.referralWallet || 0,
            tasksDone: (u.completedTasks || []).length,
            paid: !!u.paid,
            isAdmin: !!u.isAdmin,
            referralCode: u.referralCode || ''
          };
        });
      }
      send(res, 200, users);
    } catch (e) { 
      console.log('Admin users error:', e.message);
      send(res, 500, { error: 'Server error' }); 
    }
    return;
  }

  if (pathname === '/api/admin/withdrawals' && req.method === 'GET') {
    try {
      let withdrawals = [];
      if (dbReady && pool) {
        const result = await pool.query('SELECT * FROM withdrawals ORDER BY date DESC');
        withdrawals = result.rows;
      } else {
        withdrawals = memData.withdrawals || [];
      }
      send(res, 200, withdrawals);
    } catch (e) { send(res, 500, { error: 'Server error' }); }
    return;
  }

  if (pathname === '/api/admin/auto-approve' && req.method === 'POST') {
    const user = await getAuthUser(req);
    if (!user || !(user.is_admin || user.isAdmin)) return send(res, 403, { error: 'Admin only' });
    let count = 0;
    if (dbReady && pool) {
      try {
        const result = await pool.query("UPDATE withdrawals SET status = 'approved' WHERE status = 'pending' RETURNING id");
        count = result.rowCount || 0;
      } catch (e) {}
    }
    memData.withdrawals.forEach(function(w) {
      if (w.status === 'pending') { w.status = 'approved'; count++; }
    });
    send(res, 200, { success: true, count: count });
    return;
  }

  if (pathname === '/api/admin/deduct-fee' && req.method === 'POST') {
    const user = await getAuthUser(req);
    if (!user || !(user.is_admin || user.isAdmin)) return send(res, 403, { error: 'Admin only' });
    let count = 0;
    let totalDeducted = 0;
    if (dbReady && pool) {
      try {
        const result = await pool.query('SELECT email, task_wallet FROM users WHERE paid = true');
        for (const row of result.rows) {
          const deduct = Math.min(MONTHLY_FEE, parseInt(row.task_wallet) || 0);
          if (deduct > 0) {
            await pool.query('UPDATE users SET task_wallet = task_wallet - $1, last_fee_date = $2 WHERE email = $3', [deduct, getToday(), row.email]);
            totalDeducted += deduct;
            count++;
          }
        }
      } catch (e) {}
    }
    memData.users.forEach(function(u) {
      if (u.paid) {
        const deduct = Math.min(MONTHLY_FEE, u.taskWallet || 0);
        if (deduct > 0) {
          u.taskWallet = (u.taskWallet || 0) - deduct;
          u.lastFeeDate = getToday();
          totalDeducted += deduct;
          count++;
        }
      }
    });
    send(res, 200, { success: true, count: count, totalDeducted: totalDeducted });
    return;
  }

  if (pathname === '/api/admin/send-message' && req.method === 'POST') {
    const user = await getAuthUser(req);
    if (!user || !(user.is_admin || user.isAdmin)) return send(res, 403, { error: 'Admin only' });
    
    req.on('end', async function() {
      try {
        const parsed = JSON.parse(body);
        const title = sanitize(parsed.title);
        const message = sanitize(parsed.body);
        const target = parsed.target || 'all';
        
        if (!title || !message) return send(res, 400, { error: 'Missing title or message' });
        
        let count = 0;
        if (dbReady && pool) {
          try {
            if (target === 'all') {
              const result = await pool.query('SELECT email FROM users WHERE paid = true');
              for (const row of result.rows) {
                await pool.query('INSERT INTO notifications (id, user_id, title, message, date, read) VALUES ($1, $2, $3, $4, $5, $6)',
                  [Date.now().toString() + Math.random().toString(36).slice(2), row.email, title, message, new Date().toISOString(), false]);
                count++;
              }
            } else {
              await pool.query('INSERT INTO notifications (id, user_id, title, message, date, read) VALUES ($1, $2, $3, $4, $5, $6)',
                [Date.now().toString(), target, title, message, new Date().toISOString(), false]);
              count = 1;
            }
          } catch (e) {}
        }
        
        if (count === 0) {
          const usersToNotify = target === 'all' 
            ? memData.users.filter(u => u.paid) 
            : memData.users.filter(u => u.email === target);
          usersToNotify.forEach(u => {
            memData.notifications.push({
              id: Date.now().toString() + Math.random().toString(36).slice(2),
              user_id: u.email,
              title: title,
              message: message,
              date: new Date().toISOString(),
              read: false
            });
            count++;
          });
        }
        
        send(res, 200, { success: true, count: count });
      } catch (e) { send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/admin/delete-user' && req.method === 'POST') {
    const user = await getAuthUser(req);
    if (!user || !(user.is_admin || user.isAdmin)) return send(res, 403, { error: 'Admin only' });
    
    req.on('end', async function() {
      try {
        const parsed = JSON.parse(body);
        const email = sanitize(parsed.email).toLowerCase();
        if (!email) return send(res, 400, { error: 'Email required' });
        
        if (dbReady && pool) {
          try {
            await pool.query('DELETE FROM users WHERE email = $1 AND paid = false', [email]);
          } catch (e) {}
        }
        memData.users = memData.users.filter(u => !(u.email === email && !u.paid));
        
        send(res, 200, { success: true });
      } catch (e) { send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  send(res, 404, { error: 'Not found' });
});

initDb().then(function() {
  ensureAdmin();
  server.listen(PORT, function() {
    console.log('Server running on port ' + PORT);
  });
});
