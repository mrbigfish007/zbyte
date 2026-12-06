const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const { Pool } = require('pg');

const PORT = process.env.PORT || 3000;
const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET_KEY || '';
const THEOREMREACH_API_KEY = '814711df38d74faa18999e5ce2a1';
const DATABASE_URL = 'postgresql://postgres:takrQQjimfvKIJNptRDtqetURbBNPsdP@postgres.railway.internal:5432/railway';

const pool = new Pool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 10000 });

const rateLimit = new Map();
function checkRateLimit(ip) {
  const now = Date.now();
  const window = 60000;
  const max = 30;
  const record = rateLimit.get(ip) || { count: 0, start: now };
  if (now - record.start > window) {
    rateLimit.set(ip, { count: 1, start: now });
    return true;
  }
  if (record.count >= max) return false;
  record.count++;
  rateLimit.set(ip, record);
  return true;
}

async function initDb() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        email TEXT PRIMARY KEY,
        name TEXT,
        phone TEXT,
        salt TEXT,
        hash TEXT,
        token TEXT,
        task_wallet INTEGER DEFAULT 0,
        referral_wallet INTEGER DEFAULT 0,
        referral_code TEXT,
        membership TEXT DEFAULT 'free',
        bio TEXT,
        profile_picture TEXT,
        referred_by TEXT,
        paid BOOLEAN DEFAULT false,
        is_admin BOOLEAN DEFAULT false,
        completed_tasks TEXT DEFAULT '[]',
        last_task_reset TEXT DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS withdrawals (
        id TEXT PRIMARY KEY,
        user_id TEXT,
        amount INTEGER,
        bank_name TEXT,
        account_number TEXT,
        account_name TEXT,
        status TEXT DEFAULT 'pending',
        date TEXT
      );
      CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY,
        user_id TEXT,
        title TEXT,
        message TEXT,
        date TEXT,
        read BOOLEAN DEFAULT false
      );
    `);
    console.log('Database ready');
    return true;
  } catch (e) {
    console.error('initDb error:', e.message);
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

async function getAuthUser(req) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7);
  if (!token || token.length < 10) return null;
  try {
    const result = await pool.query('SELECT * FROM users WHERE token = $1', [token]);
    return result.rows[0] || null;
  } catch (e) {
    console.error('getAuthUser error:', e.message);
    return null;
  }
}

function getReferralReward(membership) {
  const plan = (membership || '').toLowerCase();
  if (plan.includes('gold')) return 3000;
  if (plan.includes('silver')) return 2000;
  if (plan.includes('premium')) return 1000;
  return 0;
}

async function creditReferrer(referralCode, membership) {
  if (!referralCode || typeof referralCode !== 'string') return;
  const reward = getReferralReward(membership);
  if (reward <= 0) return;
  try {
    await pool.query('UPDATE users SET referral_wallet = COALESCE(referral_wallet, 0) + $1 WHERE referral_code = $2', [reward, referralCode]);
  } catch (e) { console.error(e.message); }
}

function sanitize(str) {
  if (typeof str !== 'string') return '';
  return str.trim().slice(0, 500).replace(/[<>]/g, '');
}

async function ensureAdmin() {
  const adminEmail = 'admin@zbyte.com.ng';
  try {
    const existing = await pool.query('SELECT * FROM users WHERE email = $1', [adminEmail]);
    if (existing.rows.length === 0) {
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = crypto.pbkdf2Sync('admin', salt, 100000, 64, 'sha512').toString('hex');
      await pool.query(`INSERT INTO users (email, name, salt, hash, referral_code, membership, phone, is_admin, paid, task_wallet, completed_tasks) 
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [adminEmail, 'MBF', salt, hash, 'ADMIN01', 'gold', '09010289211', true, true, 3500, '[1,2,3,4,5,6,7]']);
      console.log('Admin created');
    } else {
      await pool.query('UPDATE users SET is_admin = true, membership = $1, paid = true WHERE email = $2', ['gold', adminEmail]);
    }
  } catch (e) { console.error('ensureAdmin error:', e.message); }
}

