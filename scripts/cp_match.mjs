// 영업 대상 규칙과 전단채 상품 → 제안할 기업 점수. 서버(band_cp.mjs)와 앱(붙여넣기·콜 추천)이 함께 씁니다.
// 12/18 결정: 계좌보유 = 다른 관리자 고객 → 제안하지 않음(우리 둘이 담당·성사한 곳만 예외).
//            현실 규모 = 현금성자산 50~500억 · 총자산 5,000억 이하. '대조필요'는 콜 추천에만 넣고 전단채 제안에서는 뺌.
export const CP_PROD = /전단채|전자단기|단기사채|기업어음|\bCP\b|STB|ABCP/i;
export const TOP = 15, MIN_SCORE = 20;
export const TARGET = { cashMin: 50, cashMax: 500, assetsMax: 5000 }; // 억
export const CO_COLS = 'id,name,grade,cash,assets,account_status,stage,starred,last_contact_at,assignee,direct_phone,phone,district';

// 현실 규모 안인지
export function inTarget(c, t = TARGET) {
  const cash = +c.cash;
  if (!(cash >= t.cashMin && cash <= t.cashMax)) return false;
  return c.assets == null || +c.assets <= t.assetsMax;
}
// 우리 고객: 두 사람 중 누가 담당이거나 성사 기록이 있음
export const isOurs = (c, dealCos) => !!c.assignee || !!dealCos?.has(c.id);
// 추천해도 되는 곳인지. mode: 'cp'(전단채 제안) | 'call'(콜 추천)
export function eligible(c, { ours = false, mode = 'cp', target = TARGET } = {}) {
  if (c.stage === '거절') return false;
  if (ours) return true;
  if (c.account_status === '계좌보유') return false;
  if (mode === 'cp' && c.account_status !== '계좌없음') return false; // 대조필요·미상은 계좌 확인 전 제안 금지
  return inTarget(c, target);
}

const norm = (s) => String(s || '').replace(/\(주\)|㈜|주식회사|\s/g, '').toLowerCase();
const md = (d) => `${+d.slice(5, 7)}/${+d.slice(8, 10)}`;
const dd = (a, b) => Math.round((new Date(b) - new Date(a)) / 864e5);
const eok = (man) => (man >= 10000 ? `${Math.round(man / 1000) / 10}억` : `${Math.round(man).toLocaleString('ko-KR')}만`);
// 한 회사에 현실적으로 제안할 금액(억): 물량과 현금의 20% 중 작은 쪽, 5억 단위
export function suggestAmt(cash, amount) {
  const cap = Math.max(5, Math.floor((+cash || 0) * 0.2 / 5) * 5);
  return amount ? Math.min(amount, cap) : cap;
}

