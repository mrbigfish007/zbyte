const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');

const PORT = process.env.PORT || 3000;
const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET_KEY || '';
const THEOREMREACH_API_KEY = '814711df38d74faa18999e5ce2a1';

let pool = null;
let useDatabase = false;

try {
  const { Pool } = require('pg');
  const DATABASE_URL = 'postgresql://postgres:takrQQjimfvKIJNptRDtqetURbBNPsdP@postgres.railway.internal:5432/railway';
  pool = new Pool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 5000 });
  pool.query('SELECT 1').then(function() {
    useDatabase = true;
    console.log('Database connected');
    initDb();
  }).catch(function(e) {
    console.log('Database not available, using memory');
    useDatabase = false;
  });
} catch (e) {
  console.log('pg module not available, using memory');
}

let data = {
  users: [],
  withdrawals: [],
  notifications: []
};

const tasks = [
  { id: 1, title: 'Complete Survey', description: 'Answer a short survey', reward: 500 },
  { id: 2, title: 'Watch Video', description: 'Watch a 30-second video', reward: 500 },
  { id: 3, title: 'Share Post', description: 'Share a post on social media', reward: 500 },
  { id: 4, title: 'App Download', description: 'Download and open an app', reward: 500 },
  { id: 5, title: 'Product Review', description: 'Write a product review', reward: 500 },
  { id: 6, title: 'Website Visit', description: 'Visit a website for 60 seconds', reward: 500 },
  { id: 7, title: 'Sign Up Offer', description: 'Complete a free sign up', reward: 500 }
];

