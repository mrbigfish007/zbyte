const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && process.env.DATABASE_URL.includes('railway') ? { rejectUnauthorized: false } : false
});

async function init() {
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
        bio TEXT DEFAULT '',
        profile_picture TEXT DEFAULT '',
        referred_by TEXT DEFAULT '',
        paid BOOLEAN DEFAULT false,
        is_admin BOOLEAN DEFAULT false,
        completed_tasks TEXT DEFAULT '[]'
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS tasks (
        id INTEGER PRIMARY KEY,
        title TEXT,
        description TEXT,
        reward INTEGER DEFAULT 500
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS withdrawals (
        id TEXT PRIMARY KEY,
        user_id TEXT,
        amount INTEGER,
        bank_name TEXT,
        account_number TEXT,
        account_name TEXT,
        status TEXT DEFAULT 'pending',
        date TEXT
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS notifications (
        id SERIAL PRIMARY KEY,
        user_email TEXT,
        title TEXT,
        message TEXT,
        type TEXT DEFAULT 'info',
        read BOOLEAN DEFAULT false,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);
    const adminCheck = await pool.query('SELECT * FROM users WHERE email = $1', ['admin@zbyte.com.ng']);
    if (adminCheck.rows.length === 0) {
      const crypto = require('crypto');
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = crypto.pbkdf2Sync('admin', salt, 100000, 64, 'sha512').toString('hex');
      await pool.query(
        `INSERT INTO users (email, name, salt, hash, referral_code, membership, is_admin, paid) 
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        ['admin@zbyte.com.ng', 'MR BIG FSH', salt, hash, 'ADMIN01', 'gold', true, true]
      );
    }
    const taskCheck = await pool.query('SELECT COUNT(*) FROM tasks');
    if (parseInt(taskCheck.rows[0].count) === 0) {
      const tasks = [
        [1, 'Complete Survey', 'Answer a short survey', 500],
        [2, 'Watch Video', 'Watch a 30-second video', 500],
        [3, 'Share Post', 'Share a post on social media', 500],
        [4, 'App Download', 'Download and open an app', 500],
        [5, 'Product Review', 'Write a product review', 500],
        [6, 'Website Visit', 'Visit a website for 60 seconds', 500],
        [7, 'Sign Up Offer', 'Complete a free sign up', 500]
      ];
      for (const t of tasks) {
        await pool.query('INSERT INTO tasks (id, title, description, reward) VALUES ($1, $2, $3, $4)', t);
      }
    }
  } catch (e) {
    console.error('DB init error:', e);
  }
}

init();

function readDb() {
  return new Promise(async (resolve) => {
    try {
      const users = await pool.query('SELECT * FROM users');
      const tasks = await pool.query('SELECT * FROM tasks');
      const withdrawals = await pool.query('SELECT * FROM withdrawals');
      resolve({
        users: users.rows.map(u => ({
          email: u.email, name: u.name, phone: u.phone, salt: u.salt, hash: u.hash,
          token: u.token, taskWallet: u.task_wallet, referralWallet: u.referral_wallet,
          referralCode: u.referral_code, membership: u.membership, bio: u.bio,
          profilePicture: u.profile_picture, referredBy: u.referred_by, paid: u.paid,
          isAdmin: u.is_admin, completedTasks: JSON.parse(u.completed_tasks || '[]')
        })),
        tasks: tasks.rows,
        withdrawals: withdrawals.rows.map(w => ({
          id: w.id, userId: w.user_id, amount: w.amount, bankName: w.bank_name,
          accountNumber: w.account_number, accountName: w.account_name, status: w.status, date: w.date
        }))
      });
    } catch (e) {
      resolve({ users: [], tasks: [], withdrawals: [] });
    }
  });
}

async function writeDb(data) {
  try {
    for (const u of data.users) {
      await pool.query(
        `INSERT INTO users (email, name, phone, salt, hash, token, task_wallet, referral_wallet, referral_code, membership, bio, profile_picture, referred_by, paid, is_admin, completed_tasks)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
         ON CONFLICT (email) DO UPDATE SET
         name=$2, phone=$3, salt=$4, hash=$5, token=$6, task_wallet=$7, referral_wallet=$8, referral_code=$9, membership=$10, bio=$11, profile_picture=$12, referred_by=$13, paid=$14, is_admin=$15, completed_tasks=$16`,
        [u.email, u.name, u.phone || '', u.salt || '', u.hash || '', u.token, u.taskWallet || 0, u.referralWallet || 0, u.referralCode || '', u.membership || 'free', u.bio || '', u.profilePicture || '', u.referredBy || '', u.paid || false, u.isAdmin || false, JSON.stringify(u.completedTasks || [])]
      );
    }
    for (const w of data.withdrawals || []) {
      await pool.query(
        `INSERT INTO withdrawals (id, user_id, amount, bank_name, account_number, account_name, status, date)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (id) DO UPDATE SET status=$7`,
        [w.id, w.userId, w.amount, w.bankName || '', w.accountNumber || '', w.accountName || '', w.status || 'pending', w.date]
      );
    }
  } catch (e) {
    console.error('Write error:', e);
  }
}

module.exports = { readDb, writeDb, pool };
