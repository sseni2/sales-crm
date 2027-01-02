import { SUPABASE_URL, SUPABASE_KEY } from './config.js';
import { renderJournal } from './journal.js';
import { AI_PROMPT } from './prompt.js';
import { parseCP, cleanBand, CP_RE } from './scripts/cp_parse.mjs';
import { makeScorer, rankFor, rankBonds, itemRow, CO_COLS, TARGET, eligible } from './scripts/cp_match.mjs';
import { parseBondSheet, bondTextRows, issuerKey, ourUnderwriter, bondTenor } from './scripts/bond_parse.mjs';
// 12/30 사용자: 전단채는 당분간 쓰지 않음 → 화면 입구만 숨기고 코드는 남겨 둠(다시 쓰면 true)
const CP_ON = false;

// 공유로 들어온 글(지원하는 앱에서만). 주소에서 지우고 전단채 화면에서 엽니다.
let sharedText = (() => {
  const q = new URLSearchParams(location.search);
  const t = [q.get('title'), q.get('text'), q.get('url')].filter(Boolean).join('\n').trim();
  if (q.has('text') || q.has('title')) history.replaceState(null, '', location.pathname + '#/cp');
  return t;
})();
import { buildReport, reportFileName } from './export.js';
import { ZONES, zoneOf, zoneByKey, pickZone, cashEvents, pickCalls, VISIT_RE, fmtEok, nextBizDay } from './daily.js';

const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: true, autoRefreshToken: true } });

// ───────── 상수 ─────────
const STAGES = ['미접촉', '접촉중', '관심', '세미나초대', '세미나참석', '계좌개설', '상품가입', '관리중', '보류', '거절'];
const KINDS = ['전화', '방문', '미팅', 'DM', '문자', '이메일', '세미나'];
const OUTCOMES = ['통화완료', '부재중', '담당자 통화', '재연락 요청', '미팅 약속', '세미나 참석 확정', '자료 요청', '관심없음/거절'];
const DEAL_KINDS = ['계좌개설', '상품가입', '추가입금', '기타'];
const PRODUCTS = ['주식', '채권', 'MMF', '펀드', 'RP', '발행어음', 'ELS/DLS', '신탁', '랩어카운트', 'CMA', '기타'];
const NEXT = [['내일', 1], ['모레', 2], ['3일 뒤', 3], ['1주 뒤', 7], ['다음주 월', 'w1'], ['다음주 화', 'w2'], ['다음주 수', 'w3'],
  ['다음주 목', 'w4'], ['다음주 금', 'w5'], ['2주 뒤', 14], ['1개월 뒤', 'm1']];
const LIST_COLS = 'id,name,ceo,grade,stage,region,district,industry,cash,retained,assets,equity,revenue,op_income,next_at,last_contact_at,assignee,account_status,starred,source';
const PAGE = 50;

const S = {
  session: null, me: null, members: [], mm: {},
  list: { q: '', stage: '', region: '', district: '', grade: '', acct: '', owner: '', sort: 'cash', amt: 'cash', min: '', max: '', rows: [], count: 0 },
  todayMine: false, planMine: false, planView: '', planDate: '', dealKind: '', districts: [],
};

// ───────── 도우미 ─────────
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const hm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const DOW = '일월화수목금토';
const sod = (d = new Date()) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const dateOnly = (v) => (typeof v === 'string' && v.length === 10 ? new Date(v + 'T00:00:00') : new Date(v));
const fmtDT = (v) => { if (!v) return ''; const d = new Date(v); return `${d.getMonth() + 1}/${d.getDate()}(${DOW[d.getDay()]}) ${hm(d)}`; };
const fmtD = (v) => { if (!v) return ''; const d = dateOnly(v); return `${d.getFullYear()}.${pad(d.getMonth() + 1)}.${pad(d.getDate())}(${DOW[d.getDay()]})`; };
const dayDiff = (v) => Math.round((sod(dateOnly(v)) - sod()) / 864e5);
const rel = (v) => { const n = dayDiff(v); return n === 0 ? '오늘' : n === 1 ? '내일' : n === 2 ? '모레' : n === -1 ? '어제' : n < 0 ? `${-n}일 지남` : `${n}일 뒤`; };
const dueCls = (v) => { const n = dayDiff(v); return n < 0 ? 'due-over' : n === 0 ? 'due-today' : ''; };
const eok = (v) => (v == null || v === '' ? '-' : `${(+v).toLocaleString('ko-KR', { maximumFractionDigits: 1 })}억`);
const man = (v) => {
  if (v == null || v === '') return '';
  const n = Math.round(+v), e = Math.floor(n / 10000), r = n % 10000;
  return e ? `${e.toLocaleString()}억${r ? ' ' + r.toLocaleString() + '만' : ''}원` : `${r.toLocaleString()}만원`;
};
const stageBadge = (s) => `<span class="badge s${Math.max(0, STAGES.indexOf(s))}">${esc(s)}</span>`;
const gradeBadge = (g) => (g ? `<span class="badge g-${esc(g)}">${esc(g)}</span>` : '');
const acctBadge = (a) => (!a ? '' : a.startsWith('계좌없음') ? `<span class="badge acct">${esc(a)}</span>` : a === '계좌보유' ? `<span class="badge acct-y">계좌보유</span>` : '');
const memberName = (id) => S.mm[id]?.name || '';
const ulBadge = (src) => { const s = String(src || ''), m = s.match(/울산연계\(자금관리 ([^)]+)\)/); if (m) return `<span class="badge ul">울산연계 · 자금 ${esc(m[1])}</span>`; const r = s.match(/지방본사\(([^)]+)\)/); return r ? `<span class="badge ul">본사 ${esc(r[1])} · 자금 서울 추정</span>` : ''; };
const memberBadge = (id) => (id && S.mm[id] ? `<span class="badge mb${S.mm[id].idx}">${esc(S.mm[id].name)}</span>` : '');
const other = () => S.members.find((m) => m.user_id !== S.me?.user_id);
const telHref = (p) => 'tel:' + String(p || '').replace(/[^\d+]/g, '');
const firstPhone = (p) => String(p || '').split(/[~,/]| 또는 /)[0].trim();

function toast(msg, ms = 2200) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('act'); t.classList.add('show');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('show'), ms);
}
function must(res) {
  if (res.error) { toast('오류: ' + res.error.message, 4000); console.error(res.error); throw res.error; }
  return res.data;
}
function setTitle(t, right = '') { $('#title').textContent = t; $('#top-right').innerHTML = right; }
const view = () => $('#view');

// ───────── 시트(입력창) ─────────
// 새 버전이 올라오면 알아서 최신으로 교체 (입력 창이 열려 있으면 닫힐 때까지 대기)
function autoUpdate() {
  const sw = navigator.serviceWorker; let had = !!sw.controller, pending = false;
  const apply = () => { if (document.querySelector('.sheet-panel')) { pending = true; return; } location.reload(); };
  sw.addEventListener('controllerchange', () => { if (had) apply(); had = true; });
  sw.register('sw.js').then((reg) => {
    const check = () => reg.update().catch(() => {});
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(); });
    setInterval(check, 5 * 60 * 1000);
    setInterval(() => { if (pending && !document.querySelector('.sheet-panel')) location.reload(); }, 3000);
  }).catch(() => {});
}
function openSheet(html, onMount) {
  const el = $('#sheet');
  el.innerHTML = `<div class="sheet-bg" data-close></div><div class="sheet-panel">${html}</div>`;
  el.classList.add('open'); document.body.classList.add('noscroll');
  onMount?.(el.querySelector('.sheet-panel'));
}
function closeSheet() { $('#sheet').classList.remove('open'); $('#sheet').innerHTML = ''; document.body.classList.remove('noscroll'); }
const chips = (name, list, val, multi = false, toggle = false) =>
  `<div class="chips" data-chips="${name}"${multi ? ' data-multi' : ''}${toggle ? ' data-toggle' : ''}>${list.map((v) => {
    const [label, code] = Array.isArray(v) ? v : [v, v];
    const on = multi ? (val || []).includes(code) : val === code;
    return `<button type="button" class="chip${on ? ' on' : ''}" data-v="${esc(code)}">${esc(label)}</button>`;
  }).join('')}</div>`;
const chipVal = (root, name) => {
  const g = $(`[data-chips="${name}"]`, root); const on = $$('.chip.on', g).map((c) => c.dataset.v);
  return g.hasAttribute('data-multi') ? on : on[0] || '';
};
const memberOpts = (sel, allowNone = true) =>
  (allowNone ? `<option value="">미지정</option>` : '') +
  S.members.map((m) => `<option value="${m.user_id}"${m.user_id === sel ? ' selected' : ''}>${esc(m.name)}</option>`).join('');

document.addEventListener('click', (e) => {
  if (e.target.closest('[data-close]')) { S.afterSave = null; closeSheet(); return; }
  const ed = e.target.closest('[data-editrec]');
  if (ed) { e.preventDefault(); e.stopPropagation(); openEditRec(ed.dataset.editrec, +ed.dataset.id); return; }
  const dl = e.target.closest('[data-delrec]');
  if (dl) { e.preventDefault(); e.stopPropagation(); delRecord(dl.dataset.delrec, +dl.dataset.id, +dl.dataset.cid, dl.dataset.what); return; }
  const dr = e.target.closest('[data-drill]');
  if (dr) { openDrill(JSON.parse(dr.dataset.drill)); return; }
  const chip = e.target.closest('.chip');
  if (chip && chip.parentElement.matches('[data-chips]')) {
    const g = chip.parentElement;
    if (g.hasAttribute('data-multi')) chip.classList.toggle('on');
    else { const was = chip.classList.contains('on'); $$('.chip', g).forEach((c) => c.classList.remove('on')); if (!was || !g.hasAttribute('data-toggle')) chip.classList.add('on'); }
    g.dispatchEvent(new CustomEvent('pick', { detail: chip.classList.contains('on') ? chip.dataset.v : '', bubbles: true }));
  }
  const call = e.target.closest('[data-call]');
  if (call) sessionStorage.setItem('pendingCall', JSON.stringify({ id: +call.dataset.call, t: Date.now() }));
});

// 전화 걸고 앱으로 돌아오면 통화 기록 창을 자동으로 띄움
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  const p = JSON.parse(sessionStorage.getItem('pendingCall') || 'null');
  if (!p) return;
  sessionStorage.removeItem('pendingCall');
  const age = Date.now() - p.t;
  if (age > 4000 && age < 3 * 3600e3 && S.me) openActivity(p.id, { occurred_at: new Date(p.t), kind: '전화' });
});

// ───────── 라우터 ─────────
async function route() {
  if (!S.session) return renderLogin();
  if (!S.me) return;
  closeSheet();
  const h = location.hash || '#/today';
  const [, name, id] = h.split('/');
  $$('#tabs a').forEach((a) => a.classList.toggle('on', a.dataset.tab === (name === 'c' ? 'list' : name === 'trash' || name === 'manual' ? 'settings' : name === 'cp' || name === 'bd' || name === 'w' ? 'today' : name)));
  window.scrollTo(0, 0);
  const rid = S.rid = (S.rid || 0) + 1;
  try {
    if (name === 'list') await renderList();
    else if (name === 'c') await renderCompany(+id);
    else if (name === 'plan') await renderPlan();
    else if (name === 'deals') await renderDeals();
    else if (name === 'settings') await renderSettings();
    else if (name === 'journal') await renderJournal(jctx());
    else if (name === 'trash') await renderTrash();
    else if (name === 'cp') await renderCP();
    else if (name === 'bd') await renderBond();
    else if (name === 'manual') await renderManual();
    else if (name === 'w') await renderWidget();
    else if (name === 'p') await renderProposal(id);
    else await renderToday();
  } catch (err) { console.error(err); if (rid !== S.rid) return; view().innerHTML = `<div class="empty">불러오지 못했습니다. 네트워크를 확인해 주세요.<br><small>${esc(err.message || err)}</small></div>`; }
}
window.addEventListener('hashchange', () => {
  S.afterSave = null;
  const t = $('#toast'); if (t.classList.contains('act') && Date.now() - (toastUndo.at || 0) > 1500) t.classList.remove('show', 'act');
  route();
});
// 저장·삭제 후 화면 새로고침 (숫자 목록에서 열었으면 그 목록을 다시 띄움)
const rerender = async () => { const back = S.afterSave; S.afterSave = null; await route(); if (back) openDrill(back); };

// ───────── 로그인 ─────────
const lsGet = (k) => { try { return localStorage.getItem(k) || ''; } catch { return ''; } };
// 로그인에 성공하면 이메일을 기억하고, 브라우저 비밀번호 관리자에 저장을 요청한다 (앱이 비밀번호를 따로 보관하지 않는다)
function saveCred(email, password, name) {
  try { localStorage.setItem('yn_email', email); } catch {}
  if (window.PasswordCredential && navigator.credentials) {
    try { navigator.credentials.store(new PasswordCredential({ id: email, password, name: name || email })).catch(() => {}); } catch {}
  }
}
function renderLogin(mode = 'login') {
  $('#tabs').hidden = true; setTitle('영업노트');
  view().innerHTML = `<div class="login card">
    <h1>영업노트</h1><div class="muted">나와 영업 파트너 두 사람만 쓰는 영업 관리 앱</div>
    <div class="tabs2"><button data-m="login" class="${mode === 'login' ? 'on' : ''}">로그인</button><button data-m="signup" class="${mode === 'signup' ? 'on' : ''}">처음 가입</button></div>
    <form id="authf">
      ${mode === 'signup' ? '<label>이름</label><input name="name" required placeholder="예: 장세은">' : ''}
      <label for="aem">이메일</label><input id="aem" name="email" type="email" required autocomplete="username" value="${esc(lsGet('yn_email'))}">
      <label for="apw">비밀번호 (6자 이상)</label><div class="pwbox"><input id="apw" name="pw" type="password" required minlength="6" autocomplete="${mode === 'signup' ? 'new-password' : 'current-password'}"><button type="button" id="pweye" aria-label="비밀번호 보이기">보기</button></div>
      <div class="btns"><button class="btn block">${mode === 'signup' ? '가입하고 시작' : '로그인'}</button></div>
      ${mode === 'signup' ? '<p class="muted">먼저 가입한 2명(본인·파트너)만 데이터를 볼 수 있습니다.</p>' : ''}
    </form></div>`;
  $$('.tabs2 button').forEach((b) => (b.onclick = () => renderLogin(b.dataset.m)));
  $('#pweye').onclick = () => {
    const i = $('#apw'), show = i.type === 'password';
    i.type = show ? 'text' : 'password';
    $('#pweye').textContent = show ? '숨기기' : '보기';
    $('#pweye').setAttribute('aria-label', show ? '비밀번호 숨기기' : '비밀번호 보이기');
  };
  if (mode === 'login' && window.PasswordCredential && navigator.credentials) {
    navigator.credentials.get({ password: true, mediation: 'optional' }).then((c) => {
      if (c && c.password && $('#apw') && !$('#apw').value) { $('#aem').value = c.id; $('#apw').value = c.password; }
    }).catch(() => {});
  }
  $('#authf').onsubmit = async (e) => {
    e.preventDefault();
    const f = new FormData(e.target), email = f.get('email').trim(), password = f.get('pw');
    const btn = $('button.btn', e.target); btn.disabled = true;
    try {
      if (mode === 'signup') {
        const r = await sb.auth.signUp({ email, password, options: { data: { name: f.get('name').trim() } } });
        if (r.error) throw r.error;
        if (!r.data.session) {
          const r2 = await sb.auth.signInWithPassword({ email, password });
          if (r2.error) { toast('가입됐습니다. 메일함의 인증 링크를 누른 뒤 로그인해 주세요.', 6000); renderLogin('login'); return; }
        }
      } else {
        const r = await sb.auth.signInWithPassword({ email, password });
        if (r.error) throw r.error;
      }
      saveCred(email, password, f.get('name'));
    } catch (err) {
      toast(/Invalid login/i.test(err.message) ? '이메일 또는 비밀번호가 맞지 않습니다.' : '오류: ' + err.message, 4000);
      btn.disabled = false;
    }
  };
}

async function boot(session) {
  S.session = session;
  if (!session) { S.me = null; return renderLogin(); }
  const members = must(await sb.from('members').select('*').order('created_at'));
  S.members = members.map((m, i) => ({ ...m, idx: i }));
  S.mm = Object.fromEntries(S.members.map((m) => [m.user_id, m]));
  S.me = S.mm[session.user.id] || null;
  if (!S.me) {
    $('#tabs').hidden = true; setTitle('영업노트', '<button id="lo">로그아웃</button>');
    $('#lo').onclick = () => sb.auth.signOut();
    view().innerHTML = '<div class="card empty">이 계정은 팀원이 아닙니다.<br>팀원 2명이 이미 가입되어 있어 데이터에 접근할 수 없습니다.</div>';
    return;
  }
  $('#tabs').hidden = false;
  if ('serviceWorker' in navigator) autoUpdate();
  route();
}
let _uid;
sb.auth.onAuthStateChange((ev, session) => {
  const uid = session?.user?.id;
  if (ev === 'TOKEN_REFRESHED') { S.session = session; return; }
  if (uid === _uid && S.me && ev !== 'SIGNED_OUT') return;
  _uid = uid;
  setTimeout(() => boot(session), 0);
});

// ───────── 숫자 눌러 목록 보기 ─────────
// spec: t(a=활동 d=성사 f=예정연락), u(담당), f·to(기간), k(유형), m(미팅·방문만), title
const isMeet = (a) => a.outcome === '미팅 약속' || ['방문', '미팅'].includes(a.kind);
const REACHED = ['통화완료', '담당자 통화', '미팅 약속', '세미나 참석 확정', '자료 요청'];
const drill = (spec) => ` data-drill="${esc(JSON.stringify(spec))}" role="button" tabindex="0"`;
let lastDrill = null;
// 기록 삭제 (활동·성사) — 어느 화면에서든 같은 확인 절차
const delBtn = (t, id, cid, what) => `<button class="btn sm sec rowdel" data-delrec="${t}" data-id="${id}" data-cid="${cid || ''}" data-what="${esc(what)}">삭제</button>`;
const TBL = { act: 'activities', deal: 'deals', fu: 'followups', hold: 'holdings' };
const TBL_LABEL = { activities: '활동 기록', deals: '성사 기록', followups: '연락 예약', holdings: '보유자산', companies: '기업' };
async function delRecord(t, id, cid, what) {
  const tbl = TBL[t], label = TBL_LABEL[tbl];
  const keep = (await trashReady()) ? '지워도 30일 동안 휴지통(설정 → 휴지통)에서 복구할 수 있습니다.' : '지워도 30일 동안 이 기기의 휴지통(설정 → 휴지통)에서 복구할 수 있습니다.';
  if (!confirm(`이 ${label}을 삭제할까요?\n\n${what}\n\n${keep}`)) return false;
  try { await keepCopy(tbl, id); must(await sb.from(tbl).delete().eq('id', id)); } catch { return false; }
  if (tbl === 'activities' && cid) await syncLast(cid);
  const reopen = $('#drl') ? lastDrill : null;
  await rerender();
  if (reopen) openDrill(reopen);
  toastUndo('삭제했습니다', async () => {
    if (!(await restoreLatest(tbl, id))) return false;
    if (tbl === 'activities' && cid) await syncLast(cid);
    const again = $('#drl') ? lastDrill : null; await rerender(); if (again) openDrill(again);
    return true;
  });
  return true;
}
const editBtn = (t, id) => `<button class="btn sm sec rowdel" data-editrec="${t}" data-id="${id}">수정</button>`;
async function openEditRec(t, id) {
  const from = $('#drl') ? lastDrill : null;
  try {
    if (t === 'deal') { const d = must(await sb.from('deals').select('*,companies(stage)').eq('id', id).single()); S.afterSave = from; openDeal(d.company_id, d.companies?.stage, d); }
    else if (t === 'fu') { const f = must(await sb.from('followups').select('*').eq('id', id).single()); S.afterSave = from; openFollowup(f.company_id, f); }
    else { const a = must(await sb.from('activities').select('*').eq('id', id).single()); S.afterSave = from; openActivityEdit(a.company_id, a); }
  } catch { /* must()가 안내 */ }
}

// ───────── 고객 카드·보유자산·히스토리 (supabase/card.sql) ─────────
const CARD_F = [
  ['decision', '의사결정 구조', '예: 김OO 실장 키맨 (자금 담당, 대표 직보)\n대표 결정권, 금융사 대면 기피'],
  ['situation', '회사 상황', '예: 내년 선계약 0건, 신축 공실\n환율 하락으로 달러 환전 보류'],
  ['needs', '니즈·공략', '예: 1~2년 단중기 운용, 달러 파킹\nKP물·시장 정보 제공이 명분'],
];
const CUR = [['원화', 'KRW'], ['달러', 'USD'], ['유로', 'EUR'], ['엔', 'JPY'], ['위안', 'CNY']];
const CUR_NAME = { USD: '달러', EUR: '유로', JPY: '엔', CNY: '위안' };
const curAmt = (amt, cur) => (amt == null || amt === '' ? '' : !cur || cur === 'KRW' ? man(amt) : `${(+amt).toLocaleString()}만 ${CUR_NAME[cur] || cur}`);
const dday = (d) => { const n = dayDiff(d); return n === 0 ? 'D-day' : n > 0 ? `D-${n}` : `만기 ${-n}일 지남`; };
const holdText = (h) => [h.institution, h.product, curAmt(h.amount, h.currency), h.rate != null ? `${h.rate}%` : '', h.maturity_on ? `만기 ${fmtD(h.maturity_on)}` : ''].filter(Boolean).join(' · ');
const LOG_LABEL = {
  stage: '영업 단계', ceo: '대표자', keyman: '키맨', brokers: '거래 금융사', account_status: '계좌 여부',
  'card.decision': '의사결정 구조', 'card.situation': '회사 상황', 'card.needs': '니즈·공략',
  'holding.insert': '보유자산 추가', 'holding.update': '보유자산 변경', 'holding.delete': '보유자산 삭제',
};
async function holdReady() {
  if (S.holdOK === undefined) { const r = await sb.from('holdings').select('id').limit(1); S.holdOK = !r.error; }
  return S.holdOK;
}
const softRows = async (q) => { const r = await q; return r.error ? [] : r.data || []; };
const cut = (s, n = 120) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n) + '…' : s; };

function customerCards(c, hold, holdOK) {
  const cd = c.card || {}, filled = CARD_F.filter(([k]) => cd[k]);
  const cardHtml = `<div class="card"><h3>고객 카드<button class="btn sm sec right" id="cardEd">${filled.length || c.brokers ? '수정' : '입력'}</button></h3>
    ${filled.length || c.brokers ? `<div class="kv pre">${c.brokers ? `<div class="k">거래 금융사</div><div class="v">${esc(c.brokers)}</div>` : ''}${filled.map(([k, l]) => `<div class="k">${l}</div><div class="v">${esc(cd[k])}</div>`).join('')}</div>`
      : '<div class="muted">거래 금융사·의사결정 구조·회사 상황·니즈를 정리해 두는 칸입니다.<br>바뀐 내용은 날짜와 함께 아래 기록에 남습니다.</div>'}</div>`;
  const rows = hold.map((h) => {
    const n = h.maturity_on ? dayDiff(h.maturity_on) : null;
    const cls = n == null ? '' : n < 0 ? 'due-over' : n <= 30 ? 'due-today' : '';
    return `<div class="item"><div class="grow"><div class="t">${h.key ? '<span class="badge hk">핵심</span> ' : ''}${h.needs_check ? '<span class="badge hc">확인필요</span> ' : ''}${esc(h.institution || '')} ${esc(h.product || '')}</div>
      <div class="d">${[curAmt(h.amount, h.currency), h.rate != null ? `${h.rate}%` : ''].filter(Boolean).map(esc).join(' · ')}${h.maturity_on ? ` · 만기 ${fmtD(h.maturity_on)} <b class="${cls}">${dday(h.maturity_on)}</b>` : ''}</div>
      ${h.memo ? `<div class="d" style="white-space:pre-wrap">${esc(h.memo)}</div>` : ''}</div>
      <button class="btn sm sec" data-edhold="${h.id}">수정</button></div>`;
  }).join('');
  const holdHtml = `<div class="card"><h3>보유자산·만기<span class="cnt">${hold.length ? hold.length + '건' : ''}</span><button class="btn sm sec right" id="holdAdd"${holdOK ? '' : ' disabled'}>추가</button></h3>
    ${!holdOK ? '<div class="muted">SQL(supabase/card.sql)을 한 번 실행하면 켜집니다.</div>'
      : rows || '<div class="muted">다른 금융사에 있는 예금·채권·외화 등을 적어 두면,<br>만기 30일·7일·1일 전에 알림이 갑니다.<br>핵심 기회는 60일 전부터 알립니다.</div>'}</div>`;
  return cardHtml + holdHtml;
}

function historyItems(logs, fusDone) {
  return [
    ...fusDone.map((f) => ({ t: f.done_at, html: `<div class="tl-item log"><div class="h">${fmtDT(f.done_at)} · 할 일 완료 ${memberBadge(f.owner)}</div><div class="b">${esc(f.note || '연락 예약')} (기한 ${fmtD(f.due_at)})</div></div>` })),
    ...logs.map((l) => {
      const lab = LOG_LABEL[l.field] || l.field;
      const fx = (v) => String(v ?? '').replace(/([\d.]+)만 KRW/g, (_, n) => man(+n)).replace(/([\d.]+)만 ([A-Z]{3})/g, (_, n, c) => curAmt(+n, c));
      l = { ...l, old_val: l.field.startsWith('holding.') ? fx(l.old_val) : l.old_val, new_val: l.field.startsWith('holding.') ? fx(l.new_val) : l.new_val };
      const body = l.field === 'holding.insert' ? esc(l.new_val) : l.field === 'holding.delete' ? `<s>${esc(l.old_val)}</s>`
        : `${l.old_val ? `<span class="old">이전: ${esc(cut(l.old_val))}</span>\n` : ''}${l.new_val ? `→ ${esc(cut(l.new_val, 300))}` : '→ (비움)'}`;
      return { t: l.changed_at, html: `<div class="tl-item log"><div class="h">${fmtDT(l.changed_at)} · ${esc(lab)} ${memberBadge(l.changed_by)}</div><div class="b">${body}</div></div>` };
    }),
  ];
}

function openCard(c) {
  if (!('card' in c)) { toast('SQL(supabase/card.sql)을 먼저 실행해 주세요'); return; }
  const cd = c.card || {};
  openSheet(`<h2>고객 카드</h2><div class="sub">${esc(c.name)} · 바뀐 내용은 날짜와 함께 기록에 남습니다</div>
    <label>거래 금융사</label><input id="cbk" value="${esc(c.brokers || '')}" placeholder="예: 하나증권 (주거래)">
    ${CARD_F.map(([k, l, ph]) => `<label>${l}</label><textarea data-ck="${k}" style="min-height:76px" placeholder="${esc(ph)}">${esc(cd[k] || '')}</textarea>`).join('')}
    <div class="muted" style="margin-top:6px">계좌번호·주민번호 등 개인정보는 적지 마세요.</div>
    <div class="btns"><button class="btn sec" data-close>취소</button><button class="btn" id="save">저장</button></div>`, (p) => {
    $('#save', p).onclick = async () => {
      const card = { ...cd };
      $$('[data-ck]', p).forEach((t) => { const v = t.value.trim(); if (v) card[t.dataset.ck] = v; else delete card[t.dataset.ck]; });
      must(await sb.from('companies').update({ card: Object.keys(card).length ? card : null, brokers: $('#cbk', p).value.trim() || null }).eq('id', c.id));
      toast('저장했습니다'); closeSheet(); rerender();
    };
  });
}

function openHolding(companyId, h = null) {
  const cb = (id, on, label) => `<label style="display:flex;gap:8px;align-items:center;color:var(--ink)"><input type="checkbox" id="${id}"${on ? ' checked' : ''} style="width:auto"> ${label}</label>`;
  openSheet(`<h2>${h ? '보유자산 수정' : '보유자산 추가'}</h2><div class="sub">다른 금융사에 있는 자금 · 만기 30일·7일·1일 전 알림</div>
    <div class="two"><div><label>금융사</label><input id="hi" value="${esc(h?.institution || '')}" placeholder="예: 하나증권"></div><div><label>상품</label><input id="hp" value="${esc(h?.product || '')}" placeholder="예: 외화채, 정기예금"></div></div>
    <label>통화</label>${chips('hc', CUR, h?.currency || 'KRW')}
    <div class="two"><div><label id="hal">금액</label><input id="ha" type="number" inputmode="decimal" step="any" value="${h?.amount ?? ''}"></div><div><label>금리 (연 %)</label><input id="hr" type="number" inputmode="decimal" step="0.01" value="${h?.rate ?? ''}"></div></div>
    <div id="hav" class="muted"></div>
    <label>만기일</label><input id="hm" type="date" value="${h?.maturity_on || ''}">
    ${cb('hk', h?.key, '핵심 기회 (만기 60일 전부터 알림)')}
    ${cb('hn', h?.needs_check, '확인 필요 (상품명·만기일 등 아직 미확인)')}
    <label>메모</label><textarea id="hmm" style="min-height:64px" placeholder="예: 월 이자 세후 680만원대, 만기 후 재예치 미정">${esc(h?.memo || '')}</textarea>
    <div class="btns"><button class="btn sec" data-close>취소</button><button class="btn" id="save">저장</button></div>
    ${h ? `<div style="text-align:center;margin-top:10px"><button class="linkbtn" data-delrec="hold" data-id="${h.id}" data-cid="${companyId}" data-what="${esc(holdText(h))}">이 자산 삭제</button></div>` : ''}`, (p) => {
    const sync = () => {
      const cur = chipVal(p, 'hc') || 'KRW';
      $('#hal', p).textContent = cur === 'KRW' ? '금액 (만원)' : `금액 (만 ${CUR_NAME[cur] || cur})`;
      $('#ha', p).placeholder = cur === 'KRW' ? '예: 200000 = 20억' : '예: 500 = 500만';
      $('#hav', p).textContent = curAmt($('#ha', p).value, cur);
    };
    sync(); $('[data-chips="hc"]', p).addEventListener('pick', sync); $('#ha', p).oninput = sync;
    $('#save', p).onclick = async () => {
      const num = (v) => (v === '' ? null : +v);
      const row = {
        institution: $('#hi', p).value.trim() || null, product: $('#hp', p).value.trim() || null, currency: chipVal(p, 'hc') || 'KRW',
        amount: num($('#ha', p).value), rate: num($('#hr', p).value), maturity_on: $('#hm', p).value || null,
        key: $('#hk', p).checked, needs_check: $('#hn', p).checked, memo: $('#hmm', p).value.trim() || null,
      };
      if (!row.institution && !row.product) { toast('금융사나 상품을 적어 주세요'); return; }
      if (h) must(await sb.from('holdings').update(row).eq('id', h.id));
      else must(await sb.from('holdings').insert({ company_id: companyId, ...row }));
      toast('저장했습니다'); closeSheet(); rerender();
    };
  });
}

// ───────── 자료 내보내기 (앱 권한 없는 동료에게 전달) ─────────
async function exportReport(c, acts, fus, hold) {
  if (!confirm(`${c.name} 자료를 HTML 파일로 만듭니다.\n\n고객 카드·보유자산·접촉 이력·할 일이 들어갑니다.\n사내 동료에게만 전달해 주세요.`)) return;
  const names = Object.fromEntries(S.members.map((m) => [m.user_id, m.name]));
  const html = buildReport({ c, acts, fus, hold, names, author: S.me?.name || '' });
  const name = reportFileName(c), file = new File([html], name, { type: 'text/html' });
  try {
    if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file], title: name }); return; }
  } catch (e) { if (e?.name === 'AbortError') return; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = name;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast('파일을 내려받았습니다');
}

// ───────── 미팅 정리 붙여넣기 ─────────

const SEC_ALIAS = { 접촉: 'act', 접촉기록: 'act', 고객카드: 'card', 고객: 'card', 보유자산: 'hold', 자산: 'hold', '자산·만기': 'hold', 할일: 'todo', '할 일': 'todo' };
const ACT_KEYS = { 일시: 'at', 유형: 'kind', 상대: 'person', 결과: 'outcome', 내용: 'summary' };
const CARD_KEYS = { '거래 금융사': 'brokers', 거래금융사: 'brokers', 금융사: 'brokers', 키맨: 'keyman', 의사결정: 'decision', '의사결정 구조': 'decision', '회사 상황': 'situation', 회사상황: 'situation', '니즈·공략': 'needs', 니즈: 'needs', 공략: 'needs' };

