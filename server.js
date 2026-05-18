const express  = require('express');
const mysql    = require('mysql2/promise');
const path     = require('path');
const cors     = require('cors');
const XLSX     = require('xlsx');
const session  = require('express-session');
const bcrypt   = require('bcryptjs');
const http     = require('http');
const WebSocket = require('ws');

const app    = express();
const server = http.createServer(app);
const PORT   = 3030;

app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '20mb' }));
app.use(session({
  secret: 'ivr-designer-secret-2025',
  resave: false,
  saveUninitialized: false,
  cookie: { secure: false, httpOnly: true, maxAge: 8 * 60 * 60 * 1000 }
}));

// ── WebSocket (presence) ──────────────────────────────────────────────────────
const wss = new WebSocket.Server({ server });
const presenceMap = new Map(); // sessionId → { userId, username, scenarioId, stepLabel, connectedAt }

function broadcastPresence() {
  const list = Array.from(presenceMap.values());
  const msg = JSON.stringify({ type: 'presence', users: list });
  wss.clients.forEach(c => { if (c.readyState === WebSocket.OPEN) c.send(msg); });
}

wss.on('connection', (ws, req) => {
  let sid = null;
  ws.on('message', raw => {
    try {
      const msg = JSON.parse(raw);
      if (msg.type === 'init') {
        sid = msg.sessionId;
        presenceMap.set(sid, {
          userId: msg.userId, username: msg.username,
          scenarioId: null, scenarioName: null, stepLabel: null,
          connectedAt: new Date().toISOString()
        });
        broadcastPresence();
      } else if (msg.type === 'focus' && sid) {
        const p = presenceMap.get(sid);
        if (p) { p.scenarioId = msg.scenarioId; p.scenarioName = msg.scenarioName; p.stepLabel = msg.stepLabel; }
        broadcastPresence();
      }
    } catch (_) {}
  });
  ws.on('close', () => {
    if (sid) { presenceMap.delete(sid); broadcastPresence(); }
  });
});

// ── Auth middleware ───────────────────────────────────────────────────────────
function requireAuth(req, res, next) {
  if (req.session && req.session.userId) return next();
  res.status(401).json({ error: '로그인이 필요합니다' });
}
function requireAdmin(req, res, next) {
  if (req.session && req.session.isAdmin) return next();
  res.status(403).json({ error: '관리자 권한이 필요합니다' });
}

// Static files — login.html is public, everything else requires auth via client-side check
app.use(express.static(path.join(__dirname, 'public')));

// ── MySQL pool ─────────────────────────────────────────────────────────────────
const pool = mysql.createPool({
  host: 'localhost', user: 'camigo0770', password: 'camigo0770!@',
  database: 'ivr_designer', charset: 'utf8mb4',
  waitForConnections: true, connectionLimit: 10, timezone: '+09:00',
});

async function q(sql, params = []) {
  const [rows] = await pool.execute(sql, params);
  return rows;
}

