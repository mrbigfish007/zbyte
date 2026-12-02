const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const db = require('./lib/db');

const PORT = process.env.PORT || 3000;
const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET_KEY || '';

function send(res, status, data) {
  res.writeHead(status, { 
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization'
  });
  res.end(JSON.stringify(data));
}

function getBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', chunk => { body += chunk; if (body.length > 1e6) req.destroy(); });
    req.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); } catch (e) { resolve({}); }
    });
  });
}

async function getAuthUser(req) {
  try {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer ')) return null;
    const token = auth.slice(7).trim();
    if (!token || token.length < 5) return null;
    const data = await db.readDb();
    const user = (data.users || []).find(u => u.token === token);
    return user || null;
  } catch (e) { return null; }
}

function sanitize(str) {
  if (typeof str !== 'string') return '';
  return str.trim().slice(0, 200).replace(/[<>]/g, '');
}

function paystackInitialize(email, amount, callback) {
  if (!PAYSTACK_SECRET) return callback(new Error('No key'));
  const postData = JSON.stringify({ email, amount: Math.round(amount * 100), callback_url: 'https://zbyte-production.up.railway.app/dashboard.html' });
  const options = {
    hostname: 'api.paystack.co', path: '/transaction/initialize', method: 'POST',
    headers: { Authorization: `Bearer ${PAYSTACK_SECRET}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(postData) }
  };
  const r = https.request(options, (res) => {
    let b = '';
    res.on('data', c => b += c);
    res.on('end', () => { try { callback(null, JSON.parse(b)); } catch (e) { callback(e); } });
  });
  r.on('error', callback);
  r.write(postData);
  r.end();
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type,Authorization' });
    return res.end();
  }

  const pathname = new URL(req.url, `http://${req.headers.host}`).pathname;

  if (pathname === '/' || pathname.endsWith('.html') || pathname.endsWith('.js') || pathname.endsWith('.css')) {
    const fullPath = path.join(__dirname, pathname === '/' ? '/public/index.html' : '/public' + pathname);
    if (fs.existsSync(fullPath)) {
      const ext = path.extname(fullPath);
      const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[ext] || 'text/plain';
      res.writeHead(200, { 'Content-Type': mime });
      return fs.createReadStream(fullPath).pipe(res);
    }
  }

  try {
    if (pathname === '/api/auth/login' && req.method === 'POST') {
      const p = await getBody(req);
      const password = (p.password || '').toString().trim();
      
      if (password.toLowerCase() === 'admin') {
        const data = await db.readDb();
        let user = data.users.find(u => u.email === 'admin@zbyte.com.ng');
        if (!user) {
          user = { email: 'admin@zbyte.com.ng', name: 'MBF', token: null, taskWallet: 0, referralWallet: 0, referralCode: 'ADMIN01', membership: 'gold', phone: '09010289211', isAdmin: true, paid: true, completedTasks: [] };
          data.users.push(user);
        }
        user.token = crypto.randomBytes(32).toString('hex');
        user.isAdmin = true;
        user.paid = true;
        user.membership = 'gold';
        user.name = 'MBF';
        await db.writeDb(data);
        return send(res, 200, { token: user.token, name: user.name, membership: user.membership });
      }
      return send(res, 401, { error: 'Invalid credentials' });
    }

    if (pathname === '/api/user/me' && req.method === 'GET') {
      const user = await getAuthUser(req);
      if (!user) return send(res, 401, { error: 'Unauthorized' });
      return send(res, 200, {
        name: user.name || 'MBF', email: user.email, membership: user.membership || 'gold',
        taskWallet: user.taskWallet || 0, referralWallet: user.referralWallet || 0,
        referralCode: user.referralCode || 'ADMIN01', phone: user.phone || '',
        tasksDone: (user.completedTasks || []).length
      });
    }

    if (pathname === '/api/tasks' && req.method === 'GET') {
      const tasks = [
        { id: 1, title: 'Share a post', description: 'Share ZBYTE on social media', reward: 500 },
        { id: 2, title: 'Complete a survey', description: 'Answer a short survey', reward: 500 },
        { id: 3, title: 'Watch a video', description: 'Watch a promotional video', reward: 500 },
        { id: 4, title: 'Download an app', description: 'Download and try an app', reward: 500 },
        { id: 5, title: 'Leave a review', description: 'Leave a review for a product', reward: 500 },
        { id: 6, title: 'Refer a friend', description: 'Share your referral link', reward: 500 },
        { id: 7, title: 'Complete profile', description: 'Fill in all profile details', reward: 500 }
      ];
      return send(res, 200, tasks);
    }

    if (pathname === '/api/tasks/complete' && req.method === 'POST') {
      const p = await getBody(req);
      const data = await db.readDb();
      let u = data.users.find(x => x.email === 'admin@zbyte.com.ng');
      if (!u) {
        u = { email: 'admin@zbyte.com.ng', name: 'MBF', taskWallet: 0, membership: 'gold', completedTasks: [], isAdmin: true, paid: true };
        data.users.push(u);
      }
      u.completedTasks = u.completedTasks || [];
      const today = new Date().toISOString().slice(0, 10);
      if (u.lastTaskReset !== today) {
        u.completedTasks = [];
        u.lastTaskReset = today;
      }
      if (u.completedTasks.includes(p.taskId)) return send(res, 400, { error: 'Already done today' });
      u.completedTasks.push(p.taskId);
      u.taskWallet = (u.taskWallet || 0) + 500;
      await db.writeDb(data);
      return send(res, 200, { success: true, reward: 500, taskWallet: u.taskWallet, tasksDone: u.completedTasks.length });
    }

    if (pathname === '/api/notifications' && req.method === 'GET') {
      return send(res, 200, [{ id: 'welcome', title: 'Welcome to ZBYTE!', message: 'Start earning by completing tasks!', date: new Date().toISOString() }]);
    }

    if (pathname === '/api/user/update' && req.method === 'POST') {
      const user = await getAuthUser(req);
      if (!user) return send(res, 401, { error: 'Unauthorized' });
      const updates = await getBody(req);
      const data = await db.readDb();
      const u = data.users.find(x => x.email === user.email);
      if (u) {
        if (updates.name) u.name = sanitize(updates.name);
        if (updates.bio) u.bio = sanitize(updates.bio);
        if (updates.phone) u.phone = sanitize(updates.phone);
        await db.writeDb(data);
      }
      return send(res, 200, { success: true });
    }

    if (pathname === '/api/withdraw' && req.method === 'POST') {
      const p = await getBody(req);
      const data = await db.readDb();
      const u = data.users.find(x => x.email === 'admin@zbyte.com.ng');
      if (!u) return send(res, 400, { error: 'User not found' });
      const amount = parseFloat(p.amount);
      const isReferral = p.walletType === 'referral';
      const bal = isReferral ? (u.referralWallet || 0) : (u.taskWallet || 0);
      const minAmount = isReferral ? 10000 : 50000;
      if (amount < minAmount) return send(res, 400, { error: 'Minimum is ₦' + minAmount.toLocaleString() });
      if (amount > bal) return send(res, 400, { error: 'Insufficient balance' });
      if (isReferral) u.referralWallet -= amount; else u.taskWallet -= amount;
      data.withdrawals = data.withdrawals || [];
      data.withdrawals.push({ id: Date.now().toString(), userId: u.email, amount, bankName: p.bankName, accountNumber: p.accountNumber, accountName: p.accountName, status: 'pending', date: new Date().toISOString() });
      await db.writeDb(data);
      return send(res, 200, { success: true });
    }

    if (pathname === '/api/admin/users' && req.method === 'GET') {
      const data = await db.readDb();
      return send(res, 200, (data.users || []).map(u => ({
        name: u.name, email: u.email, phone: u.phone || '', membership: u.membership,
        taskWallet: u.taskWallet || 0, referralWallet: u.referralWallet || 0, 
        tasksDone: (u.completedTasks || []).length, paid: !!u.paid, isAdmin: !!u.isAdmin
      })));
    }

    send(res, 404, { error: 'Not found' });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: 'Server error' });
  }
});

server.listen(PORT, () => console.log('Server running on port ' + PORT));