function parseAmt(s) {
  s = String(s || '').replace(/[,\s]/g, '');
  if (!s) return { amount: null, currency: 'KRW' };
  const currency = /불|달러|\$|USD/i.test(s) ? 'USD' : /유로|EUR|€/i.test(s) ? 'EUR' : /엔|JPY|¥/i.test(s) ? 'JPY' : /위안|CNY/i.test(s) ? 'CNY' : 'KRW';
  const U = { 억: 10000, 천만: 1000, 백만: 100, 만: 1, 천: 0.1 };
  let sum = 0, hasUnit = false, any = false;
  for (const m of s.matchAll(/(\d+(?:\.\d+)?)(억|천만|백만|만|천)?/g)) { any = true; if (m[2]) hasUnit = true; sum += +m[1] * (m[2] ? U[m[2]] : 1); }
  if (!any) return { amount: null, currency };
  if (!hasUnit && /원|불|달러|\$|USD|유로|엔|위안/i.test(s)) sum /= 10000; // 단위 없는 원·달러 금액 → 만 단위
  return { amount: Math.round(sum * 100) / 100, currency };
}
function parseYmd(s, now = new Date()) {
  s = String(s || '').trim().replace(/\./g, '-').replace(/\//g, '-');
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return { date: `${m[1]}-${pad(+m[2])}-${pad(+m[3])}` };
  m = s.match(/^(\d{1,2})-(\d{1,2})$/);
  if (m) { // 연도 없이 '1/15': 한 달 넘게 지난 날이면 내년 (12월에 적은 1월 만기)
    let y = now.getFullYear(); const at = new Date(y, +m[1] - 1, +m[2]);
    if (at < addDays(sod(now), -30)) y++; else if (at > addDays(sod(now), 340)) y--; // 1월에 적은 '12/28'(3주 안쪽 지난 날) = 지난해
    return { date: `${y}-${pad(+m[1])}-${pad(+m[2])}` };
  }
  m = s.match(/^(\d{4})(?:-(\d{1,2}))?$/);
  if (m) return { partial: m[2] ? `${m[1]}-${pad(+m[2])}` : m[1] };
  return {};
}
function parseMeeting(text) {
  const out = { act: {}, card: {}, hold: [], todo: [], warn: [] };
  let sec = null, key = null;
  const put = (obj, k, v) => { obj[k] = obj[k] ? obj[k] + '\n' + v : v; };
  for (const raw of String(text).replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    const h = line.match(/^\[(.+?)\]$/);
    if (h) { sec = SEC_ALIAS[h[1].replace(/\s+/g, ' ').trim()] || SEC_ALIAS[h[1].replace(/\s/g, '')] || null; key = null; continue; }
    if (!sec || /^-{3,}/.test(line)) continue;
    if (sec === 'act' || sec === 'card') {
      const keys = sec === 'act' ? ACT_KEYS : CARD_KEYS, obj = out[sec];
      const m = line.match(/^([가-힣·\s]{1,10}?)\s*[:：]\s*(.*)$/);
      if (m && keys[m[1].trim()]) { key = keys[m[1].trim()]; if (m[2].trim() && !/^\(.*\)$/.test(m[2].trim())) put(obj, key, m[2].trim()); continue; }
      if (key && line) put(obj, key, line);
      continue;
    }
    if (!line.includes('|')) continue;
    const cells = line.replace(/^[-*•]\s*/, '').split('|').map((x) => x.trim());
    if (sec === 'hold') {
      if (/금융사/.test(cells[0]) && /상품/.test(cells[1] || '')) continue;
      const [inst, prod, amt, rate, mat, flag, ...memo] = cells;
      const a = parseAmt(amt), fuzzy = /대|~|약|이상|이하|내외|정도/.test(rate || '');
      const r = fuzzy ? NaN : parseFloat(String(rate || '').replace(/[^\d.]/g, ''));
      const d = parseYmd(mat), memos = [memo.join(' | ').trim()].filter(Boolean);
      if (fuzzy) memos.unshift(`금리 ${rate}`);
      let check = /확인/.test(flag || '');
      if (d.partial) { memos.unshift(`만기 ${d.partial} (정확한 날짜 확인 필요)`); check = true; }
      else if (mat && !d.date) memos.unshift(`만기: ${mat}`);
      out.hold.push({ institution: inst || null, product: prod || null, currency: a.currency, amount: a.amount, rate: Number.isFinite(r) ? r : null,
        maturity_on: d.date || null, key: /핵심/.test(flag || ''), needs_check: check, memo: memos.join('\n') || null, _matUnsure: !!d.partial });
    } else if (sec === 'todo') {
      if (/기한/.test(cells[0]) && /할/.test(cells[1] || '')) continue;
      const [when, ...rest] = cells, note = rest.join(' ').trim();
      if (!note) continue;
      const d = parseYmd(when), mm = String(when || '').match(/(\d{1,2})월\s*(초|상순|중순|중|말|하순)?/);
      if (d.date) out.todo.push({ date: d.date, note, guess: false });
      else if (mm) {
        const now = new Date(), mo = +mm[1] - 1, day = { 초: 5, 상순: 5, 중순: 15, 중: 15, 말: 25, 하순: 25 }[mm[2]] || 1;
        const y = mo < now.getMonth() ? now.getFullYear() + 1 : now.getFullYear();
        out.todo.push({ date: ymd(new Date(y, mo, day)), note: `${note} (기한: ${when})`, guess: true });
      }
      else out.todo.push({ date: ymd(addDays(sod(), /수시/.test(when) ? 14 : 7)), note: when && !/수시/.test(when) ? `${note} (기한: ${when})` : `${note}${/수시/.test(when) ? ' (수시)' : ''}`, guess: true });
    }
  }
  const a = out.act;
  if (a.at) {
    const m = a.at.replace(/[./]/g, '-').match(/(?:(\d{4})-)?(\d{1,2})-(\d{1,2})(?:\D+(\d{1,2}):(\d{2}))?/);
    if (m) {
      a.when = new Date(+(m[1] || new Date().getFullYear()), +m[2] - 1, +m[3], +(m[4] || 9), +(m[5] || 0));
      if (!m[1] && a.when > addDays(new Date(), 60)) a.when.setFullYear(a.when.getFullYear() - 1); // 1월에 붙인 '12/30' 미팅 = 지난해
    }
    else out.warn.push(`일시 "${a.at}"를 읽지 못해 지금 시각으로 넣습니다.`);
  }
  if (a.kind && !KINDS.includes(a.kind)) { out.warn.push(`유형 "${a.kind}"는 목록에 없어 '미팅'으로 넣습니다.`); a.kind = '미팅'; }
  if (a.outcome && !OUTCOMES.includes(a.outcome)) { a.summary = `결과: ${a.outcome}${a.summary ? '\n' + a.summary : ''}`; a.outcome = null; }
  return out;
}

// 녹취 텍스트 파일 읽기: UTF-8이 깨지면 EUC-KR(한글 윈도우 메모장)로 다시 읽음
async function readTextFile(f) {
  const buf = await f.arrayBuffer();
  let t = new TextDecoder('utf-8').decode(buf);
  if ((t.match(/\uFFFD/g) || []).length > 5) { try { t = new TextDecoder('euc-kr').decode(buf); } catch {} }
  return t.replace(/^\uFEFF/, '');
}
const meetPrompt = (c, raw, fileName) => `${AI_PROMPT}(회사: ${c.name} · 녹취 파일: ${fileName || '붙여넣음'} · 올린 날: ${ymd(new Date())} — 녹취에 날짜가 없으면 '다음 주' 같은 말은 올린 날 기준으로 계산)\n\n${raw.trim()}\n`;
async function copyText(t, p) {
  try { await navigator.clipboard.writeText(t); return true; }
  catch { const ta = $('#pt', p); ta.value = t; ta.select(); try { document.execCommand('copy'); } catch {} return false; }
}

async function openPaste(companyId) {
  const [c, holdOK] = await Promise.all([sb.from('companies').select('*').eq('id', companyId).single().then(must), holdReady()]);
  let rec = null; // 올린 녹취 { name, text }
  openSheet(`<h2>미팅 기록 정리</h2><div class="sub">${esc(c.name)} · 녹취는 이 기기 안에서만 읽고, 영업노트 서버로 보내지 않습니다</div>
    <div class="step"><b>1</b> 녹취 텍스트 파일 올리기 <span class="muted">(다른 앱에서 동의받고 녹음한 뒤 받은 .txt)</span></div>
    <input type="file" id="rf" accept=".txt,.text,.md,text/plain">
    <div id="rinfo" class="muted" style="margin-top:6px"></div>
    <div class="step"><b>2</b> 양식과 녹취를 함께 복사해 Claude 앱에 붙여넣기</div>
    <div class="row" style="gap:8px;flex-wrap:wrap"><button class="btn sm" id="cpr" disabled>양식+녹취 복사</button><a class="btn sm sec" href="https://claude.ai/new" target="_blank" rel="noopener">Claude 열기</a><button class="btn sm sec" id="cpp">양식만 복사</button></div>
    <div class="step"><b>3</b> Claude가 정리한 결과를 아래에 붙여넣고 [나눠 보기]</div>
    <textarea id="pt" style="min-height:200px;margin-top:4px" placeholder="[접촉]&#10;일시: 2026-12-09 14:00&#10;유형: 방문&#10;…&#10;&#10;[보유자산]&#10;하나증권 | 정기예금 | 20억 | | 2027-02 | 핵심,확인 | 월 이자 세후 680만원대&#10;&#10;[할일]&#10;2026-12-15 | 세미나 PDF 메일"></textarea>
    <div class="btns"><button class="btn sec" data-close>취소</button><button class="btn" id="go">나눠 보기</button></div>`, (p) => {
    $('#rf', p).onchange = async (e) => {
      const f = e.target.files[0]; if (!f) return;
      if (f.size > 3e6) { toast('파일이 너무 큽니다 (3MB 이하 텍스트 파일)'); return; }
      const text = await readTextFile(f);
      if (!text.trim()) { toast('파일에 글자가 없습니다. 텍스트(.txt) 파일인지 확인해 주세요.'); return; }
      rec = { name: f.name, text };
      $('#rinfo', p).textContent = `${f.name} · ${text.length.toLocaleString()}자 읽음`;
      $('#cpr', p).disabled = false;
    };
    $('#cpr', p).onclick = async () => {
      if (!rec) return;
      const ok = await copyText(meetPrompt(c, rec.text, rec.name), p);
      toast(ok ? '복사했습니다. Claude 앱에 붙여넣어 주세요' : '복사가 막혀 아래 칸에 넣었습니다. 길게 눌러 전체 복사해 주세요', 3500);
    };
    $('#cpp', p).onclick = async () => { const ok = await copyText(AI_PROMPT, p); toast(ok ? '양식을 복사했습니다' : '복사가 막혀 아래 칸에 넣었습니다'); };
    $('#go', p).onclick = async () => {
      const r = parseMeeting($('#pt', p).value);
      if (!Object.keys(r.act).length && !Object.keys(r.card).length && !r.hold.length && !r.todo.length) { toast('[접촉] [고객카드] [보유자산] [할일] 제목을 찾지 못했습니다. Claude가 정리한 결과를 붙여넣어 주세요', 4000); return; }
      const hold = holdOK ? must(await sb.from('holdings').select('*').eq('company_id', companyId)) : [];
      openPastePreview(c, r, hold, holdOK);
    };
  });
}

function openPastePreview(c, r, hold, holdOK) {
  const a = r.act, cd = c.card || {}, cardOK = 'card' in c;
  const nk = (x) => String(x || '').replace(/\s/g, '').toLowerCase();
  const items = [];
  const box = (i, on, html, extra = '') => `<label class="pv"><input type="checkbox" data-pv="${i}"${on ? ' checked' : ''}${extra}><div>${html}</div></label>`;
  let html = '';
  if (Object.keys(a).length) {
    items.push({ t: 'act' });
    html += `<h3 class="pvh">접촉 기록 1건</h3>` + box(0, true, `<b>${fmtDT(a.when || new Date())} · ${esc(a.kind || '미팅')}${a.outcome ? ' · ' + esc(a.outcome) : ''}${a.person ? ' · ' + esc(a.person) : ''}</b><div class="d">${esc(a.summary || '')}</div>`);
  }
  const cardRows = [];
  for (const [k, v] of Object.entries(r.card)) {
    const label = k === 'brokers' ? '거래 금융사' : k === 'keyman' ? '키맨' : CARD_F.find((f) => f[0] === k)[1];
    const old = k === 'brokers' ? c.brokers : k === 'keyman' ? c.keyman : cd[k];
    if ((old || '') === v) continue;
    const blocked = !cardOK && !['brokers', 'keyman'].includes(k);
    items.push({ t: 'card', k, v });
    cardRows.push(box(items.length - 1, !blocked, `<b>${label}</b>${blocked ? ' <span class="muted">(SQL 실행 후 가능)</span>' : ''}${old ? `<div class="d old">이전: ${esc(cut(old))}</div>` : ''}<div class="d">→ ${esc(v)}</div>`, blocked ? ' disabled' : ''));
  }
  if (cardRows.length) html += `<h3 class="pvh">고객 카드 변경 ${cardRows.length}건</h3>${cardRows.join('')}`;
  if (r.hold.length) {
    html += `<h3 class="pvh">보유자산 ${r.hold.length}건</h3>${holdOK ? '' : '<div class="muted">SQL(supabase/card.sql) 실행 후 저장할 수 있습니다.</div>'}`;
    r.hold.forEach((h0) => {
      const same = hold.find((x) => nk(x.institution) === nk(h0.institution) && nk(x.product) === nk(h0.product));
      const { _matUnsure, ...nw } = h0;
      const h = !same ? nw : {
        institution: nw.institution ?? same.institution, product: nw.product ?? same.product,
        currency: nw.amount != null ? nw.currency : same.currency, amount: nw.amount ?? same.amount, rate: nw.rate ?? same.rate,
        maturity_on: _matUnsure ? null : nw.maturity_on ?? same.maturity_on, key: nw.key || same.key, needs_check: nw.needs_check || same.needs_check, memo: nw.memo ?? same.memo,
      };
      items.push({ t: 'hold', row: h, id: same?.id });
      html += box(items.length - 1, holdOK, `${same ? '<span class="badge">변경</span>' : '<span class="badge hk">신규</span>'} ${h.key ? '<span class="badge hk">핵심</span> ' : ''}${h.needs_check ? '<span class="badge hc">확인필요</span> ' : ''}<b>${esc(holdText(h))}</b>${same ? `<div class="d old">이전: ${esc(holdText(same))}</div>` : ''}${h.memo ? `<div class="d">${esc(h.memo)}</div>` : ''}`, holdOK ? '' : ' disabled');
    });
  }
  if (r.todo.length) {
    html += `<h3 class="pvh">할 일 ${r.todo.length}건 <span class="muted">(기한 날짜를 고칠 수 있습니다)</span></h3>`;
    r.todo.forEach((t) => {
      items.push({ t: 'todo', note: t.note });
      const i = items.length - 1;
      html += box(i, true, `<div class="row" style="gap:8px"><input type="date" data-td="${i}" value="${t.date}" style="width:auto">${t.guess ? '<span class="due-today">기한 확인</span>' : ''}</div><div class="d">${esc(t.note)}</div>`);
    });
  }
  const stg = c.stage === '미접촉' ? '접촉중' : c.stage;
  openSheet(`<h2>입력될 내용 확인</h2><div class="sub">${esc(c.name)} · 체크된 것만 저장합니다</div>
    ${r.warn.length ? `<div class="muted" style="color:var(--warn)">${r.warn.map(esc).join('<br>')}</div>` : ''}
    <div class="pvbox">${html}</div>
    ${items.some((x) => x.t === 'act') ? `<label>영업 단계</label><select id="st">${STAGES.map((s) => `<option${s === stg ? ' selected' : ''}>${s}</option>`).join('')}</select>` : ''}
    <div class="btns"><button class="btn sec" id="back">다시 붙여넣기</button><button class="btn" id="save">모두 저장</button></div>`, (p) => {
    $('#back', p).onclick = () => openPaste(c.id);
    $('#save', p).onclick = async () => {
      const btn = $('#save', p); btn.disabled = true;
      const on = (i) => $(`[data-pv="${i}"]`, p)?.checked;
      let n = 0;
      try {
        const patch = {}, card = { ...cd };
        for (const [i, x] of items.entries()) {
          if (!on(i)) continue;
          if (x.t === 'act') {
            must(await sb.from('activities').insert({ company_id: c.id, kind: a.kind || '미팅', outcome: a.outcome || null, contact_person: a.person || null, summary: a.summary || null, occurred_at: (a.when || new Date()).toISOString() }));
            patch.stage = $('#st', p).value; if (!c.assignee) patch.assignee = S.me.user_id; n++;
          } else if (x.t === 'card') {
            if (x.k === 'brokers' || x.k === 'keyman') patch[x.k] = x.v; else card[x.k] = x.v;
            n++;
          } else if (x.t === 'hold') {
            if (x.id) must(await sb.from('holdings').update(x.row).eq('id', x.id));
            else must(await sb.from('holdings').insert({ company_id: c.id, ...x.row }));
            n++;
          } else if (x.t === 'todo') {
            const d = $(`[data-td="${i}"]`, p).value; if (!d) continue;
            must(await sb.from('followups').insert({ company_id: c.id, due_at: new Date(`${d}T10:00`).toISOString(), note: x.note, owner: c.assignee || S.me.user_id }));
            n++;
          }
        }
        if (cardOK && JSON.stringify(card) !== JSON.stringify(cd)) patch.card = card;
        if (Object.keys(patch).length) must(await sb.from('companies').update(patch).eq('id', c.id));
        if (items.some((x, i) => x.t === 'act' && on(i))) await syncLast(c.id);
        toast(`${n}건 저장했습니다`); closeSheet(); rerender();
      } catch { btn.disabled = false; }
    };
  });
}

async function holdingsDue() {
  if (!(await holdReady())) return [];
  return softRows(sb.from('holdings').select('id,company_id,institution,product,currency,amount,maturity_on,key,companies(name)')
    .gte('maturity_on', ymd(sod())).lte('maturity_on', ymd(addDays(sod(), 60))).order('maturity_on'));
}

// ───────── 데일리 리포트 (공시 신호·콜 권역·자금 일정) ─────────
const SIG_CAT = { inflow: ['자금 유입', 'hk'], outflow: ['자금 지출', 'hw'], finance: ['재무 공개', ''], governance: ['경영 변화', 'hg'], risk: ['주의', 'hc'], other: ['기타', ''] };
const DART_CORP = (cc) => `https://dart.fss.or.kr/dsae001/selectPopup.ax?selectKey=${encodeURIComponent(cc)}`;
const dartLink = (no, cc) => (/^\d{14}$/.test(no || '') ? `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${no}` : cc ? DART_CORP(cc) : '#');
const nameSet = (s) => String(s || '').replace(/\((?:각자|공동)?\s*대표(?:이사)?\)|각자대표|공동대표|대표이사/g, ' ').split(/[,·/、]/).map((x) => x.replace(/\s+/g, '')).filter((x) => x.length > 1).sort().join(',');
const digitsOnly = (s) => String(s || '').replace(/\D/g, '');
const mapLink = (c) => `https://map.kakao.com/link/search/${encodeURIComponent(c.address || c.name || '')}`;
function sigRow(g, withCo = true) {
  const [cl, cc] = SIG_CAT[g.cat] || SIG_CAT.other, c = g.companies || {};
  return `<div class="list-row"><div class="t">${withCo ? `<a href="#/c/${g.company_id}">${esc(c.name || '')}</a> ` : ''}<span class="badge ${cc}">${cl}</span> ${esc(g.label || '')}</div>
    <div class="d">${fmtD(g.filed_on)}${withCo && c.district ? ' · ' + esc(c.district) : ''} · <a href="${dartLink(g.rcp_no, g.corp_code)}" target="_blank" rel="noopener">${esc(g.title)}</a></div>
    ${g.hint ? `<div class="d" style="color:var(--ink)">→ ${esc(g.hint)}</div>` : ''}</div>`;
}
async function signalsRecent(days = 7) {
  return softRows(sb.from('signals').select('id,company_id,filed_on,title,cat,label,hint,score,rcp_no,companies(id,name,district,stage,grade)')
    .gte('filed_on', ymd(addDays(sod(), -days))).gte('score', 40).order('score', { ascending: false }).order('filed_on', { ascending: false }).limit(60));
}
const zoneGet = () => { try { const z = JSON.parse(localStorage.getItem('yn_zone') || 'null'); return z && z.d === ymd(sod()) ? z.k : null; } catch { return null; } };
const zoneSet = (k) => { try { localStorage.setItem('yn_zone', JSON.stringify({ d: ymd(sod()), k })); } catch { /* 저장 불가 */ } };
const goalGet = () => { try { return +localStorage.getItem('yn_callgoal') || 20; } catch { return 20; } };
// 콜 추천 구 선택(오늘 하루, 권역별). 아무것도 안 고르면 권역 전체
const distGet = (zk, all) => {
  try { const z = JSON.parse(localStorage.getItem('yn_dist') || 'null'); if (z && z.d === ymd(sod()) && z.k === zk) { const l = z.l.filter((x) => all.includes(x)); if (l.length) return l; } } catch { /* 저장 불가 */ }
  return all;
};
const distSet = (zk, l) => { try { localStorage.setItem('yn_dist', JSON.stringify({ d: ymd(sod()), k: zk, l })); } catch { /* 저장 불가 */ } };
// 영업 대상 규모(억). 설정 탭에서 바꿈. 서버 자동 추천은 기본값
const tgtGet = () => { try { return { ...TARGET, ...JSON.parse(localStorage.getItem('yn_target') || '{}') }; } catch { return { ...TARGET }; } };
const eokN = (v) => fmtEok(+v);
// 회생·부도 등 주의 공시가 최근 180일에 있는 회사
async function riskIds() {
  return (await softRows(sb.from('signals').select('company_id').eq('cat', 'risk').gte('filed_on', ymd(addDays(sod(), -180))).not('company_id', 'is', null).limit(3000))).map((r) => r.company_id);
}
const CALL_COLS = 'id,name,grade,district,address,industry,cash,assets,retained,direct_phone,phone,stage,account_status,fiscal,next_at,last_contact_at,assignee';
async function upcomingVisits(days = 8) {
  const r = await softRows(sb.from('followups').select('id,due_at,note,owner,company_id,companies(id,name,district,address,stage,grade)')
    .eq('done', false).gte('due_at', sod().toISOString()).lt('due_at', addDays(sod(), days).toISOString()).order('due_at'));
  return r.filter((f) => VISIT_RE.test(f.note || ''));
}

// ───────── 휴지통 ─────────
// 서버 휴지통(supabase/trash.sql)이 있으면 지울 때 DB가 자동 보관, 없으면 이 기기에 사본 보관
const LT_KEY = 'yn_trash';
const ltGet = () => { try { const lim = Date.now() - 30 * 864e5; return JSON.parse(localStorage.getItem(LT_KEY) || '[]').filter((x) => x.at > lim); } catch { return []; } };
const ltSet = (a) => { try { localStorage.setItem(LT_KEY, JSON.stringify(a.slice(-300))); } catch { /* 저장공간 없음 */ } };
async function trashReady() {
  if (S.trashOK === undefined) { const r = await sb.from('trash').select('id').limit(1); S.trashOK = !r.error; }
  return S.trashOK;
}
async function keepCopy(tbl, id) {
  if (await trashReady()) return;
  const r = must(await sb.from(tbl).select('*').eq('id', id).maybeSingle());
  if (r) { const a = ltGet(); a.push({ k: `${tbl}:${id}:${Date.now()}`, tbl, data: r, at: Date.now(), by: S.me.user_id }); ltSet(a); }
}
async function restoreLocal(k) {
  const a = ltGet(), x = a.find((v) => v.k === k); if (!x) { toast('휴지통에서 찾지 못했습니다'); return false; }
  const { id, ...row } = x.data;
  must(await sb.from(x.tbl).insert(row));
  if (x.tbl === 'activities') await syncLast(row.company_id);
  ltSet(ltGet().filter((v) => v.k !== k));
  return true;
}
async function restoreLatest(tbl, id) {
  if (await trashReady()) {
    const t = must(await sb.from('trash').select('id').eq('tbl', tbl).eq('row_id', id).order('id', { ascending: false }).limit(1));
    if (!t.length) { toast('휴지통에서 찾지 못했습니다'); return false; }
    must(await sb.rpc('restore_trash', { tid: t[0].id }));
    return true;
  }
  const x = ltGet().filter((v) => v.tbl === tbl && v.data.id === id).pop();
  return x ? restoreLocal(x.k) : (toast('휴지통에서 찾지 못했습니다'), false);
}
function toastUndo(msg, fn) {
  const t = $('#toast');
  t.innerHTML = `${esc(msg)}<button class="tbtn">되돌리기</button>`; t.classList.add('show', 'act'); toastUndo.at = Date.now();
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('show', 'act'), 7000);
  t.querySelector('.tbtn').onclick = async () => {
    t.classList.remove('show', 'act');
    try { if (await fn()) toast('되돌렸습니다'); } catch { /* must()가 안내 */ }
  };
}
// ───────── 전단채 추천 (밴드) ─────────
const cpText = (it) => [it.issuer || '발행사 미상', it.rating, it.rate != null ? `${it.rate}%` : '',
  it.maturity_on ? `만기 ${fmtD(it.maturity_on)}` : '', it.tenor_days ? `${it.tenor_days}일` : '', it.amount ? `${eok(it.amount)}` : ''].filter(Boolean).join(' · ');
// 고객 안내 문구: 상품 조건만 담고 보장 표현은 쓰지 않음. 밴드 원문은 넣지 않음
const cpPitch = (it) => {
  const kind = (it.note || '').match(/^(ABSTB|ABCP|STB|CP)\b/)?.[1];
  const iss = (it.note || '').match(/발행 (\d{1,2}\/\d{1,2})/)?.[1];
  const mat = it.maturity_on ? `${it.maturity_on.slice(0, 4) !== String(new Date().getFullYear()) ? it.maturity_on.slice(2, 4) + '/' : ''}${+it.maturity_on.slice(5, 7)}/${+it.maturity_on.slice(8, 10)}` : '';
  return [`안녕하세요, SK증권 ${S.me?.name || ''}입니다. 단기 자금 운용 상품 안내드립니다.`,
    `- 상품: ${it.issuer || '전자단기사채'}${kind ? ` (${kind})` : ''}${it.rating ? ` · 신용등급 ${it.rating}` : ''}`,
    (iss || mat) ? `- 기간: ${iss ? iss + ' ~ ' : ''}${mat}${it.tenor_days ? ` (${it.tenor_days}일)` : ''}` : (it.tenor_days ? `- 기간: ${it.tenor_days}일` : ''),
    it.rate != null ? `- 금리: 연 ${it.rate}% (세전, 발행 조건 기준)` : '',
    it.amount ? `- 물량: ${eok(it.amount)} 한정, 소진 시 마감` : '',
    '원금과 수익이 보장되지 않는 상품이며, 자세한 조건과 위험은 통화로 설명드리겠습니다.'].filter(Boolean).join('\n');
};
async function cpHome() {
  if (!CP_ON) return bondHome();
  const since = new Date(Date.now() - 7 * 864e5).toISOString();
  const items = await softRows(sb.from('cp_items').select('id,issuer,rating,rate,amount,maturity_on,tenor_days,note,created_at').gte('created_at', since).order('created_at', { ascending: false }).order('idx').limit(40));
  if (!items.length) return { items: [], wait: 0, top: [] };
  const ms = await softRows(sb.from('cp_matches').select('id,item_id,score,reasons,companies(id,name,phone,direct_phone)').eq('status', 'new').in('item_id', items.map((i) => i.id)).order('score', { ascending: false }));
  const latest = items[0], mine = ms.filter((m) => m.item_id === latest.id);
  return { items, latest, wait: ms.length, top: mine.slice(0, 2), latestN: mine.length };
}
// 밴드에서 복사한 글을 한 번에: 클립보드를 읽어 미리보기 창을 엶 (읽기 거부되면 빈 창)
async function pasteFromClipboard() {
  let t = '';
  try { t = (await navigator.clipboard.readText()) || ''; } catch { /* 권한 거부·미지원 */ }
  if (t && !/%/.test(t)) { toast('복사한 글에 금리(%)가 없습니다. 밴드 글을 다시 복사해 주세요', 3500); t = ''; }
  if (!t) toast('아래 칸을 길게 눌러 붙여넣기 해 주세요', 3000);
  openCpPaste(t);
}
async function allRows(q0, page = 1000) {
  const out = [];
  for (let i = 0; ; i += page) { const d = must(await q0().range(i, i + page - 1)); out.push(...d); if (d.length < page) break; }
  return out;
}
const hashText = (t) => { let h = 5381; for (const ch of t) h = ((h * 33) ^ ch.codePointAt(0)) >>> 0; return h.toString(36); };
const cpLine = (it) => [it.issuer || '상품명 미상', it.rating, it.rate != null ? `${it.rate}%` : '', it.amount ? eok(it.amount) : '',
  it.issue_on ? `${it.issue_on.slice(5).replace('-', '/')}~` : '', it.maturity_on ? `만기 ${fmtD(it.maturity_on)}` : '', it.direction].filter(Boolean).join(' · ');

function openCpPaste(text = '') {
  openSheet(`<h2>밴드 글 붙여넣기</h2>
    <div class="sub">밴드 앱에서 전단채 글을 길게 눌러 <b>본문 복사</b>한 글입니다. 읽은 상품을 확인하고 저장하세요.</div>
    <textarea id="bt" rows="9" style="width:100%" placeholder="[발행예정 ABSTB]&#10;＊상품명(A2+)&#10;- 12/23 ~ 27/3/23&#10;- 35억 4.30% 팔자">${esc(text)}</textarea>
    <div id="bp" class="muted" style="margin:8px 0"></div>
    <div class="btns"><button class="btn" id="bs" disabled>저장하고 추천 받기</button><button class="btn sec" id="bx">닫기</button></div>`, (p) => {
    const ta = $('#bt', p), pv = $('#bp', p), go = $('#bs', p);
    const show = () => {
      const its = parseCP(ta.value, new Date());
      go.disabled = !its.length;
      pv.innerHTML = !ta.value.trim() ? '' : its.length
        ? `읽은 상품 ${its.length}건<br>${its.map((it) => '· ' + esc(cpLine(it))).join('<br>')}`
        : '상품 줄(금리 %)을 찾지 못했습니다. 글 전체를 붙여넣었는지 확인해 주세요.';
    };
    ta.oninput = show; show();
    $('#bx', p).onclick = closeSheet;
    go.onclick = async () => {
      go.disabled = true; go.textContent = '추천 계산 중…';
      try { const r = await saveCpPaste(ta.value); closeSheet(); toast(r, 3500); rerender(); }
      catch (e) { go.disabled = false; go.textContent = '저장하고 추천 받기'; toast(e.message, 5000); }
    };
  });
}

async function saveCpPaste(raw) {
  const text = cleanBand(raw).trim();
  const items = parseCP(text, new Date());
  if (!items.length) throw new Error('상품을 읽지 못했습니다');
  const post_key = 'paste-' + hashText(text.replace(/\s+/g, ''));
  const dup = await sb.from('band_posts').select('post_key').eq('post_key', post_key).maybeSingle();
  if (dup.data) return '이미 올린 글입니다. 아래 목록에서 확인하세요';
  const sig60 = new Date(Date.now() - 60 * 864e5).toISOString().slice(0, 10);
  const [cos, hold, deals, sigs] = await Promise.all([
    allRows(() => sb.from('companies').select(CO_COLS + ',op_income,net_income').not('cash', 'is', null).neq('stage', '거절').order('id')),
    allRows(() => sb.from('holdings').select('company_id,product,currency,amount,rate,maturity_on').order('id')).catch(() => []),
    allRows(() => sb.from('deals').select('company_id,kind,product,maturity_on').order('id')),
    allRows(() => sb.from('signals').select('company_id,label,filed_on').eq('cat', 'inflow').gte('filed_on', sig60).not('company_id', 'is', null).order('id')).catch(() => []),
  ]);
  const score = makeScorer({ hold, deals, sigs, risk: await riskIds(), target: tgtGet() });
  const ins = await sb.from('band_posts').insert({ post_key, band_key: 'paste', band_name: '붙여넣기', author: S.me.name || null, content: text, photos: [], posted_at: new Date().toISOString(), status: 'parsed' });
  if (ins.error) throw new Error(/permission|policy|denied/i.test(ins.error.message) ? '저장 권한이 아직 없습니다. Supabase에서 band_paste.sql을 한 번 실행해 주세요' : ins.error.message);
  let nMatch = 0;
  for (const [idx, it] of items.entries()) {
    const row = must(await sb.from('cp_items').insert({ post_key, idx, ...itemRow(it) }).select('id'))[0];
    const ranked = rankFor(cos, score, it);
    if (ranked.length) { must(await sb.from('cp_matches').insert(ranked.map((m) => ({ item_id: row.id, ...m })))); nMatch += ranked.length; }
  }
  return `상품 ${items.length}건 저장, 추천 ${nMatch}곳`;
}

const cpPerm = (e) => new Error(/permission|policy|denied|0 rows|row-level/i.test(e?.message || '') ? '수정·삭제 권한이 아직 없습니다. Supabase에서 cp_edit.sql을 한 번 실행해 주세요' : (e?.message || String(e)));
// 상품 하나 지우기: 그 글에 상품이 이것뿐이면 글째 지움(같은 글을 다시 올릴 수 있게)
async function cpDelete(it) {
  const rest = must(await sb.from('cp_items').select('id').eq('post_key', it.post_key).neq('id', it.id));
  const q = rest.length ? sb.from('cp_items').delete().eq('id', it.id) : sb.from('band_posts').delete().eq('post_key', it.post_key);
  const r = await q.select(rest.length ? 'id' : 'post_key');
  if (r.error || !r.data?.length) throw cpPerm(r.error || { message: '0 rows' });
}
// 상품 고치기: 칸을 고치면 검토 대기(새 추천)만 다시 계산. 제안함·제외함은 그대로 둠
function openCpEdit(it, ms) {
  const f = (id, label, v, type = 'text', extra = '') => `<label>${label}<input id="${id}" type="${type}" value="${esc(v ?? '')}" ${extra}></label>`;
  openSheet(`<h2>전단채 수정</h2>
    <div class="sub">고치고 저장하면 검토 대기 추천을 새 조건으로 다시 계산합니다. 제안함·제외함으로 정한 곳은 그대로 둡니다.</div>
    ${f('ei', '상품명(발행사)', it.issuer)}
    <div class="row" style="gap:8px">${f('er', '등급', it.rating)}${f('ep', '금리(%)', it.rate, 'number', 'step="0.01" inputmode="decimal"')}</div>
    <div class="row" style="gap:8px">${f('ea', '물량(억)', it.amount, 'number', 'step="1" inputmode="decimal"')}${f('em', '만기일', it.maturity_on, 'date')}</div>
    <label>그 밖의 조건<textarea id="en" rows="3" style="width:100%">${esc(it.note || '')}</textarea></label>
    <div class="btns"><button class="btn" id="es">저장</button><button class="btn sec" id="ex">닫기</button></div>`, (p) => {
    $('#ex', p).onclick = closeSheet;
    $('#es', p).onclick = async (ev) => {
      const b = ev.currentTarget; b.disabled = true; b.textContent = '저장 중…';
      try { const n = await cpSaveEdit(it, ms, p); closeSheet(); toast(`고쳤습니다. 검토 대기 추천 ${n}곳`, 3000); rerender(); }
      catch (e) { b.disabled = false; b.textContent = '저장'; toast(e.message, 5000); }
    };
  });
}
async function cpSaveEdit(it, ms, p) {
  const num = (v) => (v === '' || v == null ? null : +v);
  const issuer = $('#ei', p).value.trim() || null, rating = $('#er', p).value.trim().toUpperCase() || null;
  const rate = num($('#ep', p).value), amount = num($('#ea', p).value), maturity_on = $('#em', p).value || null, note = $('#en', p).value.trim() || null;
  if (rate == null) throw new Error('금리를 넣어 주세요');
  const created = new Date(it.created_at);
  const im = (note || '').match(/발행\s*(\d{1,2})\/(\d{1,2})/);
  let issue_on = null;
  if (im) { const d = new Date(created.getFullYear(), +im[1] - 1, +im[2]); if (d < addDays(created, -60)) d.setFullYear(d.getFullYear() + 1); issue_on = ymd(d); }
  const base = issue_on ? new Date(issue_on) : created;
  const tenor_days = maturity_on ? Math.max(1, Math.round((new Date(maturity_on) - sod(base)) / 864e5)) : it.tenor_days;
  const row = { issuer, rating, rate, amount, maturity_on, tenor_days, note };
  const u = await sb.from('cp_items').update(row).eq('id', it.id).select('id');
  if (u.error || !u.data?.length) throw cpPerm(u.error || { message: '0 rows' });
  // 검토 대기만 다시 계산
  const sig60 = new Date(Date.now() - 60 * 864e5).toISOString().slice(0, 10);
  const [cos, hold, deals, sigs] = await Promise.all([
    allRows(() => sb.from('companies').select(CO_COLS + ',op_income,net_income').not('cash', 'is', null).neq('stage', '거절').order('id')), // 흑자 판정(회사채 3년 이상·신종)에 필요
    allRows(() => sb.from('holdings').select('company_id,product,currency,amount,rate,maturity_on').order('id')).catch(() => []),
    allRows(() => sb.from('deals').select('company_id,kind,product,maturity_on').order('id')),
    allRows(() => sb.from('signals').select('company_id,label,filed_on').eq('cat', 'inflow').gte('filed_on', sig60).not('company_id', 'is', null).order('id')).catch(() => []),
  ]);
  const score = makeScorer({ hold, deals, sigs, risk: await riskIds(), target: tgtGet() });
  const direction = /사자/.test(note || '') ? '사자' : /팔자/.test(note || '') ? '팔자' : null;
  const keep = new Set(ms.filter((m) => m.status !== 'new').map((m) => m.company_id));
  const d = await sb.from('cp_matches').delete().eq('item_id', it.id).eq('status', 'new');
  if (d.error) throw cpPerm(d.error);
  const ranked = rankFor(cos, score, { ...row, issue_on, direction }).filter((m) => !keep.has(m.company_id));
  if (ranked.length) must(await sb.from('cp_matches').insert(ranked.map((m) => ({ item_id: it.id, ...m }))));
  return ranked.length;
}

