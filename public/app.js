/* ── State ──────────────────────────────────────────────────────────────────── */
const API = '';
let currentUser = null;   // { id, username, displayName, isAdmin }
let _ws = null;
let _wsSessionId = null;
let currentScenarioId = null;
let rows = [];
let nextTempId = -1;   // negative = unsaved temp
let undoStack = [];
let redoStack = [];
let ctxTargetRowId = null;
let autoSaveTimer = null;
let isDirty = false;

// Condition builder state
let condBuilder = {
  rowId: null,   // which row's condition we're editing
  cellEl: null,   // the contenteditable div in the table cell
};

const COND_OPS = ['=', '!=', '>', '<', '>=', '<='];
const COND_FUNS = ['없음', 'LEN'];

const ROW_TYPES = [
  {value: 'normal', label: '일반'},
  {value: 'start', label: '시작'},
  {value: 'end', label: '종료'},
  {value: 'menu', label: '메뉴'},
  {value: 'transfer', label: '호전환'},
  {value: 'error', label: '오류'},
  {value: 'api', label: 'API'},
  {value: 'var_set', label: '변수설정'},
];

function getMentPlaceholder(rowType) {
  if (rowType === 'api') return 'API명...';
  return '멘트 입력...';
}

const GUIDE_TYPES = [
  {value: '', label: '유형 선택'},
  {value: '안내하기', label: '안내하기'},
  {value: '음성', label: '음성'},
  {value: 'DTMF', label: 'DTMF'},
  {value: '멀티모달', label: '멀티모달'},
];

const GUIDE_BADGE_STYLES = {
  '안내하기': {bg: '#dbeafe', color: '#1d4ed8', border: '#93c5fd'},
  '음성': {bg: '#dcfce7', color: '#15803d', border: '#86efac'},
  'DTMF': {bg: '#fef9c3', color: '#a16207', border: '#fde047'},
  '멀티모달': {bg: '#f3e8ff', color: '#7e22ce', border: '#d8b4fe'},
};

function updateGuideBadgeStyle(sel, guideType) {
  const s = GUIDE_BADGE_STYLES[guideType] || {bg: '#f1f5f9', color: '#64748b', border: '#e2e8f0'};
  sel.style.background = s.bg;
  sel.style.color = s.color;
  sel.style.borderColor = s.border;
}

/* ── Init ───────────────────────────────────────────────────────────────────── */
window.addEventListener('DOMContentLoaded', async () => {
  // 로그인 체크
  try {
    const res = await fetch('/api/auth/me', {credentials: 'include'});
    if (!res.ok) {
      window.location.href = '/login.html';
      return;
    }
    currentUser = await res.json();
  } catch (_) {
    window.location.href = '/login.html';
    return;
  }

  // 현재 사용자 배지
  const badge = document.getElementById('currentUserBadge');
  if (badge) badge.textContent = `${currentUser.displayName || currentUser.username} 님`;
  if (currentUser.isAdmin) {
    const btn = document.getElementById('btnUserMgmt');
    if (btn) btn.style.display = '';
  }

  initWebSocket();
  loadScenarioList();
  document.addEventListener('click', closeContextMenu);
  document.addEventListener('keydown', handleKeyDown);
  addToastContainer();
});

function addToastContainer() {
  const div = document.createElement('div');
  div.className = 'toast-container';
  div.id = 'toastContainer';
  document.body.appendChild(div);
}

/* ── Auth ───────────────────────────────────────────────────────────────────── */
async function doLogout() {
  await fetch('/api/auth/logout', {method: 'POST', credentials: 'include'});
  window.location.href = '/login.html';
}

/* ── WebSocket Presence ──────────────────────────────────────────────────────── */
function initWebSocket() {
  _wsSessionId = Math.random().toString(36).slice(2);
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  _ws = new WebSocket(`${proto}://${location.host}`);
  _ws.onopen = () => {
    _ws.send(JSON.stringify({
      type: 'init', sessionId: _wsSessionId,
      userId: currentUser.id, username: currentUser.displayName || currentUser.username
    }));
  };
  _ws.onmessage = e => {
    const msg = JSON.parse(e.data);
    if (msg.type === 'presence') renderPresence(msg.users);
  };
  _ws.onclose = () => setTimeout(initWebSocket, 3000);
}

function wsFocus(stepLabel) {
  if (!_ws || _ws.readyState !== WebSocket.OPEN) return;
  const sc = document.getElementById('mainHeaderTitle')?.textContent || '';
  _ws.send(JSON.stringify({
    type: 'focus', sessionId: _wsSessionId,
    scenarioId: currentScenarioId, scenarioName: sc, stepLabel: stepLabel || null
  }));
}

function renderPresence(users) {
  const container = document.getElementById('presenceUsers');
  if (!container) return;
  container.innerHTML = '';
  users.forEach(u => {
    const chip = document.createElement('div');
    chip.className = 'presence-chip' + (u.userId === currentUser?.id ? ' presence-me' : '');
    chip.title = u.scenarioName ? `${u.scenarioName}${u.stepLabel ? ' > ' + u.stepLabel : ''}` : '대기 중';

    const avatar = document.createElement('span');
    avatar.className = 'presence-avatar';
    avatar.textContent = (u.username || '?')[0].toUpperCase();

    const info = document.createElement('div');
    info.className = 'presence-info';
    const name = document.createElement('span');
    name.className = 'presence-name';
    name.textContent = u.username;
    const loc = document.createElement('span');
    loc.className = 'presence-loc';
    loc.textContent = u.scenarioName ? `${u.scenarioName}${u.stepLabel ? ' · ' + u.stepLabel : ''}` : '대기 중';
    info.append(name, loc);

    chip.append(avatar, info);

    // 따라가기 버튼 (다른 사용자이고 시나리오가 있을 때)
    if (u.userId !== currentUser?.id && u.scenarioId) {
      const followBtn = document.createElement('button');
      followBtn.className = 'presence-follow-btn';
      followBtn.textContent = '따라가기';
      followBtn.onclick = () => followUser(u);
      chip.appendChild(followBtn);
    }
    container.appendChild(chip);
  });
}

async function followUser(u) {
  if (!u.scenarioId) return;

  // 다른 시나리오면 먼저 이동
  if (currentScenarioId !== u.scenarioId) {
    const sel = document.getElementById('scenarioSelect');
    sel.value = u.scenarioId;
    await loadScenario();
  }

  // 단계 스크롤
  if (u.stepLabel) {
    scrollToStepLabel(u.stepLabel);
  }
}

function scrollToStepLabel(label) {
  // rows 배열 기준으로 해당 step_label 을 가진 행 찾아 스크롤
  const target = rows.find(r => r.step_label === label || r.step_name === label);
  if (!target) return;
  const tr = document.querySelector(`tr[data-id="${target.id}"]`);
  if (!tr) return;
  tr.scrollIntoView({behavior: 'smooth', block: 'center'});
  tr.classList.add('row-highlight');
  setTimeout(() => tr.classList.remove('row-highlight'), 2000);
}

/* ── User Management ─────────────────────────────────────────────────────────── */
function showUserMgmt() {
  loadUserList();
  document.getElementById('userMgmtModal').classList.add('active');
}

function closeUserMgmt(e) {
  if (e && e.target !== document.getElementById('userMgmtModal')) return;
  document.getElementById('userMgmtModal').classList.remove('active');
}

function showAddUserForm() {
  document.getElementById('addUserForm').style.display = '';
}

function hideAddUserForm() {
  document.getElementById('addUserForm').style.display = 'none';
}

