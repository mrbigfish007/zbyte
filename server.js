const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');

const PORT = process.env.PORT || 3000;
const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET_KEY || '';
const THEOREMREACH_API_KEY = '814711df38d74faa18999e5ce2a1';

let pool = null;
let dbReady = false;

try {
  const { Pool } = require('pg');
  pool = new Pool({ 
    connectionString: 'postgresql://postgres:takrQQjimfvKIJNptRDtqetURbBNPsdP@postgres.railway.internal:5432/railway',
    connectionTimeoutMillis: 5000
  });
  pool.on('error', function(err) { console.log('DB error:', err.message); });
} catch (e) {
  console.log('pg not available');
}

let memData = { users: [], withdrawals: [], notifications: [] };

const tasks = [
  { id: 1, title: 'Complete Survey', description: 'Answer a short survey', reward: 500 },
  { id: 2, title: 'Watch Video', description: 'Watch a 30-second video', reward: 500 },
  { id: 3, title: 'Share Post', description: 'Share a post on social media', reward: 500 },
  { id: 4, title: 'App Download', description: 'Download and open an app', reward: 500 },
  { id: 5, title: 'Product Review', description: 'Write a product review', reward: 500 },
  { id: 6, title: 'Website Visit', description: 'Visit a website for 60 seconds', reward: 500 },
  { id: 7, title: 'Sign Up Offer', description: 'Complete a free sign up', reward: 500 }
];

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
        membership TEXT DEFAULT 'free', bio TEXT, profile_picture TEXT, referred_by TEXT,
        paid BOOLEAN DEFAULT false, is_admin BOOLEAN DEFAULT false,
        completed_tasks TEXT DEFAULT '[]', last_task_reset TEXT DEFAULT ''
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
  if (!token || token.length < 10) return null;
  if (dbReady && pool) {
    try {
      const result = await pool.query('SELECT * FROM users WHERE token = $1', [token]);
      return result.rows[0] || null;
    } catch (e) { console.log(e.message); }
  }
  return memData.users.find(function(u) { return u.token === token; }) || null;
}

function getReferralReward(membership) {
  const plan = (membership || '').toLowerCase();
  if (plan.indexOf('gold') !== -1) return 3000;
  if (plan.indexOf('silver') !== -1) return 2000;
  if (plan.indexOf('premium') !== -1) return 1000;
  return 0;
}

async function ensureAdmin() {
  const adminEmail = 'admin@zbyte.com.ng';
  if (dbReady && pool) {
    try {
      const existing = await pool.query('SELECT * FROM users WHERE email = $1', [adminEmail]);
      if (existing.rows.length === 0) {
        const salt = crypto.randomBytes(16).toString('hex');
        const hash = crypto.pbkdf2Sync('admin', salt, 100000, 64, 'sha512').toString('hex');
        await pool.query('INSERT INTO users (email, name, salt, hash, referral_code, membership, phone, is_admin, paid, task_wallet, completed_tasks, last_task_reset) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)',
          [adminEmail, 'MBF', salt, hash, 'ADMIN01', 'gold', '09010289211', true, true, 3500, '[]', getToday()]);
        console.log('Admin created in DB');
      } else {
        await pool.query("UPDATE users SET completed_tasks = '[]', last_task_reset = $1 WHERE email = $2", [getToday(), adminEmail]);
        console.log('Admin tasks force reset');
      }
    } catch (e) { console.log(e.message); }
  }
  var memAdmin = memData.users.find(function(u) { return u.email === adminEmail; });
  if (!memAdmin) {
    memData.users.push({ email: adminEmail, name: 'MBF', salt: '', hash: '', token: null, taskWallet: 3500, referralWallet: 0, referralCode: 'ADMIN01', membership: 'gold', bio: '', profilePicture: '', phone: '09010289211', isAdmin: true, paid: true, completedTasks: [], lastTaskReset: getToday() });
    console.log('Admin created in memory');
  } else {
    memAdmin.completedTasks = [];
    memAdmin.lastTaskReset = getToday();
  }
}