async function renderCP() {
  const my = S.rid;
  setTitle('전단채 추천', '<a href="#/today">오늘</a>');
  const since = new Date(Date.now() - 14 * 864e5).toISOString();
  const r = await sb.from('cp_items').select('id,post_key,issuer,rating,rate,maturity_on,tenor_days,amount,note,created_at,band_posts(band_name,author,posted_at,content,photos)')
    .gte('created_at', since).order('created_at', { ascending: false }).order('idx').limit(80);
  if (r.error) {
    view().innerHTML = `<div class="card"><h3>전단채 추천 준비 중</h3><div class="muted">Supabase에서 <b>supabase/band.sql</b>을 한 번 실행하고, 밴드를 연결하면 여기에 나옵니다.<br>방법은 <a href="#/manual">사용설명서</a>의 '전단채 추천'에 있습니다.</div></div>`;
    return;
  }
  const items = r.data || [];
  const [ms, unread] = await Promise.all([
    items.length ? softRows(sb.from('cp_matches').select('id,item_id,company_id,score,reasons,status,reviewed_by,companies(id,name,assignee,stage,grade,phone,direct_phone)').in('item_id', items.map((i) => i.id)).order('score', { ascending: false })) : [],
    softRows(sb.from('band_posts').select('post_key,band_name,author,posted_at,content').eq('status', 'none').gte('posted_at', since).order('posted_at', { ascending: false }).limit(10)),
  ]);
  if (my !== S.rid) return;
  S.cpAll = S.cpAll || false;
  const by = {};
  ms.forEach((m) => (by[m.item_id] ||= []).push(m));
  const ord = { new: 0, proposed: 1, excluded: 2 };
  const wait = ms.filter((m) => m.status === 'new').length;
  const mRow = (m, it) => {
    const c = m.companies || {}, ph = firstPhone(c.direct_phone || c.phone);
    const tools = `${ph ? `<a class="btn sm sec" href="${telHref(ph)}">전화</a>` : ''}<button class="btn sm sec" data-cpmsg="${m.id}">문구</button><a class="btn sm sec" href="#/p/cp${it.id}-${c.id}">제안서</a>`;
    const btn = m.status === 'new'
      ? `<button class="btn sm ok" data-cpok="${m.id}">제안</button><button class="btn sm sec" data-cpno="${m.id}">제외</button>`
      : `<span class="badge${m.status === 'proposed' ? ' hk' : ''}">${m.status === 'proposed' ? '제안함' : '제외함'}</span><button class="linkbtn" data-cpundo="${m.id}">되돌리기</button>`;
    return `<div class="cp-m${m.status === 'excluded' ? ' done' : ''}"><div class="grow"><a class="t" href="#/c/${c.id}">${esc(c.name || '')}</a> ${c.stage ? stageBadge(c.stage) : ''} ${memberBadge(c.assignee)} <span class="muted">${m.score}점</span>
      <div class="d">${esc(m.reasons || '')}</div></div><div class="row" style="gap:4px;flex-wrap:wrap;justify-content:flex-end">${tools}${btn}</div></div>`;
  };
  const list = items.map((it) => {
    const all = (by[it.id] || []).sort((a, b) => ord[a.status] - ord[b.status] || b.score - a.score);
    const shown = S.cpAll ? all : all.filter((m) => m.status !== 'excluded');
    const bp = it.band_posts || {};
    return `<div class="cp-item"><div class="cp-h"><span class="grow">${esc(cpText(it))}</span><a class="linkbtn" href="#/p/cp${it.id}">제안서</a><button class="linkbtn" data-cped="${it.id}">수정</button><button class="linkbtn" data-cpdel="${it.id}" style="color:#c0392b">삭제</button></div>
      <div class="muted">${esc(bp.band_name || '')}${bp.author ? ' · ' + esc(bp.author) : ''} · ${fmtDT(bp.posted_at || it.created_at)}${bp.photos?.length ? ` · 사진 ${bp.photos.length}장` : ''}</div>
      <details><summary class="muted">원문 줄 보기</summary><div class="d" style="white-space:pre-wrap">${esc(it.note || '')}</div></details>
      ${shown.length ? shown.map((m) => mRow(m, it)).join('') : `<div class="muted" style="padding:6px 8px">추천할 기업이 없습니다 (대상 규모 안에서 20점 이상인 곳 없음)</div>`}</div>`;
  }).join('');
  view().innerHTML = `<div class="card"><h3>밴드 전단채 → 제안할 기업<span class="cnt">최근 14일 · 검토 대기 ${wait}곳</span></h3>
      <div class="btns" style="margin-top:0"><button class="btn" id="cppaste">복사한 밴드 글 올리기</button><button class="btn sec" id="cpblank">직접 붙여넣기</button></div>
      <details style="margin-top:10px"><summary class="muted">추천 기준 보기</summary><div class="muted" style="margin-top:6px">대상: <b>계좌없음</b> 기업 중 현금성자산 ${tgtGet().cashMin}~${tgtGet().cashMax}억 · 총자산 ${tgtGet().assetsMax.toLocaleString()}억 이하, 그리고 우리 둘이 담당하거나 성사한 곳.<br>
        뺌: 계좌보유(다른 관리자 고객) · 대조필요(계좌 확인 전) · 주의 공시(회생 등) · 발행사 자신 · 우리가 사는(사자) 물건.<br>
        점수: 보유 자산 만기가 발행일 ±2주 30 · 60일 자금 유입 공시 25 · 당사 상품 만기 20 · 우리 고객 15 · 전단채 이력 10~15 · 등급 8~15 · 현금 비중 5~10 · 단계 5~10 · 직통번호·관심·최근 접촉 5. 20점 이상만 보여 줍니다.<br>
        제안 금액 = 물량과 현금의 20% 중 작은 쪽(5억 단위). 규모는 설정 탭에서 바꿉니다.<br>
        [문구]는 고객에게 보낼 조건 안내를 복사합니다(밴드 원문은 넣지 않음). [제안]을 누르면 내일 10시 연락 예약이 같이 들어갑니다.</div></details>
      <div class="btns"><button class="btn sm sec" id="cpall">${S.cpAll ? '제외한 곳 숨기기' : '제외한 곳도 보기'}</button></div></div>
    <div class="card">${items.length ? list : '<div class="muted">최근 14일 동안 읽어 온 전단채가 없습니다. 밴드에서 글을 복사한 뒤 위 <b>복사한 밴드 글 올리기</b>를 누르거나, 밴드 연결 후에는 평일 8시~19시에 한 시간마다 자동으로 읽습니다.</div>'}</div>
    ${unread.length ? `<div class="card"><h3>읽지 못한 전단채 글<span class="cnt">${unread.length}건 · 형식이 달라 상품을 못 읽음</span></h3>${unread.map((u) => `<details class="list-row"><summary>${esc(u.band_name || '')} · ${esc(u.author || '')} · ${fmtDT(u.posted_at)}</summary><div class="d" style="white-space:pre-wrap">${esc(cut(u.content || '', 1500))}</div></details>`).join('')}</div>` : ''}`;
  $('#cpall').onclick = () => { S.cpAll = !S.cpAll; rerender(); };
  $('#cppaste').onclick = () => pasteFromClipboard();
  $('#cpblank').onclick = () => openCpPaste();
  if (sharedText) { const t = sharedText; sharedText = ''; openCpPaste(t); }
  const findM = (id) => ms.find((m) => m.id === +id);
  const itemOf = (m) => items.find((i) => i.id === m.item_id) || {};
  const setSt = async (id, status) => must(await sb.from('cp_matches').update({ status, reviewed_by: status === 'new' ? null : S.me.user_id, reviewed_at: status === 'new' ? null : new Date().toISOString() }).eq('id', id));
  $$('[data-cpok]').forEach((b) => (b.onclick = async () => {
    b.disabled = true;
    const m = findM(b.dataset.cpok), it = itemOf(m), c = m.companies || {};
    await setSt(m.id, 'proposed');
    const due = addDays(sod(), 1); due.setHours(10, 0, 0, 0);
    must(await sb.from('followups').insert({ company_id: m.company_id, due_at: due.toISOString(), note: `전단채 제안: ${cpText(it)}`, owner: c.assignee || S.me.user_id }));
    toast('제안 대상으로 표시하고 내일 10시 연락 예약을 넣었습니다', 3000); rerender();
  }));
  $$('[data-cpmsg]').forEach((b) => (b.onclick = async () => {
    const t = cpPitch(itemOf(findM(b.dataset.cpmsg)));
    try { await navigator.clipboard.writeText(t); toast('안내 문구를 복사했습니다. 보내기 전에 한 번 읽어 주세요', 3000); }
    catch { openSheet(`<h2>안내 문구</h2><div class="sub">길게 눌러 복사하세요</div><textarea style="width:100%;min-height:180px">${esc(t)}</textarea>`); }
  }));
  $$('[data-cpno]').forEach((b) => (b.onclick = async () => { b.disabled = true; await setSt(b.dataset.cpno, 'excluded'); rerender(); }));
  $$('[data-cped]').forEach((b) => (b.onclick = () => openCpEdit(items.find((i) => i.id === +b.dataset.cped), by[+b.dataset.cped] || [])));
  $$('[data-cpdel]').forEach((b) => (b.onclick = async () => {
    const it = items.find((i) => i.id === +b.dataset.cpdel), done = (by[it.id] || []).filter((m) => m.status === 'proposed').length;
    if (!confirm(`'${it.issuer || '이 상품'}'을(를) 지울까요?\n추천 ${(by[it.id] || []).length}곳도 함께 지워집니다.${done ? `\n(제안함 ${done}곳의 연락 예약은 일정에 그대로 남습니다)` : ''}`)) return;
    b.disabled = true;
    try { await cpDelete(it); toast('지웠습니다', 2500); rerender(); }
    catch (e) { b.disabled = false; toast(e.message, 5000); }
  }));
  $$('[data-cpundo]').forEach((b) => (b.onclick = async () => { await setSt(b.dataset.cpundo, 'new'); toast('검토 대기로 되돌렸습니다. 넣었던 연락 예약은 일정에서 지워 주세요', 3500); rerender(); }));
}

// ───────── 사용설명서 ─────────
async function renderManual() {
  setTitle('사용설명서', '<a href="#/settings">설정</a>');
  view().innerHTML = `<div class="card manual">
    <h3 style="margin-top:0">처음 시작</h3>
    <ul>
      <li>앱 주소: <a href="https://sseni2.github.io/sales-crm/" target="_blank" rel="noopener">sseni2.github.io/sales-crm</a> — 휴대폰에서 열고 <b>홈 화면에 추가</b>하면 앱처럼 씁니다. 컴퓨터 브라우저에서도 같은 화면입니다.</li>
      <li>로그인: 이메일과 비밀번호. 비밀번호 칸의 <b>보기</b>로 입력한 글자를 확인할 수 있고, 로그인하면 휴대폰이 비밀번호 저장을 물어봅니다.</li>
      <li>비밀번호 변경: 설정 탭 맨 아래 <b>비밀번호 변경</b>.</li>
      <li>데이터는 본인과 영업 파트너 두 사람만 봅니다.</li>
    </ul>
    <h3>탭별로 하는 일</h3>
    <ul>
      <li><b>오늘</b> — 맨 위 4칸(오늘 전화/목표 · 연락 예약 · 회사채 대기 · 공시 신호, 누르면 해당 화면), 오늘 할 일(기한 지남·오늘·내일), 오늘 콜 추천, 회사채 추천, 공시 신호, 접어 둔 방문 동선·다가오는 만기·자금 일정.</li>
      <li><b>기업</b> — 대상 기업 검색. 단계·담당·지역·구·등급·계좌 여부·금액 조건(현금성자산·총자산·매출 등 억 단위)으로 거를 수 있습니다.</li>
      <li><b>일정</b> — 연락 예약을 캘린더로 봅니다. 위의 <b>일·주·월</b>로 바꾸고(마지막 선택을 기억), ◀ ▶로 넘기고, [오늘]로 돌아옵니다. 날짜를 누르면 그날 목록이 나옵니다. 기한 지난 연락은 맨 위에 접어 둡니다.</li>
      <li><b>대시보드</b> — 활동 숫자(오늘·주·월), 영업 단계 현황, 최근 활동, 담당자별 실적과 성사 기록.</li>
      <li><b>일지</b> — 기간을 정해 영업일지를 만들고 메일·엑셀로 보냅니다.</li>
      <li><b>설정</b> — 이름, 알림, 영업 대상 규모, 엑셀 가져오기, 사용설명서, 휴지통, 내보내기, 비밀번호.</li>
    </ul>
    <h3>오늘 콜 추천</h3>
    <ul>
      <li>권역(강남·서초·도심·여의도·마포·강서·G밸리·동부)을 누르고, 그 아래 <b>구</b>를 눌러 켜고 끕니다. 고른 것은 오늘 하루 기억합니다.</li>
      <li>대상: 미접촉·접촉중, 현금성자산 50~500억(설정에서 변경), 2주 안에 접촉·예약한 곳 제외. 공시·현금 비중·직통번호·법인세 시기 순.</li>
      <li><b>계좌보유는 다른 관리자 고객이라 빼고</b>, 회생 등 주의 공시가 있는 곳도 뺍니다. <b>계좌 확인</b> 표시는 당사 계좌 여부를 아직 대조하지 못한 곳이니 통화 전에 확인하세요.</li>
      <li>5곳만 보이고 <b>N곳 더 보기</b>로 펼칩니다. 전화를 누르고 돌아오면 통화 기록 창이 뜹니다.</li>
    </ul>
    <h3>기업 화면</h3>
    <ul>
      <li><b>전화</b>를 누르고 통화를 마친 뒤 앱으로 돌아오면 통화 기록 창이 저절로 뜹니다.</li>
      <li>기록 창 맨 위 <b>한 번에 저장</b> 버튼은 누르면 바로 저장됩니다. <b>부재중</b> → 다음 영업일 10시 재통화, <b>자료 안내</b> → 2영업일 뒤 자료 확인 통화, <b>관심</b> → 단계 '관심' + 3영업일 뒤 후속 통화, <b>거절</b> → 단계 '거절'(예약 없음). 기존 연락 예약은 완료로 바뀝니다. 고칠 것은 기록의 수정 버튼으로 고칩니다.</li>
      <li><b>＋ 통화·활동 기록</b>: 전화·방문·미팅 내용을 계속 쌓습니다. 기록마다 수정·삭제가 됩니다.</li>
      <li><b>다음 연락 예약</b>: 날짜를 넣으면 그날 아침 알림이 옵니다.</li>
      <li><b>성사 기록</b>: 계좌개설·상품가입과 만기를 적습니다.</li>
      <li>고객 카드(거래 금융사·키맨·회사 상황·니즈)와 타사 보유자산·만기를 따로 관리합니다.</li>
    </ul>
    <h3>미팅 녹취로 기록 만들기</h3>
    <ol>
      <li>미팅 때 상대방 동의를 받고 <b>다른 녹음 앱</b>으로 녹음한 뒤, 그 앱에서 받아쓴 글을 <b>텍스트(.txt) 파일</b>로 저장합니다.</li>
      <li>기업 화면 → <b>미팅 녹취·정리 올리기</b> → 파일을 고르고 <b>양식+녹취 복사</b>.</li>
      <li><b>Claude 열기</b>를 눌러 붙여넣으면 영업노트 양식으로 정리해 줍니다.</li>
      <li>정리된 결과를 복사해 아래 칸에 붙여넣고 <b>나눠 보기</b> → 체크된 것만 <b>모두 저장</b>.
        접촉 기록·고객 카드·보유자산·할 일(연락 예약)이 한 번에 들어갑니다.</li>
    </ol>
    <p class="muted">녹취 파일은 휴대폰 안에서만 읽고 영업노트 서버에 올리지 않습니다. 계좌번호·주민번호는 저장하지 마세요.</p>
    <h3>회사채 추천</h3>
    <ul>
      <li>사내 '채권 발행예정 정보' 엑셀을 <b>오늘 탭 → 회사채 추천</b>(또는 제안서 탭 '회사채 발행예정' → 엑셀 올리기)에서 고릅니다. 두 분 모두 올릴 수 있습니다.</li>
      <li><b>사진으로 올리기</b>: 사진을 고르면 Claude 앱으로 보내는 창이 뜹니다(요청문도 함께 복사). Claude가 준 코드 블록을 복사해 [붙여넣기] 칸에 넣고 [읽기]를 누르면 엑셀과 같은 확인 표가 나옵니다. 사진은 영업노트 서버에 올리지 않습니다. <b>사진 판독은 틀릴 수 있으니 숫자를 사진과 꼭 맞춰 보세요.</b></li>
      <li>올리기 전에 읽은 내용(발행회사·등급·발행일·만기·발행금액·민평)을 표로 보여 줍니다. 엑셀과 같은지 보고 [반영하기]를 누르세요. 숫자는 엑셀 원문 그대로 저장합니다.</li>
      <li>새 엑셀을 올리면 같은 건은 고치고, 새 엑셀에 없는 건은 지웁니다. 발행일이 지난 건은 추천하지 않습니다.</li>
      <li>추천 대상은 전단채와 같은 규칙입니다: 계좌보유(다른 관리자 고객) 제외, 현금성자산 50~500억·총자산 5,000억 이하, 주의 공시 제외. 우리 둘이 담당·성사한 곳은 예외로 넣습니다.</li>
      <li>회사채는 만기에 맞는 돈인지 봅니다. <b>2년 이하</b>는 자금 유입 공시·만기 도래 등 곧 쓸 돈이 있는 곳, <b>3년 이상·신종(영구)</b>은 흑자이고 현금 비중 30% 이상이며 쓸 곳이 정해진 공시가 없는 곳만 추천합니다.</li>
      <li>한 기업은 발행 예정 회사채 중 가장 맞는 2건까지만 추천해, 건마다 다른 기업이 나옵니다.</li>
      <li>추천 화면 '발행 예정' 제목 옆 <b>점수 기준</b>을 누르면 점수 산정표가 뜹니다.</li>
      <li>추천 줄의 [제안서]는 그 기업의 DART 공시·재무와 회사채 조건을 한 장으로 보여 줍니다. 운용 가정 금액·예상 이자는 예시입니다.</li>
      <li>당사가 대표주관·인수단에 든 건은 빨간 글씨로 표시합니다(자료 각주: 인수단 해당 트랜치 수요예측 참여 불가).</li>
      <li>요일이 자료 기준일과 다른 해와 맞는 줄(옛 자료가 섞였을 수 있음)은 ⚠로 알려 드립니다.</li>
    </ul>
    <h3>전단채 추천 (밴드) — 12/30부터 보류</h3>
    <p class="muted">당분간 쓰지 않아 오늘 탭·제안서 탭에서 숨겼습니다. 다시 쓰실 때 말씀해 주시면 켭니다.</p>
    <ul>
      <li><b>지금 쓰는 방법</b>: 밴드 앱에서 전단채 글을 길게 눌러 <b>본문 복사</b> → 영업노트 오늘 탭 <b>복사한 밴드 글 올리기</b> → 읽은 상품 확인 → <b>저장하고 추천 받기</b>. 처음 한 번은 휴대폰이 '붙여넣기 허용'을 물어봅니다. 허용하지 않으면 빈 칸이 열리니 길게 눌러 붙여넣으면 됩니다.</li>
      <li>밴드의 '공유'는 밴드 안 메뉴라 영업노트가 나오지 않습니다. 복사로 씁니다.</li>
      <li>같은 글을 두 번 올리면 '이미 올린 글'로 알려 주고 다시 저장하지 않습니다.</li>
      <li><b>자동으로 읽기(네이버 메일)</b>: 밴드 '새 글 이메일 알림'을 네이버 메일로 받으면, 평일 8시~19시 한 시간마다 메일을 읽어 아래처럼 자동으로 추천합니다. 메일함은 읽기만 하고 읽음 표시나 삭제는 하지 않습니다. 밴드 토큰이 발급되면 밴드에서 바로 읽는 방법도 함께 돕니다.</li>
      <li>복사해 올리기와 자동 읽기를 함께 써도 됩니다.</li>
      <li>연결해 둔 네이버 밴드에 전단채(전자단기사채·CP) 글이 올라오면, 평일 8시~19시에 한 시간마다 읽어 <b>상품명·종류(ABSTB 등)·등급·발행일~만기·물량·금리·팔자/사자·기초자산·신용보강</b>을 뽑습니다. '＊상품명(A2+)' 아래 '- 12/23 ~ 27/3/23', '- 35억 4.30% 팔자'처럼 여러 줄로 쓴 글도 읽습니다.</li>
      <li>상품마다 살 만한 기업을 최대 15곳 추천합니다. 대상은 <b>계좌없음 기업 중 현금성자산 50~500억 · 총자산 5,000억 이하</b>(SK증권이 현실적으로 자금을 받을 수 있는 규모)와 우리 둘이 담당하거나 성사한 곳입니다.</li>
      <li>먼저 보는 순서: ① 보유 자산 만기가 발행일 앞뒤 2주 안(재투자) ② 최근 60일 자금 유입 공시(유상증자·자산매각 등) ③ 당사 상품 만기 도래 ④ 보유 금리가 상품 금리보다 낮음 ⑤ 현금 비중. 20점 이상만 보여 주고 이유와 <b>제안 약 N억</b>(물량과 현금 20% 중 작은 쪽)을 붙입니다.</li>
      <li>추천하지 않는 곳: <b>계좌보유(다른 관리자 고객)</b>, 대조필요(계좌 확인 전), 회생 등 주의 공시, 발행사 자신, 우리가 사는 물건(사자).</li>
      <li>오늘 탭 전단채 카드에는 최신 상품과 추천 2곳이 보입니다. <b>검토 ›</b>를 누르면 전체 화면 → 회사마다 <b>전화</b>, <b>문구</b>(고객에게 보낼 조건 안내 복사), <b>제안</b>(내일 10시 연락 예약이 같이 들어감), <b>제외</b>. 잘못 누르면 <b>되돌리기</b>.</li>
      <li>상품 이름 옆 <b>수정</b>: 상품명·등급·금리·물량·만기를 고치면 검토 대기 추천을 다시 계산합니다(제안함·제외함은 그대로). <b>삭제</b>: 상품과 추천이 함께 지워지고, 같은 글을 다시 올릴 수 있습니다.</li>
      <li>안내 문구에는 상품 조건만 들어가고 밴드 원문·기초자산은 넣지 않습니다. 보장 표현은 쓰지 말고, 실제 권유는 전화로 합니다. 내부 글을 고객에게 그대로 보내도 되는지는 사내 규정을 따릅니다.</li>
      <li>사진으로만 올린 금리표는 읽지 못합니다. 글 형식을 못 읽은 글은 화면 아래 '읽지 못한 전단채 글'에 모아 둡니다.</li>
      <li>추천은 참고용입니다. 상품 적합성과 투자자 성향 확인은 기존 절차대로 해 주세요.</li>
    </ul>
    <h3>알림</h3>
    <ul>
      <li>설정 → <b>이 기기 알림 켜기</b>. 아이폰은 홈 화면에 추가한 앱에서만 켤 수 있습니다.</li>
      <li>아침 8시 23분 목표: 오늘 연락할 곳·만기·새 공시 신호 / 저녁 17시 53분 목표: 내일 연락할 곳 / 월요일 아침: 계좌 여부 확인. 예약 실행이 늦으면 아침은 12시, 저녁은 22시까지 늦게 갈 수 있습니다.</li>
      <li>앱 주소가 바뀌거나 휴대폰을 바꾸면 알림을 다시 켜야 합니다.</li>
    </ul>
    <h3>공시 신호</h3>
    <p>매일 아침 7시·저녁 7시 반에 DART 공시를 읽어 대상 기업 것만 모읍니다. 증자·자산 매각처럼 돈이 들어오는 공시는 단기 운용 제안 기회로 표시합니다.</p>
    <h3>제안서 (사내한)</h3>
    <ul>
      <li>모든 제안서는 <b>사내한 설명자료</b>입니다. 고객에게 건네거나 보내지 않고, 화면으로 보여 주며 설명할 때만 씁니다. 그래서 저장·공유 버튼이 없고, 회사명·담당자 이름도 넣지 않습니다.</li>
      <li>아래 <b>제안서</b> 탭: 법인 금리표, 상품별 12종(RP·MMT·MMW·법인 MMF·MMDA 신탁·정기예금신탁·전단채·원화채권·외화 RP·외화 정기예금신탁·외화 스왑신탁·외화채권), 채권(원화 사모·원화 공모·외화), 최근 전단채.</li>
      <li>양식은 회사 채권 제안서와 같습니다: 종목 표 → 투자포인트 → 실적현황 → 각주.</li>
      <li>금리와 채권 자료는 매주 기업DB와 함께 주시는 내부 자료로 Claude가 갱신합니다. 기준일이 제목 아래 찍힙니다.</li>
      <li><b>전단채 고객사별 제안서</b>: 전단채 추천 화면의 추천 기업 줄 [제안서], 또는 전단채 제안서 아래 '고객사별 제안서'를 누르면 그 기업의 DART 공시(최근 180일 자금 유입·지출·재무)·현금성자산·실적과 전단채 조건을 한 장으로 묶어 보여 줍니다. 운용 가정 금액·예상 이자는 예시입니다.</li>
      <li>상품별 화면의 금리 줄을 누르면 그 금리로 예상 이자(세전, 가정 계산)가 바뀝니다.</li>
    </ul>
    <h3>오늘 숫자 (위젯)</h3>
    <ul>
      <li>홈 화면의 영업노트 아이콘을 길게 누르면 <b>오늘 숫자</b>가 나옵니다. 끌어서 홈 화면에 두면 한 번에 열립니다. 설정 탭에서도 열 수 있습니다.</li>
      <li>6칸: 오늘 연락할 곳(내 예약, 지난 것 포함) · 오늘 내 전화/목표 · 7일 안 만기(보유자산+당사 상품, 금액) · 회사채 제안 대기 · 공시 신호(7일) · 이번 달 성사(건수·금액). 빨간 칸은 오늘 처리할 것이 있다는 뜻입니다.</li>
      <li>칸을 누르면 해당 화면으로 갑니다. 열 때마다 새 숫자로 바뀝니다.</li>
    </ul>
    <h3>계좌 여부 일괄 갱신</h3>
    <ul>
      <li>설정 탭 <b>계좌 여부 일괄 갱신</b>에서 사내 시스템으로 계좌를 대조한 엑셀(.xlsx·.csv)을 고릅니다. 사업자번호 열과 계좌여부 열(Y·보유 / N·없음 / 확인필요)만 있으면 됩니다.</li>
      <li>바뀔 건수(계좌보유로·계좌없음으로·대조필요로)와 회사 이름 일부를 먼저 보여 주고, <b>N곳 바꾸기</b>를 눌러야 바뀝니다. 계좌 여부 말고는 아무것도 바꾸지 않고 새 기업도 추가하지 않습니다.</li>
      <li>계좌보유로 바뀐 곳은 다른 관리자 고객이라 콜·전단채 추천에서 빠집니다.</li>
    </ul>
    <h3>실수했을 때</h3>
    <ul>
      <li>지운 기록·예약·성사·기업은 설정 → <b>휴지통</b>에서 30일 안에 되살립니다.</li>
      <li>화면이 이상하면 위쪽의 새로고침(↻) 버튼을 누르세요. 최신 버전으로 바뀝니다.</li>
    </ul>
  </div>`;
}

async function renderTrash() {
  const my = S.rid;
  setTitle('휴지통');
  const ok = await trashReady();
  let items = [];
  if (ok) {
    const rows = must(await sb.from('trash').select('*').order('id', { ascending: false }).limit(300));
    const co = new Set(rows.filter((r) => r.tbl === 'companies').map((r) => r.row_id + '|' + r.deleted_at)), kids = {};
    rows.forEach((r) => { const k = r.company_id + '|' + r.deleted_at; if (r.tbl !== 'companies' && co.has(k)) kids[k] = (kids[k] || 0) + 1; });
    items = rows.filter((r) => r.tbl === 'companies' || !co.has(r.company_id + '|' + r.deleted_at))
      .map((r) => ({ src: 's', key: r.id, tbl: r.tbl, data: r.data, at: r.deleted_at, by: r.deleted_by, kids: kids[r.row_id + '|' + r.deleted_at] || 0 }));
  }
  items = items.concat(ltGet().reverse().map((x) => ({ src: 'l', key: x.k, tbl: x.tbl, data: x.data, at: new Date(x.at).toISOString(), by: x.by, kids: 0 })));
  const ids = [...new Set(items.filter((x) => x.tbl !== 'companies').map((x) => x.data.company_id))], names = {};
  if (ids.length) must(await sb.from('companies').select('id,name').in('id', ids)).forEach((c) => (names[c.id] = c.name));
  items.forEach((x) => { if (x.tbl === 'companies') names[x.data.id] ??= x.data.name; });
  if (my !== S.rid) return;
  const desc = (x) => {
    const d = x.data;
    if (x.tbl === 'activities') return `${fmtDT(d.occurred_at)} · ${esc(d.kind)}${d.outcome ? ' · ' + esc(d.outcome) : ''}${d.contact_person ? ' · ' + esc(d.contact_person) : ''}${d.summary ? `<br>${esc(d.summary)}` : ''}`;
    if (x.tbl === 'deals') return `${fmtD(d.closed_on)} · ${esc(d.kind)}${d.product ? ' · ' + esc(d.product) : ''}${d.amount ? ' · ' + man(d.amount) : ''}`;
    if (x.tbl === 'followups') return `${fmtDT(d.due_at)} 연락 예약${d.note ? ' · ' + esc(d.note) : ''}`;
    if (x.tbl === 'holdings') return esc(holdText(d));
    return `${esc(d.ceo || '')}${d.biz_no ? ' · ' + esc(d.biz_no) : ''}${x.kids ? `<br>함께 지워진 기록 ${x.kids}건도 같이 복구됩니다` : ''}`;
  };
  const name = (x) => esc(x.tbl === 'companies' ? x.data.name : names[x.data.company_id] || '(지워진 기업 — 기업부터 복구)');
  view().innerHTML = `<div class="card"><div class="muted">${ok ? '지운 기록과 기업을 30일 동안 보관합니다.<br>두 분 모두 여기서 복구할 수 있고,<br>30일이 지나면 자동으로 비워집니다.' : '지운 기록을 이 기기에 30일 동안 보관합니다.<br>다른 기기에서 지운 기록은 여기 보이지 않습니다.'}</div></div>
    <div class="card">${items.length ? items.map((x) => `<div class="list-row"><div class="t"><button class="btn sm ok rowdel" data-restore="${x.src}:${esc(String(x.key))}">복구</button><span class="badge">${TBL_LABEL[x.tbl]}</span> ${name(x)}</div>
      <div class="d">${desc(x)}</div><div class="d muted">${fmtDT(x.at)} 삭제 ${x.by ? memberBadge(x.by) : ''}</div></div>`).join('') : '<div class="empty">휴지통이 비어 있습니다.</div>'}</div>`;
  $$('[data-restore]').forEach((b) => (b.onclick = async () => {
    const [src, ...k] = b.dataset.restore.split(':'), key = k.join(':');
    b.disabled = true;
    try {
      if (src === 's') { const n = must(await sb.rpc('restore_trash', { tid: +key })); toast(n ? `복구했습니다 (함께 지운 기록 ${n}건 포함)` : '복구했습니다'); S.districts = []; }
      else if (await restoreLocal(key)) toast('복구했습니다');
    } catch { b.disabled = false; return; }
    renderTrash();
  }));
}

