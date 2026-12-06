const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');

const PORT = process.env.PORT || 3000;
const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET_KEY || '';
const THEOREMREACH_API_KEY = '814711df38d74faa18999e5ce2a1';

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

let data = {
  users: [],
  tasks: [
    { id: 1, title: 'Complete Survey', description: 'Answer a short survey', reward: 500 },
    { id: 2, title: 'Watch Video', description: 'Watch a 30-second video', reward: 500 },
    { id: 3, title: 'Share Post', description: 'Share a post on social media', reward: 500 },
    { id: 4, title: 'App Download', description: 'Download and open an app', reward: 500 },
    { id: 5, title: 'Product Review', description: 'Write a product review', reward: 500 },
    { id: 6, title: 'Website Visit', description: 'Visit a website for 60 seconds', reward: 500 },
    { id: 7, title: 'Sign Up Offer', description: 'Complete a free sign up', reward: 500 }
  ],
  withdrawals: [],
  notifications: []
};

function readDb() {
  return data;
}

function writeDb(newData) {
  data = newData;
}

function send(res, status, data) {
  res.writeHead(status, { 
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'X-XSS-Protection': '1; mode=block',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains'
  });
  res.end(JSON.stringify(data));
}

function getAuthUser(req) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7);
  if (!token || token.length < 32) return null;
  const dbData = readDb();
  return dbData.users.find(u => u.token === token) || null;
}

function getReferralReward(membership) {
  const plan = (membership || '').toLowerCase();
  if (plan.includes('gold')) return 3000;
  if (plan.includes('silver')) return 2000;
  if (plan.includes('premium')) return 1000;
  return 0;
}

function creditReferrer(dbData, referralCode, membership) {
  if (!referralCode || typeof referralCode !== 'string') return;
  const reward = getReferralReward(membership);
  if (reward <= 0) return;
  const referrer = dbData.users.find(u => u.referralCode === referralCode);
  if (referrer) {
    referrer.referralWallet = (referrer.referralWallet || 0) + reward;
  }
}

function sanitize(str) {
  if (typeof str !== 'string') return '';
  return str.trim().slice(0, 500).replace(/[<>]/g, '');
}

function ensureAdmin() {
  const dbData = readDb();
  dbData.users = dbData.users || [];
  dbData.tasks = dbData.tasks || [];
  dbData.withdrawals = dbData.withdrawals || [];
  dbData.notifications = dbData.notifications || [];

  const adminEmail = 'admin@zbyte.com.ng';
  let admin = dbData.users.find(u => u.email === adminEmail);
  if (!admin) {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.pbkdf2Sync('admin', salt, 100000, 64, 'sha512').toString('hex');
    admin = {
      email: adminEmail, name: 'MBF', salt, hash, token: null,
      taskWallet: 0, referralWallet: 0, referralCode: 'ADMIN01',
      membership: 'gold', bio: '', profilePicture: '', phone: '09010289211', isAdmin: true, paid: true, completedTasks: [], lastTaskReset: ''
    };
    dbData.users.push(admin);
    writeDb(dbData);
  } else {
    admin.isAdmin = true;
    admin.membership = 'gold';
    admin.paid = true;
    admin.name = 'MBF';
    if (!admin.lastTaskReset) admin.lastTaskReset = '';
    writeDb(dbData);
  }
}
ensureAdmin();

function paystackInitialize(email, amount, callback) {
  if (!PAYSTACK_SECRET) return callback(new Error('No Paystack key'));
  const postData = JSON.stringify({ email, amount: amount * 100, callback_url: 'https://zbyte-production.up.railway.app/dashboard.html' });
  const options = {
    hostname: 'api.paystack.co', path: '/transaction/initialize', method: 'POST',
    headers: { Authorization: `Bearer ${PAYSTACK_SECRET}`, 'Content-Type': 'application/json', 'Content-Length': postData.length }
  };
  const req = https.request(options, (res) => {
    let body = '';
    res.on('data', chunk => body += chunk);
    res.on('end', () => { try { callback(null, JSON.parse(body)); } catch (e) { callback(e); } });
  });
  req.on('error', callback);
  req.write(postData);
  req.end();
}

