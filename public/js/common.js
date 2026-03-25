/* ============================================================
   門市排班系統 - 共用工具
   ============================================================ */

const SHIFTS = {
  A: { name:'早班', time:'09:20-18:00', bg:'#E1F5FE', color:'#0277BD' },
  E: { name:'全班', time:'09:20-19:00', bg:'#FFF3E0', color:'#E65100' },
  C: { name:'正常班', time:'10:20-19:00', bg:'#F3E5F5', color:'#6A1B9A' },
  H: { name:'休息', time:'',            bg:'#ECEFF1', color:'#455A64' },
  L: { name:'例假', time:'',            bg:'#FCE4EC', color:'#880E4F' },
  G: { name:'國假', time:'',            bg:'#FFEBEE', color:'#B71C1C' },
  I: { name:'請假', time:'',            bg:'#FFFDE7', color:'#F57F17' },
  S: { name:'特休', time:'',            bg:'#E8F5E9', color:'#1B5E20' },
  J: { name:'病假', time:'',            bg:'#E0F7FA', color:'#006064' }
};

const REST_SHIFTS = ['H','G','I','S','J'];
const DAYS_ZH = ['日','一','二','三','四','五','六'];

// 依起始順序建立循環排班序列
// users: [{dept_order,...}], startOrder: 從哪個順序號開始（循環）
function buildCircularSequence(users, startOrder) {
  const sorted = [...users].sort((a, b) => a.dept_order - b.dept_order);
  const s = startOrder || 1;
  const idx = sorted.findIndex(u => u.dept_order >= s);
  const start = idx >= 0 ? idx : 0;
  return [...sorted.slice(start), ...sorted.slice(0, start)];
}

function getAutoShift(deptName, dow, dateStr, holidays) {
  if (dow === 0) return 'L';
  if (deptName === '設計部') {
    if (dow === 6) return 'H';
    if (holidays.includes(dateStr)) return 'G';
    return 'A';
  }
  return null;
}

function getPeriodDays(startDate, endDate) {
  const days = [];
  const end = new Date(endDate);
  for (let cur = new Date(startDate); cur <= end; cur.setDate(cur.getDate() + 1)) {
    const dateStr = cur.toISOString().slice(0, 10);
    days.push({ date: dateStr, d: cur.getDate(), dow: cur.getDay() });
  }
  return days;
}

function periodLabel(period) {
  if (period.start_date && period.end_date) {
    const s = period.start_date.slice(5).replace('-', '/');
    const e = period.end_date.slice(5).replace('-', '/');
    return `${period.year} 年 ${period.month} 月（${s} ～ ${e}）`;
  }
  return monthName(period.year, period.month);
}

function shiftBadge(code) {
  if (!code) return `<span class="badge-shift shift-empty">－</span>`;
  const s = SHIFTS[code];
  return `<span class="badge-shift shift-${code}" title="${s ? s.name : code}">${code}</span>`;
}

function monthName(year, month) {
  return `${year} 年 ${month} 月`;
}

async function apiFetch(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined
  });
  if (res.status === 401) { window.location.href = '/login.html'; return null; }
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || '發生錯誤');
  return data;
}
const apiGet    = url         => apiFetch(url);
const apiPost   = (url, body) => apiFetch(url, { method:'POST',   body });
const apiPut    = (url, body) => apiFetch(url, { method:'PUT',    body });
const apiDelete = (url, body) => apiFetch(url, { method:'DELETE', body });

async function requireLogin() {
  const user = await apiGet('/api/auth/me').catch(() => null);
  if (!user) { window.location.href = '/login.html'; return null; }
  return user;
}

async function requireAdmin() {
  const user = await requireLogin();
  if (!user) return null;
  if (user.role !== 'admin') { window.location.href = '/dashboard.html'; return null; }
  return user;
}

function showMsg(elId, msg, type = 'danger', ms = 0) {
  const el = document.getElementById(elId);
  if (!el) return;
  el.className = `alert alert-${type}`;
  el.textContent = msg;
  el.style.display = 'block';
  if (ms) setTimeout(() => { el.style.display = 'none'; }, ms);
}

function hideMsg(elId) {
  const el = document.getElementById(elId);
  if (el) el.style.display = 'none';
}

function openModal(id)  { document.getElementById(id).classList.add('show'); }
function closeModal(id) { document.getElementById(id).classList.remove('show'); }

function initTabs(containerSel) {
  const container = document.querySelector(containerSel);
  if (!container) return;
  // 分頁內容可能在 container 之外（兄弟節點），用 parentElement 尋找
  const scope = container.parentElement || document;
  container.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.tab;
      container.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      scope.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));
      btn.classList.add('active');
      const pane = scope.querySelector(`#${target}`);
      if (pane) pane.classList.add('active');
    });
  });
}

function statusBadge(status) {
  const map = { draft:'草稿', open:'排班中', closed:'已確認' };
  return `<span class="status-badge status-${status}">${map[status] || status}</span>`;
}

async function logout() {
  await apiPost('/api/auth/logout', {});
  window.location.href = '/login.html';
}

function renderNavbar(user, extraLinks = '') {
  const nav = document.getElementById('navbar');
  if (!nav) return;
  nav.innerHTML = `
    <span class="navbar-brand">📋 門市排班系統</span>
    <a href="/dashboard.html">主控台</a>
    ${user.role === 'admin' ? '<a href="/admin.html">管理設定</a>' : ''}
    <a href="/schedule.html">班表</a>
    ${extraLinks}
    <span class="navbar-spacer"></span>
    <span class="user-info">${user.dept_name || ''} ${user.name}</span>
    <button class="link" onclick="logout()">登出</button>
  `;
}