async function openDrill(spec) {
  lastDrill = spec;
  openSheet(`<h2>${esc(spec.title)}</h2><div class="sub" id="drsub">불러오는 중…</div><div id="drl"></div><div class="btns"><button class="btn sec" data-close>닫기</button></div>`);
  let rows = [];
  try {
    if (spec.t === 'd') {
      let q = sb.from('deals').select('*,companies(id,name)').order('closed_on', { ascending: false }).limit(1000);
      if (spec.u) q = q.eq('user_id', spec.u); if (spec.f) q = q.gte('closed_on', spec.f); if (spec.to) q = q.lt('closed_on', spec.to); if (spec.k) q = q.in('kind', spec.k);
      rows = must(await q);
    } else if (spec.t === 'f') {
      let q = sb.from('followups').select('*,companies(id,name,stage)').eq('done', false).order('due_at').limit(1000);
      if (spec.u) q = q.eq('owner', spec.u); if (spec.to) q = q.lt('due_at', spec.to);
      rows = must(await q);
    } else {
      let q = sb.from('activities').select('*,companies(id,name,stage)').order('occurred_at', { ascending: false }).limit(2000);
      if (spec.u) q = q.eq('user_id', spec.u); if (spec.f) q = q.gte('occurred_at', spec.f); if (spec.to) q = q.lt('occurred_at', spec.to); if (spec.k) q = q.in('kind', spec.k);
      rows = must(await q);
      if (spec.m) rows = rows.filter(isMeet);
    }
  } catch { return; }
  const box = $('#drl'); if (!box) return;
  const cnt = (arr, key) => Object.entries(arr.reduce((o, x) => ((o[x[key] || '기타'] = (o[x[key] || '기타'] || 0) + 1), o), {})).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${esc(k)} ${v}`).join(' · ');
  let sub = `${rows.length}건`;
  if (spec.t === 'a' && rows.length) {
    sub += `<br>${cnt(rows, 'kind')}`;
    const o = rows.filter((a) => a.outcome); if (o.length) sub += `<br>${cnt(o, 'outcome')}`;
    if (spec.k?.length === 1 && spec.k[0] === '전화') sub += `<br>연결 ${rows.filter((a) => REACHED.includes(a.outcome)).length}건 / 전화 ${rows.length}건`;
  }
  if (spec.t === 'd' && rows.length) { const amt = rows.reduce((s, d) => s + (+d.amount || 0), 0); sub += ` · ${cnt(rows, 'kind')}${amt ? ' · ' + man(amt) : ''}`; }
  $('#drsub').innerHTML = sub;
  const dayOf = (r) => spec.t === 'd' ? r.closed_on : ymd(new Date(spec.t === 'f' ? r.due_at : r.occurred_at));
  let last = '';
  box.innerHTML = rows.length ? rows.map((r) => {
    const d = dayOf(r), head = d !== last ? `<div class="date-h">${fmtD(d)} · ${rel(d)}</div>` : ''; last = d;
    const c = r.companies || {};
    let meta, body = '';
    let del = '';
    if (spec.t === 'a') { meta = `${hm(new Date(r.occurred_at))} · ${esc(r.kind)}${r.outcome ? ` · <b>${esc(r.outcome)}</b>` : ''}${r.contact_person ? ' · ' + esc(r.contact_person) : ''}`; body = r.summary; del = delBtn('act', r.id, r.company_id, `${c.name || ''} · ${fmtDT(r.occurred_at)} · ${r.kind}`) + editBtn('act', r.id); }
    else if (spec.t === 'd') { meta = `<b>${esc(r.kind)}</b>${r.product ? ' · ' + esc(r.product) : ''}${r.amount ? ' · ' + man(r.amount) : ''}${r.maturity_on ? ' · 만기 ' + fmtD(r.maturity_on) : ''}`; body = r.memo; del = delBtn('deal', r.id, r.company_id, `${c.name || ''} · ${fmtD(r.closed_on)} · ${r.kind}`) + editBtn('deal', r.id); }
    else { meta = `<span class="${dueCls(r.due_at)}">${hm(new Date(r.due_at))} (${rel(r.due_at)})</span>`; body = r.note; del = delBtn('fu', r.id, r.company_id, `${c.name || ''} · ${fmtDT(r.due_at)} 연락 예약`) + editBtn('fu', r.id); }
    const who = spec.u ? '' : memberBadge(spec.t === 'f' ? r.owner : r.user_id);
    return `${head}<a class="list-row" href="#/c/${c.id}"><div class="t">${del}${esc(c.name || '(삭제된 기업)')} ${c.stage ? stageBadge(c.stage) : ''} ${who}</div><div class="d">${meta}</div>${body ? `<div class="d" style="white-space:pre-wrap;color:var(--ink)">${esc(body)}</div>` : ''}</a>`;
  }).join('') : '<div class="empty">기록이 없습니다.</div>';
}

// ───────── 제안서 (법인금리제안서 · 상품별 · 전단채별) ─────────
// 금리는 rate_sheet 표(매주 내부 금리자료를 Claude가 넣음). 상품 설명은 일반 구조만 — 세부 조건은 상품설명서 기준
const NOGUAR = '원금과 수익이 보장되지 않는 실적배당 상품이며, 예금자보호 대상이 아닙니다.';
const PRODS = [
  { k: 'RP', n: 'RP (환매조건부채권)', what: '증권회사가 보유 채권을 담보로, 정해진 기간 뒤 되사는 조건으로 파는 상품입니다.', pts: ['수시형과 약정형(기간 확정) 중 선택', '담보 채권이 제공되는 구조', '단기 여유자금 운용'], warn: '예금자보호 대상이 아닙니다. 약정형은 중도 해지 시 약정 금리보다 낮은 금리가 적용될 수 있습니다.' },
  { k: 'MMT', n: 'MMT (수시입출금식 특정금전신탁)', what: '수시 입출금이 가능한 특정금전신탁으로, 1일물 단기 자산에 운용합니다.', pts: ['수시 입출금', '1일물 단기 자산 운용', '실적배당'], warn: NOGUAR },
  { k: 'MMW', n: 'MMW (단기 운용 랩어카운트)', what: '증권회사가 일임 받아 한국증권금융 예치 등 단기 자산에 운용하는 랩어카운트입니다(운용 대상은 상품별 상이).', pts: ['수시 입출금', '운용은 증권회사가 일임 수행', '실적배당'], warn: NOGUAR },
  { k: 'MMF', n: '법인 MMF', what: '만기가 짧은 채권·기업어음·예금 등에 나눠 투자하는 단기금융펀드입니다.', pts: ['분산 투자', '실적배당', '환매 시점은 집합투자규약 기준'], warn: NOGUAR },
  { k: 'MMDA', n: 'MMDA 신탁', what: '신탁재산을 은행 수시입출식 예금(MMDA)에 예치하는 신탁입니다.', pts: ['수시 입출금', '예치 은행 지정', '실적배당'], warn: NOGUAR },
  { k: 'TD', n: '정기예금신탁', what: '신탁재산을 은행 정기예금에 예치하는 신탁입니다.', pts: ['기간 확정형', '예치 은행·기간 지정', '중도 해지 조건은 상품별 상이'], warn: NOGUAR },
  { k: 'CP', n: '전단채 · CP', what: '기업이 단기 자금을 조달하려고 발행하는 전자단기사채·기업어음입니다.', pts: ['만기 보유 시 기간·금리 확정', '신용등급으로 발행사 위험 확인', '자금 일정에 맞춰 만기 선택'], warn: '발행사 신용위험이 있으며 예금자보호 대상이 아닙니다. 만기 전 매도는 시장 상황에 따라 어렵거나 손실이 날 수 있습니다.' },
  { k: 'KRWB', n: '원화채권', what: '국채·통안채·은행채·회사채 등 원화로 발행된 채권입니다.', pts: ['만기 보유 시 확정 수익', '이자 지급 주기는 채권별 상이', '만기 전 시장 가격으로 매도 가능'], warn: '금리 변동에 따라 매도 가격이 달라지고 발행사 신용위험이 있습니다. 예금자보호 대상이 아닙니다.' },
  { k: 'FXRP', n: '외화 RP', what: '외화(주로 미국 달러) 자금을 RP로 운용하는 상품입니다.', pts: ['외화 그대로 운용', '수시형·약정형', '수출입 기업의 외화 대기자금 운용'], warn: '예금자보호 대상이 아니며, 원화로 바꿀 때 환율 변동의 영향을 받습니다.' },
  { k: 'FXTD', n: '외화 정기예금신탁', what: '신탁재산을 은행 외화정기예금에 예치하는 신탁입니다.', pts: ['외화 그대로 운용', '기간 확정형', '예치 은행·기간 지정'], warn: NOGUAR + ' 원화로 바꿀 때 환율 변동의 영향을 받습니다.' },
  { k: 'FXSWAP', n: '외화 스왑신탁', what: '원화를 외화로 바꿔 외화예금에 넣고, 만기 환율을 선물환으로 미리 정해 원화 기준 수익을 정하는 구조의 신탁입니다.', pts: ['원화 기준 수익을 미리 정하는 구조', '기간 확정형', '스왑 포인트에 따라 수익률 달라짐'], warn: NOGUAR + ' 중도 해지 시 선물환 정산으로 손실이 날 수 있습니다.' },
  { k: 'FXB', n: '외화채권', what: '미국 국채 등 외화로 발행된 채권입니다.', pts: ['외화 이자 수취', '만기 보유 시 외화 기준 확정 수익', '만기 전 시장 가격으로 매도 가능'], warn: '금리·환율 변동과 발행사 신용위험이 있으며 예금자보호 대상이 아닙니다.' },
];
const PROD = Object.fromEntries(PRODS.map((x) => [x.k, x]));
const pctTxt = (r) => (r == null || r === '' ? '-' : isNaN(+r) ? esc(String(r)) : `${(+r).toFixed(Math.round(+r * 1000) % 10 ? 3 : 2)}%`);
// 12/30 사용자 지시: 모든 제안서는 사내한(고객 교부·배포 불가) 설명자료. 화면으로 보여 주며 설명만 한다.
// 회사명·담당자 이름을 넣지 않고, 저장·공유 버튼을 두지 않는다. 양식은 회사 채권 제안서와 같게(종목 표 → 투자포인트 → 실적현황 → 각주).
const SANAE = '* 상품 안내 및 이해를 위해 작성된 내부 교육용 자료(사내한)이며 불특정다수 고객에 대한 교부 및 배포는 불가합니다.';
const RATE_NOTE = '* 상기 수익률은 상품 예시를 위한 기준일 현재 세전 수익률로서 확정수익률이 아니며, 가입 후 시장금리 변동에 따라 달라질 수 있습니다.';
const BOND_KIND = { KRW_PRIV: '원화채권 (사모)', KRW_PUB: '원화채권 (공모)', FX: '외화채권' };
const stripFirm = (t) => String(t ?? '').replace(/SK증권\s*/g, '').replace(/당사\s*/g, '');

async function renderProposal(id) {
  id = id ? decodeURIComponent(id) : id;
  const my = S.rid;
  const r = await sb.from('rate_sheet').select('product,as_of,rows,note');
  if (my !== S.rid) return;
  if (r.error) {
    setTitle('제안서');
    view().innerHTML = `<div class="card"><h3>제안서 준비 중</h3><div class="muted">Supabase에서 <b>supabase/rate_sheet.sql</b>을 한 번 실행하면 열립니다.</div></div>`;
    return;
  }
  const all = r.data || [];
  const rates = Object.fromEntries(all.filter((x) => !x.product.startsWith('B:')).map((x) => [x.product, x]));
  const bonds = all.filter((x) => x.product.startsWith('B:')).sort((a, b) => String(b.as_of || '').localeCompare(String(a.as_of || '')));
  const asOf = Object.values(rates).map((x) => x.as_of).filter(Boolean).sort().pop();
  if (!id) return proposalHome(rates, asOf, bonds);
  const bdm = id.match(/^bd(\d+)(?:-(\d+))?$/);
  if (bdm) {
    const b = (await sb.from('bond_items').select(BOND_COLS).eq('id', +bdm[1])).data?.[0];
    if (my !== S.rid) return;
    if (!b) { view().innerHTML = '<div class="empty">지워진 회사채 건입니다. 새 엑셀에 없으면 지워집니다.</div>'; return; }
    const warnBox = () => (ourUnderwriter(b.managers) || b.warn ? `<div class="card noprint" style="border:1px solid #f3c4bf"><div class="muted" style="color:#b42318">${ourUnderwriter(b.managers) ? '⚠ 당사가 대표주관·인수단에 든 건입니다. 자료 각주상 인수단 해당 트랜치는 수요예측 참여가 불가합니다.' : ''}${b.warn ? `${ourUnderwriter(b.managers) ? '<br>' : ''}⚠ ${esc(b.warn)}` : ''}${bondPast(b) ? '<br>발행일이 지난 건입니다.' : ''}</div></div>` : (bondPast(b) ? '<div class="card noprint"><div class="muted">발행일이 지난 건입니다.</div></div>' : ''));
    if (!bdm[2]) {
      const ms = await softRows(sb.from('bond_matches').select('company_id,score,reasons,status,companies(name)').eq('item_id', b.id).neq('status', 'excluded').order('score', { ascending: false }));
      if (my !== S.rid) return;
      showSheet('회사채', bondSheet(b));
      view().insertAdjacentHTML('afterbegin', warnBox());
      if (ms.length) view().insertAdjacentHTML('beforeend', `<div class="card noprint"><h3>고객사별 제안서<span class="cnt">추천 ${ms.length}곳 · 공시 연결</span></h3><div class="rows">${ms.map((m) => `<a class="list-row" href="#/p/bd${b.id}-${m.company_id}"><div class="t">${esc(m.companies?.name || '')}${m.status === 'proposed' ? ' <span class="badge hk">제안함</span>' : ''}</div><div class="d">${esc(m.reasons || '')}</div></a>`).join('')}</div></div>`);
      return;
    }
    const cid = +bdm[2];
    const since = ymd(new Date(Date.now() - 180 * 864e5));
    const [co, sg, mt] = await Promise.all([
      sb.from('companies').select('id,name,industry,district,cash,assets,equity,revenue,op_income,net_income,fiscal,report,fin_hist').eq('id', cid).then((r) => must(r)[0]),
      softRows(sb.from('signals').select('filed_on,title,cat,label,hint,rcp_no').eq('company_id', cid).gte('filed_on', since).in('cat', ['inflow', 'outflow', 'finance']).order('filed_on', { ascending: false }).limit(5)),
      softRows(sb.from('bond_matches').select('reasons').eq('item_id', b.id).eq('company_id', cid)),
    ]);
    if (my !== S.rid) return;
    if (!co) { view().innerHTML = '<div class="empty">지워진 기업입니다.</div>'; return; }
    showSheet('고객사 제안서', bondCoSheet(b, co, sg, mt[0]?.reasons || ''));
    view().insertAdjacentHTML('afterbegin', warnBox());
    view().insertAdjacentHTML('beforeend', `<div class="card noprint"><div class="btns"><a class="btn sec" href="#/p/bd${b.id}">회사채 화면</a><a class="btn sec" href="#/c/${co.id}">기업 화면</a></div></div>`);
    return;
  }
  const cpm = id.match(/^cp(\d+)(?:-(\d+))?$/);
  if (cpm) {
    const it = must(await sb.from('cp_items').select('id,issuer,rating,rate,amount,maturity_on,tenor_days,note,created_at').eq('id', +cpm[1]))[0];
    if (my !== S.rid) return;
    if (!it) { view().innerHTML = '<div class="empty">지워진 전단채입니다.</div>'; return; }
    if (!cpm[2]) {
      const ms = await softRows(sb.from('cp_matches').select('company_id,score,reasons,status,companies(name)').eq('item_id', it.id).neq('status', 'excluded').order('score', { ascending: false }));
      if (my !== S.rid) return;
      showSheet('전단채', cpSheet(it));
      if (ms.length) view().insertAdjacentHTML('beforeend', `<div class="card noprint"><h3>고객사별 제안서<span class="cnt">추천 ${ms.length}곳 · 공시 연결</span></h3><div class="rows">${ms.map((m) => `<a class="list-row" href="#/p/cp${it.id}-${m.company_id}"><div class="t">${esc(m.companies?.name || '')}${m.status === 'proposed' ? ' <span class="badge hk">제안함</span>' : ''}</div><div class="d">${esc(m.reasons || '')}</div></a>`).join('')}</div></div>`);
      return;
    }
    const cid = +cpm[2];
    const since = ymd(new Date(Date.now() - 180 * 864e5));
    const [co, sg, mt] = await Promise.all([
      sb.from('companies').select('id,name,industry,district,cash,assets,equity,revenue,op_income,net_income,fiscal,report,fin_hist').eq('id', cid).then((r) => must(r)[0]),
      softRows(sb.from('signals').select('filed_on,title,cat,label,hint,rcp_no').eq('company_id', cid).gte('filed_on', since).in('cat', ['inflow', 'outflow', 'finance']).order('filed_on', { ascending: false }).limit(5)),
      softRows(sb.from('cp_matches').select('reasons').eq('item_id', it.id).eq('company_id', cid)),
    ]);
    if (my !== S.rid) return;
    if (!co) { view().innerHTML = '<div class="empty">지워진 기업입니다.</div>'; return; }
    showSheet('고객사 제안서', cpCoSheet(it, co, sg, mt[0]?.reasons || ''));
    view().insertAdjacentHTML('beforeend', `<div class="card noprint"><div class="btns"><a class="btn sec" href="#/p/cp${it.id}">상품 화면</a><a class="btn sec" href="#/c/${co.id}">기업 화면</a></div></div>`);
    return;
  }
  if (id.startsWith('B:')) {
    const b = bonds.find((x) => x.product === id);
    if (!b) { location.hash = '#/p'; return; }
    return showSheet(BOND_KIND[b.note] || '채권', { ...(b.rows[0] || {}), asOf: b.as_of });
  }
  if (id === 'all') return showSheet('금리표', allSheet(rates, asOf));
  const pd = PROD[id];
  if (!pd) { location.hash = '#/p'; return; }
  return showSheet(pd.n.replace(/ \(.*\)$/, ''), prodSheet(pd, rates[id]));
}

function proposalHome(rates, asOf, bonds) {
  setTitle('제안서');
  const has = (k) => (rates[k]?.rows || []).length > 0;
  const n = PRODS.filter((x) => has(x.k)).length;
  const kinds = Object.keys(BOND_KIND).filter((k) => bonds.some((b) => b.note === k));
  view().innerHTML = `<div class="sanae-bar">사내한 · 고객 교부·배포 불가 — 화면으로 보여 주며 설명용으로만 씁니다</div>
    <div class="card"><h3>법인 금리표<span class="cnt">${asOf ? `${fmtD(asOf)} 기준` : '금리 입력 전'}</span></h3>
      <div class="muted">상품 ${n}/${PRODS.length}종 금리 반영. 매주 내부 금리자료로 갱신합니다.</div>
      <div class="btns"><a class="btn" href="#/p/all">금리표 열기</a></div></div>
    <div class="card"><h3>상품별</h3><div class="pgrid">
      ${PRODS.map((x) => `<a class="pchip${has(x.k) ? '' : ' off'}" href="#/p/${x.k}">${esc(x.n.replace(/ \(.*\)$/, ''))}<small>${has(x.k) ? pctTxt(rates[x.k].rows[0].rate) + (rates[x.k].rows.length > 1 ? ' 외' : '') : '금리 없음'}</small></a>`).join('')}
    </div></div>
    ${kinds.map((k) => `<div class="card"><h3>${BOND_KIND[k]}</h3><div class="rows">${bonds.filter((b) => b.note === k).map((b) => {
      const d = b.rows[0] || {};
      return `<a class="list-row" href="#/p/${b.product}"><div class="t">${esc(d.title || '')}</div><div class="d">${esc(d.sub || '')}${b.as_of ? ` · ${fmtD(b.as_of)} 자료` : ''}</div></a>`;
    }).join('')}</div></div>`).join('')}
    <div class="card"><h3>회사채 발행예정<a class="right" href="#/bd" style="font-size:13px">추천 검토 · 엑셀 올리기</a></h3><div id="pbd" class="muted">불러오는 중…</div></div>
    ${CP_ON ? '<div class="card"><h3>전단채<span class="cnt">최근 14일</span></h3><div id="pcp" class="muted">불러오는 중…</div></div>' : ''}`;
  sb.from('bond_items').select(BOND_COLS).order('issue_on', { ascending: true, nullsFirst: false }).order('idx').then((r) => {
    const el = $('#pbd'); if (!el) return;
    if (r.error) { el.textContent = bondPerm(r.error); return; }
    const live = (r.data || []).filter((b) => !bondPast(b)), past = (r.data || []).length - live.length;
    el.outerHTML = live.length ? `<div class="rows">${live.map((b) => `<a class="list-row" href="#/p/bd${b.id}"><div class="t">${esc(bondText(b))}</div><div class="d">${esc(b.section || '')} · 발행 ${esc(b.issue_txt || '-')} · 자료 ${b.as_of ? fmtD(b.as_of) : '-'}</div></a>`).join('')}</div>${past ? `<a class="more" href="#/bd">발행일 지난 ${past}건 보기</a>` : ''}`
      : `<div class="muted">발행일이 남은 건이 없습니다${past ? ` (지난 건 ${past}건)` : ''}. <a href="#/bd">엑셀 올리기</a></div>`;
  });
  const since = new Date(Date.now() - 14 * 864e5).toISOString();
  if (CP_ON) softRows(sb.from('cp_items').select('id,issuer,rating,rate,amount,maturity_on,tenor_days,note,created_at').gte('created_at', since).order('created_at', { ascending: false }).limit(20)).then((its) => {
    const el = $('#pcp'); if (!el) return;
    el.outerHTML = its.length ? `<div class="rows">${its.map((it) => `<a class="list-row" href="#/p/cp${it.id}"><div class="t">${esc(cpText(it))}</div></a>`).join('')}</div>`
      : '<div class="muted">최근 14일 동안 올린 전단채가 없습니다.</div>';
  });
}

// 공통 양식: { title, asOf, fields: [[항목, 값]], points: ['- …', '* …'], tables: [{ cap, head: [...], rows: [[...]] }], src, foot: [...] }
function sheetHtml(d) {
  const val = (v) => (Array.isArray(v) ? v.map((x) => esc(stripFirm(x))).join('<br>') : esc(stripFirm(v)));
  const fields = (d.fields || []).filter(([, v]) => v != null && v !== '' && !(Array.isArray(v) && !v.length));
  const pt = (p) => { const s = stripFirm(p); return /^\s*\*/.test(s) ? `<li class="sub">${esc(s.replace(/^\s*\*\s*/, ''))}</li>` : `<li>${esc(s.replace(/^\s*-\s*/, ''))}</li>`; };
  const tb = (t) => `<div class="doc-sec">${t.cap ? `<h4>${esc(t.cap)}</h4>` : ''}<table class="doc-tb${t.wide ? ' wide' : ''}">${t.head ? `<thead><tr>${t.head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead>` : ''}<tbody>
    ${t.rows.map((rw) => `<tr${rw._ri != null ? ` data-ri="${rw._ri}"` : ''}>${(rw.cells || rw).map((c, i) => `<td${i && t.num ? ' class="r"' : ''}>${val(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  return `<div class="doc-h"><div><div class="doc-t">${esc(stripFirm(d.title || ''))}</div><div class="doc-s">${d.asOf ? `${d.asLabel || '기준일'} ${fmtD(d.asOf)}` : ''}</div></div><div class="doc-badge">사내한</div></div>
    ${fields.length ? `<table class="doc-tb dkv">${fields.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${val(v)}</td></tr>`).join('')}</table>` : ''}
    ${(d.secs || []).map((x) => (x.points.length ? `<div class="doc-sec"><h4>${esc(x.h)}</h4><ul class="doc-pts">${x.points.map(pt).join('')}</ul></div>` : '')).join('')}
    ${(d.points || []).length ? `<div class="doc-sec"><h4>투자포인트</h4><ul class="doc-pts">${d.points.map(pt).join('')}</ul></div>` : ''}
    ${(d.tables || []).map(tb).join('')}
    ${d.sim ? `<div class="doc-sec"><h4>예상 이자 (가정 계산, 세전)</h4><div class="row" style="gap:8px;margin-bottom:6px"><label>금액(억)<input id="sa" type="number" inputmode="decimal" value="10"></label><label>기간(일)<input id="sd" type="number" inputmode="numeric" value="30"></label></div><p id="sim"></p></div>` : ''}
    <div class="doc-foot">${[d.src ? `* 자료출처 : ${d.src}` : '', SANAE, ...(d.foot || [])].filter(Boolean).map((x) => `<div>${esc(stripFirm(x))}</div>`).join('')}</div>`;
}

function allSheet(rates, asOf) {
  const list = PRODS.filter((x) => (rates[x.k]?.rows || []).length);
  return { title: '기간별 · 금리별 상품 리스트', asOf, foot: [RATE_NOTE, '* 실적배당상품은 예금자보호법에 의해 보호되지 않으며 운용 결과에 따른 이익 또는 손실은 투자자에게 귀속됩니다.'],
    tables: [{ head: ['상품', '구분', '금리(연, 세전)'], num: true, rows: list.flatMap((x) => rates[x.k].rows.map((rw, i) => [i ? '' : x.n.replace(/ \(.*\)$/, ''), rw.label + (rw.note ? ` (${rw.note})` : ''), pctTxt(rw.rate).replace(/&amp;/g, '&')])) }] };
}
function prodSheet(pd, rt) {
  const rows = rt?.rows || [];
  return { title: pd.n, asOf: rt?.as_of, fields: [['상품개요', pd.what], ['운용 내용', rt?.note ? rt.note.split(' · ') : '']],
    points: pd.pts.map((x) => '- ' + x), sim: rows.some((x) => !isNaN(+x.rate)),
    tables: [{ cap: '수익률', head: ['구분', '금리(연, 세전)', '비고'], rows: rows.length ? rows.map((x, i) => ({ _ri: i, cells: [x.label, pctTxt(x.rate).replace(/&amp;/g, '&'), x.note || ''] })) : [['이번 주 금리 반영 전', '-', '']] }],
    foot: [RATE_NOTE, '* 유의사항 : ' + pd.warn] };
}
function cpInfo(it) {
  const n = it.note || '';
  return { kind: n.match(/^(ABSTB|ABCP|STB|CP)\b/)?.[1], iss: n.match(/발행 (\d{1,2}\/\d{1,2})/)?.[1],
    base: n.match(/기초자산 ([^·]+)/)?.[1]?.trim(), enh: n.match(/보강 ([^·]+)/)?.[1]?.trim() };
}
function cpFields(it) {
  const { kind, iss, base, enh } = cpInfo(it);
  return [['종목명', it.issuer || ''], ['종류', kind || ''], ['신용등급', it.rating || ''], ['절대금리', it.rate != null ? `${(+it.rate).toFixed(2)}%` : ''],
    ['투자기간', it.tenor_days ? `${it.tenor_days}일` : ''], ['발행일', iss || ''], ['만기일', it.maturity_on ? fmtD(it.maturity_on) : ''],
    ['발행금액', it.amount ? eok(it.amount) : ''], ['매수금리', 'T.B.D'], ['기초자산', base || ''], ['신용보강', enh || '']];
}
function cpSheet(it) {
  const { kind } = cpInfo(it);
  return { title: `${it.issuer || '전자단기사채'}${kind ? ` (${kind})` : ''}`, asOf: ymd(new Date(it.created_at)), asLabel: '등록일',
    fields: cpFields(it), foot: ['* 유의사항 : ' + PROD.CP.warn] };
}
// 고객사별: 밴드 전단채 + 그 기업의 DART 공시(최근 180일, 자금 유입·지출·재무) + 재무
const eokP = (v) => (v == null || v === '' ? '-' : `${Math.round(+v).toLocaleString()}억`);
function cpCoSheet(it, co, sg, reasons) {
  const { kind } = cpInfo(it);
  const amt = +(reasons.match(/제안 약 ([\d,.]+)억/)?.[1]?.replace(/,/g, '') || 0);
  const yr = String(co.fiscal || '').slice(0, 4);
  const intr = amt && it.rate && it.tenor_days ? Math.round(amt * 1e8 * (+it.rate / 100) * it.tenor_days / 365 / 1e4) : 0;
  const fields = [...cpFields(it).filter(([k]) => k !== '매수금리'),
    ['운용 가정 금액', amt ? `${amt.toLocaleString()}억` : ''],
    ['예상 이자', intr ? `약 ${intr.toLocaleString()}만원 (세전, ${it.tenor_days}일 단리 일할 가정)` : '']];
  const CAT = { inflow: '자금 유입', outflow: '자금 지출', finance: '재무' };
  const disc = sg.flatMap((x) => [`- ${fmtD(x.filed_on)} ${x.label || CAT[x.cat]} (${CAT[x.cat]}) — ${x.title}`, ...(x.hint ? [`* ${x.hint}`] : []), `* 공시 원문: dart.fss.or.kr 접수번호 ${x.rcp_no}`]);
  const pts = [
    `- ${it.issuer || '전자단기사채'}${kind ? ` ${kind}` : ''}${it.rating ? ` ${it.rating}` : ''} · 연 ${it.rate != null ? (+it.rate).toFixed(2) : '-'}% (세전) · ${it.tenor_days ? it.tenor_days + '일' : ''}${it.maturity_on ? `, 만기 ${fmtD(it.maturity_on)}` : ''}`,
    ...(sg.length ? ['* 최근 공시의 자금 유입·지급 일정에 맞춰, 쓰기 전까지의 대기자금을 만기가 정해진 단기 상품으로 운용하는 안'] : []),
    ...(co.cash != null ? [`- 현금성자산 ${eokP(co.cash)}${yr ? ` (${yr}년 결산 기준)` : ''}${co.assets ? ` · 총자산 ${eokP(co.assets)}` : ''}`] : []),
    ...(amt ? [`* 이 중 약 ${amt.toLocaleString()}억을 운용하는 경우를 가정한 예시입니다.`] : []),
  ];
  const hist = {};
  String(co.fin_hist || '').split('/').forEach((x) => { const m = x.match(/(\d{4})\s*매출\s*([\d,.]+)억\s*·\s*영업익\s*(-?[\d,.]+)억/); if (m) hist[m[1]] = [m[2] + '억', m[3] + '억']; });
  const rows = Object.keys(hist).filter((y) => y !== yr).sort().map((y) => [y, '-', hist[y][0], hist[y][1], '-', '-']);
  if (yr || co.revenue != null) rows.push([yr || '최근', eokP(co.assets), eokP(co.revenue), eokP(co.op_income), eokP(co.net_income), eokP(co.cash)]);
  return { title: `${co.name} · 전단채 운용 제안`, asOf: ymd(new Date()), asLabel: '작성일',
    fields: [['고객사', [co.name, [co.industry, co.district].filter(Boolean).join(' · ')].filter(Boolean)], ...fields],
    secs: [{ h: '고객사 공시 (DART, 최근 180일)', points: disc.length ? disc : ['- 최근 180일 동안 자금 관련 공시가 없습니다.'] }, { h: '제안 포인트', points: pts }],
    tables: rows.length ? [{ cap: `실적현황${co.report ? ` (${co.report})` : ''}`, head: ['', '총자산', '매출', '영업익', '순이익', '현금'], num: true, wide: true, rows }] : [],
    src: '금융감독원 전자공시시스템(DART)', foot: ['* 유의사항 : ' + PROD.CP.warn, '* 운용 가정 금액·예상 이자는 설명을 위한 예시이며 확정된 조건이 아닙니다.'] };
}

// ───────── 회사채 발행정보 → 대상 기업 추천 · 제안서 (12/30) ─────────
// 엑셀(채권 발행예정 정보)을 두 사람 누구나 올림 → bond_items 갱신(같은 건은 고침, 빠진 건은 지움) → 발행일이 지나지 않은 건만 추천 다시 계산.
// 대상 규칙은 전단채와 같은 scripts/cp_match.mjs(계좌보유 제외, 현금 50~500억·총자산 5,000억 이하, 주의 공시 제외).
const BOND_RE = /회사채|채권|bond/i;
const bondText = (b) => [issuerKey(b.issuer) || b.issuer, b.rating, b.tenor, b.rate != null ? `${b.rate_src === '민평' ? '민평 ' : ''}${(+b.rate).toFixed(3)}%` : b.band].filter(Boolean).join(' · ');
const bondPast = (b) => !!b.issue_on && b.issue_on < ymd(new Date());
const bondPerm = (e) => (/relation|does not exist|schema cache|permission|policy|denied/i.test(e?.message || '') ? 'Supabase에서 supabase/bond.sql을 한 번 실행해 주세요' : e?.message || String(e));
const BOND_COLS = 'id,k,as_of,section,idx,issuer,rating,co_rating,demand_txt,issue_txt,issue_on,tenor,amount_txt,amount,rate_base,band,mp_txt,mp_head,rate,rate_src,managers,note,warn,updated_at';

async function bondScorer() {
  const sig60 = new Date(Date.now() - 60 * 864e5).toISOString().slice(0, 10);
  const [cos, hold, deals, sigs] = await Promise.all([
    allRows(() => sb.from('companies').select(CO_COLS + ',op_income,net_income').not('cash', 'is', null).neq('stage', '거절').order('id')), // 흑자 판정(회사채 3년 이상·신종)에 필요
    allRows(() => sb.from('holdings').select('company_id,product,currency,amount,rate,maturity_on').order('id')).catch(() => []),
    allRows(() => sb.from('deals').select('company_id,kind,product,maturity_on').order('id')),
    allRows(() => sb.from('signals').select('company_id,label,filed_on').eq('cat', 'inflow').gte('filed_on', sig60).not('company_id', 'is', null).order('id')).catch(() => []),
  ]);
  return { cos, score: makeScorer({ hold, deals, sigs, risk: await riskIds(), target: tgtGet() }) };
}
// 검토 대기(new)만 다시 계산. 제안함·제외함은 그대로 둠
async function bondRecalc(items, onStep) {
  const { cos, score } = await bondScorer();
  // 발행일 남은 건 전체를 한꺼번에 나눔(한 기업 최대 2건). 그래서 올린 건 말고 남은 건도 함께 다시 계산
  const all = must(await sb.from('bond_items').select(BOND_COLS)).filter((b) => !bondPast(b));
  const pastIds = items.filter(bondPast).map((b) => b.id);
  if (pastIds.length) must(await sb.from('bond_matches').delete().in('item_id', pastIds).eq('status', 'new'));
  if (!all.length) return 0;
  must(await sb.from('bond_matches').delete().in('item_id', all.map((b) => b.id)).eq('status', 'new'));
  const done = await softRows(sb.from('bond_matches').select('item_id,company_id').in('item_id', all.map((b) => b.id)));
  const keep = all.map((b) => new Set(done.filter((m) => m.item_id === b.id).map((m) => m.company_id)));
  const its = all.map((b) => ({ issuer: issuerKey(b.issuer), issue_on: b.issue_on, rate: b.rate, amount: b.amount, prodRe: BOND_RE, prodName: '회사채', bond: bondTenor(b) }));
  const per = rankBonds(cos, score, its, keep);
  let n = 0;
  for (const [i, b] of all.entries()) {
    onStep?.(i, all.length);
    if (per[i].length) must(await sb.from('bond_matches').insert(per[i].map((m) => ({ ...m, item_id: b.id }))));
    n += per[i].length;
  }
  return n;
}

async function bondUpload(file, out) {
  const msg = (t) => { if (out) out.textContent = t; };
  try {
    msg('엑셀 읽는 중…');
    const XLSX = await loadXLSX();
    const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' });
    let P = null;
    for (const sn of wb.SheetNames) { const r = parseBondSheet(XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, raw: true, defval: null })); if (r.items.length) { P = r; break; } }
    if (!P) { msg('발행회사 줄을 찾지 못했습니다. 회사채 발행정보 엑셀이 맞는지 확인해 주세요.'); return; }
    await bondPreview(P, file.name, msg, '엑셀');
  } catch (err) { console.error(err); msg('실패: ' + bondPerm(err)); }
}

// 엑셀·사진 공통: 읽은 내용을 표로 보여 주고 [반영하기]
async function bondPreview(P, name, msg, kind) {
  try {
    const old = await sb.from('bond_items').select('id,k');
    if (old.error) { msg(bondPerm(old.error)); return; }
    const oldK = new Map(old.data.map((x) => [x.k, x.id])), newK = new Set(P.items.map((x) => x.k));
    const gone = old.data.filter((x) => !newK.has(x.k));
    const td = (v) => `<td>${esc(v ?? '')}</td>`;
    msg('');
    const unk = (x) => /\?/.test([x.issuer, x.rating, x.issue_txt, x.tenor, x.amount_txt, x.mp_txt, x.band].join(' '));
    openSheet(`<h2>회사채 발행정보 올리기</h2><div class="sub">${esc(name)} · 자료 기준일 ${P.as_of ? fmtD(P.as_of) : '없음'} · ${P.items.length}건 (공모 ${P.items.filter((x) => x.section === '공모').length} · 사모 ${P.items.filter((x) => x.section === '사모').length})</div>
      <div class="muted">${kind === '사진' ? '<b style="color:#b42318">사진을 옮겨 적은 내용입니다. 숫자 하나하나 사진과 같은지 꼭 맞춰 보세요.</b>' : '엑셀과 같은지 확인해 주세요.'} 숫자는 원문 그대로 저장합니다.</div>
      <div style="overflow-x:auto;margin-top:6px"><table class="doc-tb wide"><thead><tr><th>발행회사</th><th>등급</th><th>발행일</th><th>만기</th><th>발행금액</th><th>민평·금리</th></tr></thead><tbody>
      ${P.items.map((x) => `<tr>${td(x.issuer)}${td(x.rating)}${td(x.issue_txt)}${td(x.tenor)}${td(x.amount_txt)}${td(x.mp_txt || x.band)}</tr>${unk(x) ? `<tr><td colspan="6" style="color:#b42318">⚠ ${esc(x.issuer)}: 읽지 못한 글자(?)가 있습니다. 취소하고 고쳐 주세요.</td></tr>` : ''}${x.warn ? `<tr><td colspan="6" style="color:#b42318">⚠ ${esc(x.issuer)}: ${esc(x.warn)}</td></tr>` : ''}`).join('')}</tbody></table></div>
      <div class="muted" style="margin-top:6px">새 건 ${P.items.filter((x) => !oldK.has(x.k)).length} · 고칠 건 ${P.items.filter((x) => oldK.has(x.k)).length} · 이번 자료에 없어 지울 건 ${gone.length}<br>발행일이 지난 건은 저장만 하고 추천하지 않습니다.</div>
      <div class="btns"><button class="btn sec" data-close>취소</button><button class="btn" id="bok">반영하기</button></div>`, (p) => {
      $('#bok', p).onclick = async () => {
        const ok = $('#bok', p); ok.disabled = true;
        try {
          const now = new Date().toISOString();
          const rows = P.items.map((x) => ({ ...x, uploaded_by: S.me.user_id, updated_at: now }));
          const saved = must(await sb.from('bond_items').upsert(rows, { onConflict: 'k' }).select(BOND_COLS));
          if (gone.length) must(await sb.from('bond_items').delete().in('id', gone.map((x) => x.id)));
          const n = await bondRecalc(saved, (i, t) => (ok.textContent = `추천 계산 ${i + 1}/${t}`));
          closeSheet();
          msg(`완료: ${saved.length}건 반영${gone.length ? `, ${gone.length}건 삭제` : ''} · 추천 ${n}곳`);
          toast('회사채 발행정보 반영 완료'); rerender();
        } catch (err) { ok.disabled = false; ok.textContent = '반영하기'; toast('실패: ' + bondPerm(err), 4000); }
      };
    });
  } catch (err) { console.error(err); msg('실패: ' + bondPerm(err)); }
}

// 사진으로 올리기: 무료 반자동(미팅 녹취와 같은 방식). 사진 + 요청문을 Claude 앱으로 보내고, 받은 표를 붙여넣음
const BOND_IMG_PROMPT = `첨부한 사진은 '채권 발행예정 정보' 표입니다. 표를 글자 그대로 옮겨 주세요.
규칙
1) 첫 줄: 오른쪽 위 자료 기준일만 (예: 2026.12.28)
2) 둘째 줄: 머리글을 사진 순서 그대로 | 로 구분 (예: 발행회사|신용등급|수요예측일|발행일|만기|발행금액(억원)(증액)|금리기준|금리밴드(bp,%)|민평(12.24기준)|대표주관회사(인수회사)|비고)
3) 종목마다 한 줄, 칸은 | 로 구분. 한 칸 안의 두 줄은 띄어쓰기로 이어 씁니다. 빈 칸은 비워 둡니다.
4) 숫자·쉼표·%·괄호·요일은 사진 그대로. 고치거나 계산하지 않습니다. 확실히 안 보이는 글자는 ? 로 씁니다.
5) 공모·사모 구역이 나뉘어 있으면 구역 이름(예: 사모)을 한 줄로 씁니다.
6) 표 아래 안내 문단은 한 문단씩 한 줄로 씁니다.
7) 다른 설명 없이 결과만 코드 블록 하나로 주세요.`;
function bondPhoto() {
  openSheet(`<h2>사진으로 올리기</h2><div class="sub">발행정보 사진을 Claude 앱이 표로 옮기고, 그 결과를 여기 붙여넣습니다</div>
    <div class="step"><b>1</b> 사진 고르기 → Claude 앱으로 보내기</div>
    <input type="file" id="bpi" accept="image/*"><div id="bpm" class="muted" style="margin-top:6px"></div>
    <textarea id="pt" style="position:absolute;left:-9999px"></textarea>
    <div class="step" style="margin-top:12px"><b>2</b> Claude가 준 결과 붙여넣기</div>
    <textarea id="bpt" rows="7" placeholder="2026.12.28&#10;발행회사|신용등급|…" style="width:100%"></textarea>
    <div class="btns"><button class="btn sec" data-close>취소</button><button class="btn" id="bpr">읽기</button></div>`, (p) => {
    $('#bpi', p).onchange = async (e) => {
      const f = e.target.files[0]; if (!f) return;
      const ok = await copyText(BOND_IMG_PROMPT, p);
      try {
        if (navigator.canShare?.({ files: [f] })) { await navigator.share({ files: [f], text: BOND_IMG_PROMPT }); $('#bpm', p).textContent = '보낸 뒤 Claude 답의 코드 블록을 복사해 2번에 붙여넣으세요.'; return; }
      } catch (err) { if (err?.name === 'AbortError') return; }
      $('#bpm', p).textContent = `${ok ? '요청문을 복사했습니다. ' : ''}Claude 앱에서 이 사진을 첨부하고 요청문을 붙여넣어 보내 주세요.`;
    };
    $('#bpr', p).onclick = async () => {
      const P = parseBondSheet(bondTextRows($('#bpt', p).value));
      if (!P.items.length) { toast('발행회사 머리글 줄을 찾지 못했습니다. Claude 답의 코드 블록 전체를 붙여넣어 주세요', 4000); return; }
      if (!P.as_of) { toast('첫 줄에 자료 기준일(예: 2026.12.28)이 없습니다. 발행일의 해를 정할 수 없어 읽지 않았습니다', 4500); return; }
      closeSheet();
      await bondPreview(P, `사진 (${fmtD(P.as_of)} 자료)`, (t) => { const o = $('#bft'); if (o) o.textContent = t; }, '사진');
    };
  });
}

// 오늘 탭·위젯용 (전단채 cpHome과 같은 모양)
async function bondHome() {
  const r = await sb.from('bond_items').select(BOND_COLS).order('issue_on', { ascending: true, nullsFirst: false }).order('idx');
  const items = (r.data || []).filter((b) => !bondPast(b));
  if (!items.length) return { items: [], wait: 0, top: [], bond: true };
  const ms = await softRows(sb.from('bond_matches').select('id,item_id,score,reasons,companies(id,name,phone,direct_phone)').eq('status', 'new').in('item_id', items.map((i) => i.id)).order('score', { ascending: false }));
  const latest = items[0], mine = ms.filter((m) => m.item_id === latest.id);
  return { items, latest, wait: new Set(ms.map((m) => m.companies?.id)).size, top: mine.slice(0, 2), latestN: mine.length, bond: true }; // wait = 추천된 기업 수(중복 제외)
}

// 점수 기준 도움말 (scripts/cp_match.mjs makeScorer와 같은 값 — 바꾸면 함께 고칠 것)
const BOND_SCORE = [['보유 상품 만기가 발행일 ±2주 안', '+30'], ['(위가 없을 때) 보유 상품 만기가 3일 전~30일 안', '+15'], ['최근 60일 자금 유입 공시', '+25'],
  ['당사 상품 만기가 7일 전~30일 안', '+20'], ['우리 고객(담당 또는 성사 기록)', '+15'], ['당사 회사채·채권 가입 이력 / 타사 회사채·채권 보유', '+15 / +10'],
  ['기업 등급 A / B', '+15 / +8'], ['3년 이상·신종 회사채에 맞는 장기 여유자금', '+10'], ['보유 원화 금리가 이 회사채 금리보다 낮음', '+10'],
  ['현금 비중(현금성자산÷총자산) 50% 이상 / 30% 이상', '+10 / +5'], ['영업 단계 관심·세미나참석·계좌개설·상품가입·관리중 / 접촉중', '+10 / +5'],
  ['직통번호 있음', '+5'], ['별표', '+5'], ['최근 30일 안 접촉', '+5']];
function bondScoreHelp() {
  const t = tgtGet();
  openSheet(`<h3>점수 기준</h3><table class="tbl" style="width:100%;font-size:14px">${BOND_SCORE.map(([a, b]) => `<tr><td>${a}</td><td style="text-align:right;white-space:nowrap"><b>${b}</b></td></tr>`).join('')}</table>
    <ul class="muted" style="font-size:13px;padding-left:18px;margin-top:10px">
      <li>늘 빼는 곳: 거절 단계, 주의 공시(회생 등, 180일 안), 발행회사 자신.</li>
      <li>그 밖에는 계좌없음이고 현금성자산 ${t.cashMin}~${t.cashMax}억·총자산 ${t.assetsMax.toLocaleString('ko-KR')}억 이하인 곳만 봅니다(설정 탭 '영업 대상 규모', 자료를 올린 기기 기준). 우리 담당·성사 기록이 있는 곳은 계좌·규모와 관계없이 봅니다.</li>
      <li>만기별 조건: 2년 이하는 유입 공시·만기 도래·우리 고객 중 하나가 있어야 하고, 3년 이상·신종은 흑자(영업이익 또는 순이익 > 0)·현금 비중 30% 이상·유입 공시 없음이어야 추천합니다.</li>
      <li>20점 미만은 추천하지 않습니다. 한 건에 점수 높은 15곳, 한 기업은 최대 2건까지 나눕니다.</li>
      <li>제안 금액 = 현금성자산의 20%를 5억 단위로 내림(최소 5억, 발행금액 이하).</li></ul>
    <button class="btn sec" data-close style="width:100%;margin-top:8px">닫기</button>`);
}

// 검토 화면 #/bd
async function renderBond() {
  const my = S.rid;
  setTitle('회사채 추천', '<a href="#/today">오늘</a>');
  const r = await sb.from('bond_items').select(BOND_COLS).order('issue_on', { ascending: true, nullsFirst: false }).order('idx');
  if (my !== S.rid) return;
  const up = `<div class="card"><h3>회사채 발행정보 올리기</h3><div class="muted">사내 '채권 발행예정 정보' 엑셀이나 사진을 올리면 반영하고 추천을 다시 계산합니다. 두 분 모두 올릴 수 있습니다.</div>
    <input type="file" id="bf" accept=".xlsx,.xls" style="margin-top:10px"><button class="btn sec" id="bph" style="margin-top:8px;width:100%">사진으로 올리기</button><div id="bft" class="muted" style="margin-top:6px"></div></div>`;
  if (r.error) { view().innerHTML = `<div class="card"><h3>회사채 추천 준비 중</h3><div class="muted">${esc(bondPerm(r.error))}</div></div>`; return; }
  const items = r.data || [];
  const ms = items.length ? await softRows(sb.from('bond_matches').select('id,item_id,company_id,score,reasons,status,companies(id,name,assignee,stage,phone,direct_phone)').in('item_id', items.map((i) => i.id)).order('score', { ascending: false })) : [];
  if (my !== S.rid) return;
  const by = {}; ms.forEach((m) => (by[m.item_id] ||= []).push(m));
  const ord = { new: 0, proposed: 1, excluded: 2 };
  const asOf = items.map((b) => b.as_of).filter(Boolean).sort().pop();
  const row = (m, b) => {
    const c = m.companies || {}, ph = firstPhone(c.direct_phone || c.phone);
    const btn = m.status === 'new' ? `<button class="btn sm ok" data-bok="${m.id}">제안</button><button class="btn sm sec" data-bno="${m.id}">제외</button>`
      : `<span class="badge${m.status === 'proposed' ? ' hk' : ''}">${m.status === 'proposed' ? '제안함' : '제외함'}</span><button class="linkbtn" data-bundo="${m.id}">되돌리기</button>`;
    return `<div class="cp-m${m.status === 'excluded' ? ' done' : ''}"><div class="grow"><a class="t" href="#/c/${c.id}">${esc(c.name || '')}</a> ${c.stage ? stageBadge(c.stage) : ''} ${memberBadge(c.assignee)} <span class="muted">${m.score}점</span>
      <div class="d">${esc(m.reasons || '')}</div></div><div class="row" style="gap:4px;flex-wrap:wrap;justify-content:flex-end">${ph ? `<a class="btn sm sec" href="${telHref(ph)}">전화</a>` : ''}<a class="btn sm sec" href="#/p/bd${b.id}-${c.id}">제안서</a>${btn}</div></div>`;
  };
  const card = (b) => {
    const list = (by[b.id] || []).sort((x, y) => ord[x.status] - ord[y.status] || y.score - x.score);
    return `<div class="cp-item"><div class="cp-h"><span class="grow">${esc(bondText(b))}</span><a class="linkbtn" href="#/p/bd${b.id}">제안서</a></div>
      <div class="muted">${esc(b.section || '')} · 발행 ${esc(b.issue_txt || '-')}${b.demand_txt ? ` · 수요예측 ${esc(b.demand_txt)}` : ''} · ${esc(b.amount_txt || '')}억${ourUnderwriter(b.managers) ? ' · <b style="color:#b42318">당사 인수단</b>' : ''}</div>
      ${b.warn ? `<div class="muted" style="color:#b42318">⚠ ${esc(b.warn)}</div>` : ''}
      ${bondPast(b) ? '<div class="muted">발행일이 지나 추천하지 않습니다.</div>' : list.length ? list.map((m) => row(m, b)).join('') : '<div class="muted">대상 규모·계좌 조건에 맞는 추천이 없습니다.</div>'}</div>`;
  };
  const live = items.filter((b) => !bondPast(b)), past = items.filter(bondPast);
  view().innerHTML = up + (items.length ? `<div class="card"><h3>발행 예정<span class="cnt">${asOf ? `자료 ${fmtD(asOf)}` : ''} · ${live.length}건</span> <button class="linkbtn" id="bsh" style="font-size:12px">점수 기준</button></h3>${live.map(card).join('') || '<div class="muted">발행일이 남은 건이 없습니다. 새 엑셀을 올려 주세요.</div>'}</div>
    ${past.length ? `<div class="card"><h3>발행일 지난 건<span class="cnt">${past.length}건</span></h3>${past.map(card).join('')}</div>` : ''}` : '<div class="card"><div class="muted">아직 올린 회사채 발행정보가 없습니다.</div></div>');
  $('#bf').onchange = (e) => e.target.files[0] && bondUpload(e.target.files[0], $('#bft'));
  $('#bph').onclick = bondPhoto;
  $('#bsh') && ($('#bsh').onclick = bondScoreHelp);
  const findM = (id) => ms.find((m) => m.id === +id);
  const setSt = async (id, st) => must(await sb.from('bond_matches').update({ status: st, reviewed_by: st === 'new' ? null : S.me.user_id, reviewed_at: st === 'new' ? null : new Date().toISOString() }).eq('id', id));
  $$('[data-bok]').forEach((x) => (x.onclick = async () => {
    x.disabled = true;
    const m = findM(x.dataset.bok), b = items.find((i) => i.id === m.item_id), c = m.companies || {};
    await setSt(m.id, 'proposed');
    const due = addDays(sod(), 1); due.setHours(10, 0, 0, 0);
    must(await sb.from('followups').insert({ company_id: m.company_id, due_at: due.toISOString(), note: `회사채 제안: ${bondText(b)}`, owner: c.assignee || S.me.user_id }));
    toast('제안 대상으로 표시하고 내일 10시 연락 예약을 넣었습니다', 3000); rerender();
  }));
  $$('[data-bno]').forEach((x) => (x.onclick = async () => { x.disabled = true; await setSt(+x.dataset.bno, 'excluded'); rerender(); }));
  $$('[data-bundo]').forEach((x) => (x.onclick = async () => { x.disabled = true; await setSt(+x.dataset.bundo, 'new'); rerender(); }));
}

// 제안서: 회사채 한 건 (회사 채권 제안서 양식)
function bondSheet(b) {
  return { title: `${b.issuer} (${b.section || '회사채'})`, asOf: b.as_of, asLabel: '자료 기준일',
    fields: [['종목명', b.issuer], ['구분', b.section ? `회사채 (${b.section})` : '회사채'], ['신용등급', b.rating], ['회사 신용등급', b.co_rating], ['수요예측일', b.demand_txt],
      ['발행일', b.issue_txt], ['만기', b.tenor], ['발행금액', b.amount_txt ? `${b.amount_txt} (억원)` : ''], ['금리 기준', b.rate_base], [b.section === '사모' ? '발행금리(예정)' : '금리밴드', b.band],
      [`민평${b.mp_head ? ` (${b.mp_head})` : ''}`, b.mp_txt], ['매수금리', 'T.B.D'], ['비고', /인수단/.test(b.note || '') ? '' : b.note]], // 주관·인수단(증권사 이름)은 화면에 넣지 않음(12/30 지시: 회사명 삭제)
    foot: BOND_FOOT };
}
const BOND_FOOT = ['* 상기 금리는 자료 기준일의 민평·밴드로서 확정 금리가 아니며, 수요예측·발행 시점에 따라 달라질 수 있습니다.',
  '* 회사채는 예금자보호 대상이 아니며 발행회사 신용위험이 있습니다. 만기 전 매도 시 시장 상황에 따라 손실이 날 수 있습니다.',
  '* 이 문서는 회사채 투자 참고용 목적 외의 용도로 사용하지 않으며 증권신고서 제출 전 외부 유출이 불가합니다.',
  '* 최대한 정확한 정보를 담고자 노력하였으나 오류와 중요 정보의 누락이 있을 수 있으므로 정확성·완전성·적정성을 보장하지 않습니다.'];

// 고객사 한 곳 + DART 공시·재무 (전단채 고객사 제안서와 같은 틀)
function coParts(co, sg) {
  const yr = String(co.fiscal || '').slice(0, 4);
  const CAT = { inflow: '자금 유입', outflow: '자금 지출', finance: '재무' };
  const disc = sg.flatMap((x) => [`- ${fmtD(x.filed_on)} ${x.label || CAT[x.cat]} (${CAT[x.cat]}) — ${x.title}`, ...(x.hint ? [`* ${x.hint}`] : []), `* 공시 원문: dart.fss.or.kr 접수번호 ${x.rcp_no}`]);
  const hist = {};
  String(co.fin_hist || '').split('/').forEach((x) => { const m = x.match(/(\d{4})\s*매출\s*([\d,.]+)억\s*·\s*영업익\s*(-?[\d,.]+)억/); if (m) hist[m[1]] = [m[2] + '억', m[3] + '억']; });
  const rows = Object.keys(hist).filter((y) => y !== yr).sort().map((y) => [y, '-', hist[y][0], hist[y][1], '-', '-']);
  if (yr || co.revenue != null) rows.push([yr || '최근', eokP(co.assets), eokP(co.revenue), eokP(co.op_income), eokP(co.net_income), eokP(co.cash)]);
  return { yr, disc, coField: ['고객사', [co.name, [co.industry, co.district].filter(Boolean).join(' · ')].filter(Boolean)],
    discSec: { h: '고객사 공시 (DART, 최근 180일)', points: disc.length ? disc : ['- 최근 180일 동안 자금 관련 공시가 없습니다.'] },
    tables: rows.length ? [{ cap: `실적현황${co.report ? ` (${co.report})` : ''}`, head: ['', '총자산', '매출', '영업익', '순이익', '현금'], num: true, wide: true, rows }] : [] };
}
function bondCoSheet(b, co, sg, reasons) {
  const P = coParts(co, sg);
  const amt = +(reasons.match(/제안 약 ([\d,.]+)억/)?.[1]?.replace(/,/g, '') || 0);
  const t1 = String(b.tenor || '').split('/')[0].replace(/년$/, '') + (/\//.test(b.tenor || '') ? '년' : '');
  const yearly = amt && b.rate != null ? Math.round(amt * 1e8 * (+b.rate / 100) / 1e4) : 0;
  const fields = [P.coField, ...bondSheet(b).fields.filter(([k]) => !['매수금리', '비고', '대표주관 (인수)'].includes(k)),
    ['운용 가정 금액', amt ? `${amt.toLocaleString()}억` : ''],
    ['예상 이자', yearly ? `연 약 ${yearly.toLocaleString()}만원 (세전, ${b.rate_src || '금리'} ${(+b.rate).toFixed(3)}% 가정${/\//.test(b.tenor || '') ? `, ${t1} 트랜치 기준` : ''})` : '']];
  const pts = [
    `- ${b.issuer}${b.rating ? ` ${b.rating}` : ''} · ${b.tenor || ''} · 발행 ${b.issue_txt || '-'}${b.mp_txt ? ` · 민평 ${b.mp_txt}` : b.band ? ` · ${b.band}` : ''}`,
    ...(sg.length ? ['* 최근 공시의 자금 유입·지급 일정을 감안해, 당장 쓰지 않는 여유자금을 만기가 정해진 회사채로 운용하는 안'] : []),
    ...(co.cash != null ? [`- 현금성자산 ${eokP(co.cash)}${P.yr ? ` (${P.yr}년 결산 기준)` : ''}${co.assets ? ` · 총자산 ${eokP(co.assets)}` : ''}`] : []),
    ...(amt ? [`* 이 중 약 ${amt.toLocaleString()}억을 운용하는 경우를 가정한 예시입니다.`] : []),
  ];
  return { title: `${co.name} · 회사채 운용 제안`, asOf: ymd(new Date()), asLabel: '작성일', fields,
    secs: [P.discSec, { h: '제안 포인트', points: pts }], tables: P.tables, src: '금융감독원 전자공시시스템(DART), 사내 채권 발행예정 정보' + (b.as_of ? ` (${fmtD(b.as_of)})` : ''),
    foot: [...BOND_FOOT.slice(0, 2), '* 운용 가정 금액·예상 이자는 설명을 위한 예시이며 확정된 조건이 아닙니다.', ...BOND_FOOT.slice(2)] };
}

function showSheet(title, d) {
  setTitle(title, '<a href="#/p">목록</a>');
  view().innerHTML = `<div class="sanae-bar noprint">사내한 · 고객 교부·배포 불가</div><div class="doc">${sheetHtml(d)}</div>`;
  const sa = $('#sa'), rt = d.sim ? d.tables[0] : null;
  if (sa && rt) {
    const src = rt.rows.map((x) => x.cells).filter((c) => !isNaN(parseFloat(c[1])));
    let pick = src[0];
    const days = (lb) => { const m = String(lb || '').match(/(\d+)\s*(일|개월|년)/); return m ? +m[1] * (m[2] === '개월' ? 30 : m[2] === '년' ? 365 : 1) : null; };
    const calc = () => {
      const amt = +sa.value || 0, dd = +$('#sd').value || 0, rate = parseFloat(pick[1]), v = amt * 1e8 * (rate / 100) * dd / 365;
      $('#sim').innerHTML = `${esc(pick[0])} 연 ${rate}% · ${amt.toLocaleString()}억 · ${dd}일 → <b>약 ${Math.round(v / 1e4).toLocaleString()}만원</b> (세전, 단리 일할 계산 가정)`;
    };
    $$('[data-ri]').forEach((tr) => (tr.onclick = () => { const c = rt.rows[+tr.dataset.ri].cells; if (isNaN(parseFloat(c[1]))) return; pick = c; const x = days(c[0]); if (x) $('#sd').value = x; $$('[data-ri]').forEach((t) => t.classList.toggle('on', t === tr)); calc(); }));
    const d0 = days(pick[0]); if (d0) $('#sd').value = d0;
    sa.oninput = calc; $('#sd').oninput = calc; calc();
  }
}

// ───────── 위젯: 매일 먼저 볼 숫자 6개 (홈 화면 바로가기 '오늘 숫자') ─────────
async function renderWidget() {
  const my = S.rid, t0 = sod(), now = new Date();
  setTitle('오늘 숫자');
  const m0 = new Date(now.getFullYear(), now.getMonth(), 1);
  const d7 = ymd(addDays(t0, 7));
  const [calls, fu, dl, dm, hold, cp, sigs] = await Promise.all([
    softRows(sb.from('activities').select('id').eq('user_id', S.me.user_id).eq('kind', '전화').gte('occurred_at', t0.toISOString())),
    softRows(sb.from('followups').select('id,due_at').eq('done', false).eq('owner', S.me.user_id).lt('due_at', addDays(t0, 1).toISOString())),
    softRows(sb.from('deals').select('id,amount').gte('closed_on', ymd(m0)).lte('closed_on', ymd(t0))),
    softRows(sb.from('deals').select('id,amount').gte('maturity_on', ymd(t0)).lte('maturity_on', d7)),
    holdingsDue(), cpHome(), signalsRecent(7),
  ]);
  if (my !== S.rid) return;
  const hold7 = hold.filter((h) => h.maturity_on <= d7);
  const sum = (a) => a.reduce((x, r) => x + (+r.amount || 0), 0);
  const over = fu.filter((f) => dayDiff(f.due_at) < 0).length;
  const matN = hold7.length + dm.length, matAmt = sum(hold7.filter((h) => (h.currency || 'KRW') === 'KRW')) + sum(dm);
  const sigN = new Set(sigs.map((g) => g.company_id)).size;
  const goal = goalGet();
  const tile = (href, big, small, label, sub, hot) => `<a class="wt${hot ? ' hot' : ''}" href="${href}"><b>${big}${small ? `<small>${small}</small>` : ''}</b><span>${label}</span>${sub ? `<em>${sub}</em>` : ''}</a>`;
  view().innerHTML = `<div class="wgrid">
      ${tile('#/plan', fu.length, '', '오늘 연락할 곳', over ? `지난 예약 ${over}건 포함` : '내 예약', over > 0)}
      ${tile('#/today', calls.length, `/${goal}`, '오늘 내 전화', calls.length >= goal ? '목표 달성' : `남은 ${goal - calls.length}통`, false)}
      ${tile('#/plan', matN, '건', '7일 안 만기', matN ? `약 ${man(matAmt)}` : '없음', matN > 0)}
      ${cp.bond ? tile('#/bd', cp.wait, '곳', '회사채 제안 대기', cp.latest ? esc(issuerKey(cp.latest.issuer) || '발행 예정') : '발행 예정 없음', cp.wait > 0)
        : tile('#/cp', cp.wait, '곳', '전단채 제안 대기', cp.latest ? esc(cp.latest.issuer || '최신 상품') : '최근 7일 상품 없음', cp.wait > 0)}
      ${tile('#/today', sigN, '곳', '공시 신호 (7일)', '자금 유입·경영 변화 등', false)}
      ${tile('#/deals', dl.length, '건', '이번 달 성사', dl.length ? `약 ${man(sum(dl))}` : '아직 없음', false)}
    </div>
    <div class="muted" style="text-align:center;margin-top:10px">${hm(now)} 기준 · 칸을 누르면 해당 화면으로 갑니다</div>`;
}

// ───────── 오늘 ─────────
// 12/18 개편: 요약 4칸 → 오늘 할 일 → 콜 추천(권역·구) → 전단채 → 공시 → 접어 둔 일정. 활동 숫자·단계·최근 활동은 대시보드로
async function renderToday() {
  const my = S.rid;
  const now = new Date(), endTomorrow = addDays(sod(), 2);
  setTitle(`${now.getMonth() + 1}월 ${now.getDate()}일 ${DOW[now.getDay()]}요일`,
    `<button id="mine">${S.todayMine ? '내 일정' : '전체 일정'} ▾</button>`);
  $('#mine').onclick = () => { S.todayMine = !S.todayMine; rerender(); };
  let fq = sb.from('followups').select('id,due_at,note,owner,company_id,companies(id,name,phone,direct_phone,grade,stage)')
    .eq('done', false).lt('due_at', endTomorrow.toISOString()).order('due_at');
  if (S.todayMine) fq = fq.eq('owner', S.me.user_id);
  const [fu, callsToday] = await Promise.all([
    fq, sb.from('activities').select('id').eq('user_id', S.me.user_id).eq('kind', '전화').gte('occurred_at', sod().toISOString()),
  ]).then((rs) => rs.map(must));
  const [mats, sigs, visits, cp, risk] = await Promise.all([holdingsDue(), signalsRecent(7), upcomingVisits(8), cpHome(), riskIds()]);
  const zone = pickZone(now, visits.map((v) => ({ due_at: v.due_at, district: v.companies?.district })), zoneGet());
  const zAll = zoneByKey(zone.k).d, zd = distGet(zone.k, zAll);
  const visDist = [...new Set(visits.map((v) => v.companies?.district).filter(Boolean))];
  const mineOr = `assignee.is.null,assignee.eq.${S.me.user_id}`, tg = tgtGet();
  const callQ = (ds) => sb.from('companies').select(CALL_COLS).in('district', ds).in('stage', ['미접촉', '접촉중']).or(mineOr)
    .gte('cash', tg.cashMin).lte('cash', tg.cashMax).or('account_status.is.null,account_status.neq.계좌보유');
  const [pool, near] = await Promise.all([
    softRows(callQ(zd).order('cash', { ascending: false, nullsFirst: false }).limit(1000)),
    visDist.length ? softRows(callQ(visDist).not('direct_phone', 'is', null).limit(300)) : [],
  ]);
  const riskSet = new Set(risk);
  const okCall = (c) => !riskSet.has(c.id) && eligible(c, { ours: !!c.assignee, mode: 'call', target: tg });
  const sigBy = {};
  sigs.forEach((g) => { if (!sigBy[g.company_id] || g.score > sigBy[g.company_id].score) sigBy[g.company_id] = g; });
  const calls = pickCalls(pool.filter(okCall), sigBy, now, 15);
  const visitIds = new Set(visits.map((v) => v.company_id));
  const nearBy = {};
  pickCalls(near.filter(okCall), sigBy, now, 80).forEach((x) => { if (!visitIds.has(x.c.id)) (nearBy[x.c.district] ||= []).push(x); });
  const evs = cashEvents(now, 45);
  const goal = goalGet();
  const over = fu.filter((f) => dayDiff(f.due_at) < 0), today = fu.filter((f) => dayDiff(f.due_at) === 0), tmr = fu.filter((f) => dayDiff(f.due_at) === 1);
  const todo = [...over, ...today, ...tmr];
  const seen = new Set(), sigTop = sigs.filter((g) => { const k = g.company_id + '|' + g.label; if (seen.has(k)) return false; seen.add(k); return true; });

  const telBtn = (c) => { const p = firstPhone(c.direct_phone || c.phone); return p ? `<a class="btn sm ok" href="${telHref(p)}" data-call="${c.id}">전화</a>` : ''; };
  const fuRow = (f) => {
    const c = f.companies || {};
    return `<div class="rrow"><div class="grow"><a href="#/c/${c.id}" class="t">${esc(c.name)}</a>
      <div class="d"><span class="${dueCls(f.due_at)}">${rel(f.due_at)} ${hm(new Date(f.due_at))}</span>${f.note ? ' · ' + esc(f.note) : ''} ${memberBadge(f.owner)}</div></div>
      ${telBtn(c)}<button class="btn sm sec" data-log="${c.id}">기록</button></div>`;
  };
  // 콜 한 줄: 회사명 / 이유 태그 하나 · 구 · 현금 / [전화]
  const tagOf = (w) => (/^공시/.test(w) ? 'g' : w === '계좌 확인' ? 'o' : '');
  const callRow = (x) => {
    const c = x.c, tags = x.why.filter((w) => !/^현금 \d/.test(w));
    const show = [...new Set([tags[0], tags.includes('계좌 확인') ? '계좌 확인' : null].filter(Boolean))];
    return `<div class="rrow"><div class="grow"><a href="#/c/${c.id}" class="t">${esc(c.name)}</a>
      <div class="d">${show.map((w) => `<span class="tag ${tagOf(w)}">${esc(w.replace(/^공시: /, ''))}</span>`).join('')}${esc((c.district || '').replace(/구$/, '구'))}${c.cash ? ` · 현금 ${eokN(c.cash)}` : ''}</div></div>${telBtn(c)}</div>`;
  };
  const more = (key, n, label) => (n > 0 ? `<button class="more" data-more="${key}">${S[key] ? '접기' : label}</button>` : '');

  const strip = `<div class="strip">
      <div${drill({ t: 'a', u: S.me.user_id, f: sod().toISOString(), to: addDays(sod(), 1).toISOString(), k: ['전화'], title: '오늘 내 전화' })}><b class="${callsToday.length >= goal ? 'ok-t' : ''}">${callsToday.length}<small>/${goal}</small></b><span>오늘 전화</span></div>
      <a href="#/plan"${over.length ? ' class="hot"' : ''}><b>${over.length + today.length}</b><span>연락 예약${over.length ? ' (지남)' : ''}</span></a>
      <a href="${cp.bond ? '#/bd' : '#/cp'}"${cp.wait ? ' class="hot"' : ''}><b>${cp.wait}</b><span>${cp.bond ? '회사채 대기' : '전단채 대기'}</span></a>
      <a href="#sigc"><b>${sigTop.length}</b><span>공시 신호</span></a></div>`;

  const todoCard = `<div class="card"><div class="hd"><h3>오늘 할 일</h3><a href="#/plan">일정 ›</a></div>
      ${todo.length ? `<div class="rows">${(S.todoMore ? todo : todo.slice(0, 6)).map(fuRow).join('')}</div>${more('todoMore', todo.length - 6, `${todo.length - 6}건 더 보기`)}`
        : '<div class="muted">오늘·내일 예약된 연락이 없습니다. 아래 콜 추천에서 시작하세요.</div>'}</div>`;

  const callCard = `<div class="card"><div class="hd"><h3>오늘 콜 추천</h3><span class="muted">${calls.length}곳</span></div>
      <div class="hchips">${ZONES.map((z) => `<button class="chip${z.k === zone.k ? ' on' : ''}" data-zone="${esc(z.k)}">${esc(z.k)}</button>`).join('')}</div>
      ${zAll.length > 1 ? `<div class="hchips dchips">${zAll.map((d) => `<button class="chip${zd.includes(d) ? ' on' : ''}" data-dist="${esc(d)}">${esc(d.replace(/구$/, ''))}</button>`).join('')}</div>` : ''}
      ${calls.length ? `<div class="rows">${(S.callMore ? calls : calls.slice(0, 5)).map(callRow).join('')}</div>${more('callMore', calls.length - 5, `${calls.length - 5}곳 더 보기`)}`
        : '<div class="muted">이 지역에 추천할 곳이 없습니다. 다른 권역이나 구를 눌러 보세요.</div>'}
      <div class="muted" style="font-size:12px;margin-top:4px">현금 ${tg.cashMin}~${tg.cashMax}억 · 계좌보유(다른 관리자 고객)·주의 공시 제외 · ${esc(zone.why)}</div></div>`;

  const bondCard = cp.latest ? `<div class="card"><div class="hd"><h3>회사채 추천</h3><a href="#/bd">검토 ›</a></div>
      <div class="cpbox"><b>${esc(issuerKey(cp.latest.issuer) || cp.latest.issuer)}</b> ${esc([cp.latest.rating, cp.latest.tenor, cp.latest.mp_txt ? '민평 ' + cp.latest.mp_txt : cp.latest.band].filter(Boolean).join(' · '))}
        <div class="d">${esc([cp.latest.issue_txt ? '발행 ' + cp.latest.issue_txt : '', cp.latest.amount_txt ? cp.latest.amount_txt + '억' : '', cp.latest.section].filter(Boolean).join(' · '))}</div></div>
      ${cp.top.length ? `<div class="rows">${cp.top.map((m) => { const c = m.companies || {}; return `<div class="rrow"><div class="grow"><a class="t" href="#/c/${c.id}">${esc(c.name || '')}</a><div class="d">${esc(m.reasons || '')}</div></div>${telBtn(c)}</div>`; }).join('')}</div>` : '<div class="muted">이 건은 검토할 추천이 없습니다.</div>'}
      ${cp.latestN > 2 || cp.items.length > 1 ? `<a class="more" href="#/bd">발행 예정 ${cp.items.length}건 · 추천 기업 ${cp.wait}곳 모두 보기</a>` : ''}</div>`
    : `<div class="card"><div class="hd"><h3>회사채 추천</h3><a href="#/bd">열기 ›</a></div><div class="muted">발행일이 남은 회사채가 없습니다. 새 발행정보 엑셀을 올려 주세요.</div></div>`;
  const cpCard = cp.bond ? bondCard : cp.latest ? `<div class="card"><div class="hd"><h3>전단채 추천</h3><a href="#/cp">검토 ›</a></div>
      <div class="cpbox"><b>${esc(cp.latest.issuer || '상품명 미상')}</b> ${esc([cp.latest.rating, cp.latest.rate != null ? cp.latest.rate + '%' : '', cp.latest.amount ? eok(cp.latest.amount) : ''].filter(Boolean).join(' · '))}
        <div class="d">${esc([cp.latest.maturity_on ? '만기 ' + fmtD(cp.latest.maturity_on) : '', cp.latest.tenor_days ? cp.latest.tenor_days + '일' : '', (cp.latest.note || '').match(/팔자|사자/)?.[0]].filter(Boolean).join(' · '))}</div></div>
      ${cp.top.length ? `<div class="rows">${cp.top.map((m) => { const c = m.companies || {}; return `<div class="rrow"><div class="grow"><a class="t" href="#/c/${c.id}">${esc(c.name || '')}</a><div class="d">${esc(m.reasons || '')}</div></div>${telBtn(c)}</div>`; }).join('')}</div>` : '<div class="muted">이 상품은 검토할 추천이 없습니다.</div>'}
      ${cp.latestN > 2 || cp.items.length > 1 ? `<a class="more" href="#/cp">${cp.items.length > 1 ? `상품 ${cp.items.length}건 · ` : ''}추천 ${cp.wait}곳 모두 보기</a>` : ''}
      <button class="more" id="cpclip">복사한 밴드 글 올리기</button></div>`
    : `<div class="card"><div class="hd"><h3>전단채 추천</h3><a href="#/cp">열기 ›</a></div><div class="muted">최근 7일 올린 전단채가 없습니다. 밴드 글을 복사한 뒤 눌러 주세요.</div><button class="more" id="cpclip">복사한 밴드 글 올리기</button></div>`;

  const sigCard = sigTop.length ? `<div class="card" id="sigc"><div class="hd"><h3>공시 신호</h3><span class="muted">7일 · ${sigTop.length}건</span></div>
      <div class="rows">${(S.sigMore ? sigTop.slice(0, 15) : sigTop.slice(0, 3)).map((g) => sigRow(g)).join('')}</div>${more('sigMore', Math.min(sigTop.length, 15) - 3, `${Math.min(sigTop.length, 15) - 3}건 더 보기`)}</div>` : '';

  const vDays = {};
  visits.forEach((v) => (vDays[ymd(new Date(v.due_at))] ||= []).push(v));
  const visitBody = Object.keys(vDays).sort().map((d) => {
    const vs = vDays[d], ds = [...new Set(vs.map((v) => v.companies?.district).filter(Boolean))];
    const extra = ds.flatMap((x) => (nearBy[x] || []).slice(0, 2));
    return `<div class="date-h">${fmtD(d)} · ${rel(d)} · ${esc(ds.join(' · ') || '지역 미상')}</div>${vs.map((v) => {
      const c = v.companies || {};
      return `<div class="rrow"><div class="grow"><a class="t" href="#/c/${c.id}">${esc(c.name || '')}</a><div class="d">${hm(new Date(v.due_at))} · ${esc(c.district || '')}${v.note ? ' · ' + esc(v.note) : ''}</div></div>
        <a class="btn sm sec" href="${mapLink(c)}" target="_blank" rel="noopener">지도</a></div>`;
    }).join('')}${extra.length ? `<div class="muted" style="margin:4px 0 2px">같은 구 · 미리 전화해 들를 곳</div>${extra.map(callRow).join('')}` : ''}`;
  }).join('');
  const matBody = mats.map((h) => `<a class="list-row" href="#/c/${h.company_id}"><div class="t">${esc(h.companies?.name || '')} ${h.key ? '<span class="badge hk">핵심</span>' : ''} <b class="${dayDiff(h.maturity_on) <= 7 ? 'due-over' : dayDiff(h.maturity_on) <= 30 ? 'due-today' : ''}">${dday(h.maturity_on)}</b></div>
      <div class="d">${esc([h.institution, h.product, curAmt(h.amount, h.currency)].filter(Boolean).join(' · '))} · 만기 ${fmtD(h.maturity_on)}</div></a>`).join('');
  const evMain = evs.find((e) => !e.minor) || evs[0];
  const evBody = evs.map((e) => `<div class="list-row${e.minor ? ' minor' : ''}"><div class="t">${fmtD(e.date)} <b class="${dayDiff(e.date) <= 7 ? 'due-today' : ''}">${dayDiff(e.date) === 0 ? '오늘' : 'D-' + dayDiff(e.date)}</b> ${esc(e.title)}</div><div class="d">→ ${esc(e.hint)}</div></div>`).join('')
    + '<div class="muted" style="margin:6px 0">토·일·고정 공휴일이면 다음 영업일로 계산 (설·추석 연휴는 따로 확인)</div>';
  const fold = (k, title, sub, body) => `<details class="fold"${S.fold?.[k] ? ' open' : ''} data-fold="${k}"><summary>${title}<span>${sub} ›</span></summary>${body || '<div class="muted" style="padding:0 0 10px">없습니다.</div>'}</details>`;
  const foldCard = `<div class="card fcard">
      ${fold('v', '방문 동선', `7일 · ${visits.length}건`, visitBody)}
      ${fold('m', '다가오는 만기', `60일 · ${mats.length}건`, matBody)}
      ${fold('e', '자금 일정', evMain ? `${+evMain.date.slice(5, 7)}/${+evMain.date.slice(8, 10)} ${esc(evMain.title.split(/[ ·(]/)[0])} D-${dayDiff(evMain.date)}` : '없음', evBody)}</div>`;

  if (my !== S.rid) return;
  view().innerHTML = strip + todoCard + callCard + cpCard + sigCard + foldCard
    + '<div class="muted" style="text-align:center;margin:4px 0 8px;font-size:12px">활동 숫자·영업 단계·최근 활동은 <a href="#/deals">대시보드</a>에 있습니다</div>';
  $$('[data-log]').forEach((b) => (b.onclick = () => openActivity(+b.dataset.log)));
  $$('[data-zone]').forEach((b) => (b.onclick = () => { zoneSet(b.dataset.zone); S.callMore = false; rerender(); }));
  $$('[data-dist]').forEach((b) => (b.onclick = () => {
    const d = b.dataset.dist, cur = distGet(zone.k, zAll);
    let nx = cur.includes(d) ? cur.filter((x) => x !== d) : [...cur, d];
    if (!nx.length) nx = zAll; // 하나도 안 고르면 전체
    distSet(zone.k, nx); S.callMore = false; rerender();
  }));
  $$('[data-more]').forEach((b) => (b.onclick = () => { S[b.dataset.more] = !S[b.dataset.more]; rerender(); }));
  $$('[data-fold]').forEach((d) => d.addEventListener('toggle', () => { (S.fold ||= {})[d.dataset.fold] = d.open; }));
  if ($('#cpclip')) $('#cpclip').onclick = () => pasteFromClipboard();
  const sl = $('.strip a[href="#sigc"]');
  if (sl) sl.onclick = (e) => { e.preventDefault(); $('#sigc')?.scrollIntoView({ behavior: 'smooth' }); };
}

// 대시보드 위쪽: 활동 숫자 · 영업 단계 · 최근 활동 (오늘 탭에서 옮겨 옴)
async function activityCards() {
  const now = new Date(), monday = addDays(sod(), -((now.getDay() + 6) % 7));
  const [sc, wk, recent, dm] = await Promise.all([
    sb.rpc('stage_counts'),
    sb.from('activities').select('user_id,kind,outcome,occurred_at').gte('occurred_at', monday.toISOString()),
    sb.from('activities').select('id,kind,outcome,summary,occurred_at,user_id,company_id,companies(name)').order('occurred_at', { ascending: false }).limit(8),
    sb.from('deals').select('kind').gte('closed_on', ymd(new Date(now.getFullYear(), now.getMonth(), 1))),
  ]).then((rs) => rs.map(must));
  const total = sc.reduce((a, r) => a + +r.n, 0) || 1, scm = Object.fromEntries(sc.map((r) => [r.stage, +r.n]));
  const mine = wk.filter((a) => a.user_id === S.me.user_id), myCalls = mine.length, ptCalls = wk.length - myCalls;
  const myToday = mine.filter((a) => new Date(a.occurred_at) >= sod()).length, myMeet = mine.filter(isMeet).length, myPhone = mine.filter((a) => a.kind === '전화').length;
  const T0 = sod().toISOString(), T1 = addDays(sod(), 1).toISOString(), W0 = monday.toISOString(), M0 = ymd(new Date(now.getFullYear(), now.getMonth(), 1));
  const opened = dm.filter((d) => d.kind === '계좌개설').length, sold = dm.filter((d) => d.kind === '상품가입').length;
  const pt = other();
  return `<div class="card"><h3>오늘·이번 주·이번 달<span class="cnt">숫자를 누르면 목록</span></h3><div class="stats">
      <div class="stat"${drill({ t: 'a', u: S.me.user_id, f: T0, to: T1, title: '오늘 내 활동' })}><b>${myToday}</b><span>오늘 내 활동</span></div>
      <div class="stat"${drill({ t: 'a', u: S.me.user_id, f: W0, title: '이번 주 내 활동' })}><b>${myCalls}</b><span>내 활동(주)</span></div>
      <div class="stat"${pt ? drill({ t: 'a', u: pt.user_id, f: W0, title: `이번 주 ${pt.name} 활동` }) : ''}><b>${pt ? ptCalls : '-'}</b><span>${pt ? esc(pt.name) : '파트너'} 활동(주)</span></div>
      <div class="stat"${drill({ t: 'a', u: S.me.user_id, f: W0, k: ['전화'], title: '이번 주 내 전화' })}><b>${myPhone}</b><span>내 전화(주)</span></div>
      <div class="stat"${drill({ t: 'a', u: S.me.user_id, f: W0, m: 1, title: '이번 주 내 미팅·방문' })}><b>${myMeet}</b><span>내 미팅(주)</span></div>
      <div class="stat"${drill({ t: 'd', f: M0, k: ['계좌개설', '상품가입'], title: '이번 달 계좌개설·상품가입 (팀)' })}><b>${opened}/${sold}</b><span>계좌·상품(월)</span></div></div></div>` +
    `<div class="card"><h3>영업 단계 현황<span class="cnt">총 ${(total === 1 && !sc.length ? 0 : total).toLocaleString()}개사</span></h3><div class="bars">${STAGES.map((s) =>
      `<a class="bar" href="#/list" data-stage="${s}" style="color:inherit"><span>${s}</span><span class="track"><span class="fill" style="display:block;width:${Math.max((scm[s] || 0) / total * 100, scm[s] ? 1.5 : 0)}%"></span></span><span class="muted" style="text-align:right">${(scm[s] || 0).toLocaleString()}</span></a>`).join('')}</div></div>` +
    `<div class="card"><h3>최근 활동</h3>${recent.length ? recent.map((a) =>
      `<a class="list-row" href="#/c/${a.company_id}"><div class="t">${delBtn('act', a.id, a.company_id, `${a.companies?.name || ''} · ${fmtDT(a.occurred_at)} · ${a.kind}`)}${editBtn('act', a.id)}${esc(a.companies?.name)} <span class="badge">${esc(a.kind)}</span> ${a.outcome ? `<span class="badge">${esc(a.outcome)}</span>` : ''} ${memberBadge(a.user_id)}</div>
      <div class="d ellip">${fmtDT(a.occurred_at)} · ${esc(a.summary || '')}</div></a>`).join('') : '<div class="muted">아직 기록이 없습니다. 기업 탭에서 회사를 골라 첫 통화를 기록해 보세요.</div>'}</div>`;
}

// ───────── 기업 목록 ─────────
const AMT_COLS = { cash: '현금성자산', retained: '잉여금', assets: '총자산', equity: '자본총계', revenue: '매출액', op_income: '영업이익' };
const amtNum = (v) => { const n = parseFloat(String(v ?? '').replace(/,/g, '')); return Number.isFinite(n) ? n : null; };
function applyFilters(q) {
  const L = S.list;
  if (L.q) {
    const t = L.q.replace(/["\\,()]/g, ' ').trim();
    if (t) q = q.or(['name', 'ceo', 'biz_no', 'phone', 'industry'].map((c) => `${c}.ilike."*${t}*"`).join(','));
  }
  if (L.stage) q = q.eq('stage', L.stage);
  if (L.region) q = q.eq('region', L.region);
  if (L.district) q = q.eq('district', L.district);
  if (L.grade) q = q.eq('grade', L.grade);
  const ac = AMT_COLS[L.amt] ? L.amt : 'cash', lo = amtNum(L.min), hi = amtNum(L.max);
  if (lo != null) q = q.gte(ac, lo);
  if (hi != null) q = q.lte(ac, hi);
  if (L.acct === 'none') q = q.like('account_status', '계좌없음%');
  if (L.acct === 'check') q = q.eq('account_status', '대조필요');
  if (L.acct === 'have') q = q.eq('account_status', '계좌보유');
  if (L.owner === 'me') q = q.eq('assignee', S.me.user_id);
  if (L.owner === 'pt') q = q.eq('assignee', other()?.user_id || '00000000-0000-0000-0000-000000000000');
  if (L.owner === 'none') q = q.is('assignee', null);
  if (L.owner === 'star') q = q.eq('starred', true);
  if (L.owner === 'ulsan') q = q.like('source', '%울산연계%');
  if (L.owner === 'remote') q = q.like('source', '%지방본사(%');
  return q;
}
async function fetchList(append = false) {
  const L = S.list, from = append ? L.rows.length : 0;
  let q = applyFilters(sb.from('companies').select(LIST_COLS, { count: 'exact' }));
  const sorts = { cash: ['cash', false], retained: ['retained', false], assets: ['assets', false], revenue: ['revenue', false], next: ['next_at', true], last: ['last_contact_at', false], name: ['name', true] };
  const [col, asc] = sorts[L.sort] || sorts.cash;
  q = q.order(col, { ascending: asc, nullsFirst: false }).order('id').range(from, from + PAGE - 1);
  const { data, count, error } = await q;
  if (error) { toast('오류: ' + error.message); return; }
  L.rows = append ? L.rows.concat(data) : data; L.count = count ?? L.rows.length;
}
function listRow(c) {
  return `<a class="list-row" href="#/c/${c.id}"><div class="row"><div class="grow t ellip">${c.starred ? '★ ' : ''}${esc(c.name)}</div>${gradeBadge(c.grade)} ${stageBadge(c.stage)}</div>
    <div class="d">${esc(c.district || c.region || '')} · ${esc(c.industry || '-')} · 현금성 ${eok(c.cash)}${c.retained != null ? ' · 잉여금 ' + eok(c.retained) : ''}${!['cash', 'retained'].includes(S.list.amt) && AMT_COLS[S.list.amt] && c[S.list.amt] != null ? ` · ${AMT_COLS[S.list.amt]} ${eok(c[S.list.amt])}` : ''}</div>
    <div class="d row wrap" style="gap:6px">${ulBadge(c.source)} ${acctBadge(c.account_status)} ${memberBadge(c.assignee)}
      ${c.next_at ? `<span class="${dueCls(c.next_at)}">다음 연락 ${rel(c.next_at)} ${hm(new Date(c.next_at))}</span>` : ''}
      ${c.last_contact_at ? `<span>최근 ${fmtDT(c.last_contact_at)}</span>` : ''}</div></a>`;
}
async function renderList() {
  const my = S.rid;
  setTitle('기업', '<button id="addc">＋ 기업 추가</button>');
  $('#addc').onclick = () => openCompanyEdit(null);
  if (!S.districts.length) S.districts = must(await sb.rpc('district_list'));
  const L = S.list;
  const regions = [...new Set(S.districts.map((d) => d.region).filter(Boolean))];
  const dists = S.districts.filter((d) => !L.region || d.region === L.region);
  const pt = other();
  if (my !== S.rid) return;
  view().innerHTML = `<div class="card">
    <form class="search" id="sf"><input id="q" type="search" placeholder="회사명·대표자·사업자번호·전화·업종" value="${esc(L.q)}"><button class="btn">검색</button></form>
    <div class="filters">
      <select data-f="stage"><option value="">단계 전체</option>${STAGES.map((s) => `<option${L.stage === s ? ' selected' : ''}>${s}</option>`).join('')}</select>
      <select data-f="owner"><option value="">담당 전체</option><option value="me"${L.owner === 'me' ? ' selected' : ''}>내 담당</option>${pt ? `<option value="pt"${L.owner === 'pt' ? ' selected' : ''}>${esc(pt.name)} 담당</option>` : ''}<option value="none"${L.owner === 'none' ? ' selected' : ''}>미배정</option><option value="star"${L.owner === 'star' ? ' selected' : ''}>★ 관심기업</option><option value="ulsan"${L.owner === 'ulsan' ? ' selected' : ''}>울산연계 (우선 접촉)</option><option value="remote"${L.owner === 'remote' ? ' selected' : ''}>지방본사·자금 서울 추정</option></select>
      <select data-f="region"><option value="">지역 전체</option>${regions.map((r) => `<option${L.region === r ? ' selected' : ''}>${esc(r)}</option>`).join('')}</select>
      <select data-f="district"><option value="">구·군 전체</option>${dists.map((d) => `<option value="${esc(d.district)}"${L.district === d.district ? ' selected' : ''}>${esc(d.district)}${L.region ? '' : ' (' + esc(d.region) + ')'} ${d.n}</option>`).join('')}</select>
      <select data-f="grade"><option value="">등급 전체</option>${['A', 'B', 'C'].map((g) => `<option${L.grade === g ? ' selected' : ''}>${g}</option>`).join('')}</select>
      <select data-f="acct"><option value="">계좌 전체</option><option value="none"${L.acct === 'none' ? ' selected' : ''}>계좌없음만</option><option value="have"${L.acct === 'have' ? ' selected' : ''}>계좌보유만</option><option value="check"${L.acct === 'check' ? ' selected' : ''}>대조필요만</option></select>
      <div class="amt"><select data-f="amt" aria-label="금액 기준">${Object.entries(AMT_COLS).map(([k, v]) => `<option value="${k}"${L.amt === k ? ' selected' : ''}>${v}</option>`).join('')}</select>
        <input id="amin" type="number" inputmode="decimal" step="any" placeholder="최소" value="${esc(L.min)}" aria-label="최소 금액(억)"><span>~</span>
        <input id="amax" type="number" inputmode="decimal" step="any" placeholder="최대" value="${esc(L.max)}" aria-label="최대 금액(억)"><span class="muted">억</span></div>
      <select data-f="sort"><option value="cash"${L.sort === 'cash' ? ' selected' : ''}>현금성자산 큰 순</option><option value="retained"${L.sort === 'retained' ? ' selected' : ''}>잉여금 큰 순</option><option value="assets"${L.sort === 'assets' ? ' selected' : ''}>총자산 큰 순</option><option value="revenue"${L.sort === 'revenue' ? ' selected' : ''}>매출액 큰 순</option><option value="next"${L.sort === 'next' ? ' selected' : ''}>다음 연락 빠른 순</option><option value="last"${L.sort === 'last' ? ' selected' : ''}>최근 접촉 순</option><option value="name"${L.sort === 'name' ? ' selected' : ''}>회사명 순</option></select>
      <button class="btn sec" id="reset" type="button">필터 초기화</button>
    </div></div>
    <div class="card"><div class="row"><b id="cnt"></b><button class="btn sm sec right" id="assign">담당 일괄지정</button></div><div id="rows"></div><div id="more"></div></div>`;
  const draw = () => {
    $('#cnt').textContent = `${L.count.toLocaleString()}개사`;
    $('#rows').innerHTML = L.rows.length ? L.rows.map(listRow).join('') : '<div class="empty">조건에 맞는 기업이 없습니다.<br>설정 탭에서 엑셀을 가져오거나 필터를 바꿔 보세요.</div>';
    $('#more').innerHTML = L.rows.length < L.count ? `<button class="btn sec block" id="mb">더 보기 (${(L.count - L.rows.length).toLocaleString()}개 남음)</button>` : '';
    if ($('#mb')) $('#mb').onclick = async () => { $('#mb').disabled = true; await fetchList(true); draw(); };
  };
  const reload = async () => { await fetchList(); draw(); };
  const readAmt = () => { L.min = $('#amin').value.trim(); L.max = $('#amax').value.trim(); };
  $('#sf').onsubmit = (e) => { e.preventDefault(); L.q = $('#q').value.trim(); readAmt(); reload(); };
  ['#amin', '#amax'].forEach((id) => {
    $(id).onchange = () => { readAmt(); reload(); };
    $(id).onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); $(id).blur(); } };
  });
  $$('[data-f]').forEach((s) => (s.onchange = () => {
    L[s.dataset.f] = s.value;
    if (s.dataset.f === 'region') { L.district = ''; L._stale = true; renderList(); return; }
    reload();
  }));
  $('#reset').onclick = () => { Object.assign(L, { q: '', stage: '', region: '', district: '', grade: '', acct: '', owner: '', sort: 'cash', amt: 'cash', min: '', max: '', _stale: true }); renderList(); };
  $('#assign').onclick = () => openBulkAssign();
  if (!L.rows.length || L._stale !== false) await fetchList();
  if (my !== S.rid) return; // 불러오는 사이 다른 화면으로 옮겼으면 그리지 않음
  L._stale = false;
  draw();
}
function openBulkAssign() {
  const L = S.list;
  openSheet(`<h2>담당 일괄지정</h2><div class="sub">지금 필터에 걸린 기업 중 <b>담당이 비어 있는 곳</b>(${L.count.toLocaleString()}개 중)을 한 번에 지정합니다.</div>
    <label>담당자</label><select id="ba">${memberOpts(S.me.user_id, false)}</select>
    <div class="btns"><button class="btn sec" data-close>취소</button><button class="btn" id="go">지정</button></div>`, (p) => {
    $('#go', p).onclick = async () => {
      let q = applyFilters(sb.from('companies').update({ assignee: $('#ba', p).value }, { count: 'exact' })).is('assignee', null);
      const r = await q.select('id'); must(r);
      toast(`${(r.data || []).length.toLocaleString()}개사 지정 완료`); closeSheet(); L._stale = true; rerender();
    };
  });
}

// ───────── 기업 상세 ─────────
async function renderCompany(id) {
  const my = S.rid;
  const holdOK = await holdReady();
  const [c, acts, deals, fus, hold, logs, fusDone, csig, ccp] = await Promise.all([
    sb.from('companies').select('*').eq('id', id).single(),
    sb.from('activities').select('*').eq('company_id', id).order('occurred_at', { ascending: false }),
    sb.from('deals').select('*').eq('company_id', id).order('closed_on', { ascending: false }),
    sb.from('followups').select('*').eq('company_id', id).eq('done', false).order('due_at'),
    holdOK ? sb.from('holdings').select('*').eq('company_id', id).order('maturity_on', { nullsFirst: false }) : { data: [] },
    softRows(sb.from('change_log').select('*').eq('company_id', id).order('changed_at', { ascending: false }).limit(200)).then((data) => ({ data })),
    sb.from('followups').select('*').eq('company_id', id).eq('done', true).order('done_at', { ascending: false }).limit(50),
    softRows(sb.from('signals').select('*').eq('company_id', id).order('filed_on', { ascending: false }).limit(10)).then((data) => ({ data })),
    softRows(sb.from('cp_matches').select('id,status,reasons,cp_items(issuer,rating,rate,maturity_on,tenor_days,amount,created_at)').eq('company_id', id).neq('status', 'excluded').gte('created_at', new Date(Date.now() - 30 * 864e5).toISOString()).order('created_at', { ascending: false }).limit(5)).then((data) => ({ data })),
  ]).then((rs) => rs.map(must));
  S.list._stale = true;
  setTitle(c.name, `<a href="#/list">목록</a>`);
  const phones = [];
  if (c.direct_phone) phones.push(['직통추정 ★먼저', c.direct_phone]);
  if (c.phone) phones.push(['대표번호', c.phone]);
  if (c.phone2) phones.push(['당사DB 번호', c.phone2]);
  const di = c.dart_info || null;
  if (di?.phone && !phones.some(([, p]) => digitsOnly(p) === digitsOnly(di.phone))) phones.push([`DART 공시 번호 (${fmtD(di.at)} 확인)`, di.phone]);
  const tl = [
    ...acts.map((a, i) => ({ t: a.occurred_at, html: `<div class="tl-item"><div class="h"><b class="nth">${acts.length - i}차</b> ${fmtDT(a.occurred_at)} · ${esc(a.kind)}${a.outcome ? ' · ' + esc(a.outcome) : ''}${a.contact_person ? ' · ' + esc(a.contact_person) : ''} ${memberBadge(a.user_id)}
      <span class="tl-btns"><button class="btn sm sec" data-editact="${a.id}">수정·추가</button><button class="btn sm sec" data-delact="${a.id}">삭제</button></span></div><div class="b">${esc(a.summary || '')}</div></div>` })),
    ...deals.map((d) => ({ t: d.closed_on + 'T23:59:59', html: `<div class="tl-item deal"><div class="h">${fmtD(d.closed_on)} · <b style="color:var(--ok)">${esc(d.kind)}</b> ${memberBadge(d.user_id)}
      <span class="tl-btns"><button class="btn sm sec" data-editdeal="${d.id}">수정</button><button class="btn sm sec" data-deldeal="${d.id}">삭제</button></span></div>
      <div class="b">${esc(d.product || '')}${d.amount ? ' · ' + man(d.amount) : ''}${d.maturity_on ? ' · 만기 ' + fmtD(d.maturity_on) : ''}${d.memo ? '\n' + esc(d.memo) : ''}</div></div>` })),
    ...historyItems(logs, fusDone),
  ].sort((a, b) => new Date(b.t) - new Date(a.t));

  if (my !== S.rid) return;
  view().innerHTML = `<div class="card">
      <div class="row wrap">${ulBadge(c.source)} ${gradeBadge(c.grade)} ${acctBadge(c.account_status)} <span class="muted">${esc(c.source || '')}</span>
        <button class="btn sm sec right" id="star">${c.starred ? '★ 관심' : '☆ 관심'}</button></div>
      <div class="two" style="margin-top:10px">
        <div><label style="margin-top:0">영업 단계</label><select id="stage">${STAGES.map((s) => `<option${s === c.stage ? ' selected' : ''}>${s}</option>`).join('')}</select></div>
        <div><label style="margin-top:0">담당</label><select id="asg">${memberOpts(c.assignee)}</select></div>
      </div>
      <div style="margin-top:10px">${phones.map(([l, p]) => `<a class="phone" href="${telHref(firstPhone(p))}" data-call="${c.id}"><div><div class="lbl">${l}</div><b>${esc(p)}</b></div><span class="call">전화</span></a>`).join('') || '<div class="muted">등록된 전화번호가 없습니다.</div>'}<div style="text-align:right"><button type="button" class="linkbtn" id="editph">전화번호 수정</button></div></div>
      <div class="btns"><button class="btn" id="log">＋ 통화·활동 기록</button><button class="btn acc" id="next">다음 연락 예약</button><button class="btn ok" id="deal">성사 기록</button></div>
      <div class="btns" style="margin-top:6px"><button class="btn sec" id="paste">미팅 녹취·정리 올리기</button><button class="btn sec" id="export">자료 내보내기</button></div>
      ${acts.length ? `<div class="muted" style="margin-top:8px">지금까지 ${actSummary(acts)}</div>` : ''}
    </div>
    ${fus.length ? `<div class="card next-box"><h3>다음 연락</h3>${fus.map((f) => `<div class="item"><div class="grow"><div class="t ${dueCls(f.due_at)}">${fmtDT(f.due_at)} (${rel(f.due_at)})</div><div class="d">${esc(f.note || '')} ${memberBadge(f.owner)}</div></div>
      <button class="btn sm sec" data-editfu="${f.id}">변경</button><button class="btn sm ok" data-donefu="${f.id}">완료</button></div>`).join('')}</div>` : ''}
    <div class="card"><h3>키맨 (법인·자금 담당자)<button class="btn sm sec right" id="keyman">${c.keyman ? '수정' : '입력'}</button></h3>
      ${c.keyman ? `<div class="b" style="white-space:pre-wrap">${esc(c.keyman)}</div>` : '<div class="muted">만난 담당자 이름·직함·직통번호를 적어 두면 다음 통화 때 바로 찾을 수 있습니다.</div>'}</div>
    ${customerCards(c, hold, holdOK)}
    ${csig.length ? `<div class="card"><h3>공시 신호<span class="cnt">DART 새 공시 · 최근 ${csig.length}건</span></h3>${csig.map((g) => sigRow(g, false)).join('')}</div>` : ''}
    ${ccp.length ? `<div class="card"><h3>전단채 추천<span class="cnt">밴드 · 최근 30일</span><a class="right" href="#/cp" style="font-size:13px">검토 화면</a></h3>${ccp.map((m) => `<div class="list-row"><div class="t">${esc(cpText(m.cp_items || {}))} ${m.status === 'proposed' ? '<span class="badge hk">제안함</span>' : ''}</div><div class="d">${esc(m.reasons || '')}</div></div>`).join('')}</div>` : ''}
    ${insightCard(c)}
    <div class="card"><h3>기록<span class="cnt">${acts.length ? `${acts.length}건 · 여러 번 추가 가능` : ''}</span></h3>${tl.length ? `<div class="tl">${tl.map((x) => x.html).join('')}</div>` : '<div class="muted">아직 기록이 없습니다. 통화·방문·미팅을 할 때마다 [＋ 통화·활동 기록]으로 계속 쌓으면 됩니다.</div>'}</div>
    <div class="card"><h3>메모</h3><textarea id="memo" placeholder="키맨, 관심사, 주의사항 등 (자동 저장)">${esc(c.memo || '')}</textarea></div>
    <div class="card"><h3>회사 정보<button class="btn sm sec right" id="edit">수정</button></h3><div class="kv">
      ${[['DART 대조', c.dart_check], ['대표자', c.ceo], ['DART 대표자', di?.ceo && nameSet(di.ceo) !== nameSet(c.ceo) ? `${di.ceo} (DART 기업개황 ${fmtD(di.at)} 기준, 앱 값과 다름)` : ''], ['대표 출신학교', c.ceo_school], ['경영형태', c.mgmt], ['업종', c.industry], ['기업형태', c.corp_form],
        ['종업원수', c.employees != null ? c.employees.toLocaleString() + '명' : ''], ['신용등급', c.credit],
        ['잠재고객 등록', c.pot_reg === 'Y' ? '당사 시스템에 이미 등록됨' : ''], ['주소', c.address ? `<a href="https://map.kakao.com/link/search/${encodeURIComponent(c.address)}" target="_blank" rel="noopener">${esc(c.address)}</a>` : ''],
        ['사업자번호', c.biz_no?.startsWith('M:') ? '' : c.biz_no], ['설립일', c.founded], ['홈페이지', !c.homepage ? '' : /^(https?:\/\/)?[\w가-힣-]+(\.[\w가-힣-]+)+(\/\S*)?$/.test(c.homepage.trim()) ? `<a href="${/^https?:/.test(c.homepage) ? '' : 'http://'}${esc(c.homepage.trim())}" target="_blank" rel="noopener">${esc(c.homepage)}</a>` : c.homepage],
        ['현금성자산', c.cash != null ? eok(c.cash) : ''], ['유동성금융자산', c.liq_fin != null ? eok(c.liq_fin) : ''], ['미처분잉여금', c.retained != null ? eok(c.retained) : ''], ['자산총계', c.assets != null ? eok(c.assets) : ''],
        ['매출액', c.revenue != null ? eok(c.revenue) : ''], ['순이익', c.net_income != null ? eok(c.net_income) : ''], ['__fin__', finTable(c.fin_hist)], ['최대주주', c.major_holder], ['투자상품', c.products],
        ['증권사거래', c.brokers], ['결산', settleText(c)], ['팩스', c.fax], ['DART 기업개황', di ? `<a href="${DART_CORP(c.corp_code)}" target="_blank" rel="noopener">${esc([di.cls, di.stock ? '종목 ' + di.stock : '', di.fiscal_month ? di.fiscal_month + ' 결산' : ''].filter(Boolean).join(' · ') || '보기')}</a> <span class="muted">${fmtD(di.at)} 확인</span>` : ''], ['DART', c.dart_url ? `<a href="${esc(c.dart_url)}" target="_blank" rel="noopener">${/사업보고서/.test(c.report || '') ? '사업보고서' : '감사보고서'} 원문</a>` : '']]
        .filter(([, v]) => v).map(([k, v]) => k === '__fin__' ? v : `<div class="k">${k}</div><div class="v">${String(v).startsWith('<a') ? v : esc(v)}</div>`).join('')}
    </div><div class="btns"><button class="btn sec" id="edit2">기업 정보 수정</button></div></div>`;

  const upd = async (patch, msg) => { must(await sb.from('companies').update(patch).eq('id', id)); if (msg) toast(msg); };
  $('#stage').onchange = (e) => upd({ stage: e.target.value }, '단계 변경');
  $('#asg').onchange = (e) => upd({ assignee: e.target.value || null }, '담당 변경');
  $('#star').onclick = async () => { await upd({ starred: !c.starred }); rerender(); };
  $('#memo').onblur = (e) => { if (e.target.value !== (c.memo || '')) { c.memo = e.target.value; upd({ memo: c.memo }, '메모 저장'); } };
  $('#log').onclick = () => openActivity(id);
  $('#next').onclick = () => openFollowup(id, null, c.assignee);
  $('#deal').onclick = () => openDeal(id, c.stage);
  $('#edit').onclick = () => openCompanyEdit(c);
  $('#edit2').onclick = () => openCompanyEdit(c);
  $('#editph').onclick = () => openCompanyEdit(c, 'phone');
  $$('[data-donefu]').forEach((b) => (b.onclick = async () => { must(await sb.from('followups').update({ done: true, done_at: new Date().toISOString() }).eq('id', b.dataset.donefu)); toast('완료'); rerender(); }));
  $$('[data-editfu]').forEach((b) => (b.onclick = () => openFollowup(id, fus.find((f) => f.id === +b.dataset.editfu))));
  $$('[data-delact]').forEach((b) => (b.onclick = () => { const x = acts.find((v) => v.id === +b.dataset.delact); delRecord('act', x.id, id, `${fmtDT(x.occurred_at)} · ${x.kind}${x.summary ? '\n' + x.summary.slice(0, 60) : ''}`); }));
  $$('[data-editact]').forEach((b) => (b.onclick = () => openActivity(id, { edit: acts.find((a) => a.id === +b.dataset.editact) })));
  $$('[data-editdeal]').forEach((b) => (b.onclick = () => openDeal(id, c.stage, deals.find((d) => d.id === +b.dataset.editdeal))));
  $('#keyman').onclick = () => openKeyman(c);
  $('#cardEd').onclick = () => openCard(c);
  $('#paste').onclick = () => openPaste(id);
  $('#export').onclick = () => exportReport(c, acts, [...fus, ...fusDone], hold);
  if (holdOK) $('#holdAdd').onclick = () => openHolding(id);
  $$('[data-edhold]').forEach((b) => (b.onclick = () => openHolding(id, hold.find((h) => h.id === +b.dataset.edhold))));
  $$('[data-deldeal]').forEach((b) => (b.onclick = () => { const x = deals.find((v) => v.id === +b.dataset.deldeal); delRecord('deal', x.id, id, `${fmtD(x.closed_on)} · ${x.kind}${x.product ? ' · ' + x.product : ''}`); }));
}

// 기록을 고치거나 지우면 '최근 접촉'을 실제 기록 기준으로 다시 맞춤
async function syncLast(companyId) {
  const r = must(await sb.from('activities').select('occurred_at').eq('company_id', companyId).order('occurred_at', { ascending: false }).limit(1));
  must(await sb.from('companies').update({ last_contact_at: r[0]?.occurred_at || null }).eq('id', companyId));
}
function actSummary(acts) {
  const n = (f) => acts.filter(f).length;
  const calls = n((a) => a.kind === '전화'), meets = n((a) => ['방문', '미팅'].includes(a.kind)), reach = n((a) => ['통화완료', '담당자 통화', '미팅 약속', '세미나 참석 확정', '자료 요청'].includes(a.outcome));
  return `접촉 ${acts.length}회 (전화 ${calls} · 방문/미팅 ${meets} · 연결 ${reach}) · 첫 접촉 ${fmtD(acts[acts.length - 1].occurred_at)}`;
}

// ───────── 키맨 ─────────
function openKeyman(c) {
  openSheet(`<h2>키맨 (법인·자금 담당자)</h2><div class="sub">${esc(c.name)}</div>
    <textarea id="km" style="min-height:120px" placeholder="예)&#10;김OO 재무팀장 02-000-0000 (자금 운용 결정권)&#10;이OO 대리 010-0000-0000 (실무, 이메일 자료 요청)">${esc(c.keyman || '')}</textarea>
    <div class="btns"><button class="btn sec" data-close>취소</button><button class="btn" id="save">저장</button></div>`, (p) => {
    $('#save', p).onclick = async () => {
      must(await sb.from('companies').update({ keyman: $('#km', p).value.trim() || null }).eq('id', c.id));
      toast('저장했습니다'); closeSheet(); rerender();
    };
  });
}

// ───────── 만남 준비 (신규사업·대화 주제) ─────────
const cleanName = (n) => String(n || '').replace(/\(주\)|㈜|주식회사|\(유\)|유한회사/g, '').trim();
// 쉼표(·대시)마다 줄바꿈 — 숫자 천단위 쉼표(공백 없음)는 그대로
const brk = (v) => esc(v).replace(/([,，])\s+/g, '$1<br>').replace(/\s+—\s+/g, '<br>— ');
// 실적 추이: "2025 매출 1,681억 · 영업익 32.8억 / 2024 …" → 연도별 표
// 결산 표시: 화면 수치의 결산기와 DART 최신 공시가 다르면 둘 다 표시
function settleText(c) {
  const fz = (c.fiscal || '').slice(0, 7), m = (c.report || '').match(/\((\d{4})\.(\d{2})\)/);
  if (c.report && m && fz && fz !== `${m[1]}-${m[2]}`) return `수치 기준 ${fz.replace('-', '.')} 결산 (당사DB) · DART 최신 공시: ${c.report}`;
  return c.report || (fz ? fz.replace('-', '.') + ' 결산' : '');
}
function finTable(h) {
  if (!h) return '';
  const num = (x) => (x == null ? null : parseFloat(x.replace(/,/g, '')));
  const rows = h.split('/').map((p) => {
    const y = p.match(/(\d{4})/), r = p.match(/매출\s*(-?[\d,.]+)억/), o = p.match(/영업익\s*(-?[\d,.]+)억/);
    return y ? { y: y[1], r: r && r[1], o: o && o[1] } : null;
  }).filter(Boolean);
  if (!rows.length) return `<div class="k">실적 추이</div><div class="v">${esc(h)}</div>`;
  const body = rows.map((x, i) => {
    const prev = rows[i + 1], a = num(x.r), once = (y) => rows.filter((z) => z.y === y).length === 1, b = prev && prev.y !== x.y && once(prev.y) && once(x.y) ? num(prev.r) : null;
    const g = a != null && b ? Math.round(((a - b) / Math.abs(b)) * 100) : null;
    const neg = num(x.o) < 0;
    return `<tr><td>${x.y}</td><td>${x.r ? esc(x.r) + '억' : '-'}${g != null ? ` <small class="${g < 0 ? 'dn' : 'up'}">${g > 0 ? '+' : ''}${g}%</small>` : ''}</td><td class="${neg ? 'dn' : ''}">${x.o ? esc(num(x.o) === 0 ? x.o.replace('-', '') : x.o) + '억' : '-'}</td></tr>`;
  }).join('');
  const dup = new Set(rows.map((x) => x.y)).size !== rows.length;
  return `<div class="fin"><div class="k" style="margin-bottom:4px">실적 추이</div><table><thead><tr><th>연도</th><th>매출 (전년비)</th><th>영업이익</th></tr></thead><tbody>${body}</tbody></table>${dup ? '<div class="muted" style="margin-top:4px">같은 연도가 2번 있는 것은 결산기 변경(1년 미만 사업연도)으로 보여 전년비를 계산하지 않았습니다.</div>' : ''}</div>`;
}
function insightCard(c) {
  const ins = c.insight || {};
  const q = encodeURIComponent(cleanName(c.name));
  const news = (ins.news || []).map((x) => `<li>${brk(x.t)}<div class="muted">${esc(x.src || '')}</div></li>`).join('');
  const topics = (ins.topics || []).map((x) => `<li><b>${esc(x.h)}</b><br>${brk(x.t)}</li>`).join('');
  return `<div class="card insight"><h3>만남 준비 · 자금담당자 대화 주제</h3>
    ${ins.biz ? `<div class="ins-h">주요 사업</div><div class="ins-b">${brk(ins.biz)}</div>` : ''}
    <div class="ins-h">신규사업·투자 동향 <span class="muted">(DART 공시 원문 발췌)</span></div>
    ${news ? `<ul class="ins-l">${news}</ul>` : `<div class="muted">${brk(ins.none || '공시 자료에서 신규사업 관련 내용을 찾지 못했습니다. 아래 뉴스 검색으로 최근 소식을 확인하고, 만나서 "요즘 새로 준비하시는 사업이 있으신지" 여쭤보세요.')}</div>`}
    ${topics ? `<div class="ins-h">대화 주제</div><ol class="ins-l">${topics}</ol>` : '<div class="muted">대화 주제 자료가 아직 없습니다.</div>'}
    <div class="btns"><a class="btn sec sm" href="https://search.naver.com/search.naver?where=news&sort=1&query=${q}" target="_blank" rel="noopener">최신 뉴스 검색</a>
      <a class="btn sec sm" href="https://search.naver.com/search.naver?where=news&sort=1&query=${q}+${encodeURIComponent('신사업 | 투자 | 신설')}" target="_blank" rel="noopener">신사업 뉴스</a>
      ${c.dart_url ? `<a class="btn sec sm" href="${esc(c.dart_url)}" target="_blank" rel="noopener">공시 원문</a>` : ''}</div>
    ${ins.asof ? `<div class="muted" style="margin-top:6px">${brk(ins.asof)}</div>` : ''}</div>`;
}

// 다음 연락 입력 블록 (활동 기록·예약 공용)
function nextBlock(due, owner, note = '', optional = true) {
  const d = due ? new Date(due) : null;
  return `<label>다음 연락${optional ? ' (선택)' : ''}</label>${chips('nx', NEXT, '')}
    <div class="two" style="margin-top:8px"><input type="date" id="nd" value="${d ? ymd(d) : ''}"><input type="time" id="nt" value="${d ? hm(d) : '10:00'}" step="600"></div>
    <div class="two" style="margin-top:8px"><input id="nn" placeholder="예약 메모 — 일정에 표시 (예: 대표님 출장 후 재연락)" value="${esc(note)}"><select id="no">${memberOpts(owner || S.me.user_id)}</select></div>
    <div class="muted" style="margin-top:6px">전날 저녁(17시 53분 목표)과 당일 아침(8시 23분 목표)에 푸시 알림이 갑니다.</div>`;
}
function bindNext(p) {
  $('[data-chips="nx"]', p).addEventListener('pick', (e) => {
    const code = e.detail, t = sod(); let d;
    if (/^\d+$/.test(code)) d = addDays(t, +code);
    else if (code === 'm1') { const y = t.getFullYear(), mo = t.getMonth() + 1; d = new Date(y, mo, Math.min(t.getDate(), new Date(y, mo + 1, 0).getDate())); } // 1/31 → 2/28
    else { const dow = t.getDay() || 7; d = addDays(addDays(t, 8 - dow), +code[1] - 1); }
    $('#nd', p).value = ymd(d);
  });
}
function readNext(p) {
  const d = $('#nd', p).value; if (!d) return null;
  return { due_at: new Date(`${d}T${$('#nt', p).value || '10:00'}`).toISOString(), note: $('#nn', p).value.trim() || null, owner: $('#no', p).value || null };
}

// ───────── 통화·활동 기록 ─────────
// 원터치 저장: 결과·다음 연락(영업일 기준)·단계를 한 번에
const QUICK = [
  { label: '부재중', out: '부재중', days: 1, note: '재통화' },
  { label: '자료 안내', out: '자료 요청', days: 2, note: '자료 확인 통화' },
  { label: '관심', out: '담당자 통화', days: 3, note: '후속 통화', stage: '관심' },
  { label: '거절', out: '관심없음/거절', days: 0, stage: '거절' },
];
// 오늘부터 영업일 n일 뒤 (토·일 건너뜀)
function bizDays(n) { let d = sod(); while (n > 0) { d = nextBizDay(addDays(d, 1)); n--; } return d; } // 토·일·고정 공휴일 건너뜀(음력 명절 제외)
async function openActivity(companyId, preset = {}) {
  if (preset.edit) return openActivityEdit(companyId, preset.edit);
  const c = must(await sb.from('companies').select('id,name,stage,assignee,district').eq('id', companyId).single());
  const at = preset.occurred_at ? new Date(preset.occurred_at) : new Date();
  openSheet(`<h2>통화·활동 기록</h2><div class="sub">${esc(c.name)} · 통화·방문할 때마다 새로 추가하세요</div>
    <div class="two"><div><label>일시</label><input type="date" id="ad" value="${ymd(at)}"></div><div><label>&nbsp;</label><input type="time" id="at" value="${hm(at)}"></div></div>
    <label>한 번에 저장 <span class="muted">(누르면 바로 저장 · 다음 연락 자동)</span></label>
    <div class="qrow">${QUICK.map((q, i) => `<button type="button" class="btn sec sm" data-quick="${i}">${q.label}</button>`).join('')}</div>
    <div class="muted" style="margin:4px 0 2px">자세히 남길 때는 아래를 채우고 저장</div>
    <label>유형</label>${chips('kind', KINDS, preset.kind || '전화')}
    <label>결과 <span class="muted">(다시 누르면 선택 해제)</span></label>${chips('out', OUTCOMES, '', false, true)}
    <label>통화 상대</label><input id="cp" placeholder="예: 김OO 재무팀장">
    <label>내용</label><textarea id="sm" placeholder="통화 내용, 고객 반응, 요청사항"></textarea>
    ${nextBlock(null, c.assignee)}
    <div id="vz" class="vz" hidden></div>
    <label>영업 단계</label><select id="st">${STAGES.map((s) => `<option${s === (c.stage === '미접촉' ? '접촉중' : c.stage) ? ' selected' : ''}>${s}</option>`).join('')}</select>
    <label style="display:flex;gap:8px;align-items:center;color:var(--ink)"><input type="checkbox" id="cl" checked style="width:auto"> 기존 연락 예약은 완료 처리</label>
    <div class="btns"><button class="btn sec" data-close>취소</button><button class="btn" id="save">저장</button></div>`, (p) => {
    bindNext(p);
    $('[data-chips="out"]', p).addEventListener('pick', (e) => {
      const map = { '미팅 약속': '관심', '세미나 참석 확정': '세미나초대', '관심없음/거절': '거절' };
      if (map[e.detail]) $('#st', p).value = map[e.detail];
      if (['부재중', '재연락 요청'].includes(e.detail) && !$('#nd', p).value) $('[data-chips="nx"] [data-v="1"]', p).click();
      if (e.detail === '미팅 약속') { if (!$('#nn', p).value) $('#nn', p).value = '방문 미팅'; showVisitDays(p, c); } else $('#vz', p).hidden = true;
    });
    $$('[data-quick]', p).forEach((b) => (b.onclick = () => {
      const q = QUICK[+b.dataset.quick];
      const oc = $(`[data-chips="out"] [data-v="${q.out}"]`, p);
      if (oc && !oc.classList.contains('on')) oc.click();
      $('#nd', p).value = q.days ? ymd(bizDays(q.days)) : '';
      $('#nt', p).value = '10:00';
      if (q.days) $('#nn', p).value = q.note;
      $('#st', p).value = q.stage || (c.stage === '미접촉' ? '접촉중' : c.stage);
      $$('[data-quick]', p).forEach((x) => (x.disabled = true));
      $('#save', p).click();
    }));
    $('#save', p).onclick = async () => {
      const btn = $('#save', p); btn.disabled = true;
      try {
        must(await sb.from('activities').insert({
          company_id: companyId, kind: chipVal(p, 'kind') || '전화', outcome: chipVal(p, 'out') || null,
          occurred_at: new Date(`${$('#ad', p).value}T${$('#at', p).value || '00:00'}`).toISOString(),
          contact_person: $('#cp', p).value.trim() || null, summary: $('#sm', p).value.trim() || null,
        }));
        if ($('#cl', p).checked) must(await sb.from('followups').update({ done: true, done_at: new Date().toISOString() }).eq('company_id', companyId).eq('done', false));
        const nx = readNext(p);
        if (nx) must(await sb.from('followups').insert({ company_id: companyId, ...nx }));
        const patch = { stage: $('#st', p).value };
        if (!c.assignee) patch.assignee = S.me.user_id;
        must(await sb.from('companies').update(patch).eq('id', companyId));
        toast(nx ? `저장 · 다음 연락 ${fmtDT(nx.due_at)}` : '저장했습니다');
        closeSheet(); rerender();
      } catch { btn.disabled = false; $$('[data-quick]', p).forEach((x) => (x.disabled = false)); }
    };
  });
}

// 미팅 약속: 같은 권역에 이미 잡힌 방문일을 보여 주고 그날로 묶기
async function showVisitDays(p, c) {
  const box = $('#vz', p), z = zoneOf(c.district);
  const vs = (await upcomingVisits(15)).filter((v) => v.company_id !== c.id && z && zoneOf(v.companies?.district) === z);
  const by = {};
  vs.forEach((v) => { const d = ymd(new Date(v.due_at)); (by[d] ||= []).push(v); });
  const ks = Object.keys(by).sort().filter((d) => dayDiff(d) >= 1);
  box.innerHTML = ks.length ? `<div class="muted">같은 ${esc(z)} 권역 방문 예정일 — 누르면 그날로 잡힙니다</div><div class="zchips">${ks.map((d) =>
      `<button type="button" class="chip" data-vd="${d}">${fmtD(d).slice(5)} · ${by[d].map((v) => esc(v.companies?.name || '')).join(' · ')}</button>`).join('')}</div>`
    : `<div class="muted">${z ? `${esc(z)} 권역에 잡힌 방문이 아직 없습니다` : '권역 정보가 없습니다'} — 날짜를 직접 고르세요</div>`;
  box.hidden = false;
  $$('[data-vd]', box).forEach((b) => (b.onclick = () => { $('#nd', p).value = b.dataset.vd; $$('[data-vd]', box).forEach((x) => x.classList.toggle('on', x === b)); }));
}

// 기존 기록 수정 + 내용 덧붙이기
function openActivityEdit(companyId, a) {
  const at = new Date(a.occurred_at);
  openSheet(`<h2>기록 수정·추가</h2><div class="sub">${fmtDT(a.occurred_at)} 기록 ${memberBadge(a.user_id)}</div>
    <div class="two"><div><label>일시</label><input type="date" id="ad" value="${ymd(at)}"></div><div><label>&nbsp;</label><input type="time" id="at" value="${hm(at)}"></div></div>
    <label>유형</label>${chips('kind', KINDS, a.kind)}
    <label>결과 <span class="muted">(다시 누르면 선택 해제)</span></label>${chips('out', OUTCOMES, a.outcome || '', false, true)}
    <label>통화 상대</label><input id="cp" value="${esc(a.contact_person || '')}" placeholder="예: 김OO 재무팀장">
    <label>내용 (직접 고칠 수 있습니다)</label><textarea id="sm">${esc(a.summary || '')}</textarea>
    <label>덧붙일 내용 (저장하면 오늘 날짜와 함께 아래에 추가)</label><textarea id="ad2" style="min-height:70px" placeholder="예: 오후에 재무팀장이 회신 — 다음 주 미팅 가능"></textarea>
    <div class="btns"><button class="btn sec" data-close>취소</button><button class="btn" id="save">저장</button></div>
    <div style="text-align:center;margin-top:10px"><button class="linkbtn" data-delrec="act" data-id="${a.id}" data-cid="${companyId}" data-what="${esc(`${fmtDT(a.occurred_at)} · ${a.kind}`)}">이 기록 삭제</button></div>`, (p) => {
    $('#save', p).onclick = async () => {
      const add = $('#ad2', p).value.trim();
      let summary = $('#sm', p).value.trim();
      if (add) summary = (summary ? summary + '\n' : '') + `[${fmtDT(new Date())} 추가] ${add}`;
      must(await sb.from('activities').update({
        kind: chipVal(p, 'kind') || a.kind, outcome: chipVal(p, 'out') || null,
        occurred_at: new Date(`${$('#ad', p).value}T${$('#at', p).value || '00:00'}`).toISOString(),
        contact_person: $('#cp', p).value.trim() || null, summary: summary || null,
      }).eq('id', a.id));
      await syncLast(companyId);
      toast('수정했습니다'); closeSheet(); rerender();
    };
  });
}

// ───────── 다음 연락 예약 ─────────
function openFollowup(companyId, fu = null, owner = null) {
  openSheet(`<h2>${fu ? '연락 예약 변경' : '다음 연락 예약'}</h2>${nextBlock(fu?.due_at, fu ? fu.owner : owner, fu?.note || '', false)}
    <div class="btns">${fu ? '<button class="btn warn" id="del">예약 삭제</button><button class="btn ok" id="done">완료</button>' : '<button class="btn sec" data-close>취소</button>'}<button class="btn" id="save">저장</button></div>
    ${fu ? '<div class="muted" style="margin-top:8px">예약 메모를 지우고 저장하면 일정·오늘 화면에서도 사라집니다. 회사 메모와는 따로 저장됩니다.</div>' : ''}`, (p) => {
    bindNext(p);
    $('#save', p).onclick = async () => {
      const nx = readNext(p); if (!nx) { toast('날짜를 골라 주세요'); return; }
      if (fu) must(await sb.from('followups').update(nx).eq('id', fu.id));
      else must(await sb.from('followups').insert({ company_id: companyId, ...nx }));
      toast(`예약: ${fmtDT(nx.due_at)}`); closeSheet(); rerender();
    };
    if (fu) $('#done', p).onclick = async () => {
      must(await sb.from('followups').update({ done: true, done_at: new Date().toISOString() }).eq('id', fu.id));
      toast('완료 처리했습니다'); closeSheet(); rerender();
    };
    if (fu) $('#del', p).onclick = () => delRecord('fu', fu.id, companyId, `${fmtDT(fu.due_at)} 연락 예약${fu.note ? ' · ' + fu.note : ''}`);
  });
}

// ───────── 성사 기록 ─────────
function openDeal(companyId, stage, ed = null) {
  const ps = String(ed?.product || '').split(', ').filter(Boolean);
  const known = ps.filter((x) => PRODUCTS.includes(x)), extra0 = ps.filter((x) => !PRODUCTS.includes(x)).join(', ');
  openSheet(`<h2>${ed ? '성사 기록 수정' : '성사 기록'}</h2>
    <label>구분</label>${chips('dk', DEAL_KINDS, ed?.kind || '계좌개설')}
    <label>상품</label>${chips('pr', PRODUCTS, known, true)}<input id="pr2" placeholder="상품명 직접 입력 (예: 국고채 3년물)" style="margin-top:8px" value="${esc(extra0)}">
    <div class="two"><div><label>금액 (만원)</label><input id="am" type="number" inputmode="numeric" placeholder="예: 50000 = 5억" value="${ed?.amount ?? ''}"></div><div><label>일자</label><input id="dd" type="date" value="${ed?.closed_on || ymd(new Date())}"></div></div>
    <div id="amv" class="muted">${ed?.amount ? man(ed.amount) : ''}</div>
    <label>만기일 (있으면 — 만기 7일 전·전날 알림)</label><input id="mt" type="date" value="${ed?.maturity_on || ''}">
    <label>메모</label><textarea id="mm" style="min-height:64px" placeholder="계좌번호·주민번호 등 개인정보는 적지 마세요">${esc(ed?.memo || '')}</textarea>
    <div class="btns"><button class="btn sec" data-close>취소</button><button class="btn ok" id="save">저장</button></div>`, (p) => {
    $('#am', p).oninput = (e) => ($('#amv', p).textContent = man(e.target.value));
    $('#save', p).onclick = async () => {
      const kind = chipVal(p, 'dk') || '기타';
      const prods = chipVal(p, 'pr'), extra = $('#pr2', p).value.trim();
      const row = {
        kind, product: [...prods, extra].filter(Boolean).join(', ') || null,
        amount: $('#am', p).value ? +$('#am', p).value : null, closed_on: $('#dd', p).value, maturity_on: $('#mt', p).value || null,
        memo: $('#mm', p).value.trim() || null,
      };
      if (ed) { must(await sb.from('deals').update(row).eq('id', ed.id)); toast('수정했습니다'); closeSheet(); rerender(); return; }
      must(await sb.from('deals').insert({ company_id: companyId, ...row }));
      const target = kind === '계좌개설' ? '계좌개설' : kind === '기타' ? null : '상품가입';
      if (target && STAGES.indexOf(stage) < STAGES.indexOf(target) || ['보류', '거절'].includes(stage) && target)
        must(await sb.from('companies').update({ stage: target }).eq('id', companyId));
      toast('성사 기록 저장 🎉'); closeSheet(); rerender();
    };
  });
}

// ───────── 기업 추가·수정 ─────────
// 회사 정보 수정 (잘못된 내용·전화번호 고치기). 바뀐 칸만 저장합니다.
const EDIT_GROUPS = [
  ['연락처', [['phone', '대표번호', 'tel'], ['direct_phone', '직통번호', 'tel'], ['phone2', '당사DB 번호', 'tel'], ['fax', '팩스', 'tel']]],
  ['기본 정보', [['name', '회사명 *'], ['ceo', '대표자'], ['ceo_school', '대표 출신학교'], ['industry', '업종'], ['corp_form', '기업형태'], ['employees', '종업원수(명)', 'int'],
    ['address', '주소'], ['biz_no', '사업자번호'], ['founded', '설립일'], ['homepage', '홈페이지']]],
  ['재무 (억원)', [['cash', '현금성자산', 'num'], ['liq_fin', '유동성금융자산', 'num'], ['retained', '미처분잉여금', 'num'], ['assets', '자산총계', 'num'],
    ['revenue', '매출액', 'num'], ['op_income', '영업이익', 'num'], ['net_income', '순이익', 'num']]],
  ['거래 정보', [['major_holder', '최대주주'], ['products', '투자상품'], ['brokers', '증권사거래']]],
];
const ACCTS = ['계좌없음', '계좌없음(추정)', '대조필요', '계좌보유'];
function openCompanyEdit(c, focus) {
  const field = ([k, l, t]) => `<label>${l}</label><input data-k="${k}" data-t="${t || ''}" value="${esc(c?.[k] ?? '')}"${t === 'tel' ? ' type="tel"' : t ? ' inputmode="decimal"' : ''}>`;
  const groups = c ? EDIT_GROUPS : EDIT_GROUPS.slice(0, 2);
  openSheet(`<h2>${c ? '기업 정보 수정' : '기업 직접 추가'}</h2><div class="sub">${c ? '잘못된 내용이나 전화번호를 고친 뒤 [저장]을 누르세요.<br>바뀐 칸만 저장됩니다.' : '현장에서 찾은 회사를 바로 등록합니다.'}</div>
    ${groups.map(([g, fs]) => `<h3 style="margin-top:16px">${g}</h3>${fs.map(field).join('')}${g === '기본 정보' ? `<label>계좌 여부</label><select data-k="account_status">${['', ...ACCTS, ...(c?.account_status && !ACCTS.includes(c.account_status) ? [c.account_status] : [])]
      .map((v) => `<option value="${esc(v)}"${(c?.account_status || '') === v ? ' selected' : ''}>${esc(v || '미확인')}</option>`).join('')}</select>` : ''}`).join('')}
    ${c ? '' : `<label>메모</label><textarea data-k="memo"></textarea>`}
    <div class="btns"><button class="btn sec" data-close>취소</button><button class="btn" id="save">저장</button></div>
    ${c ? '<div style="text-align:center;margin-top:22px"><button type="button" class="linkbtn" id="delc">이 기업을 목록에서 완전히 지우기</button></div>' : ''}`, (p) => {
    if (focus) { const el = $(`[data-k="${focus}"]`, p); if (el) { el.scrollIntoView({ block: 'center' }); el.focus(); } }
    $('#save', p).onclick = async () => {
      const o = {};
      for (const i of $$('[data-k]', p)) {
        const k = i.dataset.k, t = i.dataset.t; let v = i.value.trim();
        if (v === '') v = null;
        else if (t === 'num' || t === 'int') {
          const n = Number(v.replace(/[,\s억명원]/g, ''));
          if (!Number.isFinite(n)) { toast(`${i.previousElementSibling.textContent}: 숫자로 입력해 주세요`); i.focus(); return; }
          v = t === 'int' ? Math.round(n) : n;
        }
        if (!c || String(c[k] ?? '') !== String(v ?? '')) o[k] = v;
      }
      if (c && !Object.keys(o).length) { toast('바뀐 내용이 없습니다'); return; }
      if (!c && !o.name) { toast('회사명을 입력해 주세요'); return; }
      if (c && 'name' in o && !o.name) { toast('회사명은 비울 수 없습니다'); return; }
      if (o.biz_no) o.biz_no = fmtBiz(o.biz_no);
      if (o.address) { const rg = regionOf(o.address); if (rg.region) Object.assign(o, rg); }
      const btn = $('#save', p); btn.disabled = true;
      try {
        if (c) { must(await sb.from('companies').update(o).eq('id', c.id)); S.districts = []; closeSheet(); toast(`${Object.keys(o).length}개 항목을 수정했습니다`); rerender(); }
        else {
          const r = must(await sb.from('companies').insert({ ...o, source: '직접 추가', assignee: S.me.user_id }).select('id').single());
          S.districts = []; closeSheet(); location.hash = `#/c/${r.id}`;
        }
      } catch { btn.disabled = false; }
    };
    // 삭제는 실수 방지를 위해 회사명을 그대로 입력해야만 진행
    if (c) $('#delc', p).onclick = async () => {
      const tr = await trashReady();
      const typed = prompt(`정말 지우려면 회사명을 그대로 입력하세요.\n기록·성사·일정도 함께 지워집니다.\n${tr ? '30일 동안 휴지통(설정 → 휴지통)에서 복구할 수 있습니다.' : '되돌릴 수 없습니다.'}\n\n${c.name}`);
      if (typed == null) return;
      if (typed.trim() !== c.name.trim()) { toast('회사명이 달라 지우지 않았습니다'); return; }
      must(await sb.from('companies').delete().eq('id', c.id)); S.districts = []; closeSheet(); location.hash = '#/list';
      if (tr) toastUndo('기업을 삭제했습니다', async () => { if (!(await restoreLatest('companies', c.id))) return false; S.districts = []; location.hash = `#/c/${c.id}`; return true; });
      else toast('삭제했습니다');
    };
  });
}
const fmtBiz = (v) => { const d = String(v).replace(/\D/g, ''); return d.length === 10 ? `${d.slice(0, 3)}-${d.slice(3, 5)}-${d.slice(5)}` : String(v).trim(); };
function regionOf(addr) {
  const a = String(addr || '');
  let m;
  if ((m = a.match(/^(서울특별시|서울)\s+(\S+구)/))) return { region: '서울', district: m[2] };
  if ((m = a.match(/^(서울특별시|서울)\s+(\S+)/))) return { region: '서울', district: /구$/.test(m[2]) ? m[2] : (/동$/.test(m[2]) ? null : m[2] + '구') };
  if (/창원시/.test(a)) return { region: '창원', district: (a.match(/창원시\s*(\S+구)/) || [])[1] || null };
  if ((m = a.match(/^울산(?:광역시)?\s+(\S+[구군])/))) return { region: '울산', district: m[1] };
  if ((m = a.match(/창원시\s*(\S+구)/))) return { region: '창원', district: m[1] };
  if ((m = a.match(/^(\S+?)(특별시|광역시|특별자치시|특별자치도|도)?\s+(\S+[시군구])/))) return { region: m[1].replace(/(특별시|광역시|특별자치시|특별자치도)$/, ''), district: m[3] };
  return {};
}

// ───────── 일정 ─────────
// 일정: 일·주·월 캘린더 (12/30 사용자: "일정은 캘린더로, 일·주 선택 가능하게")
async function renderPlan() {
  const my = S.rid;
  setTitle('일정', `<button id="mine">${S.planMine ? '내 일정' : '전체 일정'} ▾</button>`);
  $('#mine').onclick = () => { S.planMine = !S.planMine; rerender(); };
  const mode = S.planView ||= localStorage.getItem('yn_planview') || 'week';
  const cur = sod(S.planDate ? new Date(S.planDate + 'T00:00:00') : new Date()), today = sod();
  const wkStart = (d) => addDays(d, -((d.getDay() + 6) % 7)); // 월요일 시작
  let start, end;
  if (mode === 'month') { start = wkStart(new Date(cur.getFullYear(), cur.getMonth(), 1)); end = addDays(wkStart(new Date(cur.getFullYear(), cur.getMonth() + 1, 0)), 7); }
  else { start = wkStart(cur); end = addDays(start, 7); } // 일 보기도 주 띠의 건수를 위해 한 주를 읽음
  const sel = 'id,due_at,note,owner,company_id,companies(id,name,phone,direct_phone,grade,stage)';
  const mine = (q) => (S.planMine ? q.eq('owner', S.me.user_id) : q);
  const [fu, over] = await Promise.all([
    mine(sb.from('followups').select(sel).eq('done', false).gte('due_at', start.toISOString()).lt('due_at', end.toISOString()).order('due_at')).then(must),
    mine(sb.from('followups').select(sel).eq('done', false).lt('due_at', today.toISOString()).order('due_at')).then(must),
  ]);
  if (my !== S.rid) return;
  const by = {}; fu.forEach((f) => (by[ymd(new Date(f.due_at))] ||= []).push(f));
  const WD = ['일', '월', '화', '수', '목', '금', '토'];
  const md = (d) => `${d.getMonth() + 1}/${d.getDate()}`;
  const item = (f, showDay) => {
    const c = f.companies || {}, p = firstPhone(c.direct_phone || c.phone);
    return `<div class="item"><div class="grow"><a class="t" href="#/c/${c.id}">${esc(c.name || '')}</a> ${stageBadge(c.stage)} ${memberBadge(f.owner)}<div class="d">${showDay ? fmtDT(f.due_at) : hm(new Date(f.due_at))}${f.note ? ' · ' + esc(f.note) : ''}</div></div>
      ${p ? `<a class="btn sm ok" href="${telHref(p)}" data-call="${c.id}">전화</a>` : ''}<button class="btn sm sec" data-log="${c.id}">기록</button><button class="btn sm sec" data-editrec="fu" data-id="${f.id}">수정</button></div>`;
  };
  const cls = (d) => [ymd(d) === ymd(today) ? 'today' : '', mode === 'day' && ymd(d) === ymd(cur) ? 'on' : '', d.getDay() === 0 ? 'sun' : d.getDay() === 6 ? 'sat' : ''].filter(Boolean).join(' ');
  const strip = (s0) => `<div class="cal-wk">${[...Array(7)].map((_, i) => { const d = addDays(s0, i), n = (by[ymd(d)] || []).length;
    return `<button class="cal-d ${cls(d)}" data-d="${ymd(d)}"><span>${WD[d.getDay()]}</span><b>${d.getDate()}</b><i>${n ? n + '건' : ''}</i></button>`; }).join('')}</div>`;
  const title = mode === 'day' ? `${cur.getFullYear()}. ${md(cur)}(${WD[cur.getDay()]})` : mode === 'week' ? `${start.getFullYear()}. ${md(start)} ~ ${md(addDays(start, 6))}` : `${cur.getFullYear()}년 ${cur.getMonth() + 1}월`;
  let body;
  if (mode === 'day') {
    const L = by[ymd(cur)] || [];
    body = `<div class="card">${strip(wkStart(cur))}</div><div class="card"><h3>${md(cur)}(${WD[cur.getDay()]}) · ${rel(ymd(cur))}<span class="cnt">${L.length}건</span></h3>${L.length ? L.map((f) => item(f)).join('') : '<div class="empty">이날 예약된 연락이 없습니다.</div>'}</div>`;
  } else if (mode === 'week') {
    const days = [...Array(7)].map((_, i) => addDays(start, i)).filter((d) => (by[ymd(d)] || []).length);
    body = `<div class="card">${strip(start)}</div><div class="card">${days.length ? days.map((d) => `<div class="date-h">${md(d)}(${WD[d.getDay()]}) · ${rel(ymd(d))}</div>${by[ymd(d)].map((f) => item(f)).join('')}`).join('') : '<div class="empty">이번 주에 예약된 연락이 없습니다.</div>'}</div>`;
  } else {
    const n = Math.round((end - start) / 864e5);
    body = `<div class="card"><div class="cal-m">${['월', '화', '수', '목', '금', '토', '일'].map((w) => `<div class="cal-h">${w}</div>`).join('')}${[...Array(n)].map((_, i) => { const d = addDays(start, i), L = by[ymd(d)] || [];
      return `<button class="cal-c ${cls(d)}${d.getMonth() !== cur.getMonth() ? ' out' : ''}" data-d="${ymd(d)}"><b>${d.getDate()}</b>${L.length ? `<i>${L.length}</i>` : ''}</button>`; }).join('')}</div>
      <div class="muted" style="margin-top:6px">날짜를 누르면 그날 일정을 봅니다.</div></div>`;
  }
  view().innerHTML = `<div class="card"><div class="row" style="gap:6px"><div class="seg">${[['day', '일'], ['week', '주'], ['month', '월']].map(([k, t]) => `<button data-mode="${k}" class="${mode === k ? 'on' : ''}">${t}</button>`).join('')}</div>
      <div class="grow" style="text-align:center;font-weight:600">${title}</div></div>
      <div class="row" style="gap:6px;margin-top:8px"><button class="btn sm sec" id="pprev">◀</button><button class="btn sm sec grow" id="ptoday">오늘</button><button class="btn sm sec" id="pnext">▶</button></div></div>
    ${over.length ? `<details class="card"><summary><span class="due-over">기한 지난 연락 ${over.length}건</span></summary>${over.map((f) => item(f, true)).join('')}</details>` : ''}${body}`;
  const go = (d) => { S.planDate = ymd(d); rerender(); };
  const setMode = (m) => { S.planView = m; localStorage.setItem('yn_planview', m); };
  const step = mode === 'day' ? 1 : mode === 'week' ? 7 : 0;
  $('#pprev').onclick = () => go(step ? addDays(cur, -step) : new Date(cur.getFullYear(), cur.getMonth() - 1, 1));
  $('#pnext').onclick = () => go(step ? addDays(cur, step) : new Date(cur.getFullYear(), cur.getMonth() + 1, 1));
  $('#ptoday').onclick = () => go(today);
  $$('[data-mode]').forEach((b) => (b.onclick = () => { setMode(b.dataset.mode); rerender(); }));
  $$('[data-d]').forEach((b) => (b.onclick = () => { setMode('day'); go(new Date(b.dataset.d + 'T00:00:00')); }));
  $$('[data-log]').forEach((b) => (b.onclick = () => openActivity(+b.dataset.log)));
}

// ───────── 성과 ─────────
async function fetchAssigned() {
  const out = [];
  for (let i = 0; ; i += 1000) {
    const d = must(await sb.from('companies').select('id,name,assignee,stage,last_contact_at,next_at').not('assignee', 'is', null).order('id').range(i, i + 999));
    out.push(...d); if (d.length < 1000) break;
  }
  return out;
}
function dashCard(m, d) {
  const now = new Date(), ym = ymd(now).slice(0, 7), monday = addDays(sod(), -((now.getDay() + 6) % 7));
  const cos = d.cos.filter((c) => c.assignee === m.user_id);
  const acts = d.acts.filter((a) => a.user_id === m.user_id);
  const wk = acts.filter((a) => new Date(a.occurred_at) >= monday), mo = acts.filter((a) => ymd(new Date(a.occurred_at)).startsWith(ym));
  const calls = mo.filter((a) => a.kind === '전화'), reached = calls.filter((a) => ['통화완료', '담당자 통화', '미팅 약속', '세미나 참석 확정', '자료 요청'].includes(a.outcome));
  const meets = mo.filter(isMeet), u = m.user_id, W0 = monday.toISOString(), M0 = ym + '-01', M0i = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
  const fu = d.fus.filter((f) => f.owner === m.user_id), over = fu.filter((f) => dayDiff(f.due_at) < 0).length, today = fu.filter((f) => dayDiff(f.due_at) === 0).length;
  const dl = d.deals.filter((x) => x.user_id === m.user_id), dlm = dl.filter((x) => x.closed_on.startsWith(ym));
  const k = (arr, kind) => arr.filter((x) => x.kind === kind).length, amt = (arr) => arr.reduce((a, x) => a + (+x.amount || 0), 0);
  const sc = Object.fromEntries(STAGES.map((s) => [s, cos.filter((c) => c.stage === s).length])), tot = cos.length || 1;
  const days = [...Array(7)].map((_, i) => { const day = addDays(sod(), i - 6); return { day, n: acts.filter((a) => sod(new Date(a.occurred_at)).getTime() === day.getTime()).length }; });
  const mx = Math.max(1, ...days.map((x) => x.n));
  const warm = ['관심', '세미나초대', '세미나참석', '계좌개설', '상품가입', '관리중'];
  const stale = cos.filter((c) => warm.includes(c.stage) && !c.next_at && (!c.last_contact_at || dayDiff(c.last_contact_at) <= -21))
    .sort((a, b) => (a.last_contact_at || '') < (b.last_contact_at || '') ? -1 : 1).slice(0, 5);
  return `<div class="card dash-m"><h3>${memberBadge(m.user_id)} ${esc(m.name)}<span class="cnt">담당 ${cos.length.toLocaleString()}개사</span></h3>
    <div class="stats">
      <div class="stat"${drill({ t: 'f', u, to: addDays(sod(), 1).toISOString(), title: `${m.name} 오늘 연락 예정${over ? ' (지난 것 포함)' : ''}` })}><b class="${over ? 'due-over' : ''}">${today}${over ? `<small>+${over}</small>` : ''}</b><span>오늘 연락${over ? ' (+지남)' : ''}</span></div>
      <div class="stat"${drill({ t: 'a', u, f: W0, title: `${m.name} 이번 주 활동` })}><b>${wk.length}</b><span>이번 주 활동</span></div>
      <div class="stat"${drill({ t: 'a', u, f: M0i, title: `${m.name} 이번 달 활동` })}><b>${mo.length}</b><span>이번 달 활동</span></div>
      <div class="stat"${drill({ t: 'a', u, f: M0i, k: ['전화'], title: `${m.name} 이번 달 전화` })}><b>${calls.length ? Math.round(reached.length / calls.length * 100) + '%' : '-'}</b><span>통화 연결률(월)</span></div>
      <div class="stat"${drill({ t: 'a', u, f: M0i, m: 1, title: `${m.name} 이번 달 미팅·방문` })}><b>${meets.length}</b><span>미팅(월)</span></div>
      <div class="stat"${drill({ t: 'd', u, f: M0, k: ['계좌개설', '상품가입'], title: `${m.name} 이번 달 계좌개설·상품가입` })}><b>${k(dlm, '계좌개설')}/${k(dlm, '상품가입')}</b><span>계좌/상품(월)</span></div>
    </div>
    <div class="muted" style="margin:8px 0 2px">누적 계좌 ${k(dl, '계좌개설')} · 상품 ${k(dl, '상품가입')} · 금액 ${man(amt(dl)) || '0원'} (이번 달 ${man(amt(dlm)) || '0원'})</div>
    <div class="ins-h">최근 7일 활동 <span class="muted">(막대를 누르면 그날 목록)</span></div>
    <div class="spark">${days.map((x) => `<div${drill({ t: 'a', u, f: x.day.toISOString(), to: addDays(x.day, 1).toISOString(), title: `${m.name} ${fmtD(x.day)} 활동` })}><span style="height:${Math.round(x.n / mx * 100)}%"></span><b>${x.n || ''}</b><i>${DOW[x.day.getDay()]}</i></div>`).join('')}</div>
    <div class="ins-h">담당 기업 단계</div>
    <div class="bars">${STAGES.filter((s) => sc[s]).map((s) => `<div class="bar"><span>${s}</span><span class="track"><span class="fill" style="display:block;width:${Math.max(sc[s] / tot * 100, 1.5)}%"></span></span><span class="muted" style="text-align:right">${sc[s].toLocaleString()}</span></div>`).join('') || '<div class="muted">담당 기업이 없습니다. 기업 탭에서 [담당 일괄지정]을 해 주세요.</div>'}</div>
    ${stale.length ? `<div class="ins-h">챙겨야 할 곳 <span class="muted">(관심 이상·3주 이상 연락 없음·예약 없음)</span></div>${stale.map((c) => `<a class="list-row" href="#/c/${c.id}"><div class="t">${esc(c.name)} ${stageBadge(c.stage)}</div><div class="d">${c.last_contact_at ? '마지막 접촉 ' + fmtD(c.last_contact_at) + ' (' + rel(c.last_contact_at) + ')' : '접촉 기록 없음'}</div></a>`).join('')}` : ''}
  </div>`;
}
async function renderDeals() {
  const my = S.rid;
  setTitle('대시보드');
  const now = new Date(), since = new Date(Math.min(addDays(sod(), -35).getTime(), new Date(now.getFullYear(), now.getMonth(), 1).getTime()));
  const [deals, acts, fus, cos, actHtml] = await Promise.all([
    sb.from('deals').select('*,companies(id,name)').order('closed_on', { ascending: false }).limit(1000).then(must),
    sb.from('activities').select('user_id,kind,outcome,occurred_at').gte('occurred_at', since.toISOString()).limit(5000).then(must),
    sb.from('followups').select('owner,due_at').eq('done', false).then(must),
    fetchAssigned(), activityCards(),
  ]);
  const dash = S.members.map((m) => dashCard(m, { deals, acts, fus, cos })).join('');
  const ym = ymd(now).slice(0, 7);
  const sum = (arr, k) => arr.filter((d) => d.kind === k);
  const month = deals.filter((d) => d.closed_on.startsWith(ym));
  const byMember = S.members.map((m) => {
    const mine = deals.filter((d) => d.user_id === m.user_id);
    return `<div class="stat"><b>${sum(mine, '계좌개설').length} / ${sum(mine, '상품가입').length}</b><span>${esc(m.name)} 계좌/상품</span></div>`;
  }).join('');
  const amt = (arr) => arr.reduce((a, d) => a + (+d.amount || 0), 0);
  const mats = deals.filter((d) => d.maturity_on && dayDiff(d.maturity_on) >= 0 && dayDiff(d.maturity_on) <= 60).sort((a, b) => (a.maturity_on < b.maturity_on ? -1 : 1));
  const list = deals.filter((d) => !S.dealKind || d.kind === S.dealKind);
  if (my !== S.rid) return;
  view().innerHTML = actHtml + `<div class="dash">${dash}</div><div class="card"><h3>팀 전체 성과 (누적)</h3><div class="stats">
      <div class="stat"><b>${sum(deals, '계좌개설').length}</b><span>계좌개설</span></div>
      <div class="stat"><b>${sum(deals, '상품가입').length}</b><span>상품가입</span></div>
      <div class="stat"><b style="font-size:15px">${man(amt(deals)) || '0원'}</b><span>누적 금액</span></div></div>
      <h3 style="margin-top:14px">이번 달</h3><div class="stats">
      <div class="stat"><b>${sum(month, '계좌개설').length}</b><span>계좌개설</span></div>
      <div class="stat"><b>${sum(month, '상품가입').length}</b><span>상품가입</span></div>
      <div class="stat"><b style="font-size:15px">${man(amt(month)) || '0원'}</b><span>금액</span></div></div>
      ${S.members.length > 1 ? `<h3 style="margin-top:14px">담당별 (누적)</h3><div class="stats" style="grid-template-columns:1fr 1fr">${byMember}</div>` : ''}</div>
    ${mats.length ? `<div class="card"><h3>만기 예정 (60일)</h3>${mats.map((d) => `<a class="list-row" href="#/c/${d.company_id}"><div class="t">${esc(d.companies?.name)} <span class="${dayDiff(d.maturity_on) <= 7 ? 'due-today' : ''}">D-${dayDiff(d.maturity_on)}</span></div><div class="d">${fmtD(d.maturity_on)} · ${esc(d.product || d.kind)}${d.amount ? ' · ' + man(d.amount) : ''}</div></a>`).join('')}</div>` : ''}
    <div class="card"><div class="row" style="margin-bottom:6px">${chips('dkf', [['전체', ''], ...DEAL_KINDS.map((k) => [k, k])], S.dealKind)}</div>
      ${list.length ? list.map((d) => `<a class="list-row" href="#/c/${d.company_id}"><div class="row"><div class="grow t">${esc(d.companies?.name)}</div><span class="badge s5">${esc(d.kind)}</span> ${memberBadge(d.user_id)}</div>
        <div class="d">${fmtD(d.closed_on)}${d.product ? ' · ' + esc(d.product) : ''}${d.amount ? ' · ' + man(d.amount) : ''}${d.maturity_on ? ' · 만기 ' + fmtD(d.maturity_on) : ''}</div></a>`).join('') : '<div class="empty">아직 성사 기록이 없습니다.<br>기업 화면의 [성사 기록] 버튼으로 남겨 주세요.</div>'}</div>`;
  $('[data-chips="dkf"]').addEventListener('pick', (e) => { S.dealKind = e.detail; renderDeals(); });
  $$('[data-stage]').forEach((a) => (a.onclick = () => { Object.assign(S.list, { stage: a.dataset.stage, rows: [] }); }));
}

// ───────── 설정 ─────────
async function renderSettings() {
  const my = S.rid;
  setTitle('설정');
  const pt = other();
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent), standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  const pushOK = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const subs = must(await sb.from('push_subs').select('id,ua,created_at'));
  let thisSub = null;
  if (pushOK) { const reg = await navigator.serviceWorker.getRegistration(); thisSub = await reg?.pushManager.getSubscription(); }
  if (my !== S.rid) return;
  view().innerHTML = `<div class="card"><h3>팀</h3>
      <div class="item"><div class="grow"><div class="t">${esc(S.me.name)} ${memberBadge(S.me.user_id)}</div><div class="d">${esc(S.me.email || '')} · 나</div></div><button class="btn sm sec" id="rn">이름 변경</button></div>
      <div class="item"><div class="grow">${pt ? `<div class="t">${esc(pt.name)} ${memberBadge(pt.user_id)}</div><div class="d">${esc(pt.email || '')} · 파트너</div>` : '<div class="t">파트너 미가입</div><div class="d">파트너가 이 앱 주소에서 [처음 가입]을 하면 자동으로 팀원이 됩니다.</div>'}</div></div></div>
    <div class="card"><h3>알림</h3>
      ${!pushOK ? `<div class="note">${isIOS && !standalone ? '아이폰은 Safari 공유 버튼 → <b>홈 화면에 추가</b>로 설치한 뒤, 설치된 앱에서 알림을 켤 수 있습니다.' : '이 브라우저는 푸시 알림을 지원하지 않습니다. 휴대폰 Chrome(안드로이드)이나 홈 화면에 추가한 아이폰 앱에서 켜 주세요.'}</div>`
        : `<div class="muted">상태: <b>${thisSub && Notification.permission === 'granted' ? '이 기기 알림 켜짐 ✅' : '이 기기 알림 꺼짐'}</b> · 등록 기기 ${subs.length}대</div>
           <div class="btns"><button class="btn" id="pon">${thisSub ? '알림 다시 등록' : '이 기기 알림 켜기'}</button>${thisSub ? '<button class="btn sec" id="ptest">테스트 알림</button><button class="btn sec" id="poff">끄기</button>' : ''}</div>`}
      <p class="muted">매일 <b>17시 53분</b>에 내일 연락할 곳,<br><b>8시 23분</b>에 오늘 연락할 곳과 만기 예정을 알려 드립니다.<br>매주 <b>월요일 아침</b>에는 계좌 여부 업데이트 알림을 함께 보냅니다.<br>(GitHub 예약 실행이 늦으면 아침은 12시, 저녁은 22시까지 늦게 갈 수 있습니다)</p></div>
    <div class="card"><h3>영업 대상 규모</h3>
      <div class="muted">콜 추천·회사채 추천(이 기기에서 올릴 때)·전단채 추천에 쓰는 기준입니다(억 원). 계좌보유(다른 관리자 고객)는 늘 뺍니다.</div>
      <div class="row" style="gap:6px;margin-top:4px">
        <div class="grow"><label>현금 최소</label><input id="tg1" type="number" inputmode="numeric" value="${tgtGet().cashMin}"></div>
        <div class="grow"><label>현금 최대</label><input id="tg2" type="number" inputmode="numeric" value="${tgtGet().cashMax}"></div>
        <div class="grow"><label>총자산 최대</label><input id="tg3" type="number" inputmode="numeric" value="${tgtGet().assetsMax}"></div></div>
      <div class="btns"><button class="btn sec" id="tgs">저장</button><button class="btn sec" id="tgr">기본값(50·500·5,000)</button></div></div>
    <div class="card"><h3>데이터 가져오기</h3>
      <div class="muted">타겟리스트 엑셀 또는 <b>법인영업목록</b> 엑셀(.xlsx)을 고르면 기업이 등록됩니다. 두 분 모두 올릴 수 있습니다. 같은 사업자번호는 하나로 합쳐지고, 다시 가져와도 단계·담당·기록은 그대로 유지됩니다.<br>법인영업목록은 반영 전에 건수를 먼저 보여 주며, 이미 있는 기업은 계좌 여부(정상거래 = 계좌보유)·출처만 바꿉니다.</div>
      <input type="file" id="xf" accept=".xlsx,.xls,.csv" multiple style="margin-top:10px"><div class="progress" hidden id="pg"><div></div></div><div id="pgt" class="muted" style="margin-top:6px"></div></div>
    <div class="card"><h3>오늘 숫자 (위젯)</h3><div class="muted">매일 먼저 볼 숫자 6개만 한 화면에 모았습니다. 홈 화면의 영업노트 아이콘을 <b>길게 누르면</b> '오늘 숫자'가 보이고, 그것을 끌어 홈 화면에 따로 둘 수 있습니다.</div><div class="btns"><a class="btn" href="#/w">오늘 숫자 열기</a></div></div>
    <div class="card"><h3>계좌 여부 일괄 갱신</h3>
      <div class="muted">사내 시스템에서 계좌를 대조한 엑셀(.xlsx·.csv)을 고르면 <b>사업자번호</b>로 찾아 <b>계좌 여부만</b> 바꿉니다. 회사명·담당·기록은 건드리지 않고 새 기업도 추가하지 않습니다.<br>필요한 열: 사업자번호, 계좌여부(Y·보유 / N·없음 / 확인필요). 바꾸기 전에 건수를 먼저 보여 줍니다.</div>
      <input type="file" id="af" accept=".xlsx,.xls,.csv,.tsv" style="margin-top:10px"><div id="aft" class="muted" style="margin-top:6px"></div></div>
    <div class="card"><h3>영업일지·일괄 다운로드</h3><div class="muted">기간별로 내가 입력한 활동·성사·일정을 정리해 일지로 만들고,<br>메일로 보내거나 엑셀 한 파일로 받습니다.</div><div class="btns"><a class="btn" href="#/journal">영업일지 열기</a></div></div>
    <div class="card"><h3>사용설명서</h3><div class="muted">처음 쓰는 분을 위한 화면별 사용법과 자주 묻는 것.</div><div class="btns"><a class="btn" href="#/manual">사용설명서 열기</a><a class="btn sec" href="#/bd">회사채 추천</a></div></div>
    <div class="card"><h3>휴지통</h3><div class="muted">실수로 지운 기록·예약·성사·기업을 30일 안에 되살립니다.</div><div class="btns"><a class="btn sec" href="#/trash">휴지통 열기</a></div></div>
    <div class="card"><h3>내보내기 (백업)</h3><div class="btns"><button class="btn sec" data-exp="companies">기업</button><button class="btn sec" data-exp="activities">활동 기록</button><button class="btn sec" data-exp="deals">성사 기록</button></div>
      <div class="muted" style="margin-top:6px">엑셀에서 열리는 CSV 파일로 저장됩니다.</div></div>
    <div class="card"><div class="btns"><button class="btn sec" id="pwc">비밀번호 변경</button><button class="btn warn" id="lo">로그아웃</button></div></div>`;
  $('#rn').onclick = async () => {
    const n = prompt('표시할 이름', S.me.name); if (!n?.trim()) return;
    must(await sb.from('members').update({ name: n.trim() }).eq('user_id', S.me.user_id)); S.me.name = n.trim(); renderSettings();
  };
  $('#lo').onclick = () => sb.auth.signOut();
  $('#pwc').onclick = async () => {
    const a = prompt('새 비밀번호 (6자 이상)'); if (a == null) return;
    if (a.length < 6) return toast('6자 이상으로 입력해 주세요.');
    if (prompt('새 비밀번호를 한 번 더 입력해 주세요') !== a) return toast('두 번 입력한 비밀번호가 다릅니다.');
    const { error } = await sb.auth.updateUser({ password: a });
    if (!error) { const { data } = await sb.auth.getUser(); if (data?.user?.email) saveCred(data.user.email, a, S.me?.name); }
    toast(error ? '오류: ' + error.message : '비밀번호를 바꿨습니다.', 4000);
  };
  if ($('#pon')) $('#pon').onclick = () => enablePush().then(renderSettings);
  if ($('#poff')) $('#poff').onclick = async () => { const s = thisSub; await sb.from('push_subs').delete().eq('endpoint', s.endpoint); await s.unsubscribe(); renderSettings(); };
  if ($('#ptest')) $('#ptest').onclick = async () => { const reg = await navigator.serviceWorker.ready; reg.showNotification('영업노트 테스트', { body: '이 기기에서 알림을 받을 수 있습니다.', icon: 'icons/icon-192.png' }); };
  $('#xf').onchange = (e) => importFiles([...e.target.files]);
  $('#af').onchange = (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) accountUpdate(f); };
  $('#tgs').onclick = () => {
    const v = ['#tg1', '#tg2', '#tg3'].map((k) => +$(k).value);
    if (v.some((x) => !(x > 0)) || v[0] >= v[1]) return toast('숫자를 확인해 주세요 (최소 < 최대)');
    try { localStorage.setItem('yn_target', JSON.stringify({ cashMin: v[0], cashMax: v[1], assetsMax: v[2] })); } catch { /* 저장 불가 */ }
    toast('저장했습니다. 오늘 탭 콜 추천에 바로 반영됩니다');
  };
  $('#tgr').onclick = () => { try { localStorage.removeItem('yn_target'); } catch { /* 저장 불가 */ } renderSettings(); toast('기본값으로 되돌렸습니다'); };
  $$('[data-exp]').forEach((b) => (b.onclick = () => exportCSV(b.dataset.exp)));
}