function paystackInitialize(email, amount, callback) {
  if (!PAYSTACK_SECRET) return callback(new Error('No Paystack key'));
  const postData = JSON.stringify({ email: email, amount: amount * 100, callback_url: 'https://zbyte-production.up.railway.app/dashboard.html' });
  const options = {
    hostname: 'api.paystack.co', path: '/transaction/initialize', method: 'POST',
    headers: { Authorization: 'Bearer ' + PAYSTACK_SECRET, 'Content-Type': 'application/json', 'Content-Length': postData.length }
  };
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
  try {
    const today = new Date().toISOString().split('T')[0];
    const result = await pool.query('SELECT last_task_reset FROM users WHERE email = $1', [email]);
    if (result.rows.length > 0 && result.rows[0].last_task_reset !== today) {
      await pool.query('UPDATE users SET completed_tasks = $1, last_task_reset = $2 WHERE email = $3', ['[]', today, email]);
      return true;
    }
  } catch (e) { console.error(e.message); }
  return false;
}

const tasks = [
  { id: 1, title: 'Complete Survey', description: 'Answer a short survey', reward: 500 },
  { id: 2, title: 'Watch Video', description: 'Watch a 30-second video', reward: 500 },
  { id: 3, title: 'Share Post', description: 'Share a post on social media', reward: 500 },
  { id: 4, title: 'App Download', description: 'Download and open an app', reward: 500 },
  { id: 5, title: 'Product Review', description: 'Write a product review', reward: 500 },
  { id: 6, title: 'Website Visit', description: 'Visit a website for 60 seconds', reward: 500 },
  { id: 7, title: 'Sign Up Offer', description: 'Complete a free sign up', reward: 500 }
];