async function loadUserList() {
  const tbody = document.getElementById('userTableBody');
  tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;color:#868e96">불러오는 중...</td></tr>';
  const res = await fetch('/api/users', {credentials: 'include'});
  if (!res.ok) return;
  const users = await res.json();
  tbody.innerHTML = '';
  users.forEach(u => {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${u.username}</td>
      <td><span class="user-edit-name" data-uid="${u.id}">${u.display_name || ''}</span></td>
      <td>${u.is_admin ? '<span class="badge-admin">관리자</span>' : '일반'}</td>
      <td style="font-size:11px;color:#868e96">${u.last_login ? new Date(u.last_login).toLocaleString('ko-KR') : '-'}</td>
      <td>
        <button class="btn btn-xs btn-outline" onclick="editUser(${u.id}, '${u.display_name || ''}', ${u.is_admin})">수정</button>
        <button class="btn btn-xs btn-danger-outline" onclick="deleteUser(${u.id})">삭제</button>
      </td>`;
    tbody.appendChild(tr);
  });
}

async function createUser() {
  const username = document.getElementById('newUsername').value.trim();
  const displayName = document.getElementById('newDisplayName').value.trim();
  const password = document.getElementById('newPassword').value;
  const isAdmin = document.getElementById('newIsAdmin').checked;
  if (!username || !password) {
    toast('아이디와 비밀번호를 입력해주세요', 'error');
    return;
  }
  const res = await fetch('/api/users', {
    method: 'POST', credentials: 'include',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({username, password, display_name: displayName, is_admin: isAdmin})
  });
  const data = await res.json();
  if (!res.ok) {
    toast(data.error || '사용자 생성 실패', 'error');
    return;
  }
  toast('사용자가 추가되었습니다', 'success');
  ['newUsername', 'newDisplayName', 'newPassword'].forEach(id => document.getElementById(id).value = '');
  document.getElementById('newIsAdmin').checked = false;
  hideAddUserForm();
  loadUserList();
}

async function editUser(id, displayName, isAdmin) {
  const newName = prompt('이름을 입력하세요:', displayName);
  if (newName === null) return;
  const newPw = prompt('새 비밀번호 (변경 없으면 빈칸):');
  if (newPw === null) return;
  const newAdmin = confirm('관리자 권한을 부여하시겠습니까?');
  const body = {display_name: newName, is_admin: newAdmin};
  if (newPw) body.password = newPw;
  const res = await fetch(`/api/users/${id}`, {
    method: 'PUT', credentials: 'include',
    headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)
  });
  if (res.ok) {
    toast('수정되었습니다', 'success');
    loadUserList();
  } else {
    const d = await res.json();
    toast(d.error || '수정 실패', 'error');
  }
}

async function deleteUser(id) {
  if (!confirm('이 사용자를 삭제하시겠습니까?')) return;
  const res = await fetch(`/api/users/${id}`, {method: 'DELETE', credentials: 'include'});
  if (res.ok) {
    toast('삭제되었습니다', 'success');
    loadUserList();
  } else {
    const d = await res.json();
    toast(d.error || '삭제 실패', 'error');
  }
}

/* ── Group Manager Modal ─────────────────────────────────────────────────────── */
let _allScenarios = [];  // 그룹 관리에서 사용

async function showGroupManager() {
  document.getElementById('groupManagerModal').classList.add('active');
  await refreshGroupManager();
}

function closeGroupManager(e) {
  if (e && e.target !== document.getElementById('groupManagerModal')) return;
  document.getElementById('groupManagerModal').classList.remove('active');
}

async function refreshGroupManager() {
  // 사이트 드롭다운 채우기
  const siteSel = document.getElementById('groupMgrSiteSel');
  siteSel.innerHTML = '<option value="">미분류</option>';
  _sites.forEach(s => {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = s.name;
    siteSel.appendChild(opt);
  });

  // 최신 그룹/시나리오 가져오기
  const [grpRes, scRes] = await Promise.all([
    fetch(`${API}/api/groups`, {credentials: 'include'}),
    fetch(`${API}/api/scenarios`, {credentials: 'include'}),
  ]);
  _groups = await grpRes.json();
  _allScenarios = await scRes.json();

  renderGroupMgrTree();
}

function renderGroupMgrTree() {
  const tree = document.getElementById('groupMgrTree');
  tree.innerHTML = '';

  function makeTreeGroup(siteId, siteName) {
    const siteEl = document.createElement('div');
    siteEl.className = 'gmgr-site';

    const siteHdr = document.createElement('div');
    siteHdr.className = 'gmgr-site-hdr';
    siteHdr.textContent = siteName;
    siteEl.appendChild(siteHdr);

    const siteGroups = _groups.filter(g => g.site_id === siteId)
        .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);

    siteGroups.forEach(g => {
      const gEl = document.createElement('div');
      gEl.className = 'gmgr-group';

      const gHdr = document.createElement('div');
      gHdr.className = 'gmgr-group-hdr';
      gHdr.onclick = () => loadGroupScenarios(g.id, g.name);

      const gName = document.createElement('span');
      gName.className = 'gmgr-group-name';
      gName.textContent = g.name;

      const gActs = document.createElement('span');
      gActs.className = 'gmgr-group-acts';

      const editBtn = document.createElement('button');
      editBtn.className = 'gmgr-btn';
      editBtn.textContent = '✏';
      editBtn.title = '이름 변경';
      editBtn.onclick = async e => {
        e.stopPropagation();
        const nm = prompt('그룹 이름 변경:', g.name);
        if (!nm?.trim() || nm.trim() === g.name) return;
        await fetch(`${API}/api/groups/${g.id}`, {
          method: 'PUT', credentials: 'include',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({name: nm.trim(), sort_order: g.sort_order, site_id: g.site_id})
        });
        await loadScenarioList();
        await refreshGroupManager();
      };

      const delBtn = document.createElement('button');
      delBtn.className = 'gmgr-btn gmgr-btn-del';
      delBtn.textContent = '✕';
      delBtn.title = '그룹 삭제';
      delBtn.onclick = async e => {
        e.stopPropagation();
        if (!confirm(`'${g.name}' 그룹을 삭제하시겠습니까?\n시나리오는 미분류로 이동됩니다.`)) return;
        await fetch(`${API}/api/groups/${g.id}`, {method: 'DELETE', credentials: 'include'});
        await loadScenarioList();
        await refreshGroupManager();
        document.getElementById('groupMgrScenarios').innerHTML = '<div class="group-mgr-empty">← 왼쪽에서 그룹을 선택하세요</div>';
        document.getElementById('groupMgrRightTitle').textContent = '그룹을 선택하면 시나리오를 이동할 수 있습니다';
      };

      gActs.append(editBtn, delBtn);
      gHdr.append(gName, gActs);
      gEl.appendChild(gHdr);
      siteEl.appendChild(gEl);
    });

    tree.appendChild(siteEl);
  }

  // 사이트별 + 미분류
  _sites.forEach(s => makeTreeGroup(s.id, s.name));
  makeTreeGroup(null, '(미분류)');
}

function loadGroupScenarios(groupId, groupName) {
  const container = document.getElementById('groupMgrScenarios');
  const title = document.getElementById('groupMgrRightTitle');
  title.textContent = `📁 ${groupName}`;
  container.innerHTML = '';

  const inGroup = _allScenarios.filter(s => s.group_id === groupId);
  const notInGroup = _allScenarios.filter(s => s.group_id !== groupId);

  if (!inGroup.length && !notInGroup.length) {
    container.innerHTML = '<div class="group-mgr-empty">시나리오가 없습니다</div>';
    return;
  }

  function makeScenarioRow(s, inCurrent) {
    const row = document.createElement('div');
    row.className = 'gmgr-sc-row' + (inCurrent ? ' gmgr-sc-in' : '');

    const name = document.createElement('span');
    name.className = 'gmgr-sc-name';
    name.textContent = s.name;

    const siteName = _sites.find(st => st.id === s.site_id)?.name || '미분류';
    const loc = document.createElement('span');
    loc.className = 'gmgr-sc-loc';
    loc.textContent = siteName;

    const btn = document.createElement('button');
    btn.className = inCurrent ? 'btn btn-xs btn-danger-outline' : 'btn btn-xs btn-primary';
    btn.textContent = inCurrent ? '제거' : '추가';
    btn.onclick = async () => {
      const newGroupId = inCurrent ? null : groupId;
      const grp = _groups.find(g => g.id === groupId);
      await fetch(`${API}/api/scenarios/${s.id}`, {
        method: 'PUT', credentials: 'include',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          name: s.name,
          description: s.description || '',
          site_id: s.site_id,
          group_id: newGroupId
        })
      });
      await loadScenarioList();
      await refreshGroupManager();
      loadGroupScenarios(groupId, groupName);
    };

    row.append(name, loc, btn);
    return row;
  }

  if (inGroup.length) {
    const sec = document.createElement('div');
    sec.className = 'gmgr-section-label';
    sec.textContent = '이 그룹의 시나리오';
    container.appendChild(sec);
    inGroup.forEach(s => container.appendChild(makeScenarioRow(s, true)));
  }

  if (notInGroup.length) {
    const sec = document.createElement('div');
    sec.className = 'gmgr-section-label';
    sec.textContent = '다른 시나리오 (추가 가능)';
    container.appendChild(sec);
    notInGroup.forEach(s => container.appendChild(makeScenarioRow(s, false)));
  }
}

async function groupMgrAddGroup() {
  const name = document.getElementById('groupMgrNewName').value.trim();
  const siteId = document.getElementById('groupMgrSiteSel').value;
  if (!name) {
    toast('그룹 이름을 입력하세요', 'error');
    return;
  }
  const res = await fetch(`${API}/api/groups`, {
    method: 'POST', credentials: 'include',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({site_id: siteId || null, name})
  });
  if (res.ok) {
    document.getElementById('groupMgrNewName').value = '';
    await loadScenarioList();
    await refreshGroupManager();
    toast(`'${name}' 그룹이 추가되었습니다`, 'success');
  } else {
    const d = await res.json();
    toast(d.error || '추가 실패', 'error');
  }
}

/* ── Move Scenario Modal ─────────────────────────────────────────────────────── */
let _moveScenarioId = null;

function openMoveScenarioModal(scenarioId, scenarioName, currentSiteId, currentGroupId) {
  _moveScenarioId = scenarioId;
  document.getElementById('moveScenarioName').textContent = `📋 ${scenarioName}`;

  const siteSel = document.getElementById('moveScenarioSiteSel');
  siteSel.innerHTML = '<option value="">미분류</option>';
  _sites.forEach(s => {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = s.name;
    if (s.id === currentSiteId) opt.selected = true;
    siteSel.appendChild(opt);
  });

  const groupSel = document.getElementById('moveScenarioGroupSel');
  groupSel.innerHTML = '<option value="">(그룹 없음)</option>';
  const siteGroups = _groups.filter(g => g.site_id === (currentSiteId || null));
  siteGroups.forEach(g => {
    const opt = document.createElement('option');
    opt.value = g.id;
    opt.textContent = g.name;
    if (g.id === currentGroupId) opt.selected = true;
    groupSel.appendChild(opt);
  });

  document.getElementById('moveScenarioModal').classList.add('active');
}

function onMoveSiteChange() {
  const siteId = document.getElementById('moveScenarioSiteSel').value;
  const groupSel = document.getElementById('moveScenarioGroupSel');
  groupSel.innerHTML = '<option value="">(그룹 없음)</option>';
  _groups.filter(g => g.site_id === (siteId ? parseInt(siteId) : null)).forEach(g => {
    const opt = document.createElement('option');
    opt.value = g.id;
    opt.textContent = g.name;
    groupSel.appendChild(opt);
  });
}

function closeMoveScenarioModal(e) {
  if (e && e.target !== document.getElementById('moveScenarioModal')) return;
  document.getElementById('moveScenarioModal').classList.remove('active');
  _moveScenarioId = null;
}

async function confirmMoveScenario() {
  if (!_moveScenarioId) return;
  const siteId = document.getElementById('moveScenarioSiteSel').value;
  const groupId = document.getElementById('moveScenarioGroupSel').value;
  const sc = _allScenarios.find(s => s.id === _moveScenarioId) ||
      {name: '', description: ''};

  const res = await fetch(`${API}/api/scenarios/${_moveScenarioId}`, {
    method: 'PUT', credentials: 'include',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({
      name: sc.name, description: sc.description || '',
      site_id: siteId ? parseInt(siteId) : null,
      group_id: groupId ? parseInt(groupId) : null
    })
  });
  if (res.ok) {
    document.getElementById('moveScenarioModal').classList.remove('active');
    _moveScenarioId = null;
    await loadScenarioList();
    toast('이동되었습니다', 'success');
  } else {
    const d = await res.json();
    toast(d.error || '이동 실패', 'error');
  }
}

/* ── Change History ──────────────────────────────────────────────────────────── */
async function showHistoryModal() {
  if (!currentScenarioId) return;
  document.getElementById('historyModal').classList.add('active');
  const sc = _allScenarios.find(s => s.id === parseInt(currentScenarioId));
  document.getElementById('historyScenarioName').textContent = sc ? sc.name : '';
  const tbody = document.getElementById('historyTableBody');
  tbody.innerHTML = '<tr><td colspan="4" style="text-align:center;color:#868e96;padding:20px">불러오는 중...</td></tr>';
  const res = await fetch(`/api/scenarios/${currentScenarioId}/history`, {credentials: 'include'});
  if (!res.ok) return;
  const history = await res.json();
  tbody.innerHTML = '';
  if (!history.length) {
    tbody.innerHTML = '<tr><td colspan="4" style="text-align:center;color:#868e96;padding:32px">수정 이력이 없습니다</td></tr>';
    return;
  }
  history.forEach(h => {
    const tr = document.createElement('tr');
    const lines = (h.summary || '').split('\n').filter(Boolean);
    const summaryHtml = lines.length > 1
        ? `<div class="history-summary-main">${escapeHtml(lines[0])}</div>` +
        `<div class="history-summary-detail">${lines.slice(1).map(l => escapeHtml(l)).join('<br>')}</div>`
        : escapeHtml(h.summary || '-');
    tr.innerHTML = `
      <td class="history-td-date">${new Date(h.changed_at).toLocaleString('ko-KR')}</td>
      <td class="history-td-user"><span class="history-user-chip">${escapeHtml(h.display_name || h.username || '')}</span></td>
      <td><span class="history-action-badge action-${h.action}">${h.action}</span></td>
      <td class="history-td-summary">${summaryHtml}</td>`;
    tbody.appendChild(tr);
  });
}

function closeHistoryModal(e) {
  if (e && e.target !== document.getElementById('historyModal')) return;
  document.getElementById('historyModal').classList.remove('active');
}

function escapeHtml(str) {
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/* ── Keyboard ───────────────────────────────────────────────────────────────── */
function handleKeyDown(e) {
  if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !e.shiftKey) {
    e.preventDefault();
    undoAction();
  }
  if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || (e.key === 'z' && e.shiftKey))) {
    e.preventDefault();
    redoAction();
  }
  if ((e.ctrlKey || e.metaKey) && e.key === 's') {
    e.preventDefault();
    saveAll();
  }
}

/* ── Toast / Status ─────────────────────────────────────────────────────────── */
function toast(msg, type = '', duration = 2500) {
  const c = document.getElementById('toastContainer');
  const t = document.createElement('div');
  t.className = `toast ${type}`;
  t.textContent = msg;
  c.appendChild(t);
  setTimeout(() => {
    t.style.opacity = '0';
    t.style.transition = 'opacity .3s';
    setTimeout(() => t.remove(), 300);
  }, duration);
}

function setStatus(msg) {
  document.getElementById('statusMsg').textContent = msg;
}

/* ── Step Helpers ───────────────────────────────────────────────────────────── */
function getTopRows() {
  return rows.filter(r => !r.parent_id).sort((a, b) => a.step_order - b.step_order);
}

function getSubRows(parentId) {
  return rows.filter(r => r.parent_id === parentId).sort((a, b) => a.step_order - b.step_order);
}

function getRowById(id) {
  return rows.find(r => r.id === id);
}

function computeStepLabel(row) {
  // Prefer an explicitly set step_label (e.g. from Excel import: "0-1")
  if (row.step_label && row.step_label.trim()) return row.step_label.trim();

  if (!row.parent_id) {
    const idx = getTopRows().findIndex(r => r.id === row.id);
    return idx >= 0 ? `${idx + 1}단계` : '?단계';
  } else {
    const parent = getRowById(row.parent_id);
    const parentNum = parent ? computeStepLabel(parent).replace('단계', '') : '?';
    const subIdx = getSubRows(row.parent_id).findIndex(r => r.id === row.id);
    return subIdx >= 0 ? `${parentNum}-${subIdx + 1}` : '?-?';
  }
}

// Returns [{label, rowId}] for all rows — used to populate 다음단계 dropdown
function getStepOptions() {
  const opts = [];
  getTopRows().forEach(r => {
    opts.push({label: computeStepLabel(r), rowId: r.id});
    getSubRows(r.id).forEach(s => opts.push({label: computeStepLabel(s), rowId: s.id}));
  });
  return opts;
}

/* ── Undo / Redo ────────────────────────────────────────────────────────────── */
function pushUndo() {
  undoStack.push(JSON.stringify(rows));
  if (undoStack.length > 50) undoStack.shift();
  redoStack = [];
  isDirty = true;
  scheduleAutoSave();
}

function undoAction() {
  if (!undoStack.length) {
    toast('더 이상 되돌릴 수 없습니다');
    return;
  }
  redoStack.push(JSON.stringify(rows));
  rows = JSON.parse(undoStack.pop());
  renderTable();
  isDirty = true;
  scheduleAutoSave();
  toast('실행 취소');
}

function redoAction() {
  if (!redoStack.length) {
    toast('다시 실행할 내용이 없습니다');
    return;
  }
  undoStack.push(JSON.stringify(rows));
  rows = JSON.parse(redoStack.pop());
  renderTable();
  isDirty = true;
  scheduleAutoSave();
  toast('다시 실행');
}

/* ── Site state ──────────────────────────────────────────────────────────────── */
let _sites = [];
let _groups = [];
let _newScenarioSiteId = null;  // site pre-selected when opening new scenario modal

/* ── Sidebar ─────────────────────────────────────────────────────────────────── */
function renderSidebar(sites, groups, scenarios) {
  const nav = document.getElementById('sidebarNav');
  if (!nav) return;

  // 렌더 전 collapsed 상태 저장
  const collapsedSites = new Set();
  const collapsedGroups = new Set();
  nav.querySelectorAll('.nav-site-group.nav-site-collapsed').forEach(el => collapsedSites.add(el.dataset.siteId));
  nav.querySelectorAll('.nav-group-block.nav-group-collapsed').forEach(el => collapsedGroups.add(el.dataset.groupId));
  const isFirstRender = nav.innerHTML === '';

  nav.innerHTML = '';

  // ── 시나리오 아이템 ──────────────────────────────────────
  function buildScenarioItem(s) {
    const wrap = document.createElement('div');
    wrap.className = 'nav-scenario-wrap';
    wrap.dataset.scenarioId = s.id;

    const item = document.createElement('div');
    item.className = 'nav-item nav-item-indented' + (s.id === currentScenarioId ? ' active' : '');
    item.dataset.scenarioId = s.id;
    item.dataset.scenarioName = s.name.toLowerCase();
    item.onclick = () => {
      if (s.id === currentScenarioId) {
        // 이미 열린 시나리오 — 트리 토글
        const existing = wrap.querySelector('.nav-tree');
        if (existing) {
          existing.remove();
        } else {
          const treeEl = buildScenarioTree();
          if (treeEl) wrap.appendChild(treeEl);
        }
      } else {
        selectScenarioFromSidebar(s.id);
      }
    };

    const icon = document.createElement('span');
    icon.className = 'nav-icon';
    icon.textContent = '📋';
    const name = document.createElement('span');
    name.className = 'nav-name';
    name.textContent = s.name;

    const menuBtn = document.createElement('button');
    menuBtn.className = 'nav-scenario-menu-btn';
    menuBtn.textContent = '⋯';
    menuBtn.title = '이동 / 관리';
    menuBtn.onclick = e => {
      e.stopPropagation();
      openMoveScenarioModal(s.id, s.name, s.site_id, s.group_id);
    };

    item.append(icon, name, menuBtn);
    wrap.appendChild(item);
    if (s.id === currentScenarioId) {
      const treeEl = buildScenarioTree();
      if (treeEl) wrap.appendChild(treeEl);
    }
    return wrap;
  }

  // ── 그룹 블록 ────────────────────────────────────────────
  function buildGroupBlock(group, scenarioList) {
    const groupEl = document.createElement('div');
    groupEl.className = 'nav-group-block';
    groupEl.dataset.groupId = group.id;

    const header = document.createElement('div');
    header.className = 'nav-group-header';

    const toggle = document.createElement('span');
    toggle.className = 'nav-group-toggle';
    toggle.textContent = '▾';

    const label = document.createElement('span');
    label.className = 'nav-group-name';
    label.textContent = group.name;

    const acts = document.createElement('span');
    acts.className = 'nav-group-actions';

    const addScBtn = document.createElement('button');
    addScBtn.className = 'nav-group-btn';
    addScBtn.title = '시나리오 추가';
    addScBtn.textContent = '+';
    addScBtn.onclick = e => {
      e.stopPropagation();
      showNewScenarioModal(group.site_id, group.id);
    };

    const editBtn = document.createElement('button');
    editBtn.className = 'nav-group-btn';
    editBtn.title = '그룹 이름 변경';
    editBtn.textContent = '✏';
    editBtn.onclick = e => {
      e.stopPropagation();
      renameGroupInline(group.id, group.name);
    };

    const delBtn = document.createElement('button');
    delBtn.className = 'nav-group-btn nav-group-btn-del';
    delBtn.title = '그룹 삭제';
    delBtn.textContent = '✕';
    delBtn.onclick = e => {
      e.stopPropagation();
      deleteGroupInline(group.id, group.name);
    };

    acts.append(addScBtn, editBtn, delBtn);
    header.append(toggle, label, acts);

    const body = document.createElement('div');
    body.className = 'nav-group-body';
    header.addEventListener('click', () => {
      const c = groupEl.classList.toggle('nav-group-collapsed');
      toggle.textContent = c ? '▸' : '▾';
    });
    scenarioList.forEach(s => body.appendChild(buildScenarioItem(s)));
    groupEl.append(header, body);
    return groupEl;
  }

  // ── 사이트 블록 ──────────────────────────────────────────
  function buildSiteBlock(siteId, siteName, siteScenarios) {
    const groupEl = document.createElement('div');
    groupEl.className = 'nav-group nav-site-group';
    groupEl.dataset.siteId = siteId || 'unclassified';

    const header = document.createElement('div');
    header.className = 'nav-site-header';

    const toggle = document.createElement('span');
    toggle.className = 'nav-site-toggle';
    toggle.textContent = '▾';

    const label = document.createElement('span');
    label.className = 'nav-site-name';
    label.textContent = siteName;

    const actions = document.createElement('span');
    actions.className = 'nav-site-actions';

    if (siteId) {
      const addGrpBtn = document.createElement('button');
      addGrpBtn.className = 'nav-site-btn';
      addGrpBtn.title = '그룹 추가';
      addGrpBtn.textContent = '＋';
      addGrpBtn.onclick = e => {
        e.stopPropagation();
        addGroupFromSidebar(siteId);
      };

      const addScBtn = document.createElement('button');
      addScBtn.className = 'nav-site-btn';
      addScBtn.title = '시나리오 추가';
      addScBtn.textContent = '📋';
      addScBtn.onclick = e => {
        e.stopPropagation();
        showNewScenarioModal(siteId, null);
      };

      const menuBtn = document.createElement('button');
      menuBtn.className = 'nav-site-btn';
      menuBtn.title = '사이트 편집/삭제';
      menuBtn.textContent = '⋯';
      menuBtn.onclick = e => {
        e.stopPropagation();
        showSiteContextMenu(e, siteId, siteName);
      };

      actions.append(addGrpBtn, addScBtn, menuBtn);
    }

    header.append(toggle, label, actions);
    const body = document.createElement('div');
    body.className = 'nav-site-body';
    header.addEventListener('click', () => {
      const c = groupEl.classList.toggle('nav-site-collapsed');
      toggle.textContent = c ? '▸' : '▾';
    });

    const siteGroups = (groups || []).filter(g => g.site_id === siteId)
        .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);

    siteGroups.forEach(g => {
      const gScenarios = siteScenarios.filter(s => s.group_id === g.id);
      body.appendChild(buildGroupBlock(g, gScenarios));
    });

    const ungrouped = siteScenarios.filter(s => !s.group_id || !siteGroups.find(g => g.id === s.group_id));
    ungrouped.forEach(s => body.appendChild(buildScenarioItem(s)));

    groupEl.append(header, body);
    return groupEl;
  }

  // ── 사이트별 시나리오 분류 ────────────────────────────────
  const siteMap = {};
  sites.forEach(s => {
    siteMap[s.id] = [];
  });
  const unclassified = [];
  scenarios.forEach(s => {
    if (s.site_id && siteMap[s.site_id] !== undefined) siteMap[s.site_id].push(s);
    else unclassified.push(s);
  });

  sites.forEach(site => nav.appendChild(buildSiteBlock(site.id, site.name, siteMap[site.id])));
  if (unclassified.length > 0 || sites.length === 0) {
    nav.appendChild(buildSiteBlock(null, '(미분류)', unclassified));
  }
  if (!scenarios.length && !sites.length) {
    nav.innerHTML = '<div class="nav-empty">시나리오가 없습니다</div>';
  }

  // collapsed 상태 복원 (첫 렌더는 모두 열린 상태 유지)
  if (!isFirstRender) {
    nav.querySelectorAll('.nav-site-group').forEach(el => {
      if (collapsedSites.has(el.dataset.siteId)) {
        el.classList.add('nav-site-collapsed');
        const toggle = el.querySelector('.nav-site-toggle');
        if (toggle) toggle.textContent = '▸';
      }
    });
    nav.querySelectorAll('.nav-group-block').forEach(el => {
      if (collapsedGroups.has(el.dataset.groupId)) {
        el.classList.add('nav-group-collapsed');
        const toggle = el.querySelector('.nav-group-toggle');
        if (toggle) toggle.textContent = '▸';
      }
    });
  }
}

function sidebarExpandAll() {
  const nav = document.getElementById('sidebarNav');
  nav.querySelectorAll('.nav-site-group.nav-site-collapsed').forEach(el => {
    el.classList.remove('nav-site-collapsed');
    const t = el.querySelector('.nav-site-toggle');
    if (t) t.textContent = '▾';
  });
  nav.querySelectorAll('.nav-group-block.nav-group-collapsed').forEach(el => {
    el.classList.remove('nav-group-collapsed');
    const t = el.querySelector('.nav-group-toggle');
    if (t) t.textContent = '▾';
  });
}

function sidebarCollapseAll() {
  const nav = document.getElementById('sidebarNav');
  nav.querySelectorAll('.nav-site-group:not(.nav-site-collapsed)').forEach(el => {
    el.classList.add('nav-site-collapsed');
    const t = el.querySelector('.nav-site-toggle');
    if (t) t.textContent = '▸';
  });
  nav.querySelectorAll('.nav-group-block:not(.nav-group-collapsed)').forEach(el => {
    el.classList.add('nav-group-collapsed');
    const t = el.querySelector('.nav-group-toggle');
    if (t) t.textContent = '▸';
  });
}

function filterSidebar(query) {
  const q = query.toLowerCase().trim();
  document.querySelectorAll('#sidebarNav .nav-item').forEach(item => {
    const name = item.dataset.scenarioName || '';
    item.style.display = (!q || name.includes(q)) ? '' : 'none';
  });
  // 그룹 블록 표시/숨김
  document.querySelectorAll('#sidebarNav .nav-group-block').forEach(grp => {
    const visible = [...grp.querySelectorAll('.nav-item')].filter(el => el.style.display !== 'none');
    grp.style.display = visible.length || !q ? '' : 'none';
  });
  // 사이트 블록 표시/숨김
  document.querySelectorAll('#sidebarNav .nav-site-group').forEach(group => {
    const visible = [...group.querySelectorAll('.nav-item')].filter(el => el.style.display !== 'none');
    const body = group.querySelector('.nav-site-body');
    if (body) body.style.display = visible.length || !q ? '' : 'none';
    group.style.display = visible.length || !q ? '' : 'none';
  });
}

/* ── Group CRUD (inline from sidebar) ───────────────────────────────────────── */
async function addGroupFromSidebar(siteId) {
  const name = prompt('그룹 이름을 입력하세요:');
  if (!name?.trim()) return;
  const res = await fetch(`${API}/api/groups`, {
    method: 'POST', credentials: 'include',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({site_id: siteId, name: name.trim()})
  });
  if (res.ok) await loadScenarioList();
  else {
    const d = await res.json();
    toast(d.error || '그룹 추가 실패', 'error');
  }
}

async function renameGroupInline(groupId, currentName) {
  const name = prompt('그룹 이름 변경:', currentName);
  if (!name?.trim() || name.trim() === currentName) return;
  const grp = _groups.find(g => g.id === groupId);
  const res = await fetch(`${API}/api/groups/${groupId}`, {
    method: 'PUT', credentials: 'include',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({name: name.trim(), sort_order: grp?.sort_order || 0, site_id: grp?.site_id || null})
  });
  if (res.ok) await loadScenarioList();
  else {
    const d = await res.json();
    toast(d.error || '수정 실패', 'error');
  }
}

async function deleteGroupInline(groupId, groupName) {
  if (!confirm(`'${groupName}' 그룹을 삭제하시겠습니까?\n그룹 내 시나리오는 미분류로 이동됩니다.`)) return;
  const res = await fetch(`${API}/api/groups/${groupId}`, {method: 'DELETE', credentials: 'include'});
  if (res.ok) await loadScenarioList();
  else {
    const d = await res.json();
    toast(d.error || '삭제 실패', 'error');
  }
}

/* ── Sidebar Toggle ─────────────────────────────────────────────────────────── */
function toggleSidebar() {
  const sidebar = document.getElementById('sidebar');
  const btn = document.getElementById('sidebarToggleBtn');
  const hidden = sidebar.classList.toggle('sidebar-hidden');
  btn.textContent = hidden ? '›' : '‹';
  btn.classList.toggle('sidebar-toggle-open', hidden);
}

/* ── Scenario Tree (sidebar) ─────────────────────────────────────────────────── */
function buildScenarioTree() {
  const parents = rows.filter(r => !r.parent_id)
      .slice().sort((a, b) => a.step_order - b.step_order);
  if (!parents.length) return null;

  const tree = document.createElement('div');
  tree.className = 'nav-tree';

  parents.forEach(parent => {
    const row = document.createElement('div');
    row.className = 'nav-tree-row';
    row.onclick = () => scrollToRow(parent.id);

    const spacer = document.createElement('span');
    spacer.className = 'nav-tree-spacer';
    row.appendChild(spacer);

    const label = document.createElement('span');
    label.className = 'nav-tree-label';
    label.textContent = parent.step_label || '';

    const name = document.createElement('span');
    name.className = 'nav-tree-name';
    name.textContent = parent.step_name || parent.guide_type || '';

    row.append(label, name);
    tree.appendChild(row);
  });
  return tree;
}

function refreshSidebarTree() {
  const wrap = document.querySelector(`.nav-scenario-wrap[data-scenario-id="${currentScenarioId}"]`);
  if (!wrap) return;
  const old = wrap.querySelector('.nav-tree');
  if (old) old.remove();
  const treeEl = buildScenarioTree();
  if (treeEl) wrap.appendChild(treeEl);
}

function scrollToRow(rowId) {
  const tr = document.querySelector(`tr[data-id="${rowId}"]`);
  if (!tr) return;
  tr.scrollIntoView({behavior: 'smooth', block: 'center'});
  tr.classList.add('row-highlight');
  setTimeout(() => tr.classList.remove('row-highlight'), 1800);
}

async function selectScenarioFromSidebar(id) {
  const sel = document.getElementById('scenarioSelect');
  sel.value = id;
  await loadScenario();
}

/* ── Scenario List ──────────────────────────────────────────────────────────── */
async function loadScenarioList() {
  const [sitesRes, groupsRes, scenariosRes] = await Promise.all([
    fetch(`${API}/api/sites`),
    fetch(`${API}/api/groups`, {credentials: 'include'}),
    fetch(`${API}/api/scenarios`),
  ]);
  _sites = await sitesRes.json();
  _groups = await groupsRes.json();
  const list = await scenariosRes.json();
  _allScenarios = list;
  const sel = document.getElementById('scenarioSelect');
  const prev = sel.value;
  sel.innerHTML = '<option value="">-- 시나리오 선택 --</option>';
  list.forEach(s => {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = `${s.name}${s.description ? ' — ' + s.description : ''}`;
    sel.appendChild(opt);
  });
  if (prev) sel.value = prev;
  renderSidebar(_sites, _groups, list);
}

async function loadScenario() {
  const sel = document.getElementById('scenarioSelect');
  const id = sel.value;
  if (!id) {
    currentScenarioId = null;
    rows = [];
    renderTable();
    document.getElementById('btnAddRow').disabled = true;
    document.getElementById('btnDeleteScenario').style.display = 'none';
    document.getElementById('btnEditTitle').style.display = 'none';
    document.getElementById('mainHeaderActions').style.display = 'none';
    document.getElementById('mainHeaderTitle').textContent = '시나리오를 선택하세요';
    document.querySelectorAll('#sidebarNav .nav-item').forEach(el => el.classList.remove('active'));
    return;
  }
  currentScenarioId = parseInt(id);
  document.getElementById('btnAddRow').disabled = false;
  document.getElementById('btnDeleteScenario').style.display = '';
  document.getElementById('btnEditTitle').style.display = '';
  document.getElementById('mainHeaderActions').style.display = '';
  document.getElementById('btnHistory').style.display = '';
  wsFocus(null);

  const res = await fetch(`${API}/api/scenarios/${id}/rows`, {credentials: 'include'});
  rows = await res.json();
  undoStack = [];
  redoStack = [];
  isDirty = false;

  const scenarioName = sel.options[sel.selectedIndex]?.text?.split(' —')[0] || '';
  document.getElementById('mainHeaderTitle').textContent = scenarioName;

  document.querySelectorAll('#sidebarNav .nav-item').forEach(el => {
    el.classList.toggle('active', parseInt(el.dataset.scenarioId) === currentScenarioId);
  });

  renderTable();
  refreshSidebarTree();
  setStatus(`'${scenarioName}' 시나리오 로드됨`);
}

/* ── Site Context Menu ───────────────────────────────────────────────────────── */
function showSiteContextMenu(e, siteId, siteName) {
  // Remove any existing site menu
  const existing = document.getElementById('siteCtxMenu');
  if (existing) existing.remove();

  const menu = document.createElement('div');
  menu.id = 'siteCtxMenu';
  menu.className = 'site-ctx-menu';

  const editItem = document.createElement('div');
  editItem.className = 'site-ctx-item';
  editItem.textContent = '✏️ 사이트 편집';
  editItem.onclick = () => {
    menu.remove();
    showSiteModal(siteId, siteName);
  };

  const delItem = document.createElement('div');
  delItem.className = 'site-ctx-item site-ctx-danger';
  delItem.textContent = '🗑 사이트 삭제';
  delItem.onclick = () => {
    menu.remove();
    deleteSite(siteId, siteName);
  };

  menu.appendChild(editItem);
  menu.appendChild(delItem);
  document.body.appendChild(menu);

  const rect = e.target.getBoundingClientRect();
  menu.style.top = (rect.bottom + 2) + 'px';
  menu.style.left = Math.min(rect.left, window.innerWidth - 160) + 'px';

  setTimeout(() => {
    document.addEventListener('click', () => menu.remove(), {once: true});
  }, 0);
}

/* ── Site Modal (create / edit) ──────────────────────────────────────────────── */
function showSiteModal(siteId = null, currentName = '') {
  document.getElementById('siteModalTitle').textContent = siteId ? '사이트 편집' : '새 사이트';
  document.getElementById('siteModalName').value = currentName;
  document.getElementById('siteModalSaveBtn').onclick = () => saveSite(siteId);
  openModal('siteModal');
  setTimeout(() => document.getElementById('siteModalName').focus(), 50);
}

async function saveSite(siteId) {
  const name = document.getElementById('siteModalName').value.trim();
  if (!name) {
    toast('사이트 이름을 입력해주세요', 'error');
    return;
  }
  try {
    if (siteId) {
      const site = _sites.find(s => s.id === siteId);
      await fetch(`${API}/api/sites/${siteId}`, {
        method: 'PUT', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({name, sort_order: site ? site.sort_order : 0})
      });
      toast(`사이트 '${name}' 이(가) 수정되었습니다`, 'success');
    } else {
      await fetch(`${API}/api/sites`, {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({name, sort_order: _sites.length})
      });
      toast(`사이트 '${name}' 이(가) 생성되었습니다`, 'success');
    }
    closeModal('siteModal');
    await loadScenarioList();
  } catch (e) {
    toast('저장 실패: ' + e.message, 'error');
  }
}

async function deleteSite(siteId, siteName) {
  if (!confirm(`'${siteName}' 사이트를 삭제하시겠습니까?\n이 사이트의 시나리오는 미분류로 이동됩니다.`)) return;
  try {
    await fetch(`${API}/api/sites/${siteId}`, {method: 'DELETE'});
    toast(`사이트 '${siteName}' 이(가) 삭제되었습니다`);
    await loadScenarioList();
  } catch (e) {
    toast('삭제 실패: ' + e.message, 'error');
  }
}

/* ── Create / Delete Scenario ───────────────────────────────────────────────── */
function showNewScenarioModal(preselectedSiteId = null, preselectedGroupId = null) {
  _newScenarioSiteId = preselectedSiteId;
  _newScenarioGroupId = preselectedGroupId;
  document.getElementById('newScenarioName').value = '';
  document.getElementById('newScenarioDesc').value = '';

  const siteSel = document.getElementById('newScenarioSite');
  siteSel.innerHTML = '<option value="">미분류</option>';
  _sites.forEach(s => {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = s.name;
    if (s.id === preselectedSiteId) opt.selected = true;
    siteSel.appendChild(opt);
  });

  // 그룹 드롭다운 채우기
  const groupSel = document.getElementById('newScenarioGroup');
  if (groupSel) {
    groupSel.innerHTML = '<option value="">(그룹 없음)</option>';
    const siteGroups = _groups.filter(g => g.site_id === preselectedSiteId || (!preselectedSiteId && !g.site_id));
    siteGroups.forEach(g => {
      const opt = document.createElement('option');
      opt.value = g.id;
      opt.textContent = g.name;
      if (g.id === preselectedGroupId) opt.selected = true;
      groupSel.appendChild(opt);
    });
  }

  // 사이트 변경 시 그룹 목록 갱신
  siteSel.onchange = () => {
    const sid = siteSel.value ? parseInt(siteSel.value) : null;
    if (!groupSel) return;
    groupSel.innerHTML = '<option value="">(그룹 없음)</option>';
    _groups.filter(g => g.site_id === sid).forEach(g => {
      const opt = document.createElement('option');
      opt.value = g.id;
      opt.textContent = g.name;
      groupSel.appendChild(opt);
    });
  };

  openModal('newScenarioModal');
  setTimeout(() => document.getElementById('newScenarioName').focus(), 50);
}

document.addEventListener('keydown', e => {
  if (e.key === 'Enter' && document.getElementById('newScenarioModal').classList.contains('active')) {
    createScenario();
  }
});

async function createScenario() {
  const name = document.getElementById('newScenarioName').value.trim();
  if (!name) {
    toast('시나리오 이름을 입력해주세요', 'error');
    return;
  }
  const desc = document.getElementById('newScenarioDesc').value.trim();
  const siteSelEl = document.getElementById('newScenarioSite');
  const groupSelEl = document.getElementById('newScenarioGroup');
  const site_id = siteSelEl?.value ? parseInt(siteSelEl.value) : null;
  const group_id = groupSelEl?.value ? parseInt(groupSelEl.value) : null;
  const res = await fetch(`${API}/api/scenarios`, {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({name, description: desc, site_id, group_id})
  });
  const data = await res.json();
  closeModal('newScenarioModal');
  await loadScenarioList();           // re-renders sidebar
  document.getElementById('scenarioSelect').value = data.id;
  await loadScenario();               // activates sidebar item + updates header
  toast(`'${name}' 시나리오가 생성되었습니다`, 'success');
}

async function deleteCurrentScenario() {
  if (!currentScenarioId) return;
  const name = document.getElementById('mainHeaderTitle').textContent;
  if (!confirm(`'${name}' 시나리오를 삭제하시겠습니까?\n모든 데이터가 영구 삭제됩니다.`)) return;
  await fetch(`${API}/api/scenarios/${currentScenarioId}`, {method: 'DELETE'});
  currentScenarioId = null;
  rows = [];
  await loadScenarioList();
  document.getElementById('scenarioSelect').value = '';
  await loadScenario();
  toast('시나리오가 삭제되었습니다');
}

/* ── Row CRUD ───────────────────────────────────────────────────────────────── */
function addRow(afterId = null) {
  if (!currentScenarioId) return;
  pushUndo();
  const tops = getTopRows();
  let newOrder;
  if (afterId) {
    const idx = tops.findIndex(r => r.id === afterId);
    newOrder = (idx >= 0 && idx < tops.length - 1)
        ? (tops[idx].step_order + tops[idx + 1].step_order) / 2
        : (tops.length ? tops[tops.length - 1].step_order + 1 : 1);
  } else {
    newOrder = tops.length ? tops[tops.length - 1].step_order + 1 : 1;
  }
  const newRow = {
    id: nextTempId--, scenario_id: currentScenarioId, parent_id: null,
    step_order: newOrder, major_category: '', step_label: '', step_name: '', guide_type: '',
    condition: '', ment: '', input_value: '', next_step: '',
    variable_setting: '', note: '', row_type: 'normal'
  };
  rows.push(newRow);
  renderTable();
  focusCell(newRow.id, 'major_category');
}

function addSubTask(parentId) {
  if (!currentScenarioId) return;
  pushUndo();
  const subs = getSubRows(parentId);
  const newOrder = subs.length ? subs[subs.length - 1].step_order + 1 : 1;
  const newRow = {
    id: nextTempId--, scenario_id: currentScenarioId, parent_id: parentId,
    step_order: newOrder, major_category: '', step_label: '', step_name: '', guide_type: '',
    condition: '', ment: '', input_value: '', next_step: '',
    variable_setting: '', note: '', row_type: 'normal'
  };
  rows.push(newRow);
  const parentTr = document.querySelector(`tr[data-id="${parentId}"]`);
  if (parentTr) parentTr.classList.remove('row-collapsed');
  renderTable();
  focusCell(newRow.id, 'major_category');
}

function deleteRow(id) {
  if (!confirm('이 행을 삭제하시겠습니까?')) return;
  pushUndo();
  const childIds = rows.filter(r => r.parent_id === id).map(r => r.id);
  rows = rows.filter(r => r.id !== id && !childIds.includes(r.id));
  renderTable();
}

function updateRowField(id, field, value) {
  const row = rows.find(r => r.id === id);
  if (row) {
    row[field] = value;
    isDirty = true;
    scheduleAutoSave();
  }
}

function moveRow(id, direction) {
  const row = getRowById(id);
  if (!row) return;

  // For sub-rows: move within siblings (sub-rows have no children, so simple swap)
  if (row.parent_id) {
    const siblings = getSubRows(row.parent_id);
    const idx = siblings.findIndex(r => r.id === id);
    if (direction === 'up' && idx > 0) {
      pushUndo();
      const tmp = row.step_order;
      row.step_order = siblings[idx - 1].step_order;
      siblings[idx - 1].step_order = tmp;
      renderTable();
    } else if (direction === 'down' && idx < siblings.length - 1) {
      pushUndo();
      const tmp = row.step_order;
      row.step_order = siblings[idx + 1].step_order;
      siblings[idx + 1].step_order = tmp;
      renderTable();
    }
    return;
  }

  // For parent rows: swap step_order of the two parent rows AND
  // reassign all their children's parent_id to follow the new parent.
  // Strategy: swap the step_order values between the two parents.
  // Because children are linked via parent_id (not step_order), they
  // automatically follow their parent after the swap.
  const tops = getTopRows();
  const idx = tops.findIndex(r => r.id === id);
  let swapTarget = null;
  if (direction === 'up' && idx > 0) swapTarget = tops[idx - 1];
  if (direction === 'down' && idx < tops.length - 1) swapTarget = tops[idx + 1];
  if (!swapTarget) return;

  pushUndo();
  const tmp = row.step_order;
  row.step_order = swapTarget.step_order;
  swapTarget.step_order = tmp;
  renderTable();
}

/* ── Navigation ─────────────────────────────────────────────────────────────── */
function navigateToStep(label) {
  if (!label) return;
  const target = getStepOptions().find(o => o.label === label);
  if (!target) {
    toast('해당 단계를 찾을 수 없습니다', 'error');
    return;
  }

  // Expand parent if collapsed
  const targetRow = getRowById(target.rowId);
  if (targetRow && targetRow.parent_id) {
    const parentTr = document.querySelector(`tr[data-id="${targetRow.parent_id}"]`);
    if (parentTr && parentTr.classList.contains('row-collapsed')) toggleCollapse(targetRow.parent_id);
  }

  const tr = document.querySelector(`tr[data-id="${target.rowId}"]`);
  if (!tr) return;
  tr.scrollIntoView({behavior: 'smooth', block: 'center'});
  tr.classList.remove('row-highlight');
  void tr.offsetWidth; // reflow to restart animation
  tr.classList.add('row-highlight');
  setTimeout(() => tr.classList.remove('row-highlight'), 1900);
}

/* ── Render ─────────────────────────────────────────────────────────────────── */
function renderTable() {
  const table = document.getElementById('scenarioTable');
  const empty = document.getElementById('emptyState');
  const tbody = document.getElementById('tableBody');

  if (!currentScenarioId) {
    table.style.display = 'none';
    empty.style.display = 'flex';
    document.getElementById('rowCount').textContent = '0행';
    return;
  }

  table.style.display = '';
  empty.style.display = 'none';
  tbody.innerHTML = '';

  const tops = getTopRows();

  // 1. 대분류 병합(Group) 논리 계산
  const groups = [];
  let currentGroup = null;

  tops.forEach(row => {
    const cat = (row.major_category || '').trim();
    const subs = getSubRows(row.id);
    // 접힌(collapsed) 상태면 하위 행 갯수를 0으로 취산하여 rowspan 계산 최적화
    const visibleSubsCount = row._collapsed ? 0 : subs.length;
    const totalRowsForThisItem = 1 + visibleSubsCount;

    // 카테고리가 같고 비어있지 않으면 그룹으로 묶음
    if (currentGroup && currentGroup.category === cat && cat !== '') {
      currentGroup.items.push(row);
      currentGroup.rowIds.push(row.id);
      currentGroup.rowspan += totalRowsForThisItem;
    } else {
      currentGroup = {
        category: cat,
        rowspan: totalRowsForThisItem,
        items: [row],
        rowIds: [row.id],
        firstRowId: row.id
      };
      groups.push(currentGroup);
    }
  });

  // 2. 계산된 Group을 기반으로 DOM 렌더링
  groups.forEach(group => {
    group.items.forEach(row => {
      const isFirst = row.id === group.firstRowId;
      const majorRowspan = isFirst ? group.rowspan : 0;
      const groupedIds = isFirst ? group.rowIds : [];
      const subs = getSubRows(row.id);

      // 메인 행 렌더링
      tbody.appendChild(createRowElement(row, false, subs.length, majorRowspan, groupedIds));

      // 접혀있지 않은 경우에만 하위 행 렌더링
      if (!row._collapsed) {
        subs.forEach(sub => {
          tbody.appendChild(createRowElement(sub, true, 0, 0, []));
        });
      }
    });
  });

  document.getElementById('rowCount').textContent = `${rows.length}행`;
  // 트리는 약간 지연해서 갱신 (DOM 안정 후)
  setTimeout(refreshSidebarTree, 0);
}

function buildStepBadge(label, isSub) {
  const badge = document.createElement('span');
  // "1단계" 형태면 숫자만 추출, 그 외(0-1, A 등)는 그대로 표시
  const displayLabel = label ? label.replace(/단계$/, '') : '';
  badge.className = `step-badge${isSub ? ' step-sub' : ''}`;
  const sn = document.createElement('span');
  sn.className = 'sn';
  sn.textContent = displayLabel;
  badge.appendChild(sn);
  return badge;
}

/* ── Cell builders (normal / WAV mode) ──────────────────────────────────────── */

function buildNormalCondCell(td, row, tr) {
  td.innerHTML = '';
  td.className = 'cell-condition';
  const wrap = document.createElement('div');
  wrap.className = 'cond-cell-wrap';

  // Hidden contenteditable — kept so applyCondBuilder can write back via cellEl.textContent
  const div = document.createElement('div');
  div.className = 'cell-text placeholder';
  div.contentEditable = true;
  div.dataset.placeholder = '조건분기 입력...';
  div.dataset.field = 'condition';
  div.dataset.rowId = row.id;
  div.textContent = row.condition || '';
  div.style.display = 'none';

  const btn = document.createElement('button');
  btn.className = 'cond-open-btn cond-edit-btn';
  btn.textContent = '편집';
  btn.title = '조건 설정';
  btn.onclick = e => {
    e.stopPropagation();
    openCondBuilder(row.id, div, btn);
  };
  wrap.appendChild(div);
  wrap.appendChild(btn);
  td.appendChild(wrap);

  // Condition tag preview — clickable chips (primary display)
  const preview = document.createElement('div');
  preview.className = 'cond-preview';
  td.appendChild(preview);
  if (row.condition) renderCondCellPreview(td, row.condition);
}

function buildNormalMentCell(container, row, tr) {
  container.innerHTML = '';
  const div = document.createElement('div');
  div.className = 'cell-text placeholder';
  div.contentEditable = true;
  div.dataset.placeholder = getMentPlaceholder(row.row_type);
  div.dataset.field = 'ment';
  div.dataset.rowId = row.id;
  div.textContent = row.ment || '';
  div.addEventListener('input', () => updateRowField(row.id, 'ment', div.textContent));
  div.addEventListener('keydown', e => {
    if (e.key === 'Tab') {
      e.preventDefault();
      focusNextCell(tr, div);
    }
  });
  container.appendChild(div);
}

function autoResizeTextarea(el) {
  el.style.height = 'auto';
  el.style.height = Math.max(28, el.scrollHeight) + 'px';
}

function buildWavCondCell(td, row, mentTd) {
  td.innerHTML = '';
  td.className = 'cell-condition cell-wav';

  // Hidden container keeps .wav-item elements so syncWavMentCount can count them
  const hidden = document.createElement('div');
  hidden.className = 'wav-cond-list';
  hidden.style.display = 'none';

  function rebuildHidden(names) {
    hidden.innerHTML = '';
    names.forEach(() => {
      const item = document.createElement('div');
      item.className = 'wav-item';
      hidden.appendChild(item);
    });
  }

  // Link list display
  const linkList = document.createElement('div');
  linkList.className = 'wav-link-list';

  function renderLinks(names) {
    linkList.innerHTML = '';
    if (!names.length || (names.length === 1 && !names[0])) {
      const empty = document.createElement('span');
      empty.className = 'wav-link-empty';
      empty.textContent = '(없음)';
      linkList.appendChild(empty);
      return;
    }
    names.forEach((name, i) => {
      const item = document.createElement('div');
      item.className = 'wav-link-item';
      const num = document.createElement('span');
      num.className = 'wav-num';
      num.textContent = `${i + 1}.`;
      const link = document.createElement('span');
      link.className = 'wav-link-name';
      link.textContent = name;
      link.title = name;
      item.append(num, link);
      linkList.appendChild(item);
    });
  }

  const editBtn = document.createElement('button');
  editBtn.className = 'wav-edit-btn';
  editBtn.textContent = '편집';
  editBtn.title = 'WAV 파일 목록 편집';
  editBtn.onclick = e => {
    e.stopPropagation();
    openWavCondModal(row, (names, ments) => {
      // 기존 TTS 항목은 유지, WAV 항목만 새 ment로 교체
      const prevLines = (row.ment || '').split('\n');
      const newMents = ments.map((m, i) => {
        const prev = prevLines[i] || '';
        return prev.startsWith(TTS_PREFIX) ? prev : m;
      });
      updateRowField(row.id, 'condition', names.join('\n'));
      updateRowField(row.id, 'ment', newMents.join('\n'));
      rebuildHidden(names);
      renderLinks(names);
      buildWavMentCell(mentTd, row);
    });
  };

  const wavNames = (row.condition || '').split('\n').map(s => s.trim()).filter(Boolean);
  rebuildHidden(wavNames.length ? wavNames : ['']);
  renderLinks(wavNames);

  td.appendChild(hidden);
  td.appendChild(linkList);
  td.appendChild(editBtn);
}

async function openWavCondModal(row, onSave) {
  const existing = document.getElementById('wav-cond-modal');
  if (existing) existing.remove();

  // Fetch wav_files list
  let wavFiles = [];
  try {
    const res = await fetch(`${API}/api/wav-files`);
    wavFiles = await res.json();
  } catch (_) {
  }

  const selectedNames = (row.condition || '').split('\n').map(s => s.trim()).filter(Boolean);

  const overlay = document.createElement('div');
  overlay.id = 'wav-cond-modal';
  overlay.className = 'modal-overlay active';

  const box = document.createElement('div');
  box.className = 'modal wav-cond-modal-box';

  const header = document.createElement('div');
  header.className = 'modal-header';
  const title = document.createElement('span');
  title.className = 'modal-title';
  title.textContent = 'WAV 파일 선택';
  const closeBtn = document.createElement('button');
  closeBtn.className = 'btn-close';
  closeBtn.textContent = '✕';
  closeBtn.onclick = () => overlay.remove();
  header.append(title, closeBtn);

  const body = document.createElement('div');
  body.className = 'wav-cond-modal-body';

  // Search bar
  const searchWrap = document.createElement('div');
  searchWrap.className = 'wav-search-wrap';
  const searchInput = document.createElement('input');
  searchInput.type = 'text';
  searchInput.className = 'wav-search-input';
  searchInput.placeholder = '파일명 검색...';
  searchWrap.appendChild(searchInput);
  body.appendChild(searchWrap);

  // WAV file list (checkboxes)
  const fileListDiv = document.createElement('div');
  fileListDiv.className = 'wav-file-checklist';

  function renderFileList(filter) {
    fileListDiv.innerHTML = '';
    const filtered = wavFiles.filter(f =>
        !filter || f.filename.toLowerCase().includes(filter.toLowerCase()) ||
        (f.ment || '').toLowerCase().includes(filter.toLowerCase())
    );
    if (!filtered.length) {
      const empty = document.createElement('div');
      empty.className = 'wav-file-empty';
      empty.textContent = wavFiles.length ? '검색 결과 없음' : 'WAV 파일 관리에서 파일을 먼저 등록해주세요';
      fileListDiv.appendChild(empty);
      return;
    }
    filtered.forEach(f => {
      const item = document.createElement('label');
      item.className = 'wav-file-check-item';
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.value = f.filename;
      chk.checked = selectedNames.includes(f.filename);
      chk.addEventListener('change', () => {
        if (chk.checked) selectedNames.push(f.filename);
        else {
          const i = selectedNames.indexOf(f.filename);
          if (i >= 0) selectedNames.splice(i, 1);
        }
        renderSelected();
      });
      const nameSpan = document.createElement('span');
      nameSpan.className = 'wav-file-check-name';
      nameSpan.textContent = f.filename;
      const mentSpan = document.createElement('span');
      mentSpan.className = 'wav-file-check-ment';
      mentSpan.textContent = f.ment || '';
      item.append(chk, nameSpan, mentSpan);
      fileListDiv.appendChild(item);
    });
  }

  searchInput.addEventListener('input', () => renderFileList(searchInput.value));
  renderFileList('');
  body.appendChild(fileListDiv);

  // Selected list (order matters)
  const selectedSection = document.createElement('div');
  selectedSection.className = 'wav-selected-section';
  const selectedTitle = document.createElement('div');
  selectedTitle.className = 'wav-selected-title';
  selectedTitle.textContent = '선택된 순서 (드래그로 순서 변경)';
  const selectedList = document.createElement('div');
  selectedList.className = 'wav-selected-list';
  selectedSection.append(selectedTitle, selectedList);
  body.appendChild(selectedSection);

  function renderSelected() {
    selectedList.innerHTML = '';
    selectedNames.forEach((name, i) => {
      const item = document.createElement('div');
      item.className = 'wav-selected-item';
      const num = document.createElement('span');
      num.className = 'wav-num';
      num.textContent = `${i + 1}.`;
      const nameEl = document.createElement('span');
      nameEl.className = 'wav-selected-name';
      nameEl.textContent = name;
      const rmBtn = document.createElement('button');
      rmBtn.className = 'wav-rm-btn';
      rmBtn.textContent = '−';
      rmBtn.onclick = () => {
        selectedNames.splice(i, 1);
        // uncheck in list
        const chk = fileListDiv.querySelector(`input[value="${CSS.escape(name)}"]`);
        if (chk) chk.checked = false;
        renderSelected();
      };
      item.append(num, nameEl, rmBtn);
      selectedList.appendChild(item);
    });
  }

  renderSelected();

  const footer = document.createElement('div');
  footer.className = 'modal-footer';
  const saveBtn = document.createElement('button');
  saveBtn.className = 'btn btn-primary';
  saveBtn.textContent = '저장';
  saveBtn.onclick = () => {
    const ments = selectedNames.map(name => {
      const f = wavFiles.find(w => w.filename === name);
      return f ? (f.ment || '') : '';
    });
    onSave([...selectedNames], ments);
    overlay.remove();
  };
  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'btn btn-secondary';
  cancelBtn.textContent = '취소';
  cancelBtn.onclick = () => overlay.remove();
  footer.append(cancelBtn, saveBtn);

  overlay.onclick = e => {
    if (e.target === overlay) overlay.remove();
  };

  box.append(header, body, footer);
  overlay.appendChild(box);
  document.body.appendChild(overlay);
  searchInput.focus();
}

const TTS_PREFIX = '[TTS]';
const EWAV_PREFIX = '[EWAV]';   // extra WAV item: "[EWAV]filename|ment"

function parseMentLine(line) {
  if (line.startsWith(TTS_PREFIX)) return {type: 'tts', text: line.slice(TTS_PREFIX.length)};
  if (line.startsWith(EWAV_PREFIX)) {
    const rest = line.slice(EWAV_PREFIX.length);
    const sep = rest.indexOf('|');
    return sep >= 0
        ? {type: 'ewav', filename: rest.slice(0, sep), text: rest.slice(sep + 1)}
        : {type: 'ewav', filename: rest, text: ''};
  }
  return {type: 'wav', text: line};
}

function buildWavMentCell(container, row) {
  container.innerHTML = '';
  const mentList = document.createElement('div');
  mentList.className = 'wav-ment-list';

  const mentLines = (row.ment || '').split('\n').filter(l => l !== '');
  const wavCount = 0; // 조건과 분리 - 항목은 모두 독립 관리

  function syncMent() {
    const lines = Array.from(mentList.querySelectorAll('.wav-ment-item')).map(item => {
      if (item.dataset.extraTts === '1') {
        const ta = item.querySelector('.wav-tts-input');
        if (ta) return TTS_PREFIX + ta.value;
        // extra WAV
        return item.dataset.ewavLine || '';
      }
      const ta = item.querySelector('.wav-tts-input');
      if (ta) return TTS_PREFIX + ta.value;
      return item.dataset.wavMent || '';
    });
    updateRowField(row.id, 'ment', lines.join('\n'));
  }

  function renumberLabels() {
    let ttsIdx = 0;
    mentList.querySelectorAll('.wav-ment-item').forEach((item, i) => {
      const label = item.querySelector('.wav-ment-label');
      if (!label) return;
      if (item.dataset.extraTts === '1') {
        ttsIdx++;
        label.textContent = `TTS ${ttsIdx}`;
      } else {
        label.textContent = `WAV ${i + 1}`;
      }
    });
  }

  // ── WAV 연결 항목 (0 ~ wavCount-1) ──────────────────────────────────────
  function buildWavLinkedItem(idx, raw) {
    const parsed = parseMentLine(raw);
    const item = document.createElement('div');
    item.className = 'wav-ment-item';
    item.dataset.wavMent = parsed.type === 'wav' ? raw : '';

    const label = document.createElement('span');
    label.className = 'wav-ment-label';
    label.textContent = `WAV ${idx + 1}`;

    const toggle = document.createElement('div');
    toggle.className = 'wav-tts-toggle';
    const wavBtn = document.createElement('button');
    wavBtn.className = 'wav-tts-btn' + (parsed.type === 'wav' ? ' active' : '');
    wavBtn.textContent = 'WAV';
    wavBtn.type = 'button';
    const ttsBtn = document.createElement('button');
    ttsBtn.className = 'wav-tts-btn' + (parsed.type === 'tts' ? ' active' : '');
    ttsBtn.textContent = 'TTS';
    ttsBtn.type = 'button';
    toggle.append(wavBtn, ttsBtn);

    const content = document.createElement('div');
    content.className = 'wav-ment-content';

    function renderWavMode(text) {
      content.innerHTML = '';
      item.dataset.wavMent = text;
      const div = document.createElement('div');
      div.className = 'wav-ment-readonly' + (text ? '' : ' wav-ment-empty');
      div.textContent = text || '(멘트 없음)';
      content.appendChild(div);
      wavBtn.classList.add('active');
      ttsBtn.classList.remove('active');
    }

    function renderTtsMode(text) {
      content.innerHTML = '';
      item.dataset.wavMent = '';
      const ta = document.createElement('textarea');
      ta.className = 'wav-tts-input';
      ta.value = text;
      ta.placeholder = 'TTS 텍스트 입력...';
      ta.rows = 2;
      ta.addEventListener('input', () => {
        autoResizeTextarea(ta);
        syncMent();
      });
      setTimeout(() => {
        autoResizeTextarea(ta);
      }, 0);
      content.appendChild(ta);
      ttsBtn.classList.add('active');
      wavBtn.classList.remove('active');
    }

    parsed.type === 'tts' ? renderTtsMode(parsed.text) : renderWavMode(parsed.text);

    wavBtn.onclick = () => {
      if (wavBtn.classList.contains('active')) return;
      renderWavMode('');
      syncMent();
    };
    ttsBtn.onclick = () => {
      if (ttsBtn.classList.contains('active')) return;
      const cur = content.querySelector('.wav-ment-readonly')?.textContent;
      renderTtsMode(cur === '(멘트 없음)' ? '' : (cur || ''));
      syncMent();
    };

    item.append(label, toggle, content);
    return item;
  }

  // ── 독립 항목 (WAV/TTS 자유 선택) ─────────────────────────────────────
  function buildExtraItem(parsed, focusOnCreate = false) {
    const item = document.createElement('div');
    item.className = 'wav-ment-item';
    item.dataset.extraTts = '1';
    item.dataset.wavMent = '';
    item.dataset.ewavLine = '';

    const label = document.createElement('span');
    label.className = 'wav-ment-label wav-ment-label-tts';
    label.textContent = parsed.type === 'ewav' ? 'WAV' : 'TTS';

    const toggle = document.createElement('div');
    toggle.className = 'wav-tts-toggle';
    const wavBtn = document.createElement('button');
    wavBtn.className = 'wav-tts-btn' + (parsed.type === 'ewav' ? ' active' : '');
    wavBtn.textContent = 'WAV';
    wavBtn.type = 'button';
    const ttsBtn = document.createElement('button');
    ttsBtn.className = 'wav-tts-btn' + (parsed.type !== 'ewav' ? ' active' : '');
    ttsBtn.textContent = 'TTS';
    ttsBtn.type = 'button';
    toggle.append(wavBtn, ttsBtn);

    const content = document.createElement('div');
    content.className = 'wav-ment-content';

    function renderExtraTts(text) {
      content.innerHTML = '';
      item.dataset.ewavLine = '';
      label.textContent = 'TTS';
      label.className = 'wav-ment-label wav-ment-label-tts';
      const ta = document.createElement('textarea');
      ta.className = 'wav-tts-input';
      ta.value = text;
      ta.placeholder = 'TTS 텍스트 입력...';
      ta.rows = 2;
      ta.addEventListener('input', () => {
        autoResizeTextarea(ta);
        syncMent();
      });
      setTimeout(() => {
        autoResizeTextarea(ta);
        if (focusOnCreate) ta.focus();
      }, 0);
      content.appendChild(ta);
      ttsBtn.classList.add('active');
      wavBtn.classList.remove('active');
      renumberLabels();
    }

    function renderExtraWav(filename, ment) {
      content.innerHTML = '';
      label.textContent = 'WAV';
      label.className = 'wav-ment-label';

      // WAV 파일 검색 인풋
      const searchWrap = document.createElement('div');
      searchWrap.className = 'extra-wav-search-wrap';

      const searchInput = document.createElement('input');
      searchInput.type = 'text';
      searchInput.className = 'extra-wav-search';
      searchInput.placeholder = 'WAV 파일 검색...';
      searchInput.value = filename || '';

      const dropdown = document.createElement('div');
      dropdown.className = 'extra-wav-dropdown';
      dropdown.style.display = 'none';

      function selectWavFile(f) {
        searchInput.value = f.filename;
        dropdown.style.display = 'none';
        item.dataset.ewavLine = EWAV_PREFIX + f.filename + '|' + (f.ment || '');
        // 멘트 표시
        mentDisplay.textContent = f.ment || '(멘트 없음)';
        mentDisplay.className = 'wav-ment-readonly' + (f.ment ? '' : ' wav-ment-empty');
        wavBtn.classList.add('active');
        ttsBtn.classList.remove('active');
        syncMent();
      }

      searchInput.addEventListener('input', async () => {
        const q = searchInput.value.toLowerCase().trim();
        dropdown.innerHTML = '';
        if (!q) {
          dropdown.style.display = 'none';
          return;
        }
        let files = wavFileCache;
        if (!files.length) {
          try {
            const r = await fetch(`${API}/api/wav-files`);
            files = wavFileCache = await r.json();
          } catch (_) {
          }
        }
        const matches = files.filter(f =>
            f.filename.toLowerCase().includes(q) || (f.ment || '').toLowerCase().includes(q)
        ).slice(0, 8);
        if (!matches.length) {
          dropdown.style.display = 'none';
          return;
        }
        matches.forEach(f => {
          const opt = document.createElement('div');
          opt.className = 'extra-wav-option';
          const nm = document.createElement('span');
          nm.className = 'extra-wav-opt-name';
          nm.textContent = f.filename;
          const mt = document.createElement('span');
          nm.className = 'extra-wav-opt-ment';
          mt.textContent = f.ment || '';
          opt.append(nm, mt);
          opt.onmousedown = e => {
            e.preventDefault();
            selectWavFile(f);
          };
          dropdown.appendChild(opt);
        });
        dropdown.style.display = 'block';
      });
      searchInput.addEventListener('blur', () => setTimeout(() => {
        dropdown.style.display = 'none';
      }, 150));

      searchWrap.append(searchInput, dropdown);

      // 기존 ment 표시
      const mentDisplay = document.createElement('div');
      mentDisplay.className = 'wav-ment-readonly' + (ment ? '' : ' wav-ment-empty');
      mentDisplay.textContent = ment || (filename ? '(멘트 없음)' : 'WAV 파일을 검색하세요');

      if (filename) {
        item.dataset.ewavLine = EWAV_PREFIX + filename + '|' + ment;
      }

      content.append(searchWrap, mentDisplay);
      wavBtn.classList.add('active');
      ttsBtn.classList.remove('active');
      renumberLabels();
    }

    // 초기 렌더링
    if (parsed.type === 'ewav') {
      renderExtraWav(parsed.filename, parsed.text);
    } else {
      renderExtraTts(parsed.text);
    }

    wavBtn.onclick = () => {
      if (wavBtn.classList.contains('active')) return;
      renderExtraWav('', '');
      syncMent();
    };
    ttsBtn.onclick = () => {
      if (ttsBtn.classList.contains('active')) return;
      renderExtraTts('');
      syncMent();
    };

    const rmBtn = document.createElement('button');
    rmBtn.className = 'wav-rm-btn';
    rmBtn.type = 'button';
    rmBtn.textContent = '−';
    rmBtn.title = '삭제';
    rmBtn.onclick = () => {
      item.remove();
      renumberLabels();
      syncMent();
    };

    item.append(label, toggle, content, rmBtn);
    return item;
  }

  // 모든 항목 복원 (WAV 연결 없이 독립 항목으로)
  mentLines.forEach(line => {
    const parsed = parseMentLine(line);
    mentList.appendChild(buildExtraItem(parsed));
  });

  // 항목이 없으면 빈 TTS 1개
  if (mentList.children.length === 0) {
    mentList.appendChild(buildExtraItem({type: 'tts', text: ''}));
  }

  container.appendChild(mentList);

  // + 항목 추가 버튼
  const addBtn = document.createElement('button');
  addBtn.className = 'wav-add-btn wav-add-tts-btn';
  addBtn.type = 'button';
  addBtn.textContent = '+ 항목 추가';
  addBtn.onclick = () => {
    mentList.appendChild(buildExtraItem({type: 'tts', text: ''}, true));
    renumberLabels();
    syncMent();
  };
  container.appendChild(addBtn);

  renumberLabels();
}

function syncWavMentCount(mentContainer, row) {
  buildWavMentCell(mentContainer, row);
}

function renumberWavItems(container) {
  container.querySelectorAll('.wav-num').forEach((el, i) => {
    el.textContent = `${i + 1}.`;
  });
}

function renumberWavMentItems(mentList) {
  mentList.querySelectorAll('.wav-ment-label').forEach((el, i) => {
    el.textContent = `WAV ${i + 1}`;
  });
}

function createRowElement(row, isSub, subCount) {
  const tr = document.createElement('tr');
  tr.dataset.id = row.id;
  tr.dataset.rowType = row.row_type;
  const noteClass = row.note
      ? (row.note_color && NOTE_COLOR_BG[row.note_color] ? ` row-note-${row.note_color}` : ' row-has-note')
      : '';
  tr.className = (isSub ? 'row-sub' : 'row-parent') + noteClass;
  if (isSub) tr.dataset.parentId = row.parent_id;
  tr.draggable = true;
  setupDrag(tr);

  const label = computeStepLabel(row);

  // ── 0. 대분류 컬럼 ──────────────────────────────────────────────────
  const tdMajorCategory = document.createElement('td');
  tdMajorCategory.className = 'cell-major-category';
  const majorCategoryDiv = document.createElement('div');
  majorCategoryDiv.className = 'cell-text placeholder';
  majorCategoryDiv.contentEditable = true;
  majorCategoryDiv.dataset.placeholder = '대분류...';
  majorCategoryDiv.dataset.field = 'major_category';
  majorCategoryDiv.dataset.rowId = row.id;
  majorCategoryDiv.textContent = row.major_category || '';
  majorCategoryDiv.addEventListener('input', () => updateRowField(row.id, 'major_category', majorCategoryDiv.textContent));
  majorCategoryDiv.addEventListener('keydown', e => {
    if (e.key === 'Tab' && !e.shiftKey) {
      e.preventDefault();
      const nextInput = tr.querySelector('.step-name-input');
      if (nextInput) nextInput.focus();
    }
  });
  tdMajorCategory.appendChild(majorCategoryDiv);
  tr.appendChild(tdMajorCategory);

  // ── 1. 단계 컬럼 — 메인/서브 모두 자체 셀, rowspan 없음 ──────────────
  const tdStep = document.createElement('td');
  tdStep.className = 'cell-step';
  if (!isSub && subCount > 0) {
    const btn = document.createElement('button');
    btn.className = 'collapse-btn';
    btn.title = '접기/펼치기';
    btn.textContent = '▼';
    btn.onclick = () => toggleCollapse(row.id);
    tdStep.appendChild(btn);
  }
  tdStep.appendChild(buildStepBadge(label, isSub));
  tr.appendChild(tdStep);

  // ── 2. 기능/단계명 column ──────────────────────────────────────────────
  const tdStepName = document.createElement('td');
  tdStepName.className = 'cell-stepname';
  // 통합 유형 셀렉터 (행 유형 + 안내 유형)
  const TYPE_BADGE_CLASS = {
    normal: 'type-normal', start: 'type-start', end: 'type-end',
    menu: 'type-menu', transfer: 'type-transfer', error: 'type-error',
    api: 'type-api', var_set: 'type-var-set',
    '안내하기': 'type-guide', '음성': 'type-voice', 'DTMF': 'type-dtmf', '멀티모달': 'type-multi',
  };
  // 현재 선택값: guide_type이 있으면 guide_type, 없으면 row_type
  const currentTypeVal = row.guide_type || row.row_type || 'normal';
  const typeSelect = document.createElement('select');
  typeSelect.className = `row-type-badge ${TYPE_BADGE_CLASS[currentTypeVal] || 'type-normal'}`;
  typeSelect.title = '유형 변경';

  const grpRow = document.createElement('optgroup');
  grpRow.label = '업무 유형';
  ROW_TYPES.forEach(rt => {
    const o = document.createElement('option');
    o.value = `row:${rt.value}`;
    o.textContent = rt.label;
    if (!row.guide_type && rt.value === row.row_type) o.selected = true;
    grpRow.appendChild(o);
  });
  const grpGuide = document.createElement('optgroup');
  grpGuide.label = '안내 유형';
  GUIDE_TYPES.filter(gt => gt.value).forEach(gt => {
    const o = document.createElement('option');
    o.value = `guide:${gt.value}`;
    o.textContent = gt.label;
    if (row.guide_type === gt.value) o.selected = true;
    grpGuide.appendChild(o);
  });
  typeSelect.appendChild(grpRow);
  typeSelect.appendChild(grpGuide);
// createRowElement 파라미터에 majorRowspan, groupedIds 추가
  function createRowElement(row, isSub, subCount, majorRowspan = 1, groupedIds = []) {
    const tr = document.createElement('tr');
    tr.dataset.id = row.id;
    tr.dataset.rowType = row.row_type;
    const noteClass = row.note
        ? (row.note_color && NOTE_COLOR_BG[row.note_color] ? ` row-note-${row.note_color}` : ' row-has-note')
        : '';

    // _collapsed 상태에 따라 클래스 추가
    const collapseClass = row._collapsed ? ' row-collapsed' : '';
    tr.className = (isSub ? 'row-sub' : 'row-parent') + noteClass + collapseClass;

    if (isSub) tr.dataset.parentId = row.parent_id;
    tr.draggable = true;
    setupDrag(tr);

    const label = computeStepLabel(row);

    // ── 0. 대분류 컬럼 (병합 로직 적용) ──────────────────────────────────────────
    if (!isSub && majorRowspan > 0) {
      const tdMajorCategory = document.createElement('td');
      tdMajorCategory.className = 'cell-major-category';
      tdMajorCategory.rowSpan = majorRowspan;
      tdMajorCategory.style.verticalAlign = 'middle';
      tdMajorCategory.style.position = 'relative'; // 버튼 배치를 위함

      const majorCategoryDiv = document.createElement('div');
      majorCategoryDiv.className = 'cell-text placeholder';
      majorCategoryDiv.contentEditable = true;
      majorCategoryDiv.dataset.placeholder = '대분류...';
      majorCategoryDiv.dataset.field = 'major_category';
      majorCategoryDiv.dataset.rowId = row.id;
      majorCategoryDiv.textContent = row.major_category || '';

      // Blur 이벤트 시 병합된 모든 행의 데이터를 일괄 수정하고 테이블 리렌더링
      majorCategoryDiv.addEventListener('blur', (e) => {
        const newVal = majorCategoryDiv.textContent.trim();
        let changed = false;
        groupedIds.forEach(id => {
          const r = rows.find(x => x.id === id);
          if (r && (r.major_category || '') !== newVal) {
            r.major_category = newVal;
            changed = true;
          }
        });

        if (changed) {
          isDirty = true;
          scheduleAutoSave();

          // 리렌더링 후에도 포커스를 유지하기 위한 처리
          let nextFocusRowId = null;
          let nextFocusField = null;
          if (e.relatedTarget && e.relatedTarget.dataset && e.relatedTarget.dataset.rowId) {
            nextFocusRowId = parseInt(e.relatedTarget.dataset.rowId);
            nextFocusField = e.relatedTarget.dataset.field;
          }

          renderTable();

          if (nextFocusRowId && nextFocusField) {
            setTimeout(() => focusCell(nextFocusRowId, nextFocusField), 0);
          }
        }
      });

      majorCategoryDiv.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          majorCategoryDiv.blur(); // Enter 입력 시 즉시 병합 저장
        }
        if (e.key === 'Tab' && !e.shiftKey) {
          e.preventDefault();
          const nextInput = tr.querySelector('.step-name-input');
          if (nextInput) nextInput.focus();
        }
      });

      tdMajorCategory.appendChild(majorCategoryDiv);

      // 여러 행이 병합된 경우에만 '분리' 버튼 표시
      if (groupedIds.length > 1) {
        const splitBtn = document.createElement('button');
        splitBtn.className = 'btn-split-group';
        splitBtn.innerHTML = '✂️ 분리';
        splitBtn.title = '이 대분류로 묶인 행들을 개별 행으로 분리합니다';
        splitBtn.onclick = (e) => {
          e.stopPropagation();
          if(!confirm('이 대분류 그룹을 개별 행으로 분리하시겠습니까?')) return;

          // 첫 번째 행은 이름을 유지하고, 나머지 행들의 카테고리를 비워 그룹 해제
          groupedIds.slice(1).forEach(id => {
            const r = rows.find(x => x.id === id);
            if (r) r.major_category = '';
          });
          isDirty = true;
          scheduleAutoSave();
          renderTable();
        };
        tdMajorCategory.appendChild(splitBtn);
      }

      tr.appendChild(tdMajorCategory);
    }

    // ── 1. 단계 컬럼 ─────────────────────────────────────────────────────────
    const tdStep = document.createElement('td');
    tdStep.className = 'cell-step';
    if (!isSub && subCount > 0) {
      const btn = document.createElement('button');
      btn.className = 'collapse-btn';
      btn.title = '접기/펼치기';
      btn.textContent = row._collapsed ? '▶' : '▼';
      btn.onclick = () => toggleCollapse(row.id);
      tdStep.appendChild(btn);
    }
    tdStep.appendChild(buildStepBadge(label, isSub));
    tr.appendChild(tdStep);

    // ── 2. 기능/단계명 column ──────────────────────────────────────────────
    const tdStepName = document.createElement('td');
    tdStepName.className = 'cell-stepname';
    const TYPE_BADGE_CLASS = {
      normal: 'type-normal', start: 'type-start', end: 'type-end',
      menu: 'type-menu', transfer: 'type-transfer', error: 'type-error',
      api: 'type-api', var_set: 'type-var-set',
      '안내하기': 'type-guide', '음성': 'type-voice', 'DTMF': 'type-dtmf', '멀티모달': 'type-multi',
    };
    const currentTypeVal = row.guide_type || row.row_type || 'normal';
    const typeSelect = document.createElement('select');
    typeSelect.className = `row-type-badge ${TYPE_BADGE_CLASS[currentTypeVal] || 'type-normal'}`;
    typeSelect.title = '유형 변경';

    const grpRow = document.createElement('optgroup');
    grpRow.label = '업무 유형';
    ROW_TYPES.forEach(rt => {
      const o = document.createElement('option');
      o.value = `row:${rt.value}`;
      o.textContent = rt.label;
      if (!row.guide_type && rt.value === row.row_type) o.selected = true;
      grpRow.appendChild(o);
    });
    const grpGuide = document.createElement('optgroup');
    grpGuide.label = '안내 유형';
    GUIDE_TYPES.filter(gt => gt.value).forEach(gt => {
      const o = document.createElement('option');
      o.value = `guide:${gt.value}`;
      o.textContent = gt.label;
      if (row.guide_type === gt.value) o.selected = true;
      grpGuide.appendChild(o);
    });
    typeSelect.appendChild(grpRow);
    typeSelect.appendChild(grpGuide);

    const AUTO_SUB_GUIDE_TYPES = new Set(['DTMF', '음성']);

    typeSelect.addEventListener('change', () => {
      const raw = typeSelect.value;
      const [kind, val] = raw.split(':');
      typeSelect.className = `row-type-badge ${TYPE_BADGE_CLASS[val] || 'type-normal'}`;
      if (kind === 'guide') {
        updateRowField(row.id, 'guide_type', val);
        applyGuideMode(val);
        if (!isSub && AUTO_SUB_GUIDE_TYPES.has(val)) {
          const existing = getSubRows(row.id);
          if (!existing.length) setTimeout(() => addSubTask(row.id), 0);
        }
      } else {
        updateRowField(row.id, 'row_type', val);
        updateRowField(row.id, 'guide_type', '');
        tr.dataset.rowType = val;
        applyGuideMode('');
      }
    });
    tdStepName.appendChild(typeSelect);

    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'step-name-input';
    nameInput.placeholder = isSub ? '조건명...' : '기능명...';
    nameInput.value = row.step_name || '';
    nameInput.addEventListener('input', () => updateRowField(row.id, 'step_name', nameInput.value));
    nameInput.addEventListener('click', e => e.stopPropagation());
    nameInput.addEventListener('keydown', e => {
      if (e.key === 'Tab' && !e.shiftKey) {
        e.preventDefault();
        const nextInput = tr.querySelector('[data-field="condition"]');
        if (nextInput) openCondBuilder(row.id, nextInput, nextInput.parentElement.querySelector('.cond-open-btn'));
      }
    });
    tdStepName.appendChild(nameInput);
    tr.appendChild(tdStepName);

    // ── 3. Condition / 4. TO-BE / 6. input_value / 7. 다음단계 등 ────────────────
    const tdCond = document.createElement('td');
    const tdMent = document.createElement('td');
    tdMent.className = 'cell-ment-combined';
    const mentContent = document.createElement('div');
    mentContent.className = 'ment-content';
    tdMent.appendChild(mentContent);

    const WAV_GUIDE_TYPES = new Set(['안내하기', 'DTMF', '음성']);
    function applyGuideMode(guideType) {
      tdCond.innerHTML = '';
      mentContent.innerHTML = '';
      buildNormalCondCell(tdCond, row, tr);
      if (WAV_GUIDE_TYPES.has(guideType)) buildWavMentCell(mentContent, row);
      else buildNormalMentCell(mentContent, row, tr);
    }
    applyGuideMode(row.guide_type);

    if (isSub && row.parent_id) {
      tdCond.style.cursor = 'pointer';
      tdCond.title = '메인 단계로 이동';
      tdCond.addEventListener('click', () => {
        const parentTr = document.querySelector(`tr[data-id="${row.parent_id}"]`);
        if (parentTr) {
          parentTr.scrollIntoView({behavior: 'smooth', block: 'center'});
          parentTr.classList.add('row-flash');
          setTimeout(() => parentTr.classList.remove('row-flash'), 1000);
        }
      });
    }
    tr.appendChild(tdCond);
    tr.appendChild(tdMent);

    // Input Value
    const tdInput = document.createElement('td');
    const divInput = document.createElement('div');
    divInput.className = 'cell-text placeholder';
    divInput.contentEditable = true;
    divInput.dataset.placeholder = '입력값...';
    divInput.dataset.field = 'input_value';
    divInput.dataset.rowId = row.id;
    divInput.textContent = row.input_value || '';
    divInput.addEventListener('input', () => updateRowField(row.id, 'input_value', divInput.textContent));
    divInput.addEventListener('keydown', e => {
      if ((e.key === 'Tab' || e.key === 'Enter') && !e.shiftKey) { e.preventDefault(); focusNextCell(tr, divInput); }
    });
    tdInput.appendChild(divInput);
    tr.appendChild(tdInput);

    // Next Step
    const tdNext = document.createElement('td');
    const nextWrap = document.createElement('div');
    nextWrap.className = 'next-step-wrap';
    const hasSubRows = !isSub && subCount > 0;
    const nextSel = document.createElement('select');
    nextSel.className = 'next-step-select';
    nextSel.dataset.rowId = row.id;

    if (hasSubRows) {
      nextSel.disabled = true;
      const o = document.createElement('option');
      o.value = ''; o.textContent = '서브행에서 설정';
      nextSel.appendChild(o);
    } else {
      const emptyOpt = document.createElement('option');
      emptyOpt.value = ''; emptyOpt.textContent = '-- 선택 --';
      nextSel.appendChild(emptyOpt);
      const stepOpts = getStepOptions();
      stepOpts.forEach(opt => {
        if (opt.rowId === row.id) return;
        const o = document.createElement('option');
        o.value = opt.label; o.textContent = opt.label;
        if (row.next_step === opt.label) o.selected = true;
        nextSel.appendChild(o);
      });
      if (row.next_step && !stepOpts.find(o => o.label === row.next_step)) {
        const o = document.createElement('option');
        o.value = row.next_step; o.textContent = `${row.next_step} (변경됨)`;
        o.selected = true;
        nextSel.insertBefore(o, nextSel.children[1]);
      }
      nextSel.addEventListener('change', () => updateRowField(row.id, 'next_step', nextSel.value));
    }

    const navBtn = document.createElement('button');
    navBtn.className = 'nav-btn'; navBtn.innerHTML = '→';

    if (hasSubRows) {
      navBtn.title = '첫 번째 서브행으로 이동';
      navBtn.disabled = false;
      navBtn.onclick = () => {
        const subTrs = document.querySelectorAll(`tr[data-parent-id="${row.id}"]`);
        if (!subTrs.length) return;
        subTrs[0].scrollIntoView({behavior: 'smooth', block: 'center'});
        subTrs.forEach(tr => {
          tr.classList.add('row-sub-highlight');
          setTimeout(() => tr.classList.remove('row-sub-highlight'), 1500);
        });
        const sel = subTrs[0].querySelector('.next-step-select');
        if (sel) setTimeout(() => sel.focus(), 400);
      };
    } else {
      navBtn.title = '해당 단계로 이동';
      navBtn.disabled = !row.next_step;
      navBtn.onclick = () => navigateToStep(nextSel.value);
      nextSel.addEventListener('change', () => { navBtn.disabled = !nextSel.value; });
    }

    nextWrap.appendChild(nextSel);
    nextWrap.appendChild(navBtn);
    tdNext.appendChild(nextWrap);
    tr.appendChild(tdNext);

    // Variables
    const tdVar = document.createElement('td');
    tdVar.className = 'cell-var';
    tdVar.dataset.varRowId = String(row.id);
    tdVar.onclick = () => showVarModal(row.id);
    renderVarCell(tdVar, row.variable_setting, row.id);
    tr.appendChild(tdVar);

    // Actions
    const tdAct = document.createElement('td');
    tdAct.className = 'cell-actions';
    const actDiv = document.createElement('div');
    actDiv.className = 'action-btns';

    function makeActBtn(icon, label, cls, handler, title) {
      const btn = document.createElement('button');
      btn.className = `act-btn ${cls}`;
      btn.title = title || label;
      btn.innerHTML = `<span class="act-icon">${icon}</span><span class="act-label">${label}</span>`;
      btn.onclick = handler;
      return btn;
    }

    if (!isSub) actDiv.appendChild(makeActBtn('↳', '하위', 'act-sub', () => addSubTask(row.id), '하위 Task 추가'));
    actDiv.appendChild(makeActBtn('↑', '위로', 'act-up', e => { e.stopPropagation(); moveRow(row.id, 'up'); }, '위로 이동'));
    actDiv.appendChild(makeActBtn('↓', '아래', 'act-down', e => { e.stopPropagation(); moveRow(row.id, 'down'); }, '아래로 이동'));
    const noteBtn = makeActBtn('📝', '확인', 'act-note' + (row.note ? ' act-note-has' : ''), () => openNoteModal(row.id), '확인 필요 메모');
    noteBtn.dataset.noteBtn = row.id;
    actDiv.appendChild(noteBtn);
    actDiv.appendChild(makeActBtn('🗑', '삭제', 'act-del', () => deleteRow(row.id), '행 삭제'));

    tdAct.appendChild(actDiv);
    tr.appendChild(tdAct);

    tr.addEventListener('click', () => wsFocus(row.step_label || row.step_name || null));
    tr.addEventListener('contextmenu', e => { e.preventDefault(); showContextMenu(e, row.id); });
    return tr;
  }


  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.className = 'step-name-input';
  nameInput.placeholder = isSub ? '조건명...' : '기능명...';
  nameInput.value = row.step_name || '';
  nameInput.addEventListener('input', () => updateRowField(row.id, 'step_name', nameInput.value));
  nameInput.addEventListener('click', e => e.stopPropagation());
  nameInput.addEventListener('keydown', e => {
    if (e.key === 'Tab' && !e.shiftKey) {
      e.preventDefault();
      const nextInput = tr.querySelector('[data-field="condition"]');
      if (nextInput) {
        openCondBuilder(row.id, nextInput, nextInput.parentElement.querySelector('.cond-open-btn'));
      }
    }
  });
  tdStepName.appendChild(nameInput);
  tr.appendChild(tdStepName);

  // ── 3. Condition cell ────────────────────────────────────────────────────
  const tdCond = document.createElement('td');

  // ── 4. TO-BE cell ────────────────────────────────────────────────────────
  const tdMent = document.createElement('td');
  tdMent.className = 'cell-ment-combined';

  const mentContent = document.createElement('div');
  mentContent.className = 'ment-content';
  tdMent.appendChild(mentContent);

  const WAV_GUIDE_TYPES = new Set(['안내하기', 'DTMF', '음성']);

  function applyGuideMode(guideType) {
    tdCond.innerHTML = '';
    mentContent.innerHTML = '';
    buildNormalCondCell(tdCond, row, tr);
    if (WAV_GUIDE_TYPES.has(guideType)) {
      buildWavMentCell(mentContent, row);
    } else {
      buildNormalMentCell(mentContent, row, tr);
    }
  }

  applyGuideMode(row.guide_type);

  // 서브행 조건 셀 클릭 → 메인행으로 포커스 이동
  if (isSub && row.parent_id) {
    tdCond.style.cursor = 'pointer';
    tdCond.title = '메인 단계로 이동';
    tdCond.addEventListener('click', () => {
      const parentTr = document.querySelector(`tr[data-id="${row.parent_id}"]`);
      if (parentTr) {
        parentTr.scrollIntoView({behavior: 'smooth', block: 'center'});
        parentTr.classList.add('row-flash');
        setTimeout(() => parentTr.classList.remove('row-flash'), 1000);
      }
    });
  }

  tr.appendChild(tdCond);
  tr.appendChild(tdMent);

  // ── 6. input_value ────────────────────────────────────────────────────────
  {
    const td = document.createElement('td');
    const div = document.createElement('div');
    div.className = 'cell-text placeholder';
    div.contentEditable = true;
    div.dataset.placeholder = '입력값...';
    div.dataset.field = 'input_value';
    div.dataset.rowId = row.id;
    div.textContent = row.input_value || '';
    div.addEventListener('input', () => updateRowField(row.id, 'input_value', div.textContent));
    div.addEventListener('keydown', e => {
      if (e.key === 'Tab') {
        e.preventDefault();
        focusNextCell(tr, div);
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        focusNextCell(tr, div);
      }
    });
    td.appendChild(div);
    tr.appendChild(td);
  }

  // ── 7. 다음단계 — dropdown + navigate button ──────────────────────────────
  const tdNext = document.createElement('td');
  const nextWrap = document.createElement('div');
  nextWrap.className = 'next-step-wrap';

  const hasSubRows = !isSub && subCount > 0;

  const nextSel = document.createElement('select');
  nextSel.className = 'next-step-select';
  nextSel.dataset.rowId = row.id;

  if (hasSubRows) {
    // 서브행이 있는 메인행 — 첫 서브행으로 이동 버튼
    nextSel.disabled = true;
    const o = document.createElement('option');
    o.value = '';
    o.textContent = '서브행에서 설정';
    nextSel.appendChild(o);
  } else {
    const emptyOpt = document.createElement('option');
    emptyOpt.value = '';
    emptyOpt.textContent = '-- 선택 --';
    nextSel.appendChild(emptyOpt);

    const stepOpts = getStepOptions();
    stepOpts.forEach(opt => {
      if (opt.rowId === row.id) return;
      const o = document.createElement('option');
      o.value = opt.label;
      o.textContent = opt.label;
      if (row.next_step === opt.label) o.selected = true;
      nextSel.appendChild(o);
    });

    if (row.next_step && !stepOpts.find(o => o.label === row.next_step)) {
      const o = document.createElement('option');
      o.value = row.next_step;
      o.textContent = `${row.next_step} (변경됨)`;
      o.selected = true;
      nextSel.insertBefore(o, nextSel.children[1]);
    }

    nextSel.addEventListener('change', () => updateRowField(row.id, 'next_step', nextSel.value));
  }

  const navBtn = document.createElement('button');
  navBtn.className = 'nav-btn';
  navBtn.innerHTML = '→';

  if (hasSubRows) {
    navBtn.title = '첫 번째 서브행으로 이동';
    navBtn.disabled = false;
    navBtn.onclick = () => {
      const subTrs = document.querySelectorAll(`tr[data-parent-id="${row.id}"]`);
      if (!subTrs.length) return;
      subTrs[0].scrollIntoView({behavior: 'smooth', block: 'center'});
      subTrs.forEach(tr => {
        tr.classList.add('row-sub-highlight');
        setTimeout(() => tr.classList.remove('row-sub-highlight'), 1500);
      });
      const sel = subTrs[0].querySelector('.next-step-select');
      if (sel) setTimeout(() => sel.focus(), 400);
    };
  } else {
    navBtn.title = '해당 단계로 이동';
    navBtn.disabled = !row.next_step;
    navBtn.onclick = () => navigateToStep(nextSel.value);
    nextSel.addEventListener('change', () => {
      navBtn.disabled = !nextSel.value;
    });
  }

  nextWrap.appendChild(nextSel);
  nextWrap.appendChild(navBtn);
  tdNext.appendChild(nextWrap);
  tr.appendChild(tdNext);

  // ── 8. variable_setting — chip display + modal edit ──────────────────────
  const tdVar = document.createElement('td');
  tdVar.className = 'cell-var';
  tdVar.dataset.varRowId = String(row.id);
  tdVar.onclick = () => showVarModal(row.id);
  renderVarCell(tdVar, row.variable_setting, row.id);
  tr.appendChild(tdVar);

  // ── 9. Actions ───────────────────────────────────────────────────────────
  const tdAct = document.createElement('td');
  tdAct.className = 'cell-actions';

  // Action buttons row
  const actDiv = document.createElement('div');
  actDiv.className = 'action-btns';

  function makeActBtn(icon, label, cls, handler, title) {
    const btn = document.createElement('button');
    btn.className = `act-btn ${cls}`;
    btn.title = title || label;
    btn.innerHTML = `<span class="act-icon">${icon}</span><span class="act-label">${label}</span>`;
    btn.onclick = handler;
    return btn;
  }

  if (!isSub) {
    actDiv.appendChild(makeActBtn('↳', '하위', 'act-sub', () => addSubTask(row.id), '하위 Task 추가'));
  }
  actDiv.appendChild(makeActBtn('↑', '위로', 'act-up', e => {
    e.stopPropagation();
    moveRow(row.id, 'up');
  }, '위로 이동'));
  actDiv.appendChild(makeActBtn('↓', '아래', 'act-down', e => {
    e.stopPropagation();
    moveRow(row.id, 'down');
  }, '아래로 이동'));
  const noteBtn = makeActBtn('📝', '확인', 'act-note' + (row.note ? ' act-note-has' : ''), () => openNoteModal(row.id), '확인 필요 메모');
  noteBtn.dataset.noteBtn = row.id;
  actDiv.appendChild(noteBtn);
  actDiv.appendChild(makeActBtn('🗑', '삭제', 'act-del', () => deleteRow(row.id), '행 삭제'));

  tdAct.appendChild(actDiv);
  tr.appendChild(tdAct);

  tr.addEventListener('click', () => wsFocus(row.step_label || row.step_name || null));
  tr.addEventListener('contextmenu', e => {
    e.preventDefault();
    showContextMenu(e, row.id);
  });
  return tr;
}

/* ── Cell Focus / Tab Navigation ────────────────────────────────────────────── */
function focusCell(rowId, field) {
  const cell = document.querySelector(`[data-row-id="${rowId}"][data-field="${field}"]`);
  if (cell) {
    cell.focus();
    placeCursorAtEnd(cell);
  }
}

// Tab order: condition → ment → input_value → (next_step select) → note
function focusNextCell(tr, currentDiv) {
  const fields = ['condition', 'ment', 'input_value'];
  const curField = currentDiv.dataset.field;
  const idx = fields.indexOf(curField);

  // After input_value, move to next_step select
  if (curField === 'input_value') {
    const sel = tr.querySelector('.next-step-select');
    if (sel) {
      sel.focus();
      return;
    }
  }
  if (idx >= 0 && idx < fields.length - 1) {
    const nextField = fields[idx + 1];
    const next = tr.querySelector(`[data-field="${nextField}"]`);
    if (next) {
      next.focus();
      placeCursorAtEnd(next);
    }
  } else {
    const nextTr = tr.nextElementSibling;
    if (nextTr) {
      const next = nextTr.querySelector('[data-field="condition"]');
      if (next) {
        next.focus();
        placeCursorAtEnd(next);
      }
    }
  }
}

function placeCursorAtEnd(el) {
  const range = document.createRange();
  const sel = window.getSelection();
  range.selectNodeContents(el);
  range.collapse(false);
  sel.removeAllRanges();
  sel.addRange(range);
}

/* ── Collapse ───────────────────────────────────────────────────────────────── */
function toggleCollapse(parentId) {
  const row = getRowById(parentId);
  if (row) {
    row._collapsed = !row._collapsed;
    renderTable(); // DOM 조작 대신 State 변경 후 리렌더링 (병합셀 레이아웃 유지)
  }
}

function collapseAll() {
  getTopRows().forEach(r => {
    if (getSubRows(r.id).length) r._collapsed = true;
  });
  renderTable();
}

function expandAll() {
  getTopRows().forEach(r => { r._collapsed = false; });
  renderTable();
}

/* ── Search ─────────────────────────────────────────────────────────────────── */
function filterRows() {
  const q = document.getElementById('searchInput').value.trim().toLowerCase();
  document.querySelectorAll('#tableBody tr').forEach(tr => {
    tr.classList.toggle('row-filtered-out', q ? !tr.textContent.toLowerCase().includes(q) : false);
  });
}

function clearSearch() {
  document.getElementById('searchInput').value = '';
  filterRows();
}

/* ── Context Menu ───────────────────────────────────────────────────────────── */
function showContextMenu(e, rowId) {
  ctxTargetRowId = rowId;
  const menu = document.getElementById('contextMenu');
  menu.classList.add('active');
  let x = e.clientX, y = e.clientY;
  if (x + 180 > window.innerWidth) x = window.innerWidth - 185;
  if (y + 180 > window.innerHeight) y = window.innerHeight - 185;
  menu.style.left = x + 'px';
  menu.style.top = y + 'px';
}

function closeContextMenu() {
  document.getElementById('contextMenu').classList.remove('active');
}

function ctxAddSubTask() {
  closeContextMenu();
  const r = getRowById(ctxTargetRowId);
  if (r) addSubTask(r.parent_id || r.id);
}

function ctxAddRowAfter() {
  closeContextMenu();
  const r = getRowById(ctxTargetRowId);
  if (r) addRow(r.parent_id ? r.parent_id : r.id);
}

function ctxMoveUp() {
  closeContextMenu();
  moveRow(ctxTargetRowId, 'up');
}

function ctxMoveDown() {
  closeContextMenu();
  moveRow(ctxTargetRowId, 'down');
}

function ctxDeleteRow() {
  closeContextMenu();
  deleteRow(ctxTargetRowId);
}

/* ── Drag & Drop ────────────────────────────────────────────────────────────── */
let dragSrcId = null;

function setupDrag(tr) {
  tr.addEventListener('dragstart', e => {
    dragSrcId = parseInt(tr.dataset.id);
    tr.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
  });
  tr.addEventListener('dragend', () => {
    tr.classList.remove('dragging');
    clearDragOver();
  });
  tr.addEventListener('dragover', e => {
    e.preventDefault();
    clearDragOver();
    tr.classList.add('drag-over');
  });
  tr.addEventListener('drop', e => {
    e.preventDefault();
    const targetId = parseInt(tr.dataset.id);
    if (dragSrcId && dragSrcId !== targetId) {
      const src = getRowById(dragSrcId);
      const tgt = getRowById(targetId);
      // Only swap rows that are at the same level (same parent_id)
      if (src && tgt && src.parent_id === tgt.parent_id) {
        pushUndo();
        const tmp = src.step_order;
        src.step_order = tgt.step_order;
        tgt.step_order = tmp;
        // Children follow automatically because they reference parent_id, not step_order
        renderTable();
      }
    }
    clearDragOver();
  });
}

function clearDragOver() {
  document.querySelectorAll('.drag-over').forEach(el => el.classList.remove('drag-over'));
}

/* ── Save ───────────────────────────────────────────────────────────────────── */
function scheduleAutoSave() {
  clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(() => saveAll(true), 3000);
}

async function saveAll(auto = false) {
  if (!currentScenarioId) return;

  const res = await fetch(`${API}/api/scenarios/${currentScenarioId}/rows/bulk`, {
    method: 'POST', credentials: 'include',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({rows})
  });

  if (res.ok) {
    isDirty = false;
    if (!auto) {
      // 수동 저장: 서버에서 실제 ID로 새로고침 후 재렌더링
      const fresh = await fetch(`${API}/api/scenarios/${currentScenarioId}/rows`);
      rows = await fresh.json();
      renderTable();
      toast('저장되었습니다', 'success');
      setStatus('저장 완료');
    } else {
      // 자동저장: DOM 건드리지 않고 상태 표시만 업데이트
      document.getElementById('autoSaveStatus').textContent = `자동저장 ${new Date().toLocaleTimeString()}`;
    }
  } else {
    const err = await res.json().catch(() => ({}));
    toast(`저장 실패: ${err.error || res.status}`, 'error');
  }
}

/* ── Excel Export ───────────────────────────────────────────────────────────── */
async function exportExcel() {
  if (!currentScenarioId) {
    toast('시나리오를 먼저 선택해주세요', 'error');
    return;
  }
  await saveAll();
  window.location.href = `${API}/api/scenarios/${currentScenarioId}/export`;
  toast('엑셀 다운로드 시작', 'success');
}

/* ── Import Steps from Another Scenario ─────────────────────────────────────── */
let _importRows = [];  // rows fetched from selected scenario
let _importChecked = new Set(); // checked parent ids (temp ids for display)

async function openImportStepsModal() {
  if (!currentScenarioId) {
    toast('시나리오를 먼저 선택해주세요', 'error');
    return;
  }
  _importRows = [];
  _importChecked = new Set();

  // 시나리오 목록 채우기 (현재 시나리오 제외)
  const sel = document.getElementById('importScenarioSelect');
  sel.innerHTML = '<option value="">-- 시나리오를 선택하세요 --</option>';
  const all = await fetch(`${API}/api/scenarios`).then(r => r.json());
  all.filter(s => s.id !== currentScenarioId).forEach(s => {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = s.name;
    sel.appendChild(opt);
  });

  document.getElementById('importStepsListWrap').innerHTML =
      '<div class="import-steps-empty">시나리오를 선택하면 단계 목록이 표시됩니다.</div>';
  document.getElementById('importStepsCount').textContent = '';
  document.getElementById('importStepsModal').classList.add('active');
}

function closeImportStepsModal(e) {
  if (e && e.target !== document.getElementById('importStepsModal')) return;
  document.getElementById('importStepsModal').classList.remove('active');
}

async function loadImportScenarioRows() {
  const sid = document.getElementById('importScenarioSelect').value;
  const wrap = document.getElementById('importStepsListWrap');
  if (!sid) {
    wrap.innerHTML = '<div class="import-steps-empty">시나리오를 선택하면 단계 목록이 표시됩니다.</div>';
    return;
  }
  wrap.innerHTML = '<div class="import-steps-empty">불러오는 중...</div>';
  const fetched = await fetch(`${API}/api/scenarios/${sid}/rows`).then(r => r.json());
  _importRows = fetched;
  _importChecked = new Set();
  renderImportStepsList();
}

function renderImportStepsList() {
  const wrap = document.getElementById('importStepsListWrap');
  const parents = _importRows.filter(r => !r.parent_id);
  if (!parents.length) {
    wrap.innerHTML = '<div class="import-steps-empty">이 시나리오에 단계가 없습니다.</div>';
    return;
  }

  wrap.innerHTML = '';
  parents.forEach(r => {
    const subs = _importRows.filter(s => s.parent_id === r.id);
    const isChecked = _importChecked.has(r.id);

    const item = document.createElement('div');
    item.className = 'import-step-item' + (isChecked ? ' checked' : '');
    item.dataset.rowId = r.id;

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = isChecked;
    cb.onchange = () => {
      if (cb.checked) _importChecked.add(r.id); else _importChecked.delete(r.id);
      item.classList.toggle('checked', cb.checked);
      updateImportCount();
    };

    const info = document.createElement('div');
    info.className = 'import-step-info';

    const top = document.createElement('div');
    top.className = 'import-step-top';
    const label = document.createElement('span');
    label.className = 'import-step-label';
    label.textContent = r.step_label || '(레이블 없음)';
    const name = document.createElement('span');
    name.className = 'import-step-name';
    name.textContent = r.step_name || '';
    const badge = document.createElement('span');
    badge.className = `import-step-badge row-type-${r.row_type || 'normal'}`;
    badge.textContent = r.guide_type || r.row_type || 'normal';
    top.append(label, name, badge);

    info.appendChild(top);

    if (subs.length) {
      const subList = document.createElement('div');
      subList.className = 'import-step-subs';
      subs.forEach(s => {
        const sd = document.createElement('span');
        sd.className = 'import-step-sub';
        sd.textContent = `↳ ${s.step_label || ''} ${s.step_name || ''}`.trim();
        subList.appendChild(sd);
      });
      info.appendChild(subList);
    }

    item.append(cb, info);
    item.onclick = e => {
      if (e.target === cb) return;
      cb.checked = !cb.checked;
      cb.onchange();
    };
    wrap.appendChild(item);
  });

  updateImportCount();
}

function importSelectAll(select) {
  const parents = _importRows.filter(r => !r.parent_id);
  if (select) parents.forEach(r => _importChecked.add(r.id));
  else _importChecked.clear();
  renderImportStepsList();
}

function updateImportCount() {
  document.getElementById('importStepsCount').textContent =
      _importChecked.size ? `${_importChecked.size}개 선택됨` : '';
}

async function confirmImportSteps() {
  if (!_importChecked.size) {
    toast('가져올 단계를 선택해주세요', 'error');
    return;
  }

  pushUndo();
  const tops = getTopRows();
  let nextOrder = tops.length ? tops[tops.length - 1].step_order + 1 : 1;

  const selectedParents = _importRows.filter(r => !r.parent_id && _importChecked.has(r.id));
  selectedParents.forEach(src => {
    const newId = nextTempId--;
    rows.push({
      id: newId, scenario_id: currentScenarioId, parent_id: null,
      step_order: nextOrder++, step_label: src.step_label, step_name: src.step_name,
      major_category: src.major_category || '', guide_type: src.guide_type, condition: src.condition, ment: src.ment,
      input_value: src.input_value, next_step: src.next_step,
      variable_setting: src.variable_setting, note: src.note, row_type: src.row_type
    });
    // sub rows
    const subs = _importRows.filter(s => s.parent_id === src.id);
    subs.forEach((sub, si) => {
      rows.push({
        id: nextTempId--, scenario_id: currentScenarioId, parent_id: newId,
        step_order: si + 1, step_label: sub.step_label, step_name: sub.step_name,
        major_category: sub.major_category || '', guide_type: sub.guide_type, condition: sub.condition, ment: sub.ment,
        input_value: sub.input_value, next_step: sub.next_step,
        variable_setting: sub.variable_setting, note: sub.note, row_type: sub.row_type
      });
    });
  });

  renderTable();
  isDirty = true;
  scheduleAutoSave();
  document.getElementById('importStepsModal').classList.remove('active');
  toast(`${selectedParents.length}개 단계가 추가되었습니다`, 'success');
}

/* ── Scenario Title Edit ────────────────────────────────────────────────────── */
async function editScenarioTitle() {
  const current = document.getElementById('mainHeaderTitle').textContent;
  const newName = prompt('시나리오 이름 수정:', current);
  if (!newName || !newName.trim() || newName.trim() === current) return;
  await fetch(`${API}/api/scenarios/${currentScenarioId}`, {
    method: 'PUT', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({name: newName.trim(), description: ''}),
  });
  await loadScenarioList();
  document.getElementById('scenarioSelect').value = currentScenarioId;
  document.getElementById('mainHeaderTitle').textContent = newName.trim();
  toast('이름이 수정되었습니다', 'success');
}

/* ── CSV Export ─────────────────────────────────────────────────────────────── */
async function exportCSV() {
  if (!currentScenarioId) {
    toast('시나리오를 먼저 선택해주세요', 'error');
    return;
  }
  const headers = ['대분류', '단계', '기능/단계명', '조건', 'TO-BE', '입력값', '다음 단계', '변수 저장', '확인 필요'];
  const csvRows = [headers];
  getTopRows().forEach(row => {
    const addRow = r => csvRows.push([
      r.major_category || '',
      computeStepLabel(r), r.step_name || '', r.condition || '', r.ment || '',
      r.input_value || '', r.next_step || '', r.variable_setting || '', r.note || '',
    ]);
    addRow(row);
    getSubRows(row.id).forEach(addRow);
  });
  const csv = csvRows.map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\n');
  const blob = new Blob(['\uFEFF' + csv], {type: 'text/csv;charset=utf-8;'});
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${document.getElementById('mainHeaderTitle').textContent}.csv`;
  a.click();
  URL.revokeObjectURL(url);
  toast('CSV 저장 완료', 'success');
}

/* ── Excel Import ───────────────────────────────────────────────────────────── */
let importFileData = null;  // { b64, name, preview }

function showImportModal() {
  importFileData = null;
  document.getElementById('importPreview').style.display = 'none';
  document.getElementById('btnDoImport').disabled = true;
  document.getElementById('dropZone').classList.remove('drag-active');
  document.getElementById('importFileInput').value = '';
  openModal('importModal');
}

function handleFileDrop(e) {
  e.preventDefault();
  document.getElementById('dropZone').classList.remove('drag-active');
  const file = e.dataTransfer.files[0];
  if (file) readImportFile(file);
}

function handleFileSelect(e) {
  const file = e.target.files[0];
  if (file) readImportFile(file);
}

function readImportFile(file) {
  if (!file.name.match(/\.(xlsx|xls)$/i)) {
    toast('xlsx 또는 xls 파일만 지원합니다', 'error');
    return;
  }
  const reader = new FileReader();
  reader.onload = e => {
    const bytes = new Uint8Array(e.target.result);
    let bin = '';
    // chunk to avoid call-stack overflow on large files
    for (let i = 0; i < bytes.length; i += 8192) {
      bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
    }
    const b64 = btoa(bin);
    importFileData = {b64, name: file.name};
    buildImportPreview(b64);
  };
  reader.readAsArrayBuffer(file);
}

function buildImportPreview(b64) {
  fetch(`${API}/api/import-preview`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({data: b64}),
  })
      .then(r => r.json())
      .then(data => {
        if (data.error) {
          toast('파일 파싱 오류: ' + data.error, 'error');
          return;
        }
        showImportPreview(data);
      })
      .catch(() => toast('파일 파싱 중 오류가 발생했습니다', 'error'));
}

function showImportPreview(data) {
  const sheets = data.sheets || [];
  const totalRows = sheets.reduce((s, sh) => s + sh.rows, 0);
  document.getElementById('previewInfo').textContent =
      `${sheets.length}개 시트 감지됨 — 총 ${totalRows}행`;

  const list = document.getElementById('sheetList');
  list.innerHTML = '';
  sheets.forEach(sh => {
    const item = document.createElement('div');
    item.className = 'sheet-item' + (sh.error ? ' sheet-item-error' : '');
    item.dataset.sheet = sh.sheetName;

    const scenarioName = sh.title || sh.sheetName;
    item.innerHTML = `
          <label class="sheet-item-label">
            <input type="checkbox" class="sheet-chk" value="${esc(sh.sheetName)}"
                   ${sh.error || sh.rows === 0 ? 'disabled' : 'checked'}>
            <span class="sheet-icon">📄</span>
            <span class="sheet-name">${esc(sh.sheetName)}</span>
            <span class="sheet-arrow">→</span>
            <input type="text" class="sheet-scenario-name" value="${esc(scenarioName)}"
                   placeholder="시나리오 이름" ${sh.error || sh.rows === 0 ? 'disabled' : ''}>
            <span class="sheet-rows ${sh.error ? 'sheet-rows-err' : ''}">
              ${sh.error ? '오류: ' + esc(sh.error) : sh.rows + '행'}
            </span>
          </label>`;
    list.appendChild(item);
  });

  document.getElementById('importPreview').style.display = 'block';
  document.getElementById('btnDoImport').disabled = false;
  syncAllSheetsCheckbox();
}

function esc(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function toggleAllSheets(checked) {
  document.querySelectorAll('.sheet-chk:not(:disabled)').forEach(cb => {
    cb.checked = checked;
  });
}

function syncAllSheetsCheckbox() {
  const all = document.querySelectorAll('.sheet-chk:not(:disabled)');
  const chkd = document.querySelectorAll('.sheet-chk:not(:disabled):checked');
  const master = document.getElementById('chkAllSheets');
  if (master) master.checked = all.length > 0 && chkd.length === all.length;
}

async function doImport() {
  if (!importFileData) return;
  const btn = document.getElementById('btnDoImport');

  // Collect selected sheets + custom scenario names
  const selectedSheets = [];
  document.querySelectorAll('.sheet-item').forEach(item => {
    const cb = item.querySelector('.sheet-chk');
    if (!cb || !cb.checked) return;
    const nameInput = item.querySelector('.sheet-scenario-name');
    selectedSheets.push({
      sheetName: cb.value,
      scenarioName: (nameInput && nameInput.value.trim()) || cb.value,
    });
  });
  if (selectedSheets.length === 0) {
    toast('가져올 시트를 선택해주세요', 'error');
    return;
  }

  btn.disabled = true;
  btn.textContent = '가져오는 중...';
  try {
    const res = await fetch(`${API}/api/import-all-sheets`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({data: importFileData.b64, sheets: selectedSheets}),
    });
    const data = await res.json();
    if (!res.ok) {
      toast('가져오기 실패: ' + data.error, 'error');
      return;
    }
    closeModal('importModal');
    await loadScenarioList();
    // Select the last created scenario
    if (data.results && data.results.length > 0) {
      const lastId = data.results[data.results.length - 1].scenarioId;
      document.getElementById('scenarioSelect').value = lastId;
      currentScenarioId = lastId;
      await loadScenario();
    }
    toast(`${data.created}개 시나리오를 성공적으로 가져왔습니다`, 'success');
  } finally {
    btn.disabled = false;
    btn.textContent = '가져오기';
  }
}

/* ── Variable Cell ──────────────────────────────────────────────────────────── */
function renderVarCell(td, value, rowId) {
  td.innerHTML = '';
  const lines = (value || '').split(/[,;\n]+/).map(v => v.trim()).filter(Boolean);
  if (lines.length === 0) {
    const ph = document.createElement('span');
    ph.className = 'var-placeholder';
    ph.textContent = '변수셋팅...';
    td.appendChild(ph);
    return;
  }
  const chips = document.createElement('div');
  chips.className = 'var-chips';
  lines.slice(0, 4).forEach(v => {
    const chip = document.createElement('span');
    chip.className = 'var-chip';
    chip.textContent = v;
    chips.appendChild(chip);
  });
  if (lines.length >= 5) {
    const more = document.createElement('button');
    more.className = 'btn-var-more';
    more.textContent = `+${lines.length - 4}개 더`;
    more.onclick = e => {
      e.stopPropagation();
      showVarModal(rowId);
    };
    chips.appendChild(more);
  }
  td.appendChild(chips);
}

/* ── Note (확인필요) Modal ───────────────────────────────────────────────────── */
let _noteModalRowId = null;
let _noteSelectedColor = '';
let _noteReplyToId = null; // null = 새 질문, number = 답글 대상 comment id

const NOTE_COLOR_BG = {
  '': '',
  'red': '#fee2e2',
  'orange': '#ffedd5',
  'yellow': '#fef9c3',
  'green': '#dcfce7',
  'blue': '#dbeafe',
  'purple': '#f3e8ff',
};

async function openNoteModal(rowId) {
  _noteModalRowId = rowId;
  _noteReplyToId = null;
  _noteSelectedColor = '';
  const row = getRowById(rowId);
  const stepInfo = document.getElementById('noteModalStepInfo');
  const labelPart = row?.step_label ? `[${row.step_label}] ` : '';
  stepInfo.textContent = row ? `${labelPart}${row.step_name || ''}`.trim() || '(단계명 없음)' : '';
  document.getElementById('noteModalTextarea').value = '';
  document.getElementById('noteComposeLabel').textContent = '새 질문 등록';
  document.getElementById('noteCancelReply').style.display = 'none';
  document.getElementById('noteColorPicker').style.display = '';
  updateNoteColorUI('');
  document.getElementById('noteModal').classList.add('active');
  await loadNoteThread(rowId);
  setTimeout(() => document.getElementById('noteModalTextarea').focus(), 50);
}

async function loadNoteThread(rowId) {
  const list = document.getElementById('noteThreadList');
  list.innerHTML = '<div class="note-thread-loading">불러오는 중...</div>';
  try {
    const res = await fetch(`${API}/api/rows/${rowId}/comments`, {credentials: 'include'});
    const comments = await res.json();
    renderNoteThread(comments, rowId);
  } catch (_) {
    list.innerHTML = '<div class="note-thread-loading">불러오기 실패</div>';
  }
}

function renderNoteThread(comments, rowId) {
  const list = document.getElementById('noteThreadList');
  list.innerHTML = '';
  const roots = comments.filter(c => !c.parent_id);
  const replies = comments.filter(c => c.parent_id);
  if (!roots.length) {
    list.innerHTML = '<div class="note-thread-empty">등록된 내용이 없습니다</div>';
    return;
  }
  roots.forEach(root => {
    list.appendChild(buildCommentEl(root, false));
    replies.filter(r => r.parent_id === root.id).forEach(reply => {
      list.appendChild(buildCommentEl(reply, true));
    });
  });
}

function buildCommentEl(comment, isReply) {
  const el = document.createElement('div');
  el.className = 'note-comment' + (isReply ? ' note-comment-reply' : ' note-comment-root');
  if (!isReply && comment.color && NOTE_COLOR_BG[comment.color]) {
    el.style.borderLeftColor = NOTE_COLOR_BG[comment.color].replace(')', ', 0.8)').replace('rgb', 'rgba') || '';
    el.classList.add(`note-root-${comment.color}`);
  }
  const meta = document.createElement('div');
  meta.className = 'note-comment-meta';
  const avatar = document.createElement('span');
  avatar.className = 'note-comment-avatar';
  avatar.textContent = (comment.display_name || comment.username || '?')[0].toUpperCase();
  const author = document.createElement('span');
  author.className = 'note-comment-author';
  author.textContent = comment.display_name || comment.username;
  const time = document.createElement('span');
  time.className = 'note-comment-time';
  time.textContent = formatDateTime(comment.created_at);
  const acts = document.createElement('span');
  acts.className = 'note-comment-acts';
  if (!isReply) {
    const replyBtn = document.createElement('button');
    replyBtn.className = 'note-act-btn';
    replyBtn.textContent = '답글';
    replyBtn.onclick = () => startNoteReply(comment.id, comment.display_name || comment.username);
    acts.appendChild(replyBtn);
  }
  if (comment.user_id === currentUser?.id || currentUser?.isAdmin) {
    const delBtn = document.createElement('button');
    delBtn.className = 'note-act-btn note-act-del';
    delBtn.textContent = '삭제';
    delBtn.onclick = () => deleteNoteComment(comment.id);
    acts.appendChild(delBtn);
  }
  meta.append(avatar, author, time, acts);
  const body = document.createElement('div');
  body.className = 'note-comment-body';
  body.textContent = comment.content;
  el.append(meta, body);
  return el;
}

function formatDateTime(dt) {
  if (!dt) return '';
  const d = new Date(dt);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function startNoteReply(commentId, authorName) {
  _noteReplyToId = commentId;
  document.getElementById('noteComposeLabel').textContent = `↩ ${authorName}에게 답글`;
  document.getElementById('noteColorPicker').style.display = 'none';
  document.getElementById('noteCancelReply').style.display = '';
  document.getElementById('noteModalTextarea').value = '';
  document.getElementById('noteModalTextarea').focus();
}

function cancelNoteReply() {
  _noteReplyToId = null;
  document.getElementById('noteComposeLabel').textContent = '새 질문 등록';
  document.getElementById('noteColorPicker').style.display = '';
  document.getElementById('noteCancelReply').style.display = 'none';
  document.getElementById('noteModalTextarea').value = '';
}

async function submitNoteComment() {
  if (!_noteModalRowId) return;
  const content = document.getElementById('noteModalTextarea').value.trim();
  if (!content) {
    toast('내용을 입력하세요', 'error');
    return;
  }
  const body = {
    scenario_id: currentScenarioId,
    parent_id: _noteReplyToId || null,
    content,
    color: _noteReplyToId ? '' : _noteSelectedColor,
  };
  try {
    const res = await fetch(`${API}/api/rows/${_noteModalRowId}/comments`, {
      method: 'POST', credentials: 'include',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const d = await res.json();
      toast(d.error || '등록 실패', 'error');
      return;
    }
    document.getElementById('noteModalTextarea').value = '';
    cancelNoteReply();
    // row 메모 버튼 상태 및 행 색상 갱신
    if (!body.parent_id) {
      const row = getRowById(_noteModalRowId);
      if (row) {
        row.note = content;
        row.note_color = _noteSelectedColor;
      }
      const btn = document.querySelector(`[data-note-btn="${_noteModalRowId}"]`);
      if (btn) btn.classList.add('act-note-has');
      applyNoteColorToRow(_noteModalRowId, content, _noteSelectedColor);
    }
    await loadNoteThread(_noteModalRowId);
    // 스크롤 하단
    const tl = document.getElementById('noteThreadList');
    tl.scrollTop = tl.scrollHeight;
  } catch (_) {
    toast('오류가 발생했습니다', 'error');
  }
}

async function deleteNoteComment(commentId) {
  if (!confirm('댓글을 삭제하시겠습니까?')) return;
  const res = await fetch(`${API}/api/comments/${commentId}`, {
    method: 'DELETE', credentials: 'include',
  });
  if (!res.ok) {
    const d = await res.json();
    toast(d.error || '삭제 실패', 'error');
    return;
  }
  const d = await res.json();
  if (d.is_root) {
    const row = getRowById(d.row_id || _noteModalRowId);
    if (row) {
      row.note = '';
      row.note_color = '';
    }
    const btn = document.querySelector(`[data-note-btn="${d.row_id || _noteModalRowId}"]`);
    if (btn) btn.classList.remove('act-note-has');
    applyNoteColorToRow(d.row_id || _noteModalRowId, '', '');
  }
  await loadNoteThread(_noteModalRowId);
}

function selectNoteColor(color) {
  _noteSelectedColor = color;
  updateNoteColorUI(color);
}

function updateNoteColorUI(color) {
  document.querySelectorAll('.note-color-btn').forEach(btn => {
    btn.classList.toggle('note-color-active', btn.dataset.color === color);
  });
}

function closeNoteModal(e) {
  if (e && e.target !== document.getElementById('noteModal')) return;
  document.getElementById('noteModal').classList.remove('active');
  _noteModalRowId = null;
  _noteReplyToId = null;
}

function applyNoteColorToRow(rowId, note, color) {
  const tr = document.querySelector(`tr[data-id="${rowId}"]`);
  if (!tr) return;
  tr.classList.remove('row-has-note', ...Object.keys(NOTE_COLOR_BG).filter(c => c).map(c => `row-note-${c}`));
  if (note) {
    if (color && NOTE_COLOR_BG[color]) {
      tr.classList.add(`row-note-${color}`);
    } else {
      tr.classList.add('row-has-note');
    }
  }
}

let _varModalRowId = null;

function _parseVarSetting(str) {
  if (!str) return [];
  return str.split(/[\r\n,;]+/).map(p => p.trim()).filter(Boolean).map(p => {
    const eq = p.indexOf('=');
    return eq >= 0 ? {key: p.slice(0, eq).trim(), val: p.slice(eq + 1).trim()} : {key: p.trim(), val: ''};
  });
}

function _renderVarKvList(pairs) {
  const list = document.getElementById('varKvList');
  list.innerHTML = '';
  if (pairs.length === 0) {
    addVarRow();
    return;
  }
  pairs.forEach(({key, val}) => _appendVarRow(key, val));
}

function _appendVarRow(key = '', val = '') {
  const list = document.getElementById('varKvList');
  const row = document.createElement('div');
  row.className = 'var-kv-row';
  row.innerHTML = `
    <input class="kv-key" type="text" placeholder="변수명" value="${_esc(key)}">
    <input class="kv-val" type="text" placeholder="값" value="${_esc(val)}">
    <button class="btn-var-del" title="삭제" onclick="this.closest('.var-kv-row').remove()">✕</button>`;
  list.appendChild(row);
  row.querySelector('.kv-key').focus();
}

function _esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

function addVarRow() {
  _appendVarRow();
}

function showVarModal(rowId) {
  _varModalRowId = rowId;
  const row = rows.find(r => r.id === rowId);
  _renderVarKvList(_parseVarSetting(row && row.variable_setting));
  openModal('varModal');
}

function saveVarModal() {
  if (_varModalRowId === null) return;
  const pairs = [...document.querySelectorAll('#varKvList .var-kv-row')].map(row => {
    const k = row.querySelector('.kv-key').value.trim();
    const v = row.querySelector('.kv-val').value.trim();
    return k ? (v !== '' ? `${k}=${v}` : k) : null;
  }).filter(Boolean);
  const value = pairs.join('\n');
  updateRowField(_varModalRowId, 'variable_setting', value);
  const td = document.querySelector(`[data-var-row-id="${_varModalRowId}"]`);
  if (td) renderVarCell(td, value, _varModalRowId);
  closeModal('varModal');
  _varModalRowId = null;
}

/* ── Modal Helpers ──────────────────────────────────────────────────────────── */
function openModal(id) {
  document.getElementById(id).classList.add('active');
}

function closeModal(id) {
  document.getElementById(id).classList.remove('active');
}

/* ── Condition Builder ──────────────────────────────────────────────────────── */

// Extract all variable names from every row's variable_setting field
function getScenarioVariables() {
  const vars = new Set();
  rows.forEach(r => {
    if (!r.variable_setting) return;
    r.variable_setting.split(/[\r\n,;]+/).forEach(part => {
      const trimmed = part.trim();
      if (!trimmed) return;
      // Extract name: everything before the first = sign
      const eqIdx = trimmed.indexOf('=');
      const name = (eqIdx >= 0 ? trimmed.slice(0, eqIdx) : trimmed).trim();
      // Accept any non-whitespace, non-empty string as a variable name
      if (name && !/\s/.test(name) && name.length <= 60) vars.add(name);
    });
  });
  return [...vars].sort();
}

// Find the row where a variable is declared (first occurrence in variable_setting)
function findVarDeclarationRow(varName) {
  for (const r of rows) {
    if (!r.variable_setting) continue;
    const found = r.variable_setting.split(/[\r\n,;]+/).some(part => {
      const trimmed = part.trim();
      if (!trimmed) return false;
      const eqIdx = trimmed.indexOf('=');
      const name = (eqIdx >= 0 ? trimmed.slice(0, eqIdx) : trimmed).trim();
      return name === varName;
    });
    if (found) return r;
  }
  return null;
}

// Navigate to the row where a variable is declared
function navigateToVarDeclaration(varName) {
  const row = findVarDeclarationRow(varName);
  if (!row) {
    toast(`'${varName}' 변수 선언 행을 찾을 수 없습니다`, 'error');
    return;
  }

  if (row.parent_id) {
    const parentTr = document.querySelector(`tr[data-id="${row.parent_id}"]`);
    if (parentTr && parentTr.classList.contains('row-collapsed')) toggleCollapse(row.parent_id);
  }

  const tr = document.querySelector(`tr[data-id="${row.id}"]`);
  if (!tr) return;
  tr.scrollIntoView({behavior: 'smooth', block: 'center'});
  tr.classList.remove('row-highlight');
  void tr.offsetWidth;
  tr.classList.add('row-highlight');
  setTimeout(() => tr.classList.remove('row-highlight'), 1900);

  const varTd = tr.querySelector('.cell-var');
  if (varTd) {
    varTd.classList.add('var-cell-flash');
    setTimeout(() => varTd.classList.remove('var-cell-flash'), 1900);
  }
  toast(`'${varName}' 선언 위치로 이동`, 'success');
}

// Parse "VAR OP VAL AND/OR VAR OP VAL ..." into [{var, op, val, connector?}]
// Returns null when the string can't be parsed into structured rows.
function parseConditionText(text) {
  if (!text || !text.trim()) return [];

  const parts = [];
  const connectors = [];
  let last = 0;
  let match;

  const src = text;
  const re = /\s+(AND|OR)\s+/gi;
  while ((match = re.exec(src)) !== null) {
    parts.push(src.slice(last, match.index).trim());
    connectors.push(match[1].toUpperCase());
    last = match.index + match[0].length;
  }
  parts.push(src.slice(last).trim());

  // Matches: [FN(]varName[)] OP value
  // e.g. "LEN(DNIS) >= 10"  or  "result = 1"
  const EXPR_RE = /^\s*(LEN)\((\S+?)\)\s*(!=|>=|<=|=|>|<)\s*(.+?)\s*$|^\s*(\S+?)\s*(!=|>=|<=|=|>|<)\s*(.+?)\s*$/i;

  const result = [];
  for (let i = 0; i < parts.length; i++) {
    const m = parts[i].match(EXPR_RE);
    if (!m) return null;
    if (m[1]) {
      // function form: LEN(var) op val
      result.push({fn: m[1].toUpperCase(), var: m[2], op: m[3], val: m[4], connector: connectors[i] || null});
    } else {
      // plain form: var op val
      result.push({fn: '없음', var: m[5], op: m[6], val: m[7], connector: connectors[i] || null});
    }
  }
  return result;
}

// Build condition string from structured rows
function buildConditionString(condRows) {
  if (!condRows.length) return '';
  return condRows.map((r, i) => {
    const subject = (r.fn && r.fn !== '없음') ? `${r.fn}(${r.var})` : r.var;
    const expr = `${subject} ${r.op} ${r.val}`;
    return i === 0 ? expr : `${condRows[i - 1].connector || 'AND'} ${expr}`;
  }).join(' ');
}

// Render a single condition row inside the popup
function renderCondBuilderRow(container, rowData, index) {
  const vars = getScenarioVariables();

  const rowWrap = document.createElement('div');
  rowWrap.className = 'cond-row-wrap';
  rowWrap.dataset.idx = index;

  // ── connector (AND/OR) above row, except first ──
  if (index > 0) {
    const connRow = document.createElement('div');
    connRow.className = 'cond-connector-row';
    const connSel = document.createElement('select');
    connSel.className = 'cond-conn-select';
    ['AND', 'OR'].forEach(c => {
      const o = document.createElement('option');
      o.value = c;
      o.textContent = c;
      if ((rowData.connector || 'AND') === c) o.selected = true;
      connSel.appendChild(o);
    });
    // Store connector on the PREVIOUS row's data
    connSel.addEventListener('change', () => {
      const prevWrap = container.querySelector(`.cond-row-wrap[data-idx="${index - 1}"]`);
      if (prevWrap) prevWrap._condConnector = connSel.value;
    });
    connRow.appendChild(connSel);
    rowWrap.appendChild(connRow);
    rowWrap._connSel = connSel;
  }

  // ── condition expression row ──
  const condRow = document.createElement('div');
  condRow.className = 'cond-row';

  // Index badge
  const numBadge = document.createElement('span');
  numBadge.className = 'cond-row-num';
  numBadge.textContent = index + 1;
  condRow.appendChild(numBadge);

  // Variable select
  const varSel = document.createElement('select');
  varSel.className = 'cond-var-select';
  // Placeholder option
  const ph = document.createElement('option');
  ph.value = '';
  ph.textContent = '변수 선택…';
  varSel.appendChild(ph);
  // Variable options
  vars.forEach(v => {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = v;
    if (rowData.var === v) o.selected = true;
    varSel.appendChild(o);
  });
  // Allow manual entry option
  const manualOpt = document.createElement('option');
  manualOpt.value = '__manual__';
  manualOpt.textContent = '직접 입력…';
  varSel.appendChild(manualOpt);

  // If current var not in list, add it and select it
  if (rowData.var && !vars.includes(rowData.var)) {
    const o = document.createElement('option');
    o.value = rowData.var;
    o.textContent = rowData.var;
    o.selected = true;
    varSel.insertBefore(o, manualOpt);
  }

  varSel.addEventListener('change', () => {
    if (varSel.value === '__manual__') {
      const name = prompt('변수명을 입력하세요 (예: result)');
      if (name && name.trim()) {
        const o = document.createElement('option');
        o.value = name.trim();
        o.textContent = name.trim();
        o.selected = true;
        varSel.insertBefore(o, manualOpt);
        // refresh var chips to mark as used
        refreshVarChips();
      } else {
        varSel.value = rowData.var || '';
      }
    }
    refreshVarChips();
  });
  condRow.appendChild(varSel);
  rowWrap._varSel = varSel;

  // Function select (없음 / LEN)
  const fnSel = document.createElement('select');
  fnSel.className = 'cond-fn-select';
  fnSel.title = '함수 적용';
  COND_FUNS.forEach(fn => {
    const o = document.createElement('option');
    o.value = fn;
    o.textContent = fn === '없음' ? '함수없음' : fn + '()';
    if ((rowData.fn || '없음') === fn) o.selected = true;
    fnSel.appendChild(o);
  });
  fnSel.addEventListener('change', () => {
    valInp.placeholder = fnSel.value === 'LEN' ? '자릿수' : '값';
  });
  condRow.appendChild(fnSel);
  rowWrap._fnSel = fnSel;

  // Operator select
  const opSel = document.createElement('select');
  opSel.className = 'cond-op-select';
  COND_OPS.forEach(op => {
    const o = document.createElement('option');
    o.value = op;
    o.textContent = op;
    if (rowData.op === op) o.selected = true;
    opSel.appendChild(o);
  });
  condRow.appendChild(opSel);
  rowWrap._opSel = opSel;

  // Value input
  const valInp = document.createElement('input');
  valInp.className = 'cond-val-input';
  valInp.type = 'text';
  valInp.placeholder = (rowData.fn && rowData.fn === 'LEN') ? '자릿수' : '값';
  valInp.value = rowData.val || '';
  valInp.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      applyCondBuilder();
    }
  });
  condRow.appendChild(valInp);
  rowWrap._valInp = valInp;

  // Delete button
  const delBtn = document.createElement('button');
  delBtn.className = 'cond-del-btn';
  delBtn.innerHTML = '✕';
  delBtn.title = '조건 삭제';
  delBtn.onclick = () => {
    rowWrap.remove();
    renumberCondRows();
    refreshVarChips();
  };
  condRow.appendChild(delBtn);

  rowWrap.appendChild(condRow);
  rowWrap._condConnector = rowData.connector || 'AND'; // connector from THIS row to next
  container.appendChild(rowWrap);
  refreshVarChips();
}