// ───────── 푸시 ─────────
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => { s = s.replace(/-/g, '+').replace(/_/g, '/'); s += '='.repeat((4 - (s.length % 4)) % 4); return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); };
async function enablePush() {
  try {
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') { toast('알림 권한이 거부되었습니다. 휴대폰 설정에서 허용해 주세요.', 4000); return; }
    let pub = must(await sb.rpc('get_vapid_public'));
    if (!pub) {
      const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
      const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
      const raw = await crypto.subtle.exportKey('raw', kp.publicKey);
      pub = must(await sb.rpc('init_vapid', { pub: b64u(raw), priv: jwk.d }));
    }
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (sub) await sub.unsubscribe();
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: unb64u(pub) });
    const j = sub.toJSON();
    must(await sb.from('push_subs').upsert({ endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth, ua: navigator.userAgent.slice(0, 200), user_id: S.me.user_id }, { onConflict: 'endpoint' }));
    toast('이 기기에서 알림을 받습니다 ✅');
  } catch (err) { console.error(err); toast('알림 설정 실패: ' + (err.message || err), 5000); }
}

// ───────── 엑셀 가져오기 ─────────
const HMAP = {
  등급: 'grade', 회사명: 'name', 대표자: 'ceo', 사업자등록번호: 'biz_no', 구: 'district', 주소: 'address', 대표번호: 'phone',
  직통추정번호: 'direct_phone', 팩스: 'fax', 홈페이지: 'homepage', 업종: 'industry', 설립일: 'founded', 현금성자산: 'cash',
  미처분이익잉여금: 'retained', 자산총계: 'assets', 자본총계: 'equity', 매출액: 'revenue', 영업이익: 'op_income', 당기순이익: 'net_income',
  '최대주주(추정)': 'major_holder', 최대주주유형: 'holder_type', 투자상품: 'products', 증권사거래: 'brokers', 보고서: 'report',
  원문링크: 'dart_url', 당사계좌_대조결과: 'account_status', 출처: 'source', 지역: 'region',
};
const NUM = new Set(['cash', 'retained', 'assets', 'equity', 'revenue', 'op_income', 'net_income']);
function sourceLabel(fn) {
  if (/V1|서남권/.test(fn)) return '서남권6구';
  if (/V3|200억/.test(fn)) return '서울 현금200억+';
  if (/V2|서울전역/.test(fn)) return '서울';
  if (/울산/.test(fn)) return '울산';
  if (/창원/.test(fn)) return '창원';
  if (/법인|계좌/.test(fn)) return '당사 법인리스트';
  return fn.replace(/\.\w+$/, '');
}
const acctNorm = (v) => { v = String(v || ''); return !v ? null : v.startsWith('계좌없음 추정') ? '계좌없음(추정)' : v.startsWith('계좌없음') ? '계좌없음' : v.includes('미포함') ? '대조필요' : v; };
async function importFiles(files) {
  if (!files.length) return;
  const pg = $('#pg'), pgt = $('#pgt'); pg.hidden = false;
  const set = (r, t) => { $('#pg div').style.width = Math.round(r * 100) + '%'; pgt.textContent = t; };
  try {
    set(0.02, '엑셀 읽는 중…');
    const XLSX = await loadXLSX();
    const map = new Map();
    const books = [];
    for (const f of files) books.push([f, XLSX.read(await f.arrayBuffer(), { type: 'array' })]);
    const sales = books.filter(([, wb]) => isSalesList(XLSX, wb));
    if (sales.length) { await salesListImport(XLSX, sales, set); if (sales.length === books.length) return; }
    for (const [f, wb] of books) {
      if (sales.some(([, w]) => w === wb)) continue;
      const names = wb.SheetNames.filter((n) => /^타겟리스트/.test(n));
      const sheets = names.length ? names : wb.SheetNames.filter((n) => !/안내|제외|원천|계좌없음_신규/.test(n));
      for (const sn of sheets) {
        const ws = wb.Sheets[sn], range = XLSX.utils.decode_range(ws['!ref'] || 'A1');
        const head = []; for (let C = range.s.c; C <= range.e.c; C++) head.push(String(ws[XLSX.utils.encode_cell({ r: range.s.r, c: C })]?.v ?? '').trim());
        if (!head.includes('회사명')) continue;
        const src = sourceLabel(f.name);
        for (let R = range.s.r + 1; R <= range.e.r; R++) {
          const o = {};
          head.forEach((h, i) => {
            const key = HMAP[h]; if (!key) return;
            const cell = ws[XLSX.utils.encode_cell({ r: R, c: range.s.c + i })]; if (!cell) return;
            let v = key === 'dart_url' ? cell.l?.Target || (String(cell.v).startsWith('http') ? cell.v : null) : cell.v;
            if (v == null || v === '') return;
            if (NUM.has(key)) { v = +String(v).replace(/,/g, ''); if (!isFinite(v)) return; } else v = String(v).trim();
            o[key] = v;
          });
          if (!o.name) continue;
          if (o.account_status) o.account_status = acctNorm(o.account_status);
          const reg = regionOf(o.address);
          o.region ||= reg.region || null; o.district ||= reg.district || null;
          o.biz_no = o.biz_no ? fmtBiz(o.biz_no) : 'M:' + o.name.replace(/\s/g, '');
          const prev = map.get(o.biz_no);
          const srcs = new Set([...(prev?.source || '').split(', ').filter(Boolean), ...(o.source || src).split(', ')]);
          const merged = { ...(prev || {}), ...o, source: [...srcs].join(', ') };
          if (prev?.account_status && !o.account_status) merged.account_status = prev.account_status;
          map.set(o.biz_no, merged);
        }
      }
    }
    const rows = [...map.values()];
    if (!rows.length) { set(0, '가져올 기업을 찾지 못했습니다. 타겟리스트 엑셀이 맞는지 확인해 주세요.'); return; }
    const keys = new Set(rows.flatMap(Object.keys));
    const full = rows.map((r) => Object.fromEntries([...keys].map((k) => [k, r[k] ?? null])));
    const B = 300;
    for (let i = 0; i < full.length; i += B) {
      must(await sb.from('companies').upsert(full.slice(i, i + B), { onConflict: 'biz_no' }));
      set((i + B) / full.length, `${Math.min(i + B, full.length).toLocaleString()} / ${full.length.toLocaleString()}개사 저장 중…`);
    }
    set(1, `완료: ${full.length.toLocaleString()}개사를 가져왔습니다.`);
    S.districts = []; S.list._stale = true;
    toast('가져오기 완료');
  } catch (err) { console.error(err); set(0, '가져오기 실패: ' + (err.message || err)); }
}