// hold: 타사 보유 자산 · deals: 당사 성사 · sigs: 최근 60일 자금 유입 공시 · risk: 주의 공시(회생 등) 회사 id 목록
export function makeScorer({ hold = [], deals = [], sigs = [], risk = [], now = Date.now(), target = TARGET }) {
  const hBy = {}, dBy = {}, sBy = {}, riskSet = new Set(risk);
  hold.forEach((h) => (hBy[h.company_id] ||= []).push(h));
  deals.forEach((d) => (dBy[d.company_id] ||= []).push(d));
  sigs.forEach((x) => (sBy[x.company_id] ||= []).push(x));
  const dealCos = new Set(Object.keys(dBy).map(Number));
  const today = new Date(now + 9 * 36e5).toISOString().slice(0, 10);

  // 점수가 높을수록 먼저 제안. 이유 문장은 앱에 그대로 보입니다.
  return function score(c, it) {
    if (it.issuer && norm(it.issuer).length >= 2 && norm(c.name).includes(norm(it.issuer))) return null; // 발행사 자신
    if (riskSet.has(c.id)) return null; // 회생·부도 등 주의 공시
    const ours = isOurs(c, dealCos);
    if (!eligible(c, { ours, mode: 'cp', target })) return null;
    const why = []; let s = 0;
    const cash = +c.cash || 0, assets = +c.assets || 0;
    const hs = hBy[c.id] || [];
    if (ours) { s += 15; why.push('우리 고객'); }
    // 1) 보유 자산 만기가 발행일 ±2주 → 재투자 수요
    const at = it.issue_on || today;
    const near = hs.filter((h) => h.maturity_on && Math.abs(dd(at, h.maturity_on)) <= 14).sort((a, b) => Math.abs(dd(at, a.maturity_on)) - Math.abs(dd(at, b.maturity_on)))[0];
    if (near) { s += 30; why.push(`보유 ${near.product || '자산'} ${md(near.maturity_on)} 만기${near.amount ? ' ' + eok(+near.amount) : ''}`); }
    let soon = null;
    if (!near) {
      soon = hs.filter((h) => h.maturity_on && dd(today, h.maturity_on) >= -3 && dd(today, h.maturity_on) <= 30).sort((a, b) => a.maturity_on.localeCompare(b.maturity_on))[0];
      if (soon) { s += 15; why.push(`보유 자산 ${md(soon.maturity_on)} 만기`); }
    }
    // 2) 최근 60일 자금 유입 공시
    const sg = (sBy[c.id] || []).slice().sort((a, b) => b.filed_on.localeCompare(a.filed_on))[0];
    if (sg) { s += 25; why.push(`공시 ${sg.label || '자금 유입'} ${md(sg.filed_on)}`); }
    // 3) 당사 가입 상품 만기 도래
    const dl = dBy[c.id] || [];
    const dm = dl.filter((d) => d.maturity_on && dd(today, d.maturity_on) >= -7 && dd(today, d.maturity_on) <= 30).sort((a, b) => a.maturity_on.localeCompare(b.maturity_on))[0];
    if (dm) { s += 20; why.push(`당사 ${dm.product || dm.kind} ${md(dm.maturity_on)} 만기`); }
    // 4) 보유 금리가 상품 금리보다 낮음 → 갈아타기
    const low = hs.filter((h) => h.rate != null && (h.currency || 'KRW') === 'KRW' && +h.rate < it.rate).sort((a, b) => a.rate - b.rate)[0];
    if (low) { s += 10; why.push(`보유 금리 ${+low.rate}% < ${it.rate}%`); }
    const PR = it.prodRe || CP_PROD, PN = it.prodName || '전단채·CP'; // 회사채 추천은 prodRe·prodName을 넘김
    if (dl.some((d) => PR.test(d.product || ''))) { s += 15; why.push(`${PN} 가입 이력`); }
    else if (hs.some((h) => PR.test(h.product || ''))) { s += 10; why.push(`타사 ${PN} 보유`); }
    // 5) 여유 자금 성격: 당사 등급 · 현금 비중 · 연락 가능성
    s += { A: 15, B: 8 }[c.grade] || 0;
    if (assets && cash / assets >= 0.5) { s += 10; if (!it.bond) why.push(`현금 비중 ${Math.round(cash / assets * 100)}%`); }
    else if (assets && cash / assets >= 0.3) s += 5;
    if (['관심', '세미나참석', '계좌개설', '상품가입', '관리중'].includes(c.stage)) { s += 10; why.push(`단계 ${c.stage}`); }
    else if (c.stage === '접촉중') s += 5;
    if (c.direct_phone) s += 5;
    if (c.starred) s += 5;
    const ld = c.last_contact_at ? Math.round((now - new Date(c.last_contact_at)) / 864e5) : null;
    if (ld != null && ld <= 30) { s += 5; why.push(`최근 접촉 ${ld}일 전`); }
    // 6) 회사채: 만기·성격에 맞는 자금인지 (12/30 사용자 승인 기준)
    //   2년 이하 → 곧 쓸 돈을 잠시 굴리는 곳(자금 유입 공시·만기 도래·우리 고객)
    //   3년 이상·신종(영구) → 흑자이고 현금 비중 30% 이상, 쓸 곳이 정해진 유입 공시가 없는 오래 둘 여유자금
    if (it.bond) {
      const B = it.bond, ev = !!(sg || near || soon || dm);
      const prof = (c.op_income != null && +c.op_income > 0) || (c.net_income != null && +c.net_income > 0);
      const ratio = assets ? cash / assets : 0;
      const shortOk = B.short && !B.perp && (ev || ours);
      const longOk = (B.long || B.perp) && prof && ratio >= 0.3 && !sg;
      if (!shortOk && !longOk) return null;
      if (longOk && !shortOk) { s += 10; why.unshift(`${B.perp ? '신종(영구)' : B.longT + '년물'} 적합: 흑자 · 현금 비중 ${Math.round(ratio * 100)}% · 쓸 곳 정해진 공시 없음`); }
      else why.unshift(`${B.shortT}년물 적합: 곧 쓸 자금 잠시 운용`);
    }
    why.push(`현금 ${Math.round(cash).toLocaleString('ko-KR')}억 · 제안 약 ${suggestAmt(cash, it.amount)}억`);
    return { s, why };
  };
}

// 상품 하나에 대한 추천 목록 (사자 물건은 빈 목록)
export function rankFor(cos, score, it) {
  if (it.direction === '사자') return [];
  return cos.map((c) => ({ c, r: score(c, it) })).filter((x) => x.r && x.r.s >= MIN_SCORE)
    .sort((a, b) => b.r.s - a.r.s || (+b.c.cash || 0) - (+a.c.cash || 0)).slice(0, TOP)
    .map(({ c, r }) => ({ company_id: c.id, score: r.s, reasons: r.why.join(' · ') }));
}

// 저장할 cp_items 칸만 (종류·발행일 등은 note에 글로 들어 있음)
export const itemRow = ({ issuer, rating, rate, maturity_on, tenor_days, amount, note }) => ({ issuer, rating, rate, maturity_on, tenor_days, amount, note });

// 회사채 여러 건을 한꺼번에: 점수 높은 순으로 나누되 한 기업은 최대 2건, 한 건은 최대 TOP곳 (keep: 건별 이미 검토한 기업)
export function rankBonds(cos, score, items, keep = {}) {
  const pairs = [];
  items.forEach((it, i) => cos.forEach((c) => { if (keep[i]?.has(c.id)) return; const r = score(c, it); if (r && r.s >= MIN_SCORE) pairs.push({ i, c, r }); }));
  pairs.sort((a, b) => b.r.s - a.r.s || (+b.c.cash || 0) - (+a.c.cash || 0) || a.i - b.i);
  const per = items.map(() => []), used = {};
  for (const { i, c, r } of pairs) {
    if (per[i].length >= TOP || (used[c.id] || 0) >= 2) continue;
    per[i].push({ company_id: c.id, score: r.s, reasons: r.why.join(' · ') }); used[c.id] = (used[c.id] || 0) + 1;
  }
  return per;
}