function renumberCondRows() {
  document.querySelectorAll('#condBuilderRows .cond-row-wrap').forEach((wrap, i) => {
    wrap.dataset.idx = i;
    const badge = wrap.querySelector('.cond-row-num');
    if (badge) badge.textContent = i + 1;
    // Show/hide connector row
    const connRow = wrap.querySelector('.cond-connector-row');
    if (connRow) connRow.style.display = i === 0 ? 'none' : '';
  });
}

function refreshVarChips() {
  const container = document.getElementById('condVarChips');
  const vars = getScenarioVariables();
  if (!vars.length) {
    container.innerHTML = '<span class="cond-no-vars">변수셋팅 열에 변수를 먼저 등록해주세요</span>';
    return;
  }
  const used = new Set(
      [...document.querySelectorAll('#condBuilderRows .cond-var-select')]
          .map(s => s.value).filter(v => v && v !== '__manual__')
  );
  container.innerHTML = '';
  vars.forEach(v => {
    const wrap = document.createElement('span');
    wrap.className = 'cond-var-chip-wrap';

    const chip = document.createElement('span');
    chip.className = `cond-var-chip${used.has(v) ? ' chip-used' : ''}`;
    chip.textContent = v;
    chip.title = '클릭: 조건에 추가';
    chip.onclick = () => {
      addCondBuilderRow(v);
      chip.classList.add('chip-used');
    };

    const navBtn = document.createElement('button');
    navBtn.className = 'cond-var-nav-btn';
    navBtn.innerHTML = '↗';
    navBtn.title = `'${v}' 선언 위치로 이동`;
    navBtn.onclick = (e) => {
      e.stopPropagation();
      navigateToVarDeclaration(v);
    };

    wrap.appendChild(chip);
    wrap.appendChild(navBtn);
    container.appendChild(wrap);
  });
}