// ───────── 법인영업목록(사내 시스템 추출: 업체명_형태포함·당사거래구분 …) ─────────
// 12/30: 두 사람 모두 [데이터 가져오기]로 올림. 이미 있는 기업은 계좌 여부·출처(·규모·등급·거래 상세)만 바꾸고
// 회사명·재무(DART 대조값)는 건드리지 않는다. 없는 기업은 새로 넣는다. 정상거래 = 계좌보유, 그 밖(미거래·휴면·과거이력) = 계좌없음.
const hkey = (v) => String(v ?? '').replace(/\s/g, '');
function sheetRows(XLSX, ws) { return XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null }); }
function isSalesList(XLSX, wb) { return wb.SheetNames.some((n) => (sheetRows(XLSX, wb.Sheets[n])[0] || []).some((h) => hkey(h) === '업체명_형태포함')); }
const tradeAcct = (t) => (String(t || '').trim() === '정상거래' ? '계좌보유' : '계좌없음');
async function salesListImport(XLSX, books, set) {
  const recs = new Map(); let blank = 0;
  for (const [f, wb] of books) {
    const dm = f.name.match(/20\d\d[.\-_]?(\d\d)[.\-_]?(\d\d)/);
    const src = `서울 법인영업목록(${dm ? `${+dm[1]}/${+dm[2]}` : fmtD(new Date()).slice(5, 10)})`;
    for (const sn of wb.SheetNames) {
      const rows = sheetRows(XLSX, wb.Sheets[sn]); const head = (rows[0] || []).map(hkey);
      const col = (re) => head.findIndex((h) => re.test(h));
      const ix = { biz: col(/^사업자(등록)?번호$/), name: col(/^업체명_형태포함$/), ceo: col(/^대표자명$/), size: col(/^기업규모$/), ind: col(/^업종명/), reg: col(/^주소KEY$/),
        rev: col(/^매출액_억원$/), fis: col(/^결산기준일/), grade: col(/^영업등급$/), trade: col(/^당사거래구분$/), mgr: col(/^관리자구분$/), br: col(/^관리점$/), n: col(/^계좌수$/), dorm: col(/^휴면통합계좌수$/), past: col(/^과거이력여부$/) };
      if (ix.name < 0 || ix.biz < 0) continue;
      for (const r of rows.slice(1)) {
        const v = (k) => (ix[k] >= 0 && r[ix[k]] != null && String(r[ix[k]]).trim() !== '' ? r[ix[k]] : null);
        const biz = String(v('biz') ?? '').replace(/\D/g, '');
        if (biz.length !== 10) { if (v('name')) blank++; continue; }
        const o = recs.get(biz) || { biz, src };
        const put = (k, x) => { if (x != null && o[k] == null) o[k] = x; };
        put('name', v('name') && String(v('name')).trim()); put('ceo', v('ceo') && String(v('ceo')).trim()); put('size', v('size')); put('ind', v('ind')); put('reg', v('reg'));
        put('grade', v('grade')); put('trade', v('trade')); put('mgr', v('mgr')); put('br', v('br')); put('n', v('n')); put('dorm', v('dorm')); put('past', v('past'));
        if (v('rev') != null && +v('rev')) put('rev', +v('rev'));
        const fs = String(v('fis') ?? ''); if (/^\d{8}$/.test(fs)) put('fis', `${fs.slice(0, 4)}-${fs.slice(4, 6)}-${fs.slice(6, 8)}`);
        recs.set(biz, o);
      }
    }
  }
  if (!recs.size) { set(0, '법인영업목록에서 사업자번호가 있는 줄을 찾지 못했습니다.'); return; }
  set(0.1, '영업노트 기업과 맞춰 보는 중…');
  const extra = !(await sb.from('companies').select('biz_size').limit(1)).error; // bond.sql 실행 뒤 칸
  const cos = await allRows(() => sb.from('companies').select('id,biz_no,name,account_status,source').order('id'));
  const byBiz = new Map(cos.filter((c) => c.biz_no && !c.biz_no.startsWith('M:')).map((c) => [c.biz_no.replace(/\D/g, ''), c]));
  const detail = (o) => [o.trade, o.mgr, o.br, o.n ? `계좌 ${o.n}` : null, o.dorm ? `휴면·통합 ${o.dorm}` : null, o.past === 'Y' ? '과거이력 Y' : null].filter(Boolean).join(' · ') || null;
  const ext = (o) => (extra ? { biz_size: o.size ?? null, sales_grade: o.grade ?? null, acct_detail: detail(o) } : {});
  const upd = [], add = [], chg = {};
  for (const o of recs.values()) {
    if (!o.name) continue;
    const a = tradeAcct(o.trade), c = byBiz.get(o.biz);
    if (c) {
      const srcs = (c.source || '').split(', ').filter(Boolean); if (!srcs.includes(o.src)) srcs.push(o.src);
      if (c.account_status !== a) (chg[a] ||= []).push(c.name);
      upd.push({ biz_no: c.biz_no, name: c.name, account_status: a, source: srcs.join(', '), ...ext(o) });
    } else add.push({ biz_no: fmtBiz(o.biz), name: o.name, ceo: o.ceo ?? null, industry: o.ind ?? null, region: o.reg ?? null, revenue: o.rev ?? null, fiscal: o.fis ?? null, account_status: a, source: o.src, ...ext(o) });
  }
  set(0, '');
  await new Promise((done) => openSheet(`<h2>법인영업목록 가져오기</h2><div class="sub">${books.map(([f]) => esc(f.name)).join(', ')} · 사업자번호 ${recs.size.toLocaleString()}곳</div>
    <div class="list-row"><div class="t">새로 넣을 기업 <b>${add.length.toLocaleString()}곳</b></div><div class="d">계좌보유 ${add.filter((x) => x.account_status === '계좌보유').length.toLocaleString()} · 계좌없음 ${add.filter((x) => x.account_status === '계좌없음').length.toLocaleString()}</div></div>
    <div class="list-row"><div class="t">이미 있는 기업 <b>${upd.length.toLocaleString()}곳</b> — 계좌 여부·출처만 갱신</div><div class="d">${Object.entries(chg).map(([k, l]) => `${k}(으)로 바뀜 ${l.length}곳: ${l.slice(0, 3).map(esc).join(' · ')}${l.length > 3 ? ' 외' : ''}`).join('<br>') || '계좌 여부가 바뀌는 곳 없음'}</div></div>
    <div class="muted" style="margin-top:6px">회사명·재무 숫자(DART 대조값)·단계·담당·기록은 그대로 둡니다. 정상거래 = 계좌보유, 미거래·휴면·과거이력 = 계좌없음.${blank ? ` 사업자번호가 비어 뺀 줄 ${blank}줄.` : ''}</div>
    <div class="btns"><button class="btn sec" data-close>취소</button><button class="btn" id="sok">반영하기</button></div>`, (p) => {
    $('#sok', p).onclick = async () => {
      closeSheet();
      try {
        const all = [...upd, ...add]; let n = 0;
        for (const grp of [upd, add]) for (let i = 0; i < grp.length; i += 500) {
          must(await sb.from('companies').upsert(grp.slice(i, i + 500), { onConflict: 'biz_no' }));
          n += Math.min(500, grp.length - i); set(n / all.length, `${n.toLocaleString()} / ${all.length.toLocaleString()}곳 저장 중…`);
        }
        set(1, `완료: 새 기업 ${add.length.toLocaleString()}곳, 갱신 ${upd.length.toLocaleString()}곳`);
        S.districts = []; S.list._stale = true; toast('법인영업목록 반영 완료');
      } catch (err) { console.error(err); set(0, '반영 실패: ' + (err.message || err)); }
      done();
    };
    p.querySelector('[data-close]')?.addEventListener('click', () => done());
  }));
}

