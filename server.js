const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;

let users = [{
  email: 'admin@zbyte.com.ng',
  name: 'MBF',
  password: 'admin',
  token: null,
  taskWallet: 0,
  referralWallet: 0,
  referralCode: 'ADMIN01',
  membership: 'gold',
  isAdmin: true,
  paid: true,
  completedTasks: []
}];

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
    req.on('data', chunk => body += chunk);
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
      const password = (p.password || '').toString().toLowerCase();
      
      if (password === 'admin') {
        const user = users[0];
        user.token = crypto.randomBytes(32).toString('hex');
        return send(res, 200, { token: user.token, name: user.name, membership: user.membership });
      }
      return send(res, 401, { error: 'Invalid credentials' });
    }

    if (pathname === '/api/admin/users' && req.method === 'GET') {
      const user = users[0];
      return send(res, 200, [{
        name: user.name,
        email: user.email,
        membership: user.membership,
        taskWallet: user.taskWallet || 0,
        referralWallet: user.referralWallet || 0,
        tasksDone: (user.completedTasks || []).length,
        referralCode: user.referralCode
      }]);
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
      const user = users[0];
      user.completedTasks = user.completedTasks || [];
      if (!user.completedTasks.includes(p.taskId)) {
        user.completedTasks.push(p.taskId);
        user.taskWallet = (user.taskWallet || 0) + 500;
      }
      return send(res, 200, { success: true, reward: 500, taskWallet: user.taskWallet, tasksDone: user.completedTasks.length });
    }

    send(res, 404, { error: 'Not found' });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: 'Server error' });
  }
});

server.listen(PORT, () => console.log('Server running on port ' + PORT));