function addCondBuilderRow(varName = '', op = '=', val = '', connector = 'AND') {
  const container = document.getElementById('condBuilderRows');
  const index = container.querySelectorAll('.cond-row-wrap').length;
  renderCondBuilderRow(container, {var: varName, op, val, connector}, index);
}

// Collect all condition rows from the builder UI
function collectCondBuilderRows() {
  const wraps = [...document.querySelectorAll('#condBuilderRows .cond-row-wrap')];
  return wraps.map((wrap, i) => {
    const connSel = wrap.querySelector('.cond-conn-select');
    // connector is stored on previous wrap going to this one
    const prevWrap = wraps[i - 1];
    const connector = prevWrap
        ? (prevWrap.querySelector('.cond-conn-select') ? prevWrap.querySelector('.cond-conn-select').value : prevWrap._condConnector || 'AND')
        : null;
    return {
      fn: wrap._fnSel?.value || '없음',
      var: wrap._varSel?.value || '',
      op: wrap._opSel?.value || '=',
      val: wrap._valInp?.value || '',
      connector,
    };
  });
}

// Open the condition builder popup anchored near the trigger button
function openCondBuilder(rowId, cellEl, anchorEl) {
  condBuilder.rowId = rowId;
  condBuilder.cellEl = cellEl;

  const popup = document.getElementById('condPopup');
  const backdrop = document.getElementById('condPopupBackdrop');
  const container = document.getElementById('condBuilderRows');
  container.innerHTML = '';

  // Populate variable chips
  refreshVarChips();

  // Pre-populate from existing condition text
  const existingText = cellEl.textContent.trim();
  const parsed = parseConditionText(existingText);

  if (parsed && parsed.length > 0) {
    parsed.forEach((r, i) => renderCondBuilderRow(container, r, i));
  }
  // else: leave empty (user can add rows or type in raw textarea)

  // Sync raw textarea with existing text
  document.getElementById('condRawInput').value = existingText;

  // Position popup
  const rect = anchorEl.getBoundingClientRect();
  const popupW = 420;
  let left = rect.left;
  let top = rect.bottom + 6;
  if (left + popupW > window.innerWidth - 10) left = window.innerWidth - popupW - 10;
  if (top + 400 > window.innerHeight) top = rect.top - 420;
  popup.style.left = `${Math.max(10, left)}px`;
  popup.style.top = `${Math.max(10, top)}px`;

  popup.classList.add('active');
  backdrop.classList.add('active');

  // Focus first value input if rows exist
  const firstVal = container.querySelector('.cond-val-input');
  if (firstVal) firstVal.focus();
  else document.getElementById('condRawInput').focus();
}