// ───────── 계좌 여부 일괄 갱신 (사업자번호 기준, 계좌 여부만) ─────────
const BIZ_H = /사업자(등록)?번호/;
const ACC_H = /당사거래구분|당사계좌|계좌여부|계좌보유여부|계좌상태|대조결과|^계좌$/;
function acctFromCell(v) {
  const t = String(v ?? '').trim().replace(/\s/g, '').toUpperCase();
  if (!t) return null;
  if (/^(Y|O|YES|보유|있음|유|정상거래)$/.test(t) || t.startsWith('계좌보유')) return '계좌보유';
  if (/^(미거래|휴면·?통합만|과거이력만)$/.test(t)) return '계좌없음';
  if (/^(N|X|NO|없음|미보유|무)$/.test(t) || t.startsWith('계좌없음')) return '계좌없음';
  if (/확인|대조|미포함|미확인/.test(t)) return '대조필요';
  return null;
}
async function readSheetRows(file) {
  const XLSX = await loadXLSX();
  let wb;
  if (/\.(csv|tsv)$/i.test(file.name)) {
    const buf = await file.arrayBuffer();
    let txt = new TextDecoder('utf-8').decode(buf);
    if (txt.includes('\ufffd')) txt = new TextDecoder('euc-kr').decode(buf);
    wb = XLSX.read(txt.replace(/^\ufeff/, ''), { type: 'string', FS: /\.tsv$/i.test(file.name) ? '\t' : undefined, raw: true });
  } else wb = XLSX.read(await file.arrayBuffer(), { type: 'array' });
  const out = [];
  for (const sn of wb.SheetNames) {
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, raw: false, defval: '' });
    const hi = rows.slice(0, 10).findIndex((r) => r.some((h) => BIZ_H.test(String(h))));
    if (hi < 0) continue;
    const head = rows[hi].map((h) => String(h).replace(/\s/g, ''));
    const bi = head.findIndex((h) => BIZ_H.test(h));
    const ai = ((i) => (i >= 0 ? i : head.findIndex((h, j) => j !== bi && ACC_H.test(h))))(head.findIndex((h) => h === '당사거래구분'));
    if (ai < 0) continue;
    for (const r of rows.slice(hi + 1)) out.push({ biz: String(r[bi] ?? '').replace(/\D/g, ''), acct: acctFromCell(r[ai]), raw: String(r[ai] ?? '').trim() });
  }
  return out;
}
async function accountUpdate(file) {
  const msg = (t) => ($('#aft').textContent = t);
  try {
    msg('엑셀 읽는 중…');
    const rows = await readSheetRows(file);
    if (!rows.length) { msg('사업자번호 열과 계좌여부 열을 찾지 못했습니다. 첫 줄(제목 줄)에 두 열 이름이 있는지 확인해 주세요.'); return; }
    msg('기업 목록과 맞춰 보는 중…');
    const cos = await allRows(() => sb.from('companies').select('id,name,biz_no,account_status').order('id'));
    const byBiz = new Map(cos.filter((c) => c.biz_no && !c.biz_no.startsWith('M:')).map((c) => [c.biz_no.replace(/\D/g, ''), c]));
    const change = new Map(), seen = new Set();
    let same = 0, miss = 0, blank = 0;
    for (const r of rows) {
      if (r.biz.length !== 10) { if (r.biz || r.raw) blank++; continue; }
      if (!r.acct) { blank++; continue; }
      if (seen.has(r.biz)) continue; seen.add(r.biz);
      const c = byBiz.get(r.biz);
      if (!c) { miss++; continue; }
      if (c.account_status === r.acct) { same++; continue; }
      change.set(c.id, { c, to: r.acct });
    }
    const by = {}; for (const { c, to } of change.values()) (by[to] ||= []).push(c);
    msg('');
    const line = (k) => by[k] ? `<div class="list-row"><div class="t">${k}(으)로 바뀜 <b>${by[k].length.toLocaleString()}곳</b></div><div class="d">${by[k].slice(0, 5).map((c) => esc(c.name)).join(' · ')}${by[k].length > 5 ? ` 외 ${by[k].length - 5}곳` : ''}</div></div>` : '';
    openSheet(`<h2>계좌 여부 일괄 갱신</h2><div class="sub">${esc(file.name)} · 읽은 줄 ${rows.length.toLocaleString()}</div>
      ${change.size ? ['계좌보유', '계좌없음', '대조필요'].map(line).join('') : '<div class="muted">바꿀 곳이 없습니다.</div>'}
      <div class="muted" style="margin-top:8px">그대로 ${same.toLocaleString()}곳 · 영업노트에 없는 사업자번호 ${miss.toLocaleString()}곳 · 계좌 값이 비었거나 못 읽은 줄 ${blank.toLocaleString()}줄</div>
      ${by['계좌보유'] ? '<div class="muted" style="margin-top:6px">계좌보유(다른 관리자 고객)로 바뀐 곳은 콜·전단채 추천에서 빠집니다. 우리 둘이 담당하거나 성사한 곳은 그대로 추천합니다.</div>' : ''}
      <div class="btns"><button class="btn sec" data-close>취소</button>${change.size ? `<button class="btn" id="aok">${change.size.toLocaleString()}곳 바꾸기</button>` : ''}</div>`, (p) => {
      const ok = $('#aok', p); if (!ok) return;
      ok.onclick = async () => {
        ok.disabled = true;
        try {
          let n = 0;
          for (const [to, list] of Object.entries(by)) {
            const ids = list.map((c) => c.id);
            for (let i = 0; i < ids.length; i += 300) {
              must(await sb.from('companies').update({ account_status: to }).in('id', ids.slice(i, i + 300)));
              n += Math.min(300, ids.length - i); ok.textContent = `${n.toLocaleString()} / ${change.size.toLocaleString()}`;
            }
          }
          closeSheet(); S.list._stale = true;
          msg(`완료: ${n.toLocaleString()}곳의 계좌 여부를 바꿨습니다.`);
          toast('계좌 여부 갱신 완료');
        } catch (err) { ok.disabled = false; toast('실패: ' + (err.message || err)); }
      };
    });
  } catch (err) { console.error(err); msg('실패: ' + (err.message || err)); }
}