function checkAndResetTasks(user) {
  const today = new Date().toISOString().split('T')[0];
  if (user.lastTaskReset !== today) {
    user.completedTasks = [];
    user.lastTaskReset = today;
    return true;
  }
  return false;
}

const server = http.createServer((req, res) => {
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
  if (!checkRateLimit(ip)) {
    return send(res, 429, { error: 'Too many requests' });
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type,Authorization' });
    res.end();
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;

  if (pathname === '/' || pathname.endsWith('.html') || pathname.endsWith('.js') || pathname.endsWith('.css')) {
    const filePath = pathname === '/' ? '/public/index.html' : '/public' + pathname;
    const fullPath = path.join(__dirname, filePath);
    if (fs.existsSync(fullPath)) {
      const ext = path.extname(fullPath);
      const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[ext] || 'text/plain';
      res.writeHead(200, { 'Content-Type': mime, 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY' });
      fs.createReadStream(fullPath).pipe(res);
      return;
    }
  }

  if (pathname === '/api/theoremreach/callback' && req.method === 'GET') {
    const userId = url.searchParams.get('user_id') || '';
    const txId = url.searchParams.get('tx_id') || url.searchParams.get('transaction_id') || '';

    if (userId) {
      const dbData = readDb();
      const user = dbData.users.find(u => u.email === userId.toLowerCase() || u.referralCode === userId);
      if (user) {
        user.taskWallet = (user.taskWallet || 0) + 500;
        user.completedTasks = user.completedTasks || [];
        user.completedTasks.push('survey_' + Date.now());
        writeDb(dbData);
        console.log('TheoremReach reward credited: ' + user.email + ' +₦500 (tx: ' + txId + ')');
      }
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('OK');
    return;
  }

  if (pathname === '/api/survey/link' && req.method === 'GET') {
    const user = getAuthUser(req);
    if (!user) return send(res, 401, { error: 'Unauthorized' });
    const txId = Date.now().toString();
    const surveyUrl = `https://theoremreach.com/respondent_entry/direct?api_key=\( {THEOREMREACH_API_KEY}&user_id= \){encodeURIComponent(user.email)}&transaction_id=${txId}`;
    return send(res, 200, { url: surveyUrl });
  }

  let body = '';
  req.on('data', chunk => {
    body += chunk;
    if (body.length > 100000) req.destroy();
  });

  if (pathname === '/api/auth/activate' && req.method === 'POST') {
    req.on('end', () => {
      try {
        const { email } = JSON.parse(body);
        const dbData = readDb();
        const user = dbData.users.find(u => u.email === sanitize(email).toLowerCase());
        if (user) {
          user.paid = true;
          writeDb(dbData);
          send(res, 200, { success: true });
        } else {
          send(res, 404, { error: 'User not found' });
        }
      } catch (e) { send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/auth/register' && req.method === 'POST') {
    req.on('end', () => {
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
        if (!email.includes('@')) return send(res, 400, { error: 'Invalid email' });
        const dbData = readDb();
        if (dbData.users.find(u => u.email === email)) return send(res, 400, { error: 'Email already registered' });
        const salt = crypto.randomBytes(16).toString('hex');
        const hash = crypto.pbkdf2Sync(password, salt, 100000, 64, 'sha512').toString('hex');
        const newUser = {
          email, name, phone: phone || '', salt, hash, token: null,
          taskWallet: 0, referralWallet: 0, referralCode: 'USER' + Date.now().toString().slice(-6),
          membership: membership || 'free', bio: '', profilePicture: '', referredBy: referral || '',
          paid: false, completedTasks: [], lastTaskReset: ''
        };
        dbData.users.push(newUser);
        creditReferrer(dbData, referral, membership);
        writeDb(dbData);
        paystackInitialize(email, amount, (err, result) => {
          if (err || !result || !result.status) return send(res, 200, { success: true });
          send(res, 200, { success: true, authorization_url: result.data.authorization_url });
        });
      } catch (e) { send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/auth/login' && req.method === 'POST') {
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body);
        const cleanEmail = sanitize(parsed.email).toLowerCase();
        const password = parsed.password || '';
        
        if (cleanEmail === 'admin@zbyte.com.ng' && password === 'admin') {
          const dbData = readDb();
          let user = dbData.users.find(u => u.email === cleanEmail);
          if (!user) {
            user = { 
              email: cleanEmail, name: 'MBF', salt: '', hash: '', token: null, 
              taskWallet: 0, referralWallet: 0, referralCode: 'ADMIN01', 
              membership: 'gold', bio: '', profilePicture: '', phone: '09010289211', isAdmin: true, paid: true, completedTasks: [], lastTaskReset: ''
            };
            dbData.users.push(user);
          }
          user.token = crypto.randomBytes(32).toString('hex');
          user.isAdmin = true;
          user.membership = 'gold';
          user.paid = true;
          user.name = 'MBF';
          writeDb(dbData);
          return send(res, 200, { token: user.token, name: user.name, membership: user.membership });
        }
        
        const dbData = readDb();
        const user = dbData.users.find(u => u.email === cleanEmail);
        if (!user) return send(res, 401, { error: 'Invalid credentials' });
        if (!user.paid) return send(res, 403, { error: 'Payment required. Please complete your membership payment.' });
        const hash = crypto.pbkdf2Sync(password, user.salt || '', 100000, 64, 'sha512').toString('hex');
        if (hash !== user.hash) return send(res, 401, { error: 'Invalid credentials' });
        user.token = crypto.randomBytes(32).toString('hex');
        writeDb(dbData);
        send(res, 200, { token: user.token, name: user.name, membership: user.membership });
      } catch (e) { 
        console.error(e);
        send(res, 500, { error: 'Server error' }); 
      }
    });
    return;
  }

  if (pathname === '/api/user/me' && req.method === 'GET') {
    const user = getAuthUser(req);
    if (!user) return send(res, 401, { error: 'Unauthorized' });
    const dbData = readDb();
    const u = dbData.users.find(x => x.email === user.email);
    if (u) {
      checkAndResetTasks(u);
      writeDb(dbData);
    }
    send(res, 200, {
      name: user.name, email: user.email, bio: user.bio || '',
      profilePicture: user.profilePicture || '', membership: user.membership || 'free',
      taskWallet: user.taskWallet || 0, referralWallet: user.referralWallet || 0,
      referralCode: user.referralCode || '', phone: user.phone || '', isAdmin: !!user.isAdmin,
      completedTasks: (u ? u.completedTasks : user.completedTasks) || [], paid: !!user.paid,
      tasksDone: ((u ? u.completedTasks : user.completedTasks) || []).length
    });
    return;
  }

  if (pathname === '/api/user/update' && req.method === 'POST') {
    const user = getAuthUser(req);
    if (!user) return send(res, 401, { error: 'Unauthorized' });
    req.on('end', () => {
      try {
        const updates = JSON.parse(body);
        const dbData = readDb();
        const u = dbData.users.find(x => x.email === user.email);
        if (!u) return send(res, 404, { error: 'User not found' });
        if (updates.name) u.name = sanitize(updates.name);
        if (updates.bio !== undefined) u.bio = sanitize(updates.bio);
        if (updates.profilePicture) u.profilePicture = sanitize(updates.profilePicture);
        if (updates.phone) u.phone = sanitize(updates.phone);
        if (updates.membership) u.membership = sanitize(updates.membership);
        if (updates.password && updates.currentPassword) {
          const hash = crypto.pbkdf2Sync(updates.currentPassword, u.salt || '', 100000, 64, 'sha512').toString('hex');
          if (hash !== u.hash) return send(res, 400, { error: 'Wrong current password' });
          if (updates.password.length < 6) return send(res, 400, { error: 'Password too short' });
          u.salt = crypto.randomBytes(16).toString('hex');
          u.hash = crypto.pbkdf2Sync(updates.password, u.salt, 100000, 64, 'sha512').toString('hex');
        }
        writeDb(dbData);
        send(res, 200, { success: true });
      } catch (e) { send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/tasks' && req.method === 'GET') {
    const user = getAuthUser(req);
    const dbData = readDb();
    if (user) {
      const u = dbData.users.find(x => x.email === user.email);
      if (u) {
        checkAndResetTasks(u);
        writeDb(dbData);
      }
    }
    const membership = user ? (user.membership || 'free').toLowerCase() : 'gold';
    let limit = 0;
    if (membership.includes('gold')) limit = 7;
    else if (membership.includes('silver')) limit = 4;
    else if (membership.includes('premium')) limit = 2;
    else limit = 7;
    const tasks = (dbData.tasks || []).slice(0, limit);
    send(res, 200, tasks);
    return;
  }

  if (pathname === '/api/tasks/complete' && req.method === 'POST') {
    req.on('end', () => {
      try {
        const { taskId } = JSON.parse(body);
        const dbData = readDb();
        const u = dbData.users.find(x => x.email === 'admin@zbyte.com.ng');
        if (!u) return send(res, 404, { error: 'User not found' });
        checkAndResetTasks(u);
        const task = (dbData.tasks || []).find(t => t.id === taskId);
        if (!task) return send(res, 404, { error: 'Task not found' });
        u.completedTasks = u.completedTasks || [];
        if (u.completedTasks.includes(taskId)) {
          return send(res, 400, { error: 'Already completed today' });
        }
        u.completedTasks.push(taskId);
        u.taskWallet = (u.taskWallet || 0) + (task.reward || 500);
        writeDb(dbData);
        send(res, 200, { success: true, reward: task.reward || 500, taskWallet: u.taskWallet, tasksDone: u.completedTasks.length });
      } catch (e) { send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/notifications' && req.method === 'GET') {
    const user = getAuthUser(req);
    const dbData = readDb();
    const welcome = [{ id: 'welcome', title: 'Welcome to ZBYTE!', message: 'Start earning by completing tasks. Good luck!', date: new Date().toISOString(), read: false }];
    const userNotifs = user ? (dbData.notifications || []).filter(n => n.userId === user.email) : [];
    send(res, 200, welcome.concat(userNotifs));
    return;
  }

  if (pathname === '/api/withdraw' && req.method === 'POST') {
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body);
        const walletType = sanitize(parsed.walletType);
        const amount = parseFloat(parsed.amount);
        const bankName = sanitize(parsed.bankName);
        const accountNumber = sanitize(parsed.accountNumber);
        const accountName = sanitize(parsed.accountName);
        const dbData = readDb();
        const u = dbData.users.find(x => x.email === 'admin@zbyte.com.ng');
        if (!u) return send(res, 400, { error: 'User not found' });
        if (!amount || amount <= 0) return send(res, 400, { error: 'Invalid amount' });
        const balance = walletType === 'referral' ? (u.referralWallet || 0) : (u.taskWallet || 0);
        const minAmount = walletType === 'referral' ? 10000 : 50000;
        if (amount < minAmount) return send(res, 400, { error: 'Minimum is ₦' + minAmount.toLocaleString() });
        if (amount > balance) return send(res, 400, { error: 'Insufficient balance' });
        if (walletType === 'referral') u.referralWallet = (u.referralWallet || 0) - amount;
        else u.taskWallet = (u.taskWallet || 0) - amount;
        dbData.withdrawals = dbData.withdrawals || [];
        dbData.withdrawals.push({ 
          id: Date.now().toString(),
          userId: u.email, amount, bankName, accountNumber, accountName, 
          status: 'pending', date: new Date().toISOString() 
        });
        writeDb(dbData);
        send(res, 200, { success: true });
      } catch (e) { send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/upgrade' && req.method === 'POST') {
    const user = getAuthUser(req);
    if (!user) return send(res, 401, { error: 'Unauthorized' });
    req.on('end', () => {
      try {
        const { membership, amount } = JSON.parse(body);
        paystackInitialize(user.email, parseInt(amount) || 20000, (err, result) => {
          if (err || !result || !result.status) {
            return send(res, 500, { error: 'Payment failed' });
          }
          const dbData = readDb();
          const u = dbData.users.find(x => x.email === user.email);
          if (u) {
            u.pendingUpgrade = sanitize(membership);
            writeDb(dbData);
          }
          send(res, 200, { authorization_url: result.data.authorization_url });
        });
      } catch (e) { send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/admin/users' && req.method === 'GET') {
    const dbData = readDb();
    const users = dbData.users.map(u => ({ 
      name: u.name, 
      email: u.email, 
      phone: u.phone || '',
      membership: u.membership, 
      taskWallet: u.taskWallet || 0, 
      referralWallet: u.referralWallet || 0, 
      tasksDone: (u.completedTasks || []).length,
      paid: !!u.paid,
      isAdmin: !!u.isAdmin
    }));
    send(res, 200, users);
    return;
  }

  if (pathname === '/api/admin/withdrawals' && req.method === 'GET') {
    const dbData = readDb();
    send(res, 200, dbData.withdrawals || []);
    return;
  }

  if (pathname === '/api/admin/auto-approve' && req.method === 'POST') {
    const dbData = readDb();
    let count = 0;
    (dbData.withdrawals || []).forEach(w => {
      if (w.status === 'pending') {
        w.status = 'approved';
        count++;
      }
    });
    writeDb(dbData);
    send(res, 200, { success: true, count });
    return;
  }

  if (pathname === '/api/admin/deduct-fee' && req.method === 'POST') {
    const dbData = readDb();
    let totalDeducted = 0;
    let count = 0;
    dbData.users.forEach(u => {
      if (u.membership && u.membership !== 'free' && (u.taskWallet || 0) >= 5000) {
        u.taskWallet = (u.taskWallet || 0) - 5000;
        totalDeducted += 5000;
        count++;
      }
    });
    const admin = dbData.users.find(u => u.email === 'admin@zbyte.com.ng');
    if (admin) {
      admin.taskWallet = (admin.taskWallet || 0) + totalDeducted;
    }
    writeDb(dbData);
    send(res, 200, { success: true, count, totalDeducted });
    return;
  }

  if (pathname === '/api/admin/activate' && req.method === 'POST') {
    req.on('end', () => {
      try {
        const { email } = JSON.parse(body);
        const dbData = readDb();
        const u = dbData.users.find(x => x.email === sanitize(email).toLowerCase());
        if (u) {
          u.paid = true;
          writeDb(dbData);
          send(res, 200, { success: true });
        } else {
          send(res, 404, { error: 'User not found' });
        }
      } catch (e) { send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/admin/delete-user' && req.method === 'POST') {
    req.on('end', () => {
      try {
        const { email } = JSON.parse(body);
        const dbData = readDb();
        dbData.users = dbData.users.filter(u => u.email !== email || u.isAdmin);
        writeDb(dbData);
        send(res, 200, { success: true });
      } catch (e) { send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  if (pathname === '/api/admin/send-message' && req.method === 'POST') {
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body);
        const target = parsed.target || 'all';
        const title = sanitize(parsed.title);
        const msgBody = sanitize(parsed.body);
        if (!title || !msgBody) return send(res, 400, { error: 'Missing title or body' });
        const dbData = readDb();
        dbData.notifications = dbData.notifications || [];
        let count = 0;
        const users = target === 'all' ? dbData.users : dbData.users.filter(u => u.email === target);
        users.forEach(u => {
          dbData.notifications.push({
            id: Date.now().toString() + Math.random().toString(36).slice(2, 6),
            userId: u.email,
            title: title,
            message: msgBody,
            date: new Date().toISOString(),
            read: false
          });
          count++;
        });
        writeDb(dbData);
        send(res, 200, { success: true, count });
      } catch (e) { send(res, 500, { error: 'Server error' }); }
    });
    return;
  }

  send(res, 404, { error: 'Not found' });
});

server.listen(PORT, () => console.log(`Server running on port ${PORT}`));