function closeCondBuilder() {
  document.getElementById('condPopup').classList.remove('active');
  document.getElementById('condPopupBackdrop').classList.remove('active');
  condBuilder.rowId = null;
  condBuilder.cellEl = null;
}

function applyCondBuilder() {
  if (!condBuilder.cellEl) {
    closeCondBuilder();
    return;
  }

  // Prefer builder rows if any are filled; fall back to raw textarea
  const builderRows = collectCondBuilderRows().filter(r => r.var && r.val);
  let condText;

  if (builderRows.length > 0) {
    condText = buildConditionString(builderRows);
  } else {
    condText = document.getElementById('condRawInput').value.trim();
  }

  // Update the contenteditable cell and internal state
  condBuilder.cellEl.textContent = condText;
  updateRowField(condBuilder.rowId, 'condition', condText);

  // Re-render the cell preview tags
  renderCondCellPreview(condBuilder.cellEl, condText);

  closeCondBuilder();
  toast('조건분기가 설정되었습니다', 'success');
}

// Render condition text as colored tags inside the cell display
// tdEl can be the <td> element or the contenteditable div (legacy calls)
function renderCondCellPreview(tdEl, text) {
  // Support being called with either the td or the contenteditable div
  const td = tdEl.tagName === 'TD' ? tdEl : tdEl.closest('td');
  const preview = td?.querySelector('.cond-preview');
  if (!preview) return;
  preview.innerHTML = '';
  if (!text) return;
  const parsed = parseConditionText(text);
  if (!parsed) {
    const tag = document.createElement('span');
    tag.className = 'cond-tag cond-tag-nav';
    tag.textContent = text;
    tag.title = '클릭: 변수 선언 위치로 이동';
    tag.onclick = (e) => {
      e.stopPropagation();
      navigateToVarDeclaration(text.split(/\s/)[0]);
    };
    preview.appendChild(tag);
    return;
  }
  parsed.forEach((r, i) => {
    if (i > 0) {
      const conn = document.createElement('span');
      conn.className = 'cond-connector-tag';
      conn.textContent = parsed[i - 1].connector || 'AND';
      preview.appendChild(conn);
    }
    const tag = document.createElement('span');
    tag.className = 'cond-tag cond-tag-nav';
    const subject = (r.fn && r.fn !== '없음') ? `${r.fn}(${r.var})` : r.var;
    tag.textContent = `${subject} ${r.op} ${r.val}`;
    tag.title = `'${r.var}' 선언 위치로 이동`;
    tag.onclick = (e) => {
      e.stopPropagation();
      navigateToVarDeclaration(r.var);
    };
    preview.appendChild(tag);
  });
}