// ───────── 엑셀 라이브러리 (필요할 때만 불러옴) ─────────
let _xlsx;
function loadXLSX() {
  if (window.XLSX) return Promise.resolve(window.XLSX);
  return (_xlsx ||= new Promise((ok, no) => { const sc = document.createElement('script'); sc.src = 'vendor/xlsx.full.min.js'; sc.onload = () => ok(window.XLSX); sc.onerror = () => { _xlsx = null; no(new Error('엑셀 도구를 불러오지 못했습니다')); }; document.head.appendChild(sc); }));
}
// 영업일지 화면(journal.js)에 넘기는 도구 모음
const jctx = () => ({ sb, S, $, $$, esc, must, chips, chipVal, setTitle, view, toast, openSheet, closeSheet, ymd, loadXLSX });

// ───────── CSV 내보내기 ─────────
async function fetchAll(table, cols, order) {
  const out = [];
  for (let i = 0; ; i += 1000) {
    let q = sb.from(table).select(cols).order(order);
    if (order !== 'id') q = q.order('id'); // 같은 값이 많은 칸만으로 나누면 줄이 겹치거나 빠질 수 있음
    const d = must(await q.range(i, i + 999));
    out.push(...d); if (d.length < 1000) break;
  }
  return out;
}
const fullDT = (d) => (d ? new Date(d).toLocaleString('ko-KR') : ''); // 파일에는 연도까지
async function exportCSV(kind) {
  toast('파일 만드는 중…');
  let rows, head;
  if (kind === 'companies') {
    const d = await fetchAll('companies', '*', 'id');
    head = ['회사명', '대표자', '사업자번호', '지역', '구', '주소', '대표번호', '직통번호', '업종', '등급', '현금성자산(억)', '미처분잉여금(억)', '계좌대조', '출처', '단계', '담당', '최근접촉', '다음연락', '메모'];
    rows = d.map((c) => [c.name, c.ceo, c.biz_no?.startsWith('M:') ? '' : c.biz_no, c.region, c.district, c.address, c.phone, c.direct_phone, c.industry, c.grade, c.cash, c.retained, c.account_status, c.source, c.stage, memberName(c.assignee), fullDT(c.last_contact_at), fullDT(c.next_at), c.memo]);
  } else if (kind === 'activities') {
    const d = await fetchAll('activities', '*,companies(name)', 'occurred_at');
    head = ['일시', '회사명', '유형', '결과', '상대', '내용', '기록자'];
    rows = d.map((a) => [new Date(a.occurred_at).toLocaleString('ko-KR'), a.companies?.name, a.kind, a.outcome, a.contact_person, a.summary, memberName(a.user_id)]);
  } else {
    const d = await fetchAll('deals', '*,companies(name)', 'closed_on');
    head = ['일자', '회사명', '구분', '상품', '금액(만원)', '만기일', '메모', '담당'];
    rows = d.map((x) => [x.closed_on, x.companies?.name, x.kind, x.product, x.amount, x.maturity_on, x.memo, memberName(x.user_id)]);
  }
  const csv = '\ufeff' + [head, ...rows].map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  a.download = `영업노트_${{ companies: '기업', activities: '활동', deals: '성사' }[kind]}_${ymd(new Date())}.csv`;
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