// ── DB Init: users, change_history, note_color ───────────────────────────────
async function ensureAuthTables() {
  await q(`CREATE TABLE IF NOT EXISTS users (
    id INT AUTO_INCREMENT PRIMARY KEY,
    username VARCHAR(100) NOT NULL UNIQUE,
    password_hash VARCHAR(255) NOT NULL,
    display_name VARCHAR(100) DEFAULT '',
    is_admin TINYINT(1) DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    last_login DATETIME NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await q(`CREATE TABLE IF NOT EXISTS change_history (
    id INT AUTO_INCREMENT PRIMARY KEY,
    scenario_id INT NOT NULL,
    scenario_name VARCHAR(255) DEFAULT '',
    user_id INT NOT NULL,
    username VARCHAR(100) DEFAULT '',
    action VARCHAR(50) NOT NULL,
    summary TEXT,
    changed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_ch_scenario (scenario_id),
    INDEX idx_ch_user (user_id),
    INDEX idx_ch_time (changed_at)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  // note_color 컬럼 추가 (없을 경우)
  const nc = await q(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA='ivr_designer' AND TABLE_NAME='ivr_rows' AND COLUMN_NAME='note_color'`);
  if (!nc.length) await q(`ALTER TABLE ivr_rows ADD COLUMN note_color VARCHAR(20) DEFAULT '' AFTER note`);

  // change_history display_name 컬럼 추가
  const dn = await q(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA='ivr_designer' AND TABLE_NAME='change_history' AND COLUMN_NAME='display_name'`);
  if (!dn.length) await q(`ALTER TABLE change_history ADD COLUMN display_name VARCHAR(100) DEFAULT '' AFTER username`);

  // row_comments 테이블 생성
  await q(`CREATE TABLE IF NOT EXISTS row_comments (
    id INT AUTO_INCREMENT PRIMARY KEY,
    row_id INT NOT NULL,
    scenario_id INT NOT NULL,
    parent_id INT NULL,
    user_id INT NOT NULL,
    username VARCHAR(100) DEFAULT '',
    display_name VARCHAR(100) DEFAULT '',
    content TEXT NOT NULL,
    color VARCHAR(20) DEFAULT '',
    is_resolved TINYINT(1) DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_rc_row (row_id),
    INDEX idx_rc_scenario (scenario_id),
    INDEX idx_rc_parent (parent_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  // 기본 admin 계정 없으면 생성
  const admins = await q('SELECT id FROM users WHERE is_admin=1 LIMIT 1');
  if (!admins.length) {
    const hash = await bcrypt.hash('admin1234', 10);
    await q(`INSERT INTO users (username, password_hash, display_name, is_admin) VALUES ('admin', ?, '관리자', 1)`, [hash]);
    console.log('✅ 기본 관리자 계정 생성: admin / admin1234');
  }
}
ensureAuthTables().catch(e => console.error('auth tables error:', e.message));

// ── Auth API ──────────────────────────────────────────────────────────────────
app.post('/api/auth/login', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.status(400).json({ error: '아이디와 비밀번호를 입력해주세요' });
  try {
    const rows = await q('SELECT * FROM users WHERE username=? LIMIT 1', [username]);
    if (!rows.length) return res.status(401).json({ error: '아이디 또는 비밀번호가 올바르지 않습니다' });
    const user = rows[0];
    const ok = await bcrypt.compare(password, user.password_hash);
    if (!ok) return res.status(401).json({ error: '아이디 또는 비밀번호가 올바르지 않습니다' });
    await q('UPDATE users SET last_login=NOW() WHERE id=?', [user.id]);
    req.session.userId = user.id;
    req.session.username = user.username;
    req.session.displayName = user.display_name;
    req.session.isAdmin = !!user.is_admin;
    res.json({ id: user.id, username: user.username, displayName: user.display_name, isAdmin: !!user.is_admin });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/auth/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get('/api/auth/me', (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: 'not logged in' });
  res.json({ id: req.session.userId, username: req.session.username, displayName: req.session.displayName, isAdmin: req.session.isAdmin });
});

// ── User Management (admin only) ──────────────────────────────────────────────
app.get('/api/users', requireAuth, requireAdmin, async (req, res) => {
  try { res.json(await q('SELECT id, username, display_name, is_admin, created_at, last_login FROM users ORDER BY id')); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/users', requireAuth, requireAdmin, async (req, res) => {
  const { username, password, display_name = '', is_admin = 0 } = req.body;
  if (!username || !password) return res.status(400).json({ error: '아이디와 비밀번호는 필수입니다' });
  try {
    const hash = await bcrypt.hash(password, 10);
    const [r] = await pool.execute(
      'INSERT INTO users (username, password_hash, display_name, is_admin) VALUES (?,?,?,?)',
      [username, hash, display_name, is_admin ? 1 : 0]
    );
    res.json({ id: r.insertId, username, display_name, is_admin: !!is_admin });
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: '이미 사용중인 아이디입니다' });
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/users/:id', requireAuth, requireAdmin, async (req, res) => {
  const { display_name, is_admin, password } = req.body;
  try {
    if (password) {
      const hash = await bcrypt.hash(password, 10);
      await q('UPDATE users SET display_name=?, is_admin=?, password_hash=? WHERE id=?',
        [display_name, is_admin ? 1 : 0, hash, req.params.id]);
    } else {
      await q('UPDATE users SET display_name=?, is_admin=? WHERE id=?',
        [display_name, is_admin ? 1 : 0, req.params.id]);
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/users/:id', requireAuth, requireAdmin, async (req, res) => {
  if (parseInt(req.params.id) === req.session.userId) return res.status(400).json({ error: '자신의 계정은 삭제할 수 없습니다' });
  try { await q('DELETE FROM users WHERE id=?', [req.params.id]); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Change History ────────────────────────────────────────────────────────────
app.get('/api/scenarios/:id/history', requireAuth, async (req, res) => {
  try {
    res.json(await q(
      'SELECT * FROM change_history WHERE scenario_id=? ORDER BY changed_at DESC LIMIT 100',
      [req.params.id]
    ));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

async function logChange(req, scenarioId, action, summary) {
  if (!req.session || !req.session.userId) return;
  try {
    const sc = await q('SELECT name FROM scenarios WHERE id=?', [scenarioId]);
    await q(
      'INSERT INTO change_history (scenario_id, scenario_name, user_id, username, display_name, action, summary) VALUES (?,?,?,?,?,?,?)',
      [scenarioId, sc[0]?.name || '', req.session.userId, req.session.username || '', req.session.displayName || '', action, summary || '']
    );
  } catch (_) {}
}

// ── Sites ─────────────────────────────────────────────────────────────────────
async function ensureSitesTable() {
  await q(`CREATE TABLE IF NOT EXISTS sites (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    sort_order INT DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await q(`CREATE TABLE IF NOT EXISTS scenario_groups (
    id INT AUTO_INCREMENT PRIMARY KEY,
    site_id INT NULL,
    name VARCHAR(255) NOT NULL,
    sort_order INT DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  const addCol = async (table, col, def) => {
    const rows = await q(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA='ivr_designer' AND TABLE_NAME=? AND COLUMN_NAME=?`, [table, col]);
    if (!rows.length) await q(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
  };
  await addCol('scenarios', 'site_id', 'INT NULL');
  await addCol('scenarios', 'group_id', 'INT NULL');
}
ensureSitesTable().catch(e => console.error('sites table error:', e.message));

// ── Groups ────────────────────────────────────────────────────────────────────
app.get('/api/groups', async (req, res) => {
  try { res.json(await q('SELECT * FROM scenario_groups ORDER BY site_id, sort_order, id')); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/groups', requireAuth, async (req, res) => {
  const { site_id = null, name, sort_order = 0 } = req.body;
  if (!name) return res.status(400).json({ error: 'name required' });
  try {
    const [r] = await pool.execute(
      'INSERT INTO scenario_groups (site_id, name, sort_order) VALUES (?,?,?)',
      [site_id || null, name, sort_order]
    );
    res.json({ id: r.insertId, site_id: site_id || null, name, sort_order });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/groups/:id', requireAuth, async (req, res) => {
  const { name, sort_order, site_id } = req.body;
  try {
    await q('UPDATE scenario_groups SET name=?, sort_order=?, site_id=? WHERE id=?',
      [name, sort_order ?? 0, site_id || null, req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/groups/:id', requireAuth, async (req, res) => {
  try {
    await q('UPDATE scenarios SET group_id=NULL WHERE group_id=?', [req.params.id]);
    await q('DELETE FROM scenario_groups WHERE id=?', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Row Comments ─────────────────────────────────────────────────────────────
app.get('/api/rows/:rowId/comments', requireAuth, async (req, res) => {
  try {
    const comments = await q(
      'SELECT * FROM row_comments WHERE row_id=? ORDER BY created_at ASC',
      [req.params.rowId]
    );
    res.json(comments);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/rows/:rowId/comments', requireAuth, async (req, res) => {
  const { scenario_id, parent_id = null, content, color = '' } = req.body;
  if (!content?.trim()) return res.status(400).json({ error: '내용을 입력하세요' });
  try {
    const [r] = await pool.execute(
      'INSERT INTO row_comments (row_id, scenario_id, parent_id, user_id, username, display_name, content, color) VALUES (?,?,?,?,?,?,?,?)',
      [req.params.rowId, scenario_id, parent_id || null,
       req.session.userId, req.session.username || '', req.session.displayName || '', content.trim(), color]
    );
    // 최상위 댓글이면 row의 note_color 동기화
    if (!parent_id) {
      await q('UPDATE ivr_rows SET note=?, note_color=? WHERE id=?', [content.trim(), color, req.params.rowId]);
    }
    const [row] = await pool.execute('SELECT * FROM row_comments WHERE id=?', [r.insertId]);
    res.json(row[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/comments/:id', requireAuth, async (req, res) => {
  const { content, color, is_resolved } = req.body;
  try {
    const [existing] = await pool.execute('SELECT * FROM row_comments WHERE id=?', [req.params.id]);
    if (!existing[0]) return res.status(404).json({ error: '댓글을 찾을 수 없습니다' });
    if (existing[0].user_id !== req.session.userId && !req.session.isAdmin)
      return res.status(403).json({ error: '본인 댓글만 수정할 수 있습니다' });
    const updates = [];
    const params = [];
    if (content !== undefined) { updates.push('content=?'); params.push(content.trim()); }
    if (color !== undefined) { updates.push('color=?'); params.push(color); }
    if (is_resolved !== undefined) { updates.push('is_resolved=?'); params.push(is_resolved ? 1 : 0); }
    if (updates.length) {
      params.push(req.params.id);
      await q(`UPDATE row_comments SET ${updates.join(',')} WHERE id=?`, params);
      // 최상위 댓글 색상 변경시 row 동기화
      if (!existing[0].parent_id && color !== undefined) {
        await q('UPDATE ivr_rows SET note_color=? WHERE id=?', [color, existing[0].row_id]);
      }
    }
    const [updated] = await pool.execute('SELECT * FROM row_comments WHERE id=?', [req.params.id]);
    res.json(updated[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/comments/:id', requireAuth, async (req, res) => {
  try {
    const [existing] = await pool.execute('SELECT * FROM row_comments WHERE id=?', [req.params.id]);
    if (!existing[0]) return res.status(404).json({ error: '댓글을 찾을 수 없습니다' });
    if (existing[0].user_id !== req.session.userId && !req.session.isAdmin)
      return res.status(403).json({ error: '본인 댓글만 삭제할 수 있습니다' });
    // 최상위 댓글이면 답글도 같이 삭제, row note 초기화
    if (!existing[0].parent_id) {
      await q('DELETE FROM row_comments WHERE parent_id=?', [req.params.id]);
      await q('UPDATE ivr_rows SET note=?, note_color=? WHERE id=?', ['', '', existing[0].row_id]);
    }
    await q('DELETE FROM row_comments WHERE id=?', [req.params.id]);
    res.json({ ok: true, row_id: existing[0].row_id, is_root: !existing[0].parent_id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// 시나리오 전체 댓글 조회 (미해결 건 모아보기용)
app.get('/api/scenarios/:id/comments', requireAuth, async (req, res) => {
  try {
    const comments = await q(
      `SELECT rc.*, ir.step_label FROM row_comments rc
       LEFT JOIN ivr_rows ir ON ir.id = rc.row_id
       WHERE rc.scenario_id=? ORDER BY rc.row_id, rc.created_at ASC`,
      [req.params.id]
    );
    res.json(comments);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/sites', async (req, res) => {
  try { res.json(await q('SELECT * FROM sites ORDER BY sort_order ASC, id ASC')); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/sites', async (req, res) => {
  const { name, sort_order = 0 } = req.body;
  if (!name) return res.status(400).json({ error: 'name required' });
  try {
    const [r] = await pool.execute('INSERT INTO sites (name, sort_order) VALUES (?,?)', [name, sort_order]);
    res.json({ id: r.insertId, name, sort_order });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/sites/:id', async (req, res) => {
  const { name, sort_order } = req.body;
  try {
    await q('UPDATE sites SET name=?, sort_order=? WHERE id=?', [name, sort_order ?? 0, req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/sites/:id', async (req, res) => {
  try {
    await q('UPDATE scenarios SET site_id=NULL WHERE site_id=?', [req.params.id]);
    await q('DELETE FROM sites WHERE id=?', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Scenarios ─────────────────────────────────────────────────────────────────
app.get('/api/scenarios', async (req, res) => {
  try { res.json(await q('SELECT * FROM scenarios ORDER BY updated_at DESC')); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/scenarios', async (req, res) => {
  const { name, description = '', site_id = null, group_id = null } = req.body;
  if (!name) return res.status(400).json({ error: 'name required' });
  try {
    const [r] = await pool.execute(
      'INSERT INTO scenarios (name,description,site_id,group_id) VALUES (?,?,?,?)',
      [name, description, site_id || null, group_id || null]
    );
    res.json({ id: r.insertId, name, description, site_id: site_id || null, group_id: group_id || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/scenarios/:id', async (req, res) => {
  const { name, description, site_id, group_id } = req.body;
  try {
    await q('UPDATE scenarios SET name=?,description=?,site_id=?,group_id=? WHERE id=?',
      [name, description, site_id || null, group_id || null, req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/scenarios/:id', async (req, res) => {
  try { await q('DELETE FROM scenarios WHERE id=?', [req.params.id]); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Rows ──────────────────────────────────────────────────────────────────────
app.get('/api/scenarios/:id/rows', async (req, res) => {
  try {
    res.json(await q('SELECT * FROM ivr_rows WHERE scenario_id=? ORDER BY step_order, id', [req.params.id]));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/rows/:id', async (req, res) => {
  try {
    await q('DELETE FROM ivr_rows WHERE parent_id=?', [req.params.id]);
    await q('DELETE FROM ivr_rows WHERE id=?', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Bulk Save ─────────────────────────────────────────────────────────────────
app.post('/api/scenarios/:id/rows/bulk', requireAuth, async (req, res) => {
  const sid  = parseInt(req.params.id);
  const { rows } = req.body;
  if (!Array.isArray(rows)) return res.status(400).json({ error: 'rows must be array' });

  // 저장 전 기존 단계 스냅샷 (메인 단계만) — step_order 기준으로 비교
  const before = await q('SELECT step_order, step_label, step_name, guide_type, `condition`, ment, next_step, row_type FROM ivr_rows WHERE scenario_id=? AND parent_id IS NULL ORDER BY step_order', [sid]);

  // bulkInsert는 res 없이 실행 — 에러 시 throw, 성공 시 여기서 응답
  try {
    await bulkInsert(sid, rows, null, req);
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
  res.json({ ok: true });

  // 저장 후 단계 스냅샷
  const after = await q('SELECT step_order, step_label, step_name, guide_type, `condition`, ment, next_step, row_type FROM ivr_rows WHERE scenario_id=? AND parent_id IS NULL ORDER BY step_order', [sid]);

  // 변경 내용 분석 — null/undefined는 '' 로 정규화, step_order를 키로 사용
  const norm = v => (v == null ? '' : String(v).trim());
  const label = r => (norm(r.step_label) || norm(r.step_name) || `#${r.step_order}`);
  const beforeMap = new Map(before.map(r => [r.step_order, r]));
  const afterMap  = new Map(after.map(r => [r.step_order, r]));
  const changes = [];

  // 추가된 단계 (after에만 있는 step_order)
  after.filter(r => !beforeMap.has(r.step_order)).forEach(r =>
    changes.push(`[추가] ${label(r)}`)
  );
  // 삭제된 단계 (before에만 있는 step_order)
  before.filter(r => !afterMap.has(r.step_order)).forEach(r =>
    changes.push(`[삭제] ${label(r)}`)
  );
  // 변경된 단계
  after.filter(r => beforeMap.has(r.step_order)).forEach(r => {
    const b = beforeMap.get(r.step_order);
    const diffs = [];
    if (norm(b.step_name)  !== norm(r.step_name))  diffs.push(`단계명: "${norm(b.step_name)}"→"${norm(r.step_name)}"`);
    if (norm(b.guide_type) !== norm(r.guide_type)) diffs.push(`유형: ${norm(b.guide_type)||'기본'}→${norm(r.guide_type)||'기본'}`);
    if (norm(b.condition)  !== norm(r.condition))  diffs.push('조건 변경');
    if (norm(b.ment)       !== norm(r.ment))       diffs.push('멘트 변경');
    if (norm(b.next_step)  !== norm(r.next_step))  diffs.push(`다음단계: ${norm(b.next_step)||'없음'}→${norm(r.next_step)||'없음'}`);
    if (diffs.length) changes.push(`[수정] ${label(r)} (${diffs.join(', ')})`);
  });

  const mainCount = rows.filter(r => !r.parent_id).length;
  const summary = changes.length
    ? changes.slice(0, 15).join('\n') + (changes.length > 15 ? `\n...외 ${changes.length - 15}건` : '')
    : `총 ${mainCount}개 단계 (변경 없음)`;

  await logChange(req, sid, 'save', summary);
});

async function bulkInsert(sid, rows, res, req) {
  const conn = await pool.getConnection();
  const SQL = `INSERT INTO ivr_rows
    (scenario_id,parent_id,step_order,step_label,step_name,guide_type,\`condition\`,
     ment,input_value,next_step,variable_setting,note,note_color,row_type)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`;

  try {
    await conn.beginTransaction();
    await conn.execute('DELETE FROM ivr_rows WHERE scenario_id=?', [sid]);

    const idMap = {};  // old id → new insertId (ALL parents tracked)

    for (const r of rows) {
      if (!r.parent_id) {
        const [result] = await conn.execute(SQL, [
          sid, null, r.step_order||0, r.step_label||'', r.step_name||'', r.guide_type||'',
          r.condition||'', r.ment||'', r.input_value||'', r.next_step||'',
          r.variable_setting||'', r.note||'', r.note_color||'', r.row_type||'normal',
        ]);
        idMap[r.id] = result.insertId;
      }
    }
    for (const r of rows) {
      if (r.parent_id) {
        const realPid = idMap[r.parent_id] ?? null;
        await conn.execute(SQL, [
          sid, realPid, r.step_order||0, r.step_label||'', r.step_name||'', r.guide_type||'',
          r.condition||'', r.ment||'', r.input_value||'', r.next_step||'',
          r.variable_setting||'', r.note||'', r.note_color||'', r.row_type||'normal',
        ]);
      }
    }

    await conn.execute('UPDATE scenarios SET updated_at=NOW() WHERE id=?', [sid]);
    await conn.commit();
    if (res) res.json({ ok: true });
  } catch (e) {
    await conn.rollback();
    console.error('Bulk save error:', e.message);
    if (res) res.status(500).json({ error: e.message });
    else throw e;
  } finally { conn.release(); }
}

// ── Shared Excel parse helpers ────────────────────────────────────────────────
function parseSheet(ws) {
  const raw = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
  const normalize = s => String(s||'').trim().toLowerCase().replace(/\s+/g,'');
  const isHeaderRow = row => row.some(c => normalize(c) === '단계' || normalize(c) === 'step');

  let titleText = '';
  let headerIdx = -1;
  for (let i = 0; i < Math.min(raw.length, 5); i++) {
    if (isHeaderRow(raw[i])) { headerIdx = i; break; }
  }
  if (headerIdx === -1) throw new Error('헤더 행(단계 컬럼)을 찾을 수 없습니다');
  if (headerIdx > 0) {
    titleText = String(raw[0].find(c => String(c||'').trim()) || '').trim();
  }

  const headers = raw[headerIdx].map(normalize);
  const COL = {};
  headers.forEach((h, i) => {
    if (h === '단계' || h === 'step')                      COL.step = i;
    else if (h.includes('조건') || h.includes('condition')) COL.condition = i;
    else if (h.includes('to-be') || h.includes('tobe') || h.includes('멘트') || h === 'ment') COL.ment = i;
    else if (h.includes('입력'))                            COL.input_value = i;
    else if (h.includes('다음'))                            COL.next_step = i;
    else if (h.includes('변수'))                            COL.variable_setting = i;
    else if (h.includes('비고') || h.includes('확인') || h.includes('note') || h.includes('메모')) COL.note = i;
    else if (h.includes('안내') || h.includes('guide'))    COL.guide_type = i;
  });
  if (COL.step === undefined) throw new Error('단계 컬럼을 찾을 수 없습니다');

  const get = (row, key) => String(row[COL[key]] ?? '').trim();
  const parsed = [];
  let stepOrd = 0, subOrd = 0, parentRefIdx = -1;

  for (let i = headerIdx + 1; i < raw.length; i++) {
    const row     = raw[i];
    const stepVal = get(row, 'step');
    const condVal = get(row, 'condition');
    const mentVal = get(row, 'ment');
    const varVal  = get(row, 'variable_setting');
    if (!stepVal && !condVal && !mentVal && !varVal) continue;

    if (stepVal) {
      stepOrd++; subOrd = 0; parentRefIdx = parsed.length;
      parsed.push({
        tempId: parsed.length, parent_id: null,
        step_order: stepOrd, step_label: stepVal,
        guide_type: get(row, 'guide_type'), condition: condVal, ment: mentVal,
        input_value: get(row, 'input_value'), next_step: get(row, 'next_step'),
        variable_setting: varVal, note: get(row, 'note'), row_type: 'normal',
      });
    } else {
      subOrd++;
      parsed.push({
        tempId: parsed.length, parent_id: parentRefIdx,
        step_order: subOrd, step_label: '',
        guide_type: get(row, 'guide_type'), condition: condVal, ment: mentVal,
        input_value: get(row, 'input_value'), next_step: get(row, 'next_step'),
        variable_setting: varVal, note: get(row, 'note'), row_type: 'normal',
      });
    }
  }

  const toSave = parsed.map((r, i) => ({
    ...r,
    id:        -(i + 1),
    parent_id: r.parent_id !== null ? -(r.parent_id + 1) : null,
  }));

  return { toSave, titleText, headerLabels: raw[headerIdx].filter(h => String(h).trim()) };
}

function parseAllSheets(b64) {
  const buf = Buffer.from(b64, 'base64');
  const wb  = XLSX.read(buf, { type: 'buffer' });
  return wb.SheetNames.map(sheetName => {
    try {
      const { toSave, titleText, headerLabels } = parseSheet(wb.Sheets[sheetName]);
      return { sheetName, titleText, headerLabels, toSave, error: null };
    } catch (e) {
      return { sheetName, titleText: '', headerLabels: [], toSave: [], error: e.message };
    }
  });
}

// ── Excel Import Preview (no DB write) ───────────────────────────────────────
app.post('/api/import-preview', async (req, res) => {
  const { data: b64 } = req.body;
  if (!b64) return res.status(400).json({ error: 'data required' });
  try {
    const sheets = parseAllSheets(b64);
    res.json({
      sheets: sheets.map(s => ({
        sheetName:    s.sheetName,
        title:        s.titleText,
        rows:         s.toSave.length,
        headers:      s.headerLabels,
        error:        s.error,
        sample:       s.toSave.slice(0, 5).map(r => ({
          _sub:  r.parent_id !== null,
          cells: [r.step_label||'', r.condition||'', r.ment||'',
                  r.input_value||'', r.next_step||'', r.variable_setting||'', r.note||''],
        })),
      })),
    });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ── Import all sheets as separate scenarios ───────────────────────────────────
// Body: { data: <base64>, sheets: [{sheetName, scenarioName}, ...] }
// sheets=null → import all valid sheets using titleText or sheetName
app.post('/api/import-all-sheets', async (req, res) => {
  const { data: b64, sheets: selectedSheets } = req.body;
  if (!b64) return res.status(400).json({ error: 'data required' });
  try {
    const allSheets = parseAllSheets(b64);

    // Build lookup: sheetName → custom scenarioName (if provided)
    const nameMap = {};
    if (Array.isArray(selectedSheets)) {
      selectedSheets.forEach(s => { nameMap[s.sheetName] = s.scenarioName || s.sheetName; });
    }

    const targets = Array.isArray(selectedSheets)
      ? allSheets.filter(s => nameMap.hasOwnProperty(s.sheetName))
      : allSheets.filter(s => !s.error && s.toSave.length > 0);

    const results = [];
    for (const sheet of targets) {
      if (sheet.error || sheet.toSave.length === 0) continue;
      const scenarioName = nameMap[sheet.sheetName] || sheet.titleText || sheet.sheetName;
      const [r] = await pool.execute(
        'INSERT INTO scenarios (name, description) VALUES (?, ?)', [scenarioName, '']
      );
      await bulkInsert(r.insertId, sheet.toSave, null);
      results.push({ sheetName: sheet.sheetName, scenarioId: r.insertId, scenarioName, rows: sheet.toSave.length });
    }
    res.json({ ok: true, created: results.length, results });
  } catch (e) {
    console.error('Import all sheets error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── Excel Import (single scenario) ───────────────────────────────────────────
app.post('/api/scenarios/:id/import', async (req, res) => {
  const sid = parseInt(req.params.id);
  const { data: b64, updateName, sheetName } = req.body;
  if (!b64) return res.status(400).json({ error: 'data required' });
  try {
    const allSheets = parseAllSheets(b64);
    const sheet = sheetName
      ? allSheets.find(s => s.sheetName === sheetName)
      : allSheets[0];
    if (!sheet)       return res.status(400).json({ error: '시트를 찾을 수 없습니다' });
    if (sheet.error)  return res.status(400).json({ error: sheet.error });
    if (updateName && sheet.titleText) {
      await q('UPDATE scenarios SET name=? WHERE id=?', [sheet.titleText, sid]);
    }
    await bulkInsert(sid, sheet.toSave, null);
    res.json({ ok: true, rows: sheet.toSave.length, title: sheet.titleText });
  } catch (e) {
    console.error('Import error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── Excel Export (screenshot format) ─────────────────────────────────────────
// Row 0: scenario title (merged across all columns)
// Row 1: column headers
// Rows 2+: data, with step cell merged vertically for parent+children
app.get('/api/scenarios/:id/export', async (req, res) => {
  try {
    const [scList] = await pool.execute('SELECT * FROM scenarios WHERE id=?', [req.params.id]);
    if (!scList.length) return res.status(404).json({ error: 'not found' });
    const scenario = scList[0];

    const rows = await q(
      'SELECT * FROM ivr_rows WHERE scenario_id=? ORDER BY step_order, id', [req.params.id]
    );

    const topRows = rows.filter(r => !r.parent_id).sort((a, b) => a.step_order - b.step_order);

    // 컬럼 구성: A=단계번호, B=단계명, C=조건, D=TO-BE(멘트), E=입력값, F=대표발화, G=다음단계, H=변수저장, I=확인필요
    // 인덱스:       0         1        2       3                4          5             6           7            8
    const HEADERS = ['단계', '단계명', '조건', 'TO-BE', '입력값', '대표발화', '다음 단계', '변수 저장', '확인필요'];
    const NCOLS = HEADERS.length;

    const aoa = [];
    const merges = [];

    // 행 1: 빈 행
    aoa.push(Array(NCOLS).fill(''));
    // 행 2: 제목 (병합)
    aoa.push([scenario.name, ...Array(NCOLS - 1).fill('')]);
    merges.push({ s: { r: 1, c: 0 }, e: { r: 1, c: NCOLS - 1 } });
    // 행 3: 빈 행
    aoa.push(Array(NCOLS).fill(''));
    // 행 4: 헤더
    aoa.push([...HEADERS]);
    const HEADER_R = 3; // 0-based

    // 스타일 정의
    const titleStyle = {
      font: { bold: true, sz: 16, color: { rgb: '1E3A5F' } },
      alignment: { horizontal: 'center', vertical: 'center' },
    };
    const headerStyle = {
      fill: { patternType: 'solid', fgColor: { rgb: 'D9D9D9' } },
      font: { bold: true, sz: 10 },
      alignment: { horizontal: 'center', vertical: 'center', wrapText: true },
      border: {
        top: { style: 'thin', color: { rgb: '999999' } },
        bottom: { style: 'thin', color: { rgb: '999999' } },
        left: { style: 'thin', color: { rgb: '999999' } },
        right: { style: 'thin', color: { rgb: '999999' } },
      }
    };
    const parentStyle = {
      alignment: { vertical: 'center', wrapText: true },
      border: {
        top: { style: 'thin', color: { rgb: 'CCCCCC' } },
        bottom: { style: 'thin', color: { rgb: 'CCCCCC' } },
        left: { style: 'thin', color: { rgb: 'CCCCCC' } },
        right: { style: 'thin', color: { rgb: 'CCCCCC' } },
      }
    };
    const childStyle = {
      fill: { patternType: 'solid', fgColor: { rgb: 'F2F2F2' } },
      alignment: { vertical: 'center', wrapText: true },
      border: {
        top: { style: 'thin', color: { rgb: 'CCCCCC' } },
        bottom: { style: 'thin', color: { rgb: 'CCCCCC' } },
        left: { style: 'thin', color: { rgb: 'CCCCCC' } },
        right: { style: 'thin', color: { rgb: 'CCCCCC' } },
      }
    };
    const centerStyle = s => ({ ...s, alignment: { ...s.alignment, horizontal: 'center' } });

    topRows.forEach(parent => {
      const children = rows.filter(r => r.parent_id === parent.id)
                           .sort((a, b) => a.step_order - b.step_order);
      const groupSize = 1 + children.length;
      const startR = aoa.length;

      // 메인행: A=단계번호, B=단계명, C=조건, D=멘트, E=입력값, F=대표발화, G=다음단계, H=변수저장, I=확인
      aoa.push([
        parent.step_label    || '',
        parent.step_name     || '',
        parent.condition     || '',
        parent.ment          || '',
        parent.input_value   || '',
        parent.guide_type    || '',
        parent.next_step     || '',
        parent.variable_setting || '',
        parent.note          || '',
      ]);

      // 단계명(B열)만 자식들과 수직 병합 — 단계번호(A열)는 각 행마다 표시
      if (groupSize > 1) {
        merges.push({ s: { r: startR, c: 1 }, e: { r: startR + groupSize - 1, c: 1 } }); // 단계명
      }

      children.forEach(child => {
        aoa.push([
          child.step_label    || '',     // 단계번호: 서브 단계의 label 표시
          '',                            // 단계명 (병합)
          child.condition     || '',
          child.ment          || '',
          child.input_value   || '',
          child.guide_type    || '',
          child.next_step     || '',
          child.variable_setting || '',
          child.note          || '',
        ]);
      });
    });

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!merges'] = merges;
    ws['!cols'] = [
      { wch: 10 }, // 단계
      { wch: 14 }, // 단계명
      { wch: 18 }, // 조건
      { wch: 45 }, // TO-BE
      { wch: 12 }, // 입력값
      { wch: 14 }, // 대표발화
      { wch: 14 }, // 다음단계
      { wch: 28 }, // 변수저장
      { wch: 22 }, // 확인필요
    ];

    // 행 높이
    ws['!rows'] = [];
    ws['!rows'][1] = { hpt: 32 }; // 제목행
    ws['!rows'][HEADER_R] = { hpt: 24 }; // 헤더행

    // 셀 스타일 적용
    const setStyle = (r, c, style) => {
      const addr = XLSX.utils.encode_cell({ r, c });
      if (!ws[addr]) ws[addr] = { v: '', t: 's' };
      ws[addr].s = style;
    };

    // 제목 스타일
    setStyle(1, 0, titleStyle);

    // 헤더 스타일
    for (let c = 0; c < NCOLS; c++) setStyle(HEADER_R, c, headerStyle);

    // 데이터 스타일
    let dataR = HEADER_R + 1;
    topRows.forEach(parent => {
      const children = rows.filter(r => r.parent_id === parent.id);
      for (let c = 0; c < NCOLS; c++) {
        setStyle(dataR, c, c <= 1 ? centerStyle(parentStyle) : parentStyle);
      }
      dataR++;
      children.sort((a, b) => a.step_order - b.step_order).forEach(() => {
        for (let c = 0; c < NCOLS; c++) {
          setStyle(dataR, c, c <= 1 ? centerStyle(childStyle) : childStyle);
        }
        dataR++;
      });
    });

    XLSX.utils.book_append_sheet(wb, ws, scenario.name.substring(0, 31));
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });

    const fn = encodeURIComponent(`${scenario.name}_IVR시나리오.xlsx`);
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${fn}`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buf);
  } catch (e) { console.error('Export error:', e); res.status(500).json({ error: e.message }); }
});

// ── WAV Files ─────────────────────────────────────────────────────────────────
async function ensureWavTable() {
  await q(`CREATE TABLE IF NOT EXISTS wav_files (
    id INT AUTO_INCREMENT PRIMARY KEY,
    sort_order INT DEFAULT 0,
    filename VARCHAR(255) NOT NULL,
    ment TEXT,
    version VARCHAR(50) DEFAULT '',
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
}
ensureWavTable().catch(e => console.error('wav_files table error:', e.message));

app.get('/api/wav-files', async (req, res) => {
  try { res.json(await q('SELECT * FROM wav_files ORDER BY sort_order, id')); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/wav-files', async (req, res) => {
  const { filename, ment = '', version = '', sort_order = 0 } = req.body;
  if (!filename) return res.status(400).json({ error: 'filename required' });
  try {
    const [r] = await pool.execute(
      'INSERT INTO wav_files (sort_order, filename, ment, version) VALUES (?,?,?,?)',
      [sort_order, filename, ment, version]
    );
    res.json({ id: r.insertId, sort_order, filename, ment, version });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/wav-files/:id', async (req, res) => {
  const { filename, ment, version, sort_order } = req.body;
  try {
    await q('UPDATE wav_files SET sort_order=?,filename=?,ment=?,version=?,updated_at=NOW() WHERE id=?',
      [sort_order, filename, ment, version, req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/wav-files/:id', async (req, res) => {
  try { await q('DELETE FROM wav_files WHERE id=?', [req.params.id]); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Bulk upsert from Excel
app.post('/api/wav-files/bulk', async (req, res) => {
  const { rows } = req.body;
  if (!Array.isArray(rows)) return res.status(400).json({ error: 'rows required' });
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.execute('DELETE FROM wav_files');
    for (const r of rows) {
      await conn.execute(
        'INSERT INTO wav_files (sort_order, filename, ment, version) VALUES (?,?,?,?)',
        [r.sort_order || 0, r.filename || '', r.ment || '', r.version || '']
      );
    }
    await conn.commit();
    res.json({ ok: true, count: rows.length });
  } catch (e) {
    await conn.rollback();
    res.status(500).json({ error: e.message });
  } finally { conn.release(); }
});

// Sample Excel download
app.get('/api/wav-files/sample-excel', (req, res) => {
  const aoa = [
    ['순서', '파일명', '멘트', '버전'],
    [1, 'greeting.wav', '안녕하세요, 고객센터입니다.', 'v1.0'],
    [2, 'menu_main.wav', '업무를 선택해주세요.', 'v1.0'],
    [3, 'input_retry.wav', '다시 입력해주세요.', 'v1.1'],
  ];
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws['!cols'] = [{ wch: 6 }, { wch: 30 }, { wch: 50 }, { wch: 10 }];
  XLSX.utils.book_append_sheet(wb, ws, 'WAV파일목록');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent('WAV파일목록_샘플.xlsx')}`);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(buf);
});

// Excel import for wav-files
app.post('/api/wav-files/import-excel', async (req, res) => {
  const { data: b64 } = req.body;
  if (!b64) return res.status(400).json({ error: 'data required' });
  try {
    const buf = Buffer.from(b64, 'base64');
    const wb  = XLSX.read(buf, { type: 'buffer' });
    const ws  = wb.Sheets[wb.SheetNames[0]];
    const raw = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
    if (raw.length < 2) return res.status(400).json({ error: '데이터가 없습니다' });
    // Detect header row
    const norm = s => String(s || '').trim().toLowerCase().replace(/\s+/g, '');
    let headerIdx = 0;
    for (let i = 0; i < Math.min(raw.length, 5); i++) {
      if (raw[i].some(c => norm(c).includes('파일') || norm(c).includes('filename'))) {
        headerIdx = i; break;
      }
    }
    const headers = raw[headerIdx].map(norm);
    const COL = {};
    headers.forEach((h, i) => {
      if (h.includes('순서') || h === 'no' || h === 'order') COL.sort_order = i;
      else if (h.includes('파일') || h.includes('filename'))  COL.filename = i;
      else if (h.includes('멘트') || h.includes('ment'))      COL.ment = i;
      else if (h.includes('버전') || h.includes('version'))   COL.version = i;
    });
    if (COL.filename === undefined) return res.status(400).json({ error: '파일명 컬럼을 찾을 수 없습니다' });
    const rows = [];
    for (let i = headerIdx + 1; i < raw.length; i++) {
      const r = raw[i];
      const filename = String(r[COL.filename] || '').trim();
      if (!filename) continue;
      rows.push({
        sort_order: parseInt(r[COL.sort_order]) || i,
        filename,
        ment: String(r[COL.ment] || '').trim(),
        version: String(r[COL.version] || '').trim(),
      });
    }
    res.json({ rows, count: rows.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

server.listen(PORT, () => console.log(`IVR Designer → http://localhost:${PORT}  (MySQL)`));