/* ── WAV 파일 관리 ─────────────────────────────────────────────────────────── */
let wavFileCache = [];

function showWavManager() {
  document.getElementById('wavManagerOverlay').style.display = 'flex';
  loadWavFiles();
}

function hideWavManager() {
  document.getElementById('wavManagerOverlay').style.display = 'none';
}

async function loadWavFiles() {
  try {
    const res = await fetch(`${API}/api/wav-files`);
    wavFileCache = await res.json();
    renderWavTable(wavFileCache);
  } catch (e) {
    toast('WAV 파일 로드 실패: ' + e.message, 'error');
  }
}

function renderWavTable(files) {
  const tbody = document.getElementById('wavTableBody');
  const countEl = document.getElementById('wavCount');
  tbody.innerHTML = '';
  countEl.textContent = `${files.length}개`;
  files.forEach(f => tbody.appendChild(buildWavRow(f)));
}

function buildWavRow(f) {
  const tr = document.createElement('tr');
  tr.dataset.wavId = f.id;

  function cell(content, cls) {
    const td = document.createElement('td');
    if (cls) td.className = cls;
    if (typeof content === 'string') td.textContent = content;
    else td.appendChild(content);
    return td;
  }

  function editableCell(value, field, cls) {
    const td = document.createElement('td');
    if (cls) td.className = cls;
    const div = document.createElement('div');
    div.className = 'cell-text placeholder';
    div.contentEditable = true;
    div.textContent = value || '';
    div.dataset.placeholder = field === 'filename' ? 'filename.wav' : field === 'version' ? 'v1.0' : '멘트 입력...';
    div.addEventListener('blur', () => wavUpdateField(f.id, field, div.textContent.trim()));
    td.appendChild(div);
    return td;
  }

  const orderInput = document.createElement('input');
  orderInput.type = 'number';
  orderInput.className = 'wav-order-input';
  orderInput.value = f.sort_order;
  orderInput.addEventListener('change', () => wavUpdateField(f.id, 'sort_order', parseInt(orderInput.value) || 0));

  const delBtn = document.createElement('button');
  delBtn.className = 'act-btn act-del';
  delBtn.title = '삭제';
  delBtn.innerHTML = '🗑';
  delBtn.onclick = () => wavDeleteRow(f.id, tr);

  const updatedAt = f.updated_at ? new Date(f.updated_at).toLocaleString('ko-KR', {
    year: '2-digit',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  }) : '';

  tr.append(
      cell(orderInput),
      editableCell(f.filename, 'filename'),
      editableCell(f.ment, 'ment'),
      editableCell(f.version, 'version'),
      cell(updatedAt),
      cell(delBtn)
  );
  return tr;
}