async function initDb() {
  if (!pool) return;
  try {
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
    console.log('Tables ready');
    ensureAdmin();
  } catch (e) { console.error('initDb error:', e); }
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

async function getUser(email) {
  if (useDatabase && pool) {
    try {
      const result = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
      return result.rows[0] || null;
    } catch (e) { console.error(e); }
  }
  return data.users.find(function(u) { return u.email === email; }) || null;
}

async function getUserByToken(token) {
  if (!token) return null;
  if (useDatabase && pool) {
    try {
      const result = await pool.query('SELECT * FROM users WHERE token = $1', [token]);
      return result.rows[0] || null;
    } catch (e) { console.error(e); }
  }
  return data.users.find(function(u) { return u.token === token; }) || null;
}

async function saveUser(user) {
  if (useDatabase && pool) {
    try {
      await pool.query(`INSERT INTO users (email, name, phone, salt, hash, token, task_wallet, referral_wallet, referral_code, membership, bio, profile_picture, referred_by, paid, is_admin, completed_tasks, last_task_reset)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
        ON CONFLICT (email) DO UPDATE SET name=$2, phone=$3, salt=$4, hash=$5, token=$6, task_wallet=$7, referral_wallet=$8, referral_code=$9, membership=$10, bio=$11, profile_picture=$12, referred_by=$13, paid=$14, is_admin=$15, completed_tasks=$16, last_task_reset=$17`,
        [user.email, user.name, user.phone || '', user.salt || '', user.hash || '', user.token || '', user.taskWallet || user.task_wallet || 0, user.referralWallet || user.referral_wallet || 0, user.referralCode || user.referral_code || '', user.membership || 'free', user.bio || '', user.profilePicture || user.profile_picture || '', user.referredBy || user.referred_by || '', user.paid || false, user.isAdmin || user.is_admin || false, JSON.stringify(user.completedTasks || user.completed_tasks || []), user.lastTaskReset || user.last_task_reset || '']);
      return;
    } catch (e) { console.error(e); }
  }
  var idx = data.users.findIndex(function(u) { return u.email === user.email; });
  if (idx >= 0) data.users[idx] = user;
  else data.users.push(user);
}

async function ensureAdmin() {
  const adminEmail = 'admin@zbyte.com.ng';
  var admin = await getUser(adminEmail);
  if (!admin) {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.pbkdf2Sync('admin', salt, 100000, 64, 'sha512').toString('hex');
    admin = { email: adminEmail, name: 'MBF', salt: salt, hash: hash, token: null, taskWallet: 0, referralWallet: 0, referralCode: 'ADMIN01', membership: 'gold', bio: '', profilePicture: '', phone: '09010289211', isAdmin: true, paid: true, completedTasks: [], lastTaskReset: '' };
    await saveUser(admin);
    console.log('Admin created');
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

function getReferralReward(membership) {
  var plan = (membership || '').toLowerCase();
  if (plan.indexOf('gold') !== -1) return 3000;
  if (plan.indexOf('silver') !== -1) return 2000;
  if (plan.indexOf('premium') !== -1) return 1000;
  return 0;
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

  if (pathname === '/api/theoremreach/callback' && req.method === 'GET') {
    const userId = url.searchParams.get('user_id') || '';
    if (userId) {
      var user = await getUser(userId.toLowerCase());
      if (user) {
        user.taskWallet = (user.taskWallet || user.task_wallet || 0) + 500;
        var completed = user.completedTasks || [];
        try { if (typeof user.completed_tasks === 'string') completed = JSON.parse(user.completed_tasks); } catch (e) {}
        completed.push('survey_' + Date.now());
        user.completedTasks = completed;
        await saveUser(user);
      }
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('OK');
    return;
  }

  if (pathname === '/api/survey/link' && req.method === 'GET') {
    const auth = req.headers.authorization;
    if (!auth) return send(res, 401, { error: 'Unauthorized' });
    const token = auth.slice(7);
    var user = await getUserByToken(token);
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
        
        if (cleanEmail === 'admin@zbyte.com.ng' && password === 'admin') {
          var user = await getUser(cleanEmail);
          if (!user) {
            user = { email: cleanEmail, name: 'MBF', salt: '', hash: '', token: null, taskWallet: 0, referralWallet: 0, referralCode: 'ADMIN01', membership: 'gold', bio: '', profilePicture: '', phone: '09010289211', isAdmin: true, paid: true, completedTasks: [], lastTaskReset: '' };
          }
          user.token = crypto.randomBytes(32).toString('hex');
          user.isAdmin = true;
          user.membership = 'gold';
          user.paid = true;
          await saveUser(user);
          return send(res, 200, { token: user.token, name: user.name || 'MBF', membership: 'gold' });
        }
        
        var user = await getUser(cleanEmail);
        if (!user) return send(res, 401, { error: 'Invalid credentials' });
        if (!user.paid) return send(res, 403, { error: 'Payment required' });
        const hash = crypto.pbkdf2Sync(password, user.salt || '', 100000, 64, 'sha512').toString('hex');
        if (hash !== user.hash) return send(res, 401, { error: 'Invalid credentials' });
        user.token = crypto.randomBytes(32).toString('hex');
        await saveUser(user);
        send(res, 200, { token: user.token, name: user.name, membership: user.membership });
      } catch (e) { console.error(e); send(res, 500, { error: 'Server error' }); }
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
        var existing = await getUser(email);
        if (existing) return send(res, 400, { error: 'Email already registered' });
        const salt = crypto.randomBytes(16).toString('hex');
        const hash = crypto.pbkdf2Sync(password, salt, 100000, 64, 'sha512').toString('hex');
        var newUser = { email: email, name: name, phone: phone || '', salt: salt, hash: hash, token: null, taskWallet: 0, referralWallet: 0, referralCode: 'USER' + Date.now().toString().slice(-6), membership: membership || 'free', bio: '', profilePicture: '', referredBy: referral || '', paid: false, completedTasks: [], lastTaskReset: '' };
        await saveUser(newUser);
        if (referral) {
          var referrer = data.users.find(function(u) { return u.referralCode === referral; });
          if (referrer) {
            referrer.referralWallet = (referrer.referralWallet || 0) + getReferralReward(membership);
            await saveUser(referrer);
          }
        }
        paystackInitialize(email, amount, function(err, result) {
          if (err || !result || !result.status) return send(res, 200, { success: true });
          send(res, 200, { success: true, authorization_url: result.data.authorization_url });
        });
      } catch (e) { console.error(e); send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/user/me' && req.method === 'GET') {
    try {
      const auth = req.headers.authorization;
      if (!auth) return send(res, 401, { error: 'Unauthorized' });
      const token = auth.slice(7);
      var user = await getUserByToken(token);
      if (!user) return send(res, 401, { error: 'Unauthorized' });
      var completed = user.completedTasks || [];
      try { if (typeof user.completed_tasks === 'string') completed = JSON.parse(user.completed_tasks); } catch (e) {}
      send(res, 200, {
        name: user.name || 'MBF',
        email: user.email,
        bio: user.bio || '',
        profilePicture: user.profilePicture || user.profile_picture || '',
        membership: user.membership || 'gold',
        taskWallet: parseInt(user.taskWallet || user.task_wallet) || 0,
        referralWallet: parseInt(user.referralWallet || user.referral_wallet) || 0,
        referralCode: user.referralCode || user.referral_code || 'ADMIN01',
        phone: user.phone || '',
        isAdmin: !!(user.isAdmin || user.is_admin),
        completedTasks: completed,
        paid: !!(user.paid),
        tasksDone: completed.length
      });
    } catch (e) { console.error(e); send(res, 500, { error: 'Server error' }); }
    return;
  }

  if (pathname === '/api/user/update' && req.method === 'POST') {
    const auth = req.headers.authorization;
    if (!auth) return send(res, 401, { error: 'Unauthorized' });
    const token = auth.slice(7);
    req.on('end', async function() {
      try {
        var user = await getUserByToken(token);
        if (!user) return send(res, 401, { error: 'Unauthorized' });
        const updates = JSON.parse(body);
        if (updates.name) user.name = sanitize(updates.name);
        if (updates.bio !== undefined) user.bio = sanitize(updates.bio);
        if (updates.profilePicture) user.profilePicture = sanitize(updates.profilePicture);
        if (updates.phone) user.phone = sanitize(updates.phone);
        if (updates.membership) user.membership = sanitize(updates.membership);
        if (updates.password && updates.currentPassword) {
          const hash = crypto.pbkdf2Sync(updates.currentPassword, user.salt || '', 100000, 64, 'sha512').toString('hex');
          if (hash !== user.hash) return send(res, 400, { error: 'Wrong current password' });
          user.salt = crypto.randomBytes(16).toString('hex');
          user.hash = crypto.pbkdf2Sync(updates.password, user.salt, 100000, 64, 'sha512').toString('hex');
        }
        await saveUser(user);
        send(res, 200, { success: true });
      } catch (e) { console.error(e); send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/tasks' && req.method === 'GET') {
    const auth = req.headers.authorization;
    var membership = 'gold';
    if (auth) {
      const token = auth.slice(7);
      var user = await getUserByToken(token);
      if (user) membership = (user.membership || 'gold').toLowerCase();
    }
    var limit = 7;
    if (membership.indexOf('gold') !== -1) limit = 7;
    else if (membership.indexOf('silver') !== -1) limit = 4;
    else if (membership.indexOf('premium') !== -1) limit = 2;
    send(res, 200, tasks.slice(0, limit));
    return;
  }

  if (pathname === '/api/tasks/complete' && req.method === 'POST') {
    const auth = req.headers.authorization;
    if (!auth) return send(res, 401, { error: 'Unauthorized' });
    const token = auth.slice(7);
    req.on('end', async function() {
      try {
        const parsed = JSON.parse(body);
        const taskId = parseInt(parsed.taskId);
        var user = await getUserByToken(token);
        if (!user) return send(res, 401, { error: 'Unauthorized' });
        const task = tasks.find(function(t) { return t.id === taskId; });
        if (!task) return send(res, 404, { error: 'Task not found' });
        var completed = user.completedTasks || [];
        try { if (typeof user.completed_tasks === 'string') completed = JSON.parse(user.completed_tasks); } catch (e) {}
        if (completed.indexOf(taskId) !== -1) return send(res, 400, { error: 'Already completed today' });
        completed.push(taskId);
        user.completedTasks = completed;
        user.taskWallet = (parseInt(user.taskWallet || user.task_wallet) || 0) + (task.reward || 500);
        await saveUser(user);
        send(res, 200, { success: true, reward: task.reward || 500, taskWallet: user.taskWallet, tasksDone: completed.length });
      } catch (e) { console.error(e); send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/notifications' && req.method === 'GET') {
    send(res, 200, [{ id: 'welcome', title: 'Welcome to ZBYTE!', message: 'Start earning by completing tasks. Good luck!', date: new Date().toISOString(), read: false }]);
    return;
  }

  if (pathname === '/api/withdraw' && req.method === 'POST') {
    const auth = req.headers.authorization;
    if (!auth) return send(res, 401, { error: 'Unauthorized' });
    const token = auth.slice(7);
    req.on('end', async function() {
      try {
        const parsed = JSON.parse(body);
        var user = await getUserByToken(token);
        if (!user) return send(res, 401, { error: 'Unauthorized' });
        const walletType = sanitize(parsed.walletType);
        const amount = parseFloat(parsed.amount);
        const bankName = sanitize(parsed.bankName);
        const accountNumber = sanitize(parsed.accountNumber);
        const accountName = sanitize(parsed.accountName);
        if (!amount || amount <= 0) return send(res, 400, { error: 'Invalid amount' });
        const balance = walletType === 'referral' ? (user.referralWallet || user.referral_wallet || 0) : (user.taskWallet || user.task_wallet || 0);
        const minAmount = walletType === 'referral' ? 10000 : 50000;
        if (amount < minAmount) return send(res, 400, { error: 'Minimum is ₦' + minAmount.toLocaleString() });
        if (amount > balance) return send(res, 400, { error: 'Insufficient balance' });
        if (walletType === 'referral') user.referralWallet = (user.referralWallet || 0) - amount;
        else user.taskWallet = (user.taskWallet || 0) - amount;
        await saveUser(user);
        data.withdrawals.push({ id: Date.now().toString(), userId: user.email, amount: amount, bankName: bankName, accountNumber: accountNumber, accountName: accountName, status: 'pending', date: new Date().toISOString() });
        send(res, 200, { success: true });
      } catch (e) { console.error(e); send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/upgrade' && req.method === 'POST') {
    const auth = req.headers.authorization;
    if (!auth) return send(res, 401, { error: 'Unauthorized' });
    const token = auth.slice(7);
    req.on('end', async function() {
      try {
        var user = await getUserByToken(token);
        if (!user) return send(res, 401, { error: 'Unauthorized' });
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
      var users = [];
      if (useDatabase && pool) {
        const result = await pool.query('SELECT * FROM users');
        users = result.rows.map(function(u) {
          var completed = [];
          try { completed = JSON.parse(u.completed_tasks || '[]'); } catch (e) {}
          return { name: u.name, email: u.email, phone: u.phone || '', membership: u.membership, taskWallet: parseInt(u.task_wallet) || 0, referralWallet: parseInt(u.referral_wallet) || 0, tasksDone: completed.length, paid: !!u.paid, isAdmin: !!u.is_admin };
        });
      } else {
        users = data.users.map(function(u) {
          return { name: u.name, email: u.email, phone: u.phone || '', membership: u.membership, taskWallet: u.taskWallet || 0, referralWallet: u.referralWallet || 0, tasksDone: (u.completedTasks || []).length, paid: !!u.paid, isAdmin: !!u.isAdmin };
        });
      }
      send(res, 200, users);
    } catch (e) { send(res, 200, []); }
    return;
  }

  if (pathname === '/api/admin/withdrawals' && req.method === 'GET') {
    send(res, 200, data.withdrawals || []);
    return;
  }

  if (pathname === '/api/admin/auto-approve' && req.method === 'POST') {
    var count = 0;
    data.withdrawals.forEach(function(w) { if (w.status === 'pending') { w.status = 'approved'; count++; } });
    send(res, 200, { success: true, count: count });
    return;
  }

  if (pathname === '/api/admin/deduct-fee' && req.method === 'POST') {
    var count = 0;
    var totalDeducted = 0;
    data.users.forEach(function(u) {
      if (u.membership !== 'free' && (u.taskWallet || 0) >= 5000) {
        u.taskWallet -= 5000;
        totalDeducted += 5000;
        count++;
      }
    });
    var admin = data.users.find(function(u) { return u.email === 'admin@zbyte.com.ng'; });
    if (admin) admin.taskWallet = (admin.taskWallet || 0) + totalDeducted;
    send(res, 200, { success: true, count: count, totalDeducted: totalDeducted });
    return;
  }

  if (pathname === '/api/admin/activate' && req.method === 'POST') {
    req.on('end', async function() {
      try {
        const parsed = JSON.parse(body);
        var user = await getUser(sanitize(parsed.email).toLowerCase());
        if (user) { user.paid = true; await saveUser(user); }
        send(res, 200, { success: true });
      } catch (e) { send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/admin/delete-user' && req.method === 'POST') {
    req.on('end', function() {
      try {
        const parsed = JSON.parse(body);
        data.users = data.users.filter(function(u) { return u.email !== parsed.email || u.isAdmin; });
        send(res, 200, { success: true });
      } catch (e) { send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/admin/send-message' && req.method === 'POST') {
    req.on('end', function() {
      try {
        const parsed = JSON.parse(body);
        const title = sanitize(parsed.title);
        const msgBody = sanitize(parsed.body);
        if (!title || !msgBody) return send(res, 400, { error: 'Missing title or body' });
        var count = 0;
        data.users.forEach(function(u) {
          data.notifications.push({ id: Date.now().toString() + Math.random(), userId: u.email, title: title, message: msgBody, date: new Date().toISOString(), read: false });
          count++;
        });
        send(res, 200, { success: true, count: count });
      } catch (e) { send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  send(res, 404, { error: 'Not found' });
});

ensureAdmin();
server.listen(PORT, function() { console.log('Server running on port ' + PORT); });