function paystackInitialize(email, amount, callback) {
  if (!PAYSTACK_SECRET) return callback(new Error('No Paystack key'));
  const postData = JSON.stringify({ email: email, amount: amount * 100, callback_url: 'https://zbyte-production.up.railway.app/dashboard.html' });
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
  console.log('Checking reset for', email, 'today:', today);
  if (dbReady && pool) {
    try {
      const result = await pool.query('SELECT last_task_reset, completed_tasks FROM users WHERE email = $1', [email]);
      if (result.rows.length > 0) {
        const lastReset = result.rows[0].last_task_reset || '';
        console.log('Last reset:', lastReset);
        if (lastReset !== today) {
          await pool.query('UPDATE users SET completed_tasks = $1, last_task_reset = $2 WHERE email = $3', ['[]', today, email]);
          console.log('Tasks reset for', email);
          return true;
        }
      }
    } catch (e) { console.log('Reset error:', e.message); }
  }
  var user = memData.users.find(function(u) { return u.email === email; });
  if (user && user.lastTaskReset !== today) {
    user.completedTasks = [];
    user.lastTaskReset = today;
    console.log('Memory tasks reset for', email);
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

  if (pathname === '/api/force-reset' && req.method === 'GET') {
    if (dbReady && pool) {
      try {
        await pool.query("UPDATE users SET completed_tasks = '[]', last_task_reset = $1", [getToday()]);
        console.log('All tasks force reset');
      } catch (e) { console.log(e.message); }
    }
    memData.users.forEach(function(u) {
      u.completedTasks = [];
      u.lastTaskReset = getToday();
    });
    send(res, 200, { success: true, message: 'All tasks reset' });
    return;
  }

  if (pathname === '/api/theoremreach/callback' && req.method === 'GET') {
    const userId = url.searchParams.get('user_id') || '';
    if (userId) {
      if (dbReady && pool) {
        try {
          const result = await pool.query('SELECT * FROM users WHERE email = $1 OR referral_code = $1', [userId.toLowerCase()]);
          if (result.rows.length > 0) {
            const user = result.rows[0];
            var completed = [];
            try { completed = JSON.parse(user.completed_tasks || '[]'); } catch (e) { completed = []; }
            completed.push('survey_' + Date.now());
            await pool.query('UPDATE users SET task_wallet = COALESCE(task_wallet, 0) + 500, completed_tasks = $1 WHERE email = $2', [JSON.stringify(completed), user.email]);
          }
        } catch (e) {}
      }
      var memUser = memData.users.find(function(u) { return u.email === userId.toLowerCase(); });
      if (memUser) {
        memUser.taskWallet = (memUser.taskWallet || 0) + 500;
        memUser.completedTasks = memUser.completedTasks || [];
        memUser.completedTasks.push('survey_' + Date.now());
      }
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('OK');
    return;
  }

  if (pathname === '/api/survey/link' && req.method === 'GET') {
    const user = await getAuthUser(req);
    if (!user) return send(res, 401, { error: 'Unauthorized' });
    const surveyUrl = 'https://theoremreach.com/respondent_entry/direct?api_key=' + THEOREMREACH_API_KEY + '&user_id=' + encodeURIComponent(user.email);
    return send(res, 200, { url: surveyUrl });
  }

  var body = '';
  req.on('data', function(chunk) { body += chunk; if (body.length > 100000) req.destroy(); });

  if (pathname === '/api/auth/login' && req.method === 'POST') {
    req.on('end', async function() {
      try {
        const parsed = JSON.parse(body);
        const cleanEmail = sanitize(parsed.email).toLowerCase();
        const password = parsed.password || '';
        const token = crypto.randomBytes(32).toString('hex');
        
        if (cleanEmail === 'admin@zbyte.com.ng' && password === 'admin') {
          if (dbReady && pool) {
            try {
              var result = await pool.query('SELECT * FROM users WHERE email = $1', [cleanEmail]);
              if (result.rows.length === 0) {
                await pool.query('INSERT INTO users (email, name, referral_code, membership, phone, is_admin, paid, task_wallet, completed_tasks, token, last_task_reset) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)',
                  [cleanEmail, 'MBF', 'ADMIN01', 'gold', '09010289211', true, true, 3500, '[]', token, getToday()]);
              } else {
                await pool.query('UPDATE users SET token = $1, is_admin = true, membership = $2, paid = true, completed_tasks = $3, last_task_reset = $4 WHERE email = $5', [token, 'gold', '[]', getToday(), cleanEmail]);
              }
              return send(res, 200, { token: token, name: 'MBF', membership: 'gold' });
            } catch (e) { console.log(e.message); }
          }
          var memUser = memData.users.find(function(u) { return u.email === cleanEmail; });
          if (!memUser) {
            memUser = { email: cleanEmail, name: 'MBF', token: token, taskWallet: 3500, referralWallet: 0, referralCode: 'ADMIN01', membership: 'gold', bio: '', profilePicture: '', phone: '09010289211', isAdmin: true, paid: true, completedTasks: [], lastTaskReset: getToday() };
            memData.users.push(memUser);
          } else {
            memUser.token = token;
            memUser.completedTasks = [];
            memUser.lastTaskReset = getToday();
          }
          return send(res, 200, { token: token, name: memUser.name || 'MBF', membership: 'gold' });
        }
        
        if (dbReady && pool) {
          try {
            const result = await pool.query('SELECT * FROM users WHERE email = $1', [cleanEmail]);
            const user = result.rows[0];
            if (!user) return send(res, 401, { error: 'Invalid credentials' });
            if (!user.paid) return send(res, 403, { error: 'Payment required' });
            const hash = crypto.pbkdf2Sync(password, user.salt || '', 100000, 64, 'sha512').toString('hex');
            if (hash !== user.hash) return send(res, 401, { error: 'Invalid credentials' });
            await pool.query('UPDATE users SET token = $1 WHERE email = $2', [token, cleanEmail]);
            await checkAndResetTasks(cleanEmail);
            return send(res, 200, { token: token, name: user.name, membership: user.membership });
          } catch (e) { console.log(e.message); }
        }
        var memUser = memData.users.find(function(u) { return u.email === cleanEmail; });
        if (!memUser) return send(res, 401, { error: 'Invalid credentials' });
        memUser.token = token;
        if (memUser.lastTaskReset !== getToday()) {
          memUser.completedTasks = [];
          memUser.lastTaskReset = getToday();
        }
        send(res, 200, { token: token, name: memUser.name, membership: memUser.membership });
      } catch (e) { console.log(e.message); send(res, 500, { error: 'Server error' }); }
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
        const membership = sanitize(parsed.membership);
        const amount = parseInt(parsed.amount) || 10000;
        if (!name || !email || !password) return send(res, 400, { error: 'Missing fields' });
        const salt = crypto.randomBytes(16).toString('hex');
        const hash = crypto.pbkdf2Sync(password, salt, 100000, 64, 'sha512').toString('hex');
        const refCode = 'USER' + Date.now().toString().slice(-6);
        if (dbReady && pool) {
          try {
            const existing = await pool.query('SELECT email FROM users WHERE email = $1', [email]);
            if (existing.rows.length > 0) return send(res, 400, { error: 'Email already registered' });
            await pool.query('INSERT INTO users (email, name, phone, salt, hash, referral_code, membership, referred_by, paid, last_task_reset) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
              [email, name, phone || '', salt, hash, refCode, membership || 'free', referral || '', false, getToday()]);
            if (referral) {
              const reward = getReferralReward(membership);
              if (reward > 0) await pool.query('UPDATE users SET referral_wallet = COALESCE(referral_wallet, 0) + $1 WHERE referral_code = $2', [reward, referral]);
            }
          } catch (e) { console.log(e.message); }
        }
        if (!memData.users.find(function(u) { return u.email === email; })) {
          memData.users.push({ email: email, name: name, phone: phone || '', salt: salt, hash: hash, token: null, taskWallet: 0, referralWallet: 0, referralCode: refCode, membership: membership || 'free', bio: '', profilePicture: '', referredBy: referral || '', paid: false, completedTasks: [], lastTaskReset: getToday() });
        }
        paystackInitialize(email, amount, function(err, result) {
          if (err || !result || !result.status) return send(res, 200, { success: true });
          send(res, 200, { success: true, authorization_url: result.data.authorization_url });
        });
      } catch (e) { send(res, 500, { error: 'Server error' }); }
    });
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
          freshUser = result.rows[0];
        } catch (e) {}
      }
      if (!freshUser) freshUser = memData.users.find(function(u) { return u.email === user.email; }) || user;
      var completed = [];
      try { completed = JSON.parse(freshUser.completed_tasks || '[]'); } catch (e) { completed = freshUser.completedTasks || []; }
      send(res, 200, {
        name: freshUser.name || 'MBF',
        email: freshUser.email,
        bio: freshUser.bio || '',
        profilePicture: freshUser.profile_picture || freshUser.profilePicture || '',
        membership: freshUser.membership || 'gold',
        taskWallet: parseInt(freshUser.task_wallet || freshUser.taskWallet) || 0,
        referralWallet: parseInt(freshUser.referral_wallet || freshUser.referralWallet) || 0,
        referralCode: freshUser.referral_code || freshUser.referralCode || 'ADMIN01',
        phone: freshUser.phone || '',
        isAdmin: !!(freshUser.is_admin || freshUser.isAdmin),
        completedTasks: completed,
        paid: !!(freshUser.paid),
        tasksDone: completed.length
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
            if (updates.membership) await pool.query('UPDATE users SET membership = $1 WHERE email = $2', [sanitize(updates.membership), user.email]);
          } catch (e) {}
        }
        var memUser = memData.users.find(function(u) { return u.email === user.email; });
        if (memUser) {
          if (updates.name) memUser.name = sanitize(updates.name);
          if (updates.bio !== undefined) memUser.bio = sanitize(updates.bio);
          if (updates.profilePicture) memUser.profilePicture = sanitize(updates.profilePicture);
          if (updates.phone) memUser.phone = sanitize(updates.phone);
          if (updates.membership) memUser.membership = sanitize(updates.membership);
        }
        send(res, 200, { success: true });
      } catch (e) { send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/tasks' && req.method === 'GET') {
    try {
      const user = await getAuthUser(req);
      if (user) {
        await checkAndResetTasks(user.email);
      }
      const membership = user ? (user.membership || 'free').toLowerCase() : 'gold';
      var limit = 7;
      if (membership.indexOf('gold') !== -1) limit = 7;
      else if (membership.indexOf('silver') !== -1) limit = 4;
      else if (membership.indexOf('premium') !== -1) limit = 2;
      send(res, 200, tasks.slice(0, limit));
    } catch (e) { send(res, 200, tasks); }
    return;
  }

  if (pathname === '/api/tasks/complete' && req.method === 'POST') {
    req.on('end', async function() {
      try {
        const parsed = JSON.parse(body);
        const taskId = parseInt(parsed.taskId);
        const user = await getAuthUser(req);
        if (!user) return send(res, 401, { error: 'Unauthorized' });
        await checkAndResetTasks(user.email);
        const task = tasks.find(function(t) { return t.id === taskId; });
        if (!task) return send(res, 404, { error: 'Task not found' });
        var freshUser = null;
        if (dbReady && pool) {
          try {
            const result = await pool.query('SELECT * FROM users WHERE email = $1', [user.email]);
            freshUser = result.rows[0];
          } catch (e) {}
        }
        if (!freshUser) freshUser = memData.users.find(function(u) { return u.email === user.email; }) || user;
        var completed = [];
        try { completed = JSON.parse(freshUser.completed_tasks || '[]'); } catch (e) { completed = freshUser.completedTasks || []; }
        if (completed.indexOf(taskId) !== -1) return send(res, 400, { error: 'Already completed today' });
        completed.push(taskId);
        const newWallet = (parseInt(freshUser.task_wallet || freshUser.taskWallet) || 0) + (task.reward || 500);
        if (dbReady && pool) {
          try {
            await pool.query('UPDATE users SET completed_tasks = $1, task_wallet = $2, last_task_reset = $3 WHERE email = $4', [JSON.stringify(completed), newWallet, getToday(), user.email]);
          } catch (e) {}
        }
        var memUser = memData.users.find(function(u) { return u.email === user.email; });
        if (memUser) {
          memUser.completedTasks = completed;
          memUser.taskWallet = newWallet;
          memUser.lastTaskReset = getToday();
        }
        send(res, 200, { success: true, reward: task.reward || 500, taskWallet: newWallet, tasksDone: completed.length });
      } catch (e) { send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/notifications' && req.method === 'GET') {
    const welcome = [{ id: 'welcome', title: 'Welcome to ZBYTE!', message: 'Start earning by completing tasks. Good luck!', date: new Date().toISOString(), read: false }];
    send(res, 200, welcome);
    return;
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

  if (pathname === '/api/upgrade' && req.method === 'POST') {
    const user = await getAuthUser(req);
    if (!user) return send(res, 401, { error: 'Unauthorized' });
    req.on('end', function() {
      try {
        const parsed = JSON.parse(body);
        paystackInitialize(user.email, parseInt(parsed.amount) || 20000, function(err, result) {
          if (err || !result || !result.status) return send(res, 500, { error: 'Payment failed' });
          send(res, 200, { authorization_url: result.data.authorization_url });
        });
      } catch (e) { send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/admin/users' && req.method === 'GET') {
    try {
      if (dbReady && pool) {
        const result = await pool.query('SELECT * FROM users');
        const users = result.rows.map(function(u) {
          var completed = [];
          try { completed = JSON.parse(u.completed_tasks || '[]'); } catch (e) { completed = []; }
          return { name: u.name, email: u.email, phone: u.phone || '', membership: u.membership, taskWallet: parseInt(u.task_wallet) || 0, referralWallet: parseInt(u.referral_wallet) || 0, tasksDone: completed.length, paid: !!u.paid, isAdmin: !!u.is_admin };
        });
        return send(res, 200, users);
      }
      const users = memData.users.map(function(u) {
        return { name: u.name, email: u.email, phone: u.phone || '', membership: u.membership, taskWallet: u.taskWallet || 0, referralWallet: u.referralWallet || 0, tasksDone: (u.completedTasks || []).length, paid: !!u.paid, isAdmin: !!u.isAdmin };
      });
      send(res, 200, users);
    } catch (e) { send(res, 200, []); }
    return;
  }

  if (pathname === '/api/admin/withdrawals' && req.method === 'GET') {
    try {
      if (dbReady && pool) {
        const result = await pool.query('SELECT * FROM withdrawals ORDER BY date DESC');
        const withdrawals = result.rows.map(function(w) {
          return { id: w.id, userId: w.user_id, amount: w.amount, bankName: w.bank_name, accountNumber: w.account_number, accountName: w.account_name, status: w.status, date: w.date };
        });
        return send(res, 200, withdrawals);
      }
      send(res, 200, memData.withdrawals || []);
    } catch (e) { send(res, 200, []); }
    return;
  }

  if (pathname === '/api/admin/auto-approve' && req.method === 'POST') {
    try {
      if (dbReady && pool) {
        const result = await pool.query("UPDATE withdrawals SET status = 'approved' WHERE status = 'pending' RETURNING id");
        return send(res, 200, { success: true, count: result.rowCount });
      }
      var count = 0;
      memData.withdrawals.forEach(function(w) { if (w.status === 'pending') { w.status = 'approved'; count++; } });
      send(res, 200, { success: true, count: count });
    } catch (e) { send(res, 500, { error: 'Server error' }); }
    return;
  }

  if (pathname === '/api/admin/deduct-fee' && req.method === 'POST') {
    try {
      if (dbReady && pool) {
        const result = await pool.query("UPDATE users SET task_wallet = task_wallet - 5000 WHERE membership != 'free' AND task_wallet >= 5000 RETURNING email");
        const count = result.rowCount;
        const totalDeducted = count * 5000;
        await pool.query("UPDATE users SET task_wallet = task_wallet + $1 WHERE email = 'admin@zbyte.com.ng'", [totalDeducted]);
        return send(res, 200, { success: true, count: count, totalDeducted: totalDeducted });
      }
      var count = 0;
      var totalDeducted = 0;
      memData.users.forEach(function(u) {
        if (u.membership !== 'free' && (u.taskWallet || 0) >= 5000) {
          u.taskWallet -= 5000;
          totalDeducted += 5000;
          count++;
        }
      });
      var admin = memData.users.find(function(u) { return u.email === 'admin@zbyte.com.ng'; });
      if (admin) admin.taskWallet = (admin.taskWallet || 0) + totalDeducted;
      send(res, 200, { success: true, count: count, totalDeducted: totalDeducted });
    } catch (e) { send(res, 500, { error: 'Server error' }); }
    return;
  }

  if (pathname === '/api/admin/activate' && req.method === 'POST') {
    req.on('end', async function() {
      try {
        const parsed = JSON.parse(body);
        const email = sanitize(parsed.email).toLowerCase();
        if (dbReady && pool) {
          try { await pool.query('UPDATE users SET paid = true WHERE email = $1', [email]); } catch (e) {}
        }
        var memUser = memData.users.find(function(u) { return u.email === email; });
        if (memUser) memUser.paid = true;
        send(res, 200, { success: true });
      } catch (e) { send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/admin/delete-user' && req.method === 'POST') {
    req.on('end', async function() {
      try {
        const parsed = JSON.parse(body);
        if (dbReady && pool) {
          try { await pool.query('DELETE FROM users WHERE email = $1 AND is_admin = false', [parsed.email]); } catch (e) {}
        }
        memData.users = memData.users.filter(function(u) { return u.email !== parsed.email || u.isAdmin; });
        send(res, 200, { success: true });
      } catch (e) { send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/admin/send-message' && req.method === 'POST') {
    req.on('end', async function() {
      try {
        const parsed = JSON.parse(body);
        const title = sanitize(parsed.title);
        const msgBody = sanitize(parsed.body);
        if (!title || !msgBody) return send(res, 400, { error: 'Missing title or body' });
        var count = 0;
        if (dbReady && pool) {
          try {
            const result = await pool.query('SELECT email FROM users');
            for (var i = 0; i < result.rows.length; i++) {
              await pool.query('INSERT INTO notifications (id, user_id, title, message, date, read) VALUES ($1, $2, $3, $4, $5, $6)',
                [Date.now().toString() + Math.random().toString(36).slice(2, 6), result.rows[i].email, title, msgBody, new Date().toISOString(), false]);
              count++;
            }
          } catch (e) {}
        }
        memData.users.forEach(function(u) {
          memData.notifications.push({ id: Date.now().toString() + Math.random(), userId: u.email, title: title, message: msgBody, date: new Date().toISOString(), read: false });
          count++;
        });
        send(res, 200, { success: true, count: count });
      } catch (e) { send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  send(res, 404, { error: 'Not found' });
});

initDb().then(function() {
  return ensureAdmin();
}).then(function() {
  server.listen(PORT, function() { console.log('Server running on port ' + PORT); });
}).catch(function(err) {
  console.log('Startup warning:', err.message);
  server.listen(PORT, function() { console.log('Server running on port ' + PORT); });
});