async function wavUpdateField(id, field, value) {
  const f = wavFileCache.find(x => x.id === id);
  if (!f) return;
  f[field] = value;
  try {
    await fetch(`${API}/api/wav-files/${id}`, {
      method: 'PUT',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({filename: f.filename, ment: f.ment, version: f.version, sort_order: f.sort_order}),
    });
  } catch (e) {
    toast('저장 실패: ' + e.message, 'error');
  }
}

async function wavAddRow() {
  try {
    const maxOrder = wavFileCache.length ? Math.max(...wavFileCache.map(f => f.sort_order || 0)) + 1 : 1;
    const res = await fetch(`${API}/api/wav-files`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({filename: 'new_file.wav', ment: '', version: '', sort_order: maxOrder}),
    });
    const newFile = await res.json();
    wavFileCache.push(newFile);
    const tbody = document.getElementById('wavTableBody');
    tbody.appendChild(buildWavRow(newFile));
    document.getElementById('wavCount').textContent = `${wavFileCache.length}개`;
    // focus the filename cell of new row
    const lastRow = tbody.lastElementChild;
    lastRow?.querySelectorAll('[contenteditable]')[0]?.focus();
  } catch (e) {
    toast('추가 실패: ' + e.message, 'error');
  }
}

async function wavDeleteRow(id, tr) {
  if (!confirm('이 WAV 파일을 삭제하시겠습니까?')) return;
  try {
    await fetch(`${API}/api/wav-files/${id}`, {method: 'DELETE'});
    wavFileCache = wavFileCache.filter(f => f.id !== id);
    tr.remove();
    document.getElementById('wavCount').textContent = `${wavFileCache.length}개`;
  } catch (e) {
    toast('삭제 실패: ' + e.message, 'error');
  }
}

async function wavImportExcel(event) {
  const file = event.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async e => {
    const b64 = e.target.result.split(',')[1];
    try {
      const parseRes = await fetch(`${API}/api/wav-files/import-excel`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({data: b64}),
      });
      const {rows, count, error} = await parseRes.json();
      if (error) {
        toast('파싱 오류: ' + error, 'error');
        return;
      }
      if (!confirm(`${count}개 파일을 가져옵니다. 기존 데이터가 모두 교체됩니다. 계속하시겠습니까?`)) return;
      const bulkRes = await fetch(`${API}/api/wav-files/bulk`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({rows}),
      });
      const result = await bulkRes.json();
      if (result.error) {
        toast('저장 오류: ' + result.error, 'error');
        return;
      }
      toast(`${result.count}개 WAV 파일이 업데이트되었습니다`, 'success');
      loadWavFiles();
    } catch (err) {
      toast('오류: ' + err.message, 'error');
    }
    event.target.value = '';
  };
  reader.readAsDataURL(file);
}