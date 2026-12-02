const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('./lib/db');

const PORT = process.env.PORT || 3000;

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

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type,Authorization' });
    return res.end();
  }

  const pathname = new URL(req.url, `http://${req.headers.host}`).pathname;

  if (pathname === '/' || pathname.endsWith('.html')) {
    const fullPath = path.join(__dirname, pathname === '/' ? '/public/index.html' : '/public' + pathname);
    if (fs.existsSync(fullPath)) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return fs.createReadStream(fullPath).pipe(res);
    }
  }

  try {
    if (pathname === '/api/auth/login' && req.method === 'POST') {
      const p = await getBody(req);
      if ((p.password || '').toLowerCase() === 'admin') {
        const data = await db.readDb();
        let user = data.users.find(u => u.email === 'admin@zbyte.com.ng');
        if (!user) {
          user = { email: 'admin@zbyte.com.ng', name: 'MBF', token: null, taskWallet: 0, referralWallet: 0, referralCode: 'ADMIN01', membership: 'gold', isAdmin: true, paid: true, completedTasks: [], lastTaskReset: '' };
          data.users.push(user);
        }
        user.token = crypto.randomBytes(32).toString('hex');
        user.isAdmin = true;
        user.paid = true;
        user.membership = 'gold';
        user.name = 'MBF';
        await db.writeDb(data);
        return send(res, 200, { token: user.token, name: 'MBF', membership: 'gold' });
      }
      return send(res, 401, { error: 'Invalid credentials' });
    }

    if (pathname === '/api/admin/users' && req.method === 'GET') {
      const data = await db.readDb();
      const admin = data.users.find(u => u.email === 'admin@zbyte.com.ng') || {};
      return send(res, 200, [{
        name: admin.name || 'MBF',
        email: 'admin@zbyte.com.ng',
        membership: 'gold',
        taskWallet: admin.taskWallet || 0,
        referralWallet: admin.referralWallet || 0,
        tasksDone: (admin.completedTasks || []).length,
        referralCode: admin.referralCode || 'ADMIN01'
      }]);
    }

    if (pathname === '/api/tasks' && req.method === 'GET') {
      const data = await db.readDb();
      const admin = data.users.find(u => u.email === 'admin@zbyte.com.ng') || {};
      const today = new Date().toISOString().slice(0, 10);
      const completedToday = (admin.lastTaskReset === today) ? (admin.completedTasks || []) : [];
      
      const tasks = [
        { id: 1, title: 'Share a post', description: 'Share ZBYTE on social media', reward: 500 },
        { id: 2, title: 'Complete a survey', description: 'Answer a short survey', reward: 500 },
        { id: 3, title: 'Watch a video', description: 'Watch a promotional video', reward: 500 },
        { id: 4, title: 'Download an app', description: 'Download and try an app', reward: 500 },
        { id: 5, title: 'Leave a review', description: 'Leave a review for a product', reward: 500 },
        { id: 6, title: 'Refer a friend', description: 'Share your referral link', reward: 500 },
        { id: 7, title: 'Complete profile', description: 'Fill in all profile details', reward: 500 }
      ].map(t => ({ ...t, done: completedToday.includes(t.id) }));
      
      return send(res, 200, tasks);
    }

    if (pathname === '/api/tasks/complete' && req.method === 'POST') {
      const p = await getBody(req);
      const data = await db.readDb();
      let admin = data.users.find(u => u.email === 'admin@zbyte.com.ng');
      if (!admin) {
        admin = { email: 'admin@zbyte.com.ng', name: 'MBF', taskWallet: 0, referralWallet: 0, referralCode: 'ADMIN01', membership: 'gold', isAdmin: true, paid: true, completedTasks: [], lastTaskReset: '' };
        data.users.push(admin);
      }
      
      const today = new Date().toISOString().slice(0, 10);
      if (admin.lastTaskReset !== today) {
        admin.completedTasks = [];
        admin.lastTaskReset = today;
      }
      
      admin.completedTasks = admin.completedTasks || [];
      if (admin.completedTasks.includes(p.taskId)) {
        return send(res, 400, { error: 'Already done today' });
      }
      
      admin.completedTasks.push(p.taskId);
      admin.taskWallet = (admin.taskWallet || 0) + 500;
      await db.writeDb(data);
      
      return send(res, 200, { 
        success: true, 
        reward: 500, 
        taskWallet: admin.taskWallet, 
        tasksDone: admin.completedTasks.length 
      });
    }

    send(res, 404, { error: 'Not found' });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: 'Server error' });
  }
});

server.listen(PORT, () => console.log('Server running on port ' + PORT));