const server = http.createServer(async function(req, res) {
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
  if (!checkRateLimit(ip)) return send(res, 429, { error: 'Too many requests' });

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

  if (pathname === '/api/theoremreach/callback' && req.method === 'GET') {
    const userId = url.searchParams.get('user_id') || '';
    if (userId) {
      try {
        const result = await pool.query('SELECT * FROM users WHERE email = $1 OR referral_code = $1', [userId.toLowerCase()]);
        if (result.rows.length > 0) {
          const user = result.rows[0];
          var completed = [];
          try { completed = JSON.parse(user.completed_tasks || '[]'); } catch (e) { completed = []; }
          completed.push('survey_' + Date.now());
          await pool.query('UPDATE users SET task_wallet = COALESCE(task_wallet, 0) + 500, completed_tasks = $1 WHERE email = $2', [JSON.stringify(completed), user.email]);
        }
      } catch (e) { console.error(e.message); }
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('OK');
    return;
  }

  if (pathname === '/api/survey/link' && req.method === 'GET') {
    try {
      const user = await getAuthUser(req);
      if (!user) return send(res, 401, { error: 'Unauthorized' });
      const txId = Date.now().toString();
      const surveyUrl = 'https://theoremreach.com/respondent_entry/direct?api_key=' + THEOREMREACH_API_KEY + '&user_id=' + encodeURIComponent(user.email) + '&transaction_id=' + txId;
      return send(res, 200, { url: surveyUrl });
    } catch (e) { return send(res, 500, { error: 'Server error' }); }
  }

  var body = '';
  req.on('data', function(chunk) {
    body += chunk;
    if (body.length > 100000) req.destroy();
  });

  if (pathname === '/api/auth/activate' && req.method === 'POST') {
    req.on('end', async function() {
      try {
        const parsed = JSON.parse(body);
        await pool.query('UPDATE users SET paid = true WHERE email = $1', [sanitize(parsed.email).toLowerCase()]);
        send(res, 200, { success: true });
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
        const membership = sanitize(parsed.membership);
        const amount = parseInt(parsed.amount) || 10000;
        if (!name || !email || !password) return send(res, 400, { error: 'Missing fields' });
        if (password.length < 6) return send(res, 400, { error: 'Password too short' });
        const existing = await pool.query('SELECT email FROM users WHERE email = $1', [email]);
        if (existing.rows.length > 0) return send(res, 400, { error: 'Email already registered' });
        const salt = crypto.randomBytes(16).toString('hex');
        const hash = crypto.pbkdf2Sync(password, salt, 100000, 64, 'sha512').toString('hex');
        const refCode = 'USER' + Date.now().toString().slice(-6);
        await pool.query('INSERT INTO users (email, name, phone, salt, hash, referral_code, membership, referred_by, paid) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
          [email, name, phone || '', salt, hash, refCode, membership || 'free', referral || '', false]);
        await creditReferrer(referral, membership);
        paystackInitialize(email, amount, function(err, result) {
          if (err || !result || !result.status) return send(res, 200, { success: true });
          send(res, 200, { success: true, authorization_url: result.data.authorization_url });
        });
      } catch (e) { console.error(e.message); send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/auth/login' && req.method === 'POST') {
    req.on('end', async function() {
      try {
        const parsed = JSON.parse(body);
        const cleanEmail = sanitize(parsed.email).toLowerCase();
        const password = parsed.password || '';
        
        if (cleanEmail === 'admin@zbyte.com.ng' && password === 'admin') {
          var result = await pool.query('SELECT * FROM users WHERE email = $1', [cleanEmail]);
          var user = result.rows[0];
          if (!user) {
            await pool.query('INSERT INTO users (email, name, referral_code, membership, phone, is_admin, paid, task_wallet, completed_tasks) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
              [cleanEmail, 'MBF', 'ADMIN01', 'gold', '09010289211', true, true, 3500, '[1,2,3,4,5,6,7]']);
            result = await pool.query('SELECT * FROM users WHERE email = $1', [cleanEmail]);
            user = result.rows[0];
          }
          const token = crypto.randomBytes(32).toString('hex');
          await pool.query('UPDATE users SET token = $1, is_admin = true, membership = $2, paid = true WHERE email = $3', [token, 'gold', cleanEmail]);
          return send(res, 200, { token: token, name: user.name || 'MBF', membership: 'gold' });
        }
        
        const result = await pool.query('SELECT * FROM users WHERE email = $1', [cleanEmail]);
        const user = result.rows[0];
        if (!user) return send(res, 401, { error: 'Invalid credentials' });
        if (!user.paid) return send(res, 403, { error: 'Payment required' });
        const hash = crypto.pbkdf2Sync(password, user.salt || '', 100000, 64, 'sha512').toString('hex');
        if (hash !== user.hash) return send(res, 401, { error: 'Invalid credentials' });
        const token = crypto.randomBytes(32).toString('hex');
        await pool.query('UPDATE users SET token = $1 WHERE email = $2', [token, cleanEmail]);
        send(res, 200, { token: token, name: user.name, membership: user.membership });
      } catch (e) { console.error(e.message); send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/user/me' && req.method === 'GET') {
    try {
      const user = await getAuthUser(req);
      if (!user) return send(res, 401, { error: 'Unauthorized' });
      await checkAndResetTasks(user.email);
      const result = await pool.query('SELECT * FROM users WHERE email = $1', [user.email]);
      const u = result.rows[0];
      var completed = [];
      try { completed = JSON.parse(u.completed_tasks || '[]'); } catch (e) { completed = []; }
      send(res, 200, {
        name: u.name || 'MBF',
        email: u.email,
        bio: u.bio || '',
        profilePicture: u.profile_picture || '',
        membership: u.membership || 'gold',
        taskWallet: parseInt(u.task_wallet) || 0,
        referralWallet: parseInt(u.referral_wallet) || 0,
        referralCode: u.referral_code || 'ADMIN01',
        phone: u.phone || '',
        isAdmin: !!u.is_admin,
        completedTasks: completed,
        paid: !!u.paid,
        tasksDone: completed.length
      });
    } catch (e) { console.error(e.message); send(res, 500, { error: 'Server error' }); }
    return;
  }

  if (pathname === '/api/user/update' && req.method === 'POST') {
    try {
      const user = await getAuthUser(req);
      if (!user) return send(res, 401, { error: 'Unauthorized' });
      req.on('end', async function() {
        try {
          const updates = JSON.parse(body);
          if (updates.name) await pool.query('UPDATE users SET name = $1 WHERE email = $2', [sanitize(updates.name), user.email]);
          if (updates.bio !== undefined) await pool.query('UPDATE users SET bio = $1 WHERE email = $2', [sanitize(updates.bio), user.email]);
          if (updates.profilePicture) await pool.query('UPDATE users SET profile_picture = $1 WHERE email = $2', [sanitize(updates.profilePicture), user.email]);
          if (updates.phone) await pool.query('UPDATE users SET phone = $1 WHERE email = $2', [sanitize(updates.phone), user.email]);
          if (updates.membership) await pool.query('UPDATE users SET membership = $1 WHERE email = $2', [sanitize(updates.membership), user.email]);
          if (updates.password && updates.currentPassword) {
            const result = await pool.query('SELECT salt, hash FROM users WHERE email = $1', [user.email]);
            const u = result.rows[0];
            const hash = crypto.pbkdf2Sync(updates.currentPassword, u.salt || '', 100000, 64, 'sha512').toString('hex');
            if (hash !== u.hash) return send(res, 400, { error: 'Wrong current password' });
            if (updates.password.length < 6) return send(res, 400, { error: 'Password too short' });
            const newSalt = crypto.randomBytes(16).toString('hex');
            const newHash = crypto.pbkdf2Sync(updates.password, newSalt, 100000, 64, 'sha512').toString('hex');
            await pool.query('UPDATE users SET salt = $1, hash = $2 WHERE email = $3', [newSalt, newHash, user.email]);
          }
          send(res, 200, { success: true });
        } catch (e) { console.error(e.message); send(res, 500, { error: 'Server error' }); }
      });
    } catch (e) { send(res, 500, { error: 'Server error' }); }
    return;
  }

  if (pathname === '/api/tasks' && req.method === 'GET') {
    try {
      const user = await getAuthUser(req);
      if (user) await checkAndResetTasks(user.email);
      const membership = user ? (user.membership || 'free').toLowerCase() : 'gold';
      var limit = 7;
      if (membership.indexOf('gold') !== -1) limit = 7;
      else if (membership.indexOf('silver') !== -1) limit = 4;
      else if (membership.indexOf('premium') !== -1) limit = 2;
      send(res, 200, tasks.slice(0, limit));
    } catch (e) { console.error(e.message); send(res, 200, tasks); }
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
        const result = await pool.query('SELECT * FROM users WHERE email = $1', [user.email]);
        const u = result.rows[0];
        const task = tasks.find(function(t) { return t.id === taskId; });
        if (!task) return send(res, 404, { error: 'Task not found' });
        var completed = [];
        try { completed = JSON.parse(u.completed_tasks || '[]'); } catch (e) { completed = []; }
        if (completed.indexOf(taskId) !== -1) {
          return send(res, 400, { error: 'Already completed today' });
        }
        completed.push(taskId);
        const newWallet = (parseInt(u.task_wallet) || 0) + (task.reward || 500);
        await pool.query('UPDATE users SET completed_tasks = $1, task_wallet = $2 WHERE email = $3', [JSON.stringify(completed), newWallet, user.email]);
        send(res, 200, { success: true, reward: task.reward || 500, taskWallet: newWallet, tasksDone: completed.length });
      } catch (e) { console.error('Task complete error:', e.message); send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/notifications' && req.method === 'GET') {
    try {
      const user = await getAuthUser(req);
      const welcome = [{ id: 'welcome', title: 'Welcome to ZBYTE!', message: 'Start earning by completing tasks. Good luck!', date: new Date().toISOString(), read: false }];
      if (!user) return send(res, 200, welcome);
      const result = await pool.query('SELECT * FROM notifications WHERE user_id = $1 ORDER BY date DESC', [user.email]);
      const userNotifs = result.rows.map(function(n) { return { id: n.id, title: n.title, message: n.message, date: n.date, read: n.read }; });
      send(res, 200, welcome.concat(userNotifs));
    } catch (e) { send(res, 200, [{ id: 'welcome', title: 'Welcome to ZBYTE!', message: 'Start earning by completing tasks. Good luck!', date: new Date().toISOString(), read: false }]); }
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
        const result = await pool.query('SELECT * FROM users WHERE email = $1', [user.email]);
        const u = result.rows[0];
        const balance = walletType === 'referral' ? (parseInt(u.referral_wallet) || 0) : (parseInt(u.task_wallet) || 0);
        const minAmount = walletType === 'referral' ? 10000 : 50000;
        if (amount < minAmount) return send(res, 400, { error: 'Minimum is ₦' + minAmount.toLocaleString() });
        if (amount > balance) return send(res, 400, { error: 'Insufficient balance' });
        if (walletType === 'referral') {
          await pool.query('UPDATE users SET referral_wallet = referral_wallet - $1 WHERE email = $2', [amount, user.email]);
        } else {
          await pool.query('UPDATE users SET task_wallet = task_wallet - $1 WHERE email = $2', [amount, user.email]);
        }
        await pool.query('INSERT INTO withdrawals (id, user_id, amount, bank_name, account_number, account_name, status, date) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
          [Date.now().toString(), user.email, amount, bankName, accountNumber, accountName, 'pending', new Date().toISOString()]);
        send(res, 200, { success: true });
      } catch (e) { console.error(e.message); send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/upgrade' && req.method === 'POST') {
    try {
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
    } catch (e) { send(res, 500, { error: 'Server error' }); }
    return;
  }

  if (pathname === '/api/admin/users' && req.method === 'GET') {
    try {
      const result = await pool.query('SELECT * FROM users');
      const users = result.rows.map(function(u) {
        var completed = [];
        try { completed = JSON.parse(u.completed_tasks || '[]'); } catch (e) { completed = []; }
        return { 
          name: u.name, 
          email: u.email, 
          phone: u.phone || '',
          membership: u.membership, 
          taskWallet: parseInt(u.task_wallet) || 0, 
          referralWallet: parseInt(u.referral_wallet) || 0, 
          tasksDone: completed.length,
          paid: !!u.paid,
          isAdmin: !!u.is_admin
        };
      });
      send(res, 200, users);
    } catch (e) { console.error(e.message); send(res, 500, { error: 'Server error' }); }
    return;
  }

  if (pathname === '/api/admin/withdrawals' && req.method === 'GET') {
    try {
      const result = await pool.query('SELECT * FROM withdrawals ORDER BY date DESC');
      const withdrawals = result.rows.map(function(w) {
        return { id: w.id, userId: w.user_id, amount: w.amount, bankName: w.bank_name, accountNumber: w.account_number, accountName: w.account_name, status: w.status, date: w.date };
      });
      send(res, 200, withdrawals);
    } catch (e) { send(res, 200, []); }
    return;
  }

  if (pathname === '/api/admin/auto-approve' && req.method === 'POST') {
    try {
      const result = await pool.query("UPDATE withdrawals SET status = 'approved' WHERE status = 'pending' RETURNING id");
      send(res, 200, { success: true, count: result.rowCount });
    } catch (e) { send(res, 500, { error: 'Server error' }); }
    return;
  }

  if (pathname === '/api/admin/deduct-fee' && req.method === 'POST') {
    try {
      const result = await pool.query("UPDATE users SET task_wallet = task_wallet - 5000 WHERE membership != 'free' AND task_wallet >= 5000 RETURNING email");
      const count = result.rowCount;
      const totalDeducted = count * 5000;
      await pool.query("UPDATE users SET task_wallet = task_wallet + $1 WHERE email = 'admin@zbyte.com.ng'", [totalDeducted]);
      send(res, 200, { success: true, count: count, totalDeducted: totalDeducted });
    } catch (e) { send(res, 500, { error: 'Server error' }); }
    return;
  }

  if (pathname === '/api/admin/activate' && req.method === 'POST') {
    req.on('end', async function() {
      try {
        const parsed = JSON.parse(body);
        await pool.query('UPDATE users SET paid = true WHERE email = $1', [sanitize(parsed.email).toLowerCase()]);
        send(res, 200, { success: true });
      } catch (e) { send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/admin/delete-user' && req.method === 'POST') {
    req.on('end', async function() {
      try {
        const parsed = JSON.parse(body);
        await pool.query('DELETE FROM users WHERE email = $1 AND is_admin = false', [parsed.email]);
        send(res, 200, { success: true });
      } catch (e) { send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/admin/send-message' && req.method === 'POST') {
    req.on('end', async function() {
      try {
        const parsed = JSON.parse(body);
        const target = parsed.target || 'all';
        const title = sanitize(parsed.title);
        const msgBody = sanitize(parsed.body);
        if (!title || !msgBody) return send(res, 400, { error: 'Missing title or body' });
        var users;
        if (target === 'all') {
          const result = await pool.query('SELECT email FROM users');
          users = result.rows;
        } else {
          users = [{ email: target }];
        }
        var count = 0;
        for (var i = 0; i < users.length; i++) {
          await pool.query('INSERT INTO notifications (id, user_id, title, message, date, read) VALUES ($1, $2, $3, $4, $5, $6)',
            [Date.now().toString() + Math.random().toString(36).slice(2, 6), users[i].email, title, msgBody, new Date().toISOString(), false]);
          count++;
        }
        send(res, 200, { success: true, count: count });
      } catch (e) { console.error(e.message); send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  send(res, 404, { error: 'Not found' });
});

initDb().then(function(success) {
  if (success) return ensureAdmin();
}).then(function() {
  server.listen(PORT, function() { console.log('Server running on port ' + PORT); });
}).catch(function(err) {
  console.error('Startup error:', err.message);
  server.listen(PORT, function() { console.log('Server running on port ' + PORT + ' (limited mode)'); });
});
