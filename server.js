const express = require('express');
const session = require('express-session');
const bcrypt  = require('bcryptjs');
const { DatabaseSync } = require('node:sqlite');
const path = require('path');

const app  = express();
const PORT = process.env.PORT || 3000;

// ============================================================
// 資料庫初始化（使用 Node.js 內建 node:sqlite，不需額外安裝）
// ============================================================
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'schedule.db');
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS departments (
    id   INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE
  );

  CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    employee_id   TEXT    UNIQUE NOT NULL,
    name          TEXT    NOT NULL,
    password      TEXT    NOT NULL,
    department_id INTEGER,
    dept_order    INTEGER DEFAULT 99,
    role          TEXT    DEFAULT 'employee',
    active        INTEGER DEFAULT 1,
    FOREIGN KEY (department_id) REFERENCES departments(id)
  );

  CREATE TABLE IF NOT EXISTS schedule_periods (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    year       INTEGER NOT NULL,
    month      INTEGER NOT NULL,
    start_date TEXT    NOT NULL DEFAULT '',
    end_date   TEXT    NOT NULL DEFAULT '',
    status     TEXT    DEFAULT 'draft',
    created_by INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(year, month),
    FOREIGN KEY (created_by) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS period_dept_settings (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    period_id        INTEGER NOT NULL,
    department_id    INTEGER NOT NULL,
    h_quota          INTEGER DEFAULT 8,
    g_quota          INTEGER DEFAULT 0,
    max_rest_per_day INTEGER DEFAULT 99,
    UNIQUE(period_id, department_id),
    FOREIGN KEY (period_id)     REFERENCES schedule_periods(id),
    FOREIGN KEY (department_id) REFERENCES departments(id)
  );

  CREATE TABLE IF NOT EXISTS period_holidays (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    period_id INTEGER NOT NULL,
    date      TEXT    NOT NULL,
    UNIQUE(period_id, date),
    FOREIGN KEY (period_id) REFERENCES schedule_periods(id)
  );

  CREATE TABLE IF NOT EXISTS schedules (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    period_id  INTEGER NOT NULL,
    user_id    INTEGER NOT NULL,
    date       TEXT    NOT NULL,
    shift_code TEXT    NOT NULL,
    UNIQUE(period_id, user_id, date),
    FOREIGN KEY (period_id) REFERENCES schedule_periods(id),
    FOREIGN KEY (user_id)   REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS schedule_submissions (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    period_id    INTEGER NOT NULL,
    user_id      INTEGER NOT NULL,
    submitted_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(period_id, user_id),
    FOREIGN KEY (period_id) REFERENCES schedule_periods(id),
    FOREIGN KEY (user_id)   REFERENCES users(id)
  );
`);

// 舊資料庫遷移：加入 start_date / end_date 欄位
try { db.exec("ALTER TABLE schedule_periods ADD COLUMN start_date TEXT NOT NULL DEFAULT ''"); } catch {}
try { db.exec("ALTER TABLE schedule_periods ADD COLUMN end_date   TEXT NOT NULL DEFAULT ''"); } catch {}
// 遷移：加入 start_order（輪班起始順序）
try { db.exec("ALTER TABLE period_dept_settings ADD COLUMN start_order INTEGER DEFAULT 1"); } catch {}

// 預設部門（首次安裝）
if (db.prepare('SELECT COUNT(*) as c FROM departments').get().c === 0) {
  ['門市部', '後勤部', '設計部', '櫃檯部'].forEach(name =>
    db.prepare('INSERT INTO departments (name) VALUES (?)').run(name)
  );
} else {
  // 補上新增的部門（資料庫已存在時）
  ['門市部', '後勤部', '設計部', '櫃檯部'].forEach(name => {
    const exists = db.prepare('SELECT id FROM departments WHERE name=?').get(name);
    if (!exists) db.prepare('INSERT INTO departments (name) VALUES (?)').run(name);
  });
}
// 預設管理員
if (db.prepare("SELECT COUNT(*) as c FROM users WHERE role='admin'").get().c === 0) {
  const hash = bcrypt.hashSync('admin123', 10);
  db.prepare('INSERT INTO users (employee_id,name,password,role,dept_order) VALUES (?,?,?,?,?)')
    .run('admin', '排班管理員', hash, 'admin', 0);
}

// ============================================================
// 中介軟體
// ============================================================
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.get('/', (req, res) => res.redirect('/login.html'));
app.use(session({
  secret: process.env.SESSION_SECRET || 'chianan-schedule-2024-secret',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 8 * 60 * 60 * 1000 }
}));

const requireAuth = (req, res, next) => {
  if (!req.session.userId) return res.status(401).json({ error: '請先登入' });
  next();
};
const requireAdmin = (req, res, next) => {
  if (!req.session.userId) return res.status(401).json({ error: '請先登入' });
  if (req.session.role !== 'admin') return res.status(403).json({ error: '權限不足' });
  next();
};

// 產生排班期間每一天的日期陣列
function getPeriodDays(startDate, endDate) {
  const days = [];
  const end = new Date(endDate);
  for (let cur = new Date(startDate); cur <= end; cur.setDate(cur.getDate() + 1)) {
    days.push({ date: cur.toISOString().slice(0, 10), dow: cur.getDay() });
  }
  return days;
}

// 循環排班序列（依 start_order 決定輪次起點）
function buildCircularSeq(users, startOrder) {
  const sorted = [...users].sort((a, b) => a.dept_order - b.dept_order);
  const s = startOrder || 1;
  const idx = sorted.findIndex(u => u.dept_order >= s);
  const start = idx >= 0 ? idx : 0;
  return [...sorted.slice(start), ...sorted.slice(0, start)];
}

// 交易輔助
function withTx(fn) {
  db.exec('BEGIN');
  try { fn(); db.exec('COMMIT'); }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

// ============================================================
// 排班驗證
// ============================================================
function validateShift(periodId, userId, date, shiftCode, byAdmin = false) {
  const user = db.prepare(
    'SELECT u.*, d.name as dept_name FROM users u LEFT JOIN departments d ON u.department_id=d.id WHERE u.id=?'
  ).get(userId);
  if (!user) return '找不到使用者';

  const settings = db.prepare(
    'SELECT * FROM period_dept_settings WHERE period_id=? AND department_id=?'
  ).get(periodId, user.department_id);

  const holidays = db.prepare(
    'SELECT date FROM period_holidays WHERE period_id=?'
  ).all(periodId).map(h => h.date);

  const REST = ['H','G','I','S','J'];

  // 門市部每天休假上限
  if (user.dept_name === '門市部' && REST.includes(shiftCode) && settings?.max_rest_per_day < 99) {
    const cnt = db.prepare(`
      SELECT COUNT(*) as c FROM schedules s
      JOIN users u2 ON s.user_id=u2.id
      JOIN departments d2 ON u2.department_id=d2.id
      WHERE s.period_id=? AND s.date=? AND d2.name='門市部'
        AND s.shift_code IN ('H','G','I','S','J') AND s.user_id!=?
    `).get(periodId, date, userId).c;
    if (cnt >= settings.max_rest_per_day)
      return `該日門市部休假人數已達上限（${settings.max_rest_per_day} 人）`;
  }

  // H 天數上限
  if (shiftCode === 'H' && settings?.h_quota < 99) {
    const cnt = db.prepare(
      "SELECT COUNT(*) as c FROM schedules WHERE period_id=? AND user_id=? AND shift_code='H' AND date!=?"
    ).get(periodId, userId, date).c;
    if (cnt >= settings.h_quota)
      return `休息日(H) 已達本期上限（${settings.h_quota} 天）`;
  }

  // G 只能在管理員標記的國定假日日期排（管理員總體修改可跳過此限制）
  if (shiftCode === 'G' && !byAdmin && !holidays.includes(date)) {
    return '該日不是國定假日，無法排 G';
  }
  return null;
}

// ============================================================
// 認證 API
// ============================================================
app.post('/api/auth/login', (req, res) => {
  const { employee_id, password } = req.body;
  const user = db.prepare(
    'SELECT u.*, d.name as dept_name FROM users u LEFT JOIN departments d ON u.department_id=d.id WHERE u.employee_id=? AND u.active=1'
  ).get(employee_id);
  if (!user || !bcrypt.compareSync(password, user.password))
    return res.status(401).json({ error: '帳號或密碼錯誤' });
  req.session.userId = user.id;
  req.session.role   = user.role;
  res.json({ id:user.id, name:user.name, role:user.role, employee_id:user.employee_id,
             department_id:user.department_id, dept_name:user.dept_name, dept_order:user.dept_order });
});

app.post('/api/auth/logout', (req, res) => { req.session.destroy(); res.json({ ok:true }); });

// 員工修改自己的密碼
app.put('/api/auth/password', requireAuth, (req, res) => {
  const { current_password, new_password } = req.body;
  if (!current_password || !new_password) return res.status(400).json({ error: '請填寫目前密碼與新密碼' });
  if (new_password.length < 4) return res.status(400).json({ error: '新密碼至少需要 4 個字元' });
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(req.session.userId);
  if (!bcrypt.compareSync(current_password, user.password))
    return res.status(400).json({ error: '目前密碼不正確' });
  db.prepare('UPDATE users SET password=? WHERE id=?').run(bcrypt.hashSync(new_password, 10), req.session.userId);
  res.json({ ok: true });
});

// 管理員直接重設任何人的密碼
app.put('/api/users/:id/password', requireAdmin, (req, res) => {
  const { new_password } = req.body;
  if (!new_password || new_password.length < 4) return res.status(400).json({ error: '密碼至少需要 4 個字元' });
  db.prepare('UPDATE users SET password=? WHERE id=?').run(bcrypt.hashSync(new_password, 10), req.params.id);
  res.json({ ok: true });
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  const user = db.prepare(
    'SELECT u.*, d.name as dept_name FROM users u LEFT JOIN departments d ON u.department_id=d.id WHERE u.id=?'
  ).get(req.session.userId);
  if (!user) return res.status(401).json({ error: '使用者不存在' });
  res.json({ id:user.id, name:user.name, role:user.role, employee_id:user.employee_id,
             department_id:user.department_id, dept_name:user.dept_name, dept_order:user.dept_order });
});

// ============================================================
// 部門 & 員工 API
// ============================================================
app.get('/api/departments', requireAuth, (_req, res) => {
  res.json(db.prepare('SELECT * FROM departments ORDER BY id').all());
});

app.post('/api/departments', requireAdmin, (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: '請輸入部門名稱' });
  try {
    const r = db.prepare('INSERT INTO departments (name) VALUES (?)').run(name);
    res.json({ id: r.lastInsertRowid });
  } catch { res.status(400).json({ error: '部門名稱已存在' }); }
});

app.delete('/api/departments/:id', requireAdmin, (req, res) => {
  const cnt = db.prepare('SELECT COUNT(*) as c FROM users WHERE department_id=? AND active=1').get(req.params.id).c;
  if (cnt > 0) return res.status(400).json({ error: `該部門還有 ${cnt} 位員工，請先移除員工才能刪除` });
  db.prepare('DELETE FROM departments WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

app.get('/api/users', requireAuth, (_req, res) => {
  res.json(db.prepare(`
    SELECT u.id, u.employee_id, u.name, u.role, u.dept_order, u.active, u.department_id, d.name as dept_name
    FROM users u LEFT JOIN departments d ON u.department_id=d.id
    ORDER BY CASE d.name WHEN '門市部' THEN 1 WHEN '後勤部' THEN 2 WHEN '櫃檯部' THEN 3 WHEN '設計部' THEN 4 ELSE 5 END, u.dept_order, u.id
  `).all());
});

app.post('/api/users', requireAdmin, (req, res) => {
  const { employee_id, name, password, department_id, role, dept_order } = req.body;
  try {
    const r = db.prepare('INSERT INTO users (employee_id,name,password,department_id,role,dept_order) VALUES (?,?,?,?,?,?)')
      .run(employee_id, name, bcrypt.hashSync(password||'123456',10), department_id||null, role||'employee', dept_order??99);
    res.json({ id: r.lastInsertRowid });
  } catch { res.status(400).json({ error: '員工編號已存在' }); }
});

app.put('/api/users/:id', requireAdmin, (req, res) => {
  const { name, department_id, role, dept_order, active, password } = req.body;
  if (password) {
    db.prepare('UPDATE users SET name=?,department_id=?,role=?,dept_order=?,active=?,password=? WHERE id=?')
      .run(name, department_id, role, dept_order??99, active??1, bcrypt.hashSync(password,10), req.params.id);
  } else {
    db.prepare('UPDATE users SET name=?,department_id=?,role=?,dept_order=?,active=? WHERE id=?')
      .run(name, department_id, role, dept_order??99, active??1, req.params.id);
  }
  res.json({ ok:true });
});

app.delete('/api/users/:id', requireAdmin, (req, res) => {
  db.prepare('UPDATE users SET active=0 WHERE id=?').run(req.params.id);
  res.json({ ok:true });
});

// ============================================================
// 排班期間 API
// ============================================================
app.get('/api/periods', requireAuth, (_req, res) => {
  res.json(db.prepare('SELECT p.*, u.name as created_by_name FROM schedule_periods p LEFT JOIN users u ON p.created_by=u.id ORDER BY p.year DESC, p.month DESC').all());
});

app.get('/api/periods/current', requireAuth, (_req, res) => {
  res.json(db.prepare("SELECT * FROM schedule_periods WHERE status IN ('open','draft') ORDER BY year DESC, month DESC LIMIT 1").get() || null);
});

app.get('/api/periods/:id', requireAuth, (req, res) => {
  const p = db.prepare('SELECT * FROM schedule_periods WHERE id=?').get(req.params.id);
  if (!p) return res.status(404).json({ error: '找不到排班期間' });
  const settings  = db.prepare('SELECT pds.*, d.name as dept_name FROM period_dept_settings pds JOIN departments d ON pds.department_id=d.id WHERE pds.period_id=?').all(req.params.id);
  const holidays  = db.prepare('SELECT date FROM period_holidays WHERE period_id=? ORDER BY date').all(req.params.id).map(h => h.date);
  res.json({ ...p, settings, holidays });
});

app.post('/api/periods', requireAdmin, (req, res) => {
  const { start_date, end_date } = req.body;
  if (!start_date || !end_date) return res.status(400).json({ error: '請提供起始與結束日期' });
  const d = new Date(start_date);
  const year = d.getFullYear();
  const month = d.getMonth() + 1;
  try {
    const r = db.prepare('INSERT INTO schedule_periods (year,month,start_date,end_date,created_by) VALUES (?,?,?,?,?)')
      .run(year, month, start_date, end_date, req.session.userId);
    res.json({ id: r.lastInsertRowid });
  } catch { res.status(400).json({ error: '該月份已有排班期間' }); }
});

app.put('/api/periods/:id', requireAdmin, (req, res) => {
  const { start_date, end_date, status } = req.body;
  if (start_date !== undefined) db.prepare('UPDATE schedule_periods SET start_date=? WHERE id=?').run(start_date, req.params.id);
  if (end_date   !== undefined) db.prepare('UPDATE schedule_periods SET end_date=?   WHERE id=?').run(end_date,   req.params.id);
  if (status !== undefined) {
    db.prepare('UPDATE schedule_periods SET status=? WHERE id=?').run(status, req.params.id);

    // 開放排班時，自動預填預設班別（INSERT OR IGNORE 不覆蓋已有資料）
    if (status === 'open') {
      const period = db.prepare('SELECT * FROM schedule_periods WHERE id=?').get(req.params.id);
      if (period.start_date && period.end_date) {
        const users = db.prepare(
          "SELECT u.*, d.name as dept_name FROM users u LEFT JOIN departments d ON u.department_id=d.id WHERE u.active=1 AND u.role='employee'"
        ).all();
        const days     = getPeriodDays(period.start_date, period.end_date);
        const holidays = new Set(
          db.prepare('SELECT date FROM period_holidays WHERE period_id=?').all(req.params.id).map(h => h.date)
        );
        const ins = db.prepare('INSERT OR IGNORE INTO schedules (period_id,user_id,date,shift_code) VALUES (?,?,?,?)');
        withTx(() => {
          for (const user of users) {
            for (const { date, dow } of days) {
              if (dow === 0) continue; // 週日固定 L，跳過
              let shift;
              if (user.dept_name === '設計部') {
                if (holidays.has(date)) shift = 'G';
                else if (dow === 6)     shift = 'H';
                else                   shift = 'A';
              } else if (user.dept_name === '門市部' || user.dept_name === '櫃檯部') {
                shift = 'C';
              } else {
                shift = 'A'; // 後勤部
              }
              ins.run(req.params.id, user.id, date, shift);
            }
          }
        });
      }
    }
  }
  res.json({ ok:true });
});

app.delete('/api/periods/:id', requireAdmin, (req, res) => {
  const period = db.prepare('SELECT status FROM schedule_periods WHERE id=?').get(req.params.id);
  if (!period) return res.status(404).json({ error: '找不到此排班期間' });
  if (period.status === 'confirmed') return res.status(400).json({ error: '班表已確認發布，無法刪除' });
  withTx(() => {
    db.prepare('DELETE FROM schedules             WHERE period_id=?').run(req.params.id);
    db.prepare('DELETE FROM schedule_submissions  WHERE period_id=?').run(req.params.id);
    db.prepare('DELETE FROM period_holidays       WHERE period_id=?').run(req.params.id);
    db.prepare('DELETE FROM period_dept_settings  WHERE period_id=?').run(req.params.id);
    db.prepare('DELETE FROM schedule_periods      WHERE id=?').run(req.params.id);
  });
  res.json({ ok: true });
});

app.post('/api/periods/:id/settings', requireAdmin, (req, res) => {
  const upsert = db.prepare('INSERT OR REPLACE INTO period_dept_settings (period_id,department_id,h_quota,g_quota,max_rest_per_day,start_order) VALUES (?,?,?,?,?,?)');
  withTx(() => {
    for (const s of req.body.settings)
      upsert.run(req.params.id, s.department_id, s.h_quota??99, s.g_quota??0, s.max_rest_per_day??99, s.start_order??1);
  });
  res.json({ ok:true });
});

app.post('/api/periods/:id/holidays', requireAdmin, (req, res) => {
  const ins = db.prepare('INSERT OR IGNORE INTO period_holidays (period_id,date) VALUES (?,?)');
  withTx(() => {
    db.exec(`DELETE FROM period_holidays WHERE period_id=${req.params.id}`);
    (req.body.dates||[]).forEach(d => ins.run(req.params.id, d));
  });
  res.json({ ok:true });
});

// ============================================================
// 班表 API
// ============================================================
app.get('/api/schedules/:periodId', requireAuth, (req, res) => {
  const period = db.prepare('SELECT * FROM schedule_periods WHERE id=?').get(req.params.periodId);
  if (!period) return res.status(404).json({ error: '找不到排班期間' });
  const users       = db.prepare(`SELECT u.id, u.name, u.employee_id, u.dept_order, u.department_id, d.name as dept_name FROM users u LEFT JOIN departments d ON u.department_id=d.id WHERE u.active=1 AND u.role='employee' ORDER BY CASE d.name WHEN '門市部' THEN 1 WHEN '後勤部' THEN 2 WHEN '櫃檯部' THEN 3 WHEN '設計部' THEN 4 ELSE 5 END, u.dept_order, u.id`).all();
  const schedules   = db.prepare('SELECT * FROM schedules WHERE period_id=?').all(req.params.periodId);
  const holidays    = db.prepare('SELECT date FROM period_holidays WHERE period_id=?').all(req.params.periodId).map(h => h.date);
  const submissions = db.prepare('SELECT user_id FROM schedule_submissions WHERE period_id=?').all(req.params.periodId).map(s => s.user_id);
  const settings    = db.prepare('SELECT * FROM period_dept_settings WHERE period_id=?').all(req.params.periodId);
  res.json({ period, users, schedules, holidays, submissions, settings });
});

app.put('/api/schedules/:periodId/entry', requireAuth, (req, res) => {
  const { date, shift_code, user_id } = req.body;
  const isAdmin = req.session.role === 'admin';
  const period  = isAdmin
    ? db.prepare('SELECT * FROM schedule_periods WHERE id=?').get(req.params.periodId)
    : db.prepare("SELECT * FROM schedule_periods WHERE id=? AND status='open'").get(req.params.periodId);
  if (!period) return res.status(400).json({ error: '排班期間未開放或已關閉' });

  const targetId = (req.session.role === 'admin' && user_id) ? Number(user_id) : req.session.userId;

  if (req.session.role !== 'admin') {
    if (db.prepare('SELECT id FROM schedule_submissions WHERE period_id=? AND user_id=?').get(req.params.periodId, req.session.userId))
      return res.status(400).json({ error: '您已提交排班，修改請聯絡管理員' });
    const me = db.prepare('SELECT * FROM users WHERE id=?').get(req.session.userId);
    const setting = db.prepare('SELECT start_order FROM period_dept_settings WHERE period_id=? AND department_id=?').get(req.params.periodId, me.department_id);
    const deptUsers = db.prepare("SELECT * FROM users WHERE department_id=? AND active=1 AND role='employee'").all(me.department_id);
    const circular = buildCircularSeq(deptUsers, setting?.start_order ?? 1);
    const myPos = circular.findIndex(u => u.id === me.id);
    const prevUsers = myPos > 0 ? circular.slice(0, myPos) : [];
    const allPrevDone = prevUsers.every(u =>
      db.prepare('SELECT id FROM schedule_submissions WHERE period_id=? AND user_id=?').get(req.params.periodId, u.id)
    );
    if (!allPrevDone)
      return res.status(400).json({ error: '還未輪到您，請等待前一位同部門員工完成排班' });
  }

  // 管理員跳過 G 班假日限制，其餘驗證仍執行
  const err = validateShift(req.params.periodId, targetId, date, shift_code, isAdmin);
  if (err) return res.status(400).json({ error: err });

  db.prepare('INSERT OR REPLACE INTO schedules (period_id,user_id,date,shift_code) VALUES (?,?,?,?)').run(req.params.periodId, targetId, date, shift_code);
  res.json({ ok:true });
});

app.delete('/api/schedules/:periodId/entry', requireAuth, (req, res) => {
  const { date, user_id } = req.body;
  const isAdmin  = req.session.role === 'admin';
  const targetId = (isAdmin && user_id) ? Number(user_id) : req.session.userId;
  if (!isAdmin && targetId !== req.session.userId)
    return res.status(403).json({ error: '無法修改他人班表' });
  db.prepare('DELETE FROM schedules WHERE period_id=? AND user_id=? AND date=?').run(req.params.periodId, targetId, date);
  res.json({ ok:true });
});

app.post('/api/schedules/:periodId/submit', requireAuth, (req, res) => {
  if (!db.prepare("SELECT id FROM schedule_periods WHERE id=? AND status='open'").get(req.params.periodId))
    return res.status(400).json({ error: '排班期間未開放' });
  db.prepare('INSERT OR IGNORE INTO schedule_submissions (period_id,user_id) VALUES (?,?)').run(req.params.periodId, req.session.userId);
  res.json({ ok:true });
});

app.delete('/api/schedules/:periodId/submit', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM schedule_submissions WHERE period_id=? AND user_id=?').run(req.params.periodId, req.body.user_id || req.session.userId);
  res.json({ ok:true });
});

app.get('/api/schedules/:periodId/rest-count', requireAuth, (req, res) => {
  const { date, dept_id } = req.query;
  const cnt = db.prepare("SELECT COUNT(*) as c FROM schedules s JOIN users u ON s.user_id=u.id WHERE s.period_id=? AND s.date=? AND u.department_id=? AND s.shift_code IN ('H','G','I','S','J')").get(req.params.periodId, date, dept_id).c;
  const cfg = db.prepare('SELECT max_rest_per_day FROM period_dept_settings WHERE period_id=? AND department_id=?').get(req.params.periodId, dept_id);
  res.json({ count:cnt, max: cfg?.max_rest_per_day ?? 99 });
});

// ============================================================
app.listen(PORT, '0.0.0.0', () => {
  console.log('\n========================================');
  console.log('  門市排班系統已啟動');
  console.log(`  網址: http://localhost:${PORT}`);
  console.log('  預設帳號: admin  密碼: admin123');
  console.log('========================================\n');
});
