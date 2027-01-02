// 회사채 발행정보 엑셀(채권 발행예정 정보, 사내한) → 건별 자료. 앱 업로드가 씁니다.
// 입력: 시트 한 장의 줄 목록(SheetJS sheet_to_json({header:1, raw:true}) 결과).
// 숫자는 원문을 그대로 남기고(…_txt), 계산용 숫자(amount·rate)는 원문에서 첫 값만 읽습니다.
const hk = (v) => String(v ?? '').replace(/\s/g, '');
const txt = (v) => (v == null ? null : String(v).replace(/\r/g, '').split('\n').map((s) => s.trim()).filter(Boolean).join(' ') || null);
const pct = (v) => {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return `${(v < 1 ? v * 100 : v).toFixed(3)}%`; // 엑셀 % 서식(0.04898) → 4.898%
  return txt(v);
};
const firstNum = (s) => { const m = String(s ?? '').replace(/,/g, '').match(/-?\d+(\.\d+)?/); return m ? +m[0] : null; };

// 발행회사 이름에서 비교용 이름만 (괄호·신종·담보부 등 뗌)
export const issuerKey = (s) => String(s || '').replace(/\(.*?\)/g, '').replace(/신종|담보부|후순위|영구/g, '').trim();

// '10/7(수)' → 날짜. 해가 없으므로 자료 기준일 해로 두되, 요일이 맞는 해(기준일 −2년 ~ +1년)를 고릅니다.
// 기준일 해와 다른 해로 맞으면 warn에 남깁니다(옛 자료가 섞였을 수 있음).
const WD = '일월화수목금토';
function dateOf(t, asOf) {
  const m = String(t || '').match(/(\d{1,2})\/(\d{1,2})(?:\((.)\))?/);
  if (!m || !asOf) return { d: null };
  const mo = +m[1], da = +m[2], ay = +asOf.slice(0, 4), am = +asOf.slice(5, 7);
  const iso = (y) => `${y}-${String(mo).padStart(2, '0')}-${String(da).padStart(2, '0')}`;
  const guess = mo < am - 3 ? ay + 1 : mo > am + 8 ? ay - 1 : ay; // 기준일 1월 자료의 '12/29'는 지난해
  if (!m[3]) return { d: iso(guess) };
  const ok = (y) => WD[new Date(Date.UTC(y, mo - 1, da)).getUTCDay()] === m[3];
  if (ok(guess)) return { d: iso(guess) };
  const y = [ay, ay + 1, ay - 1, ay - 2].find(ok);
  return y ? { d: iso(y), warn: `${t}의 요일이 ${y}년과 맞습니다(자료 기준일 ${ay}년)` } : { d: iso(guess), warn: `${t}의 요일이 어느 해와도 맞지 않습니다` };
}

export function parseBondSheet(rows) {
  let asOf = null, section = '공모', head = null, label = null;
  const items = [], foot = [];
  rows.slice(0, 4).forEach((r) => (r || []).forEach((v) => {
    const m = String(v ?? '').trim().match(/^(20\d\d)[.\-/](\d{1,2})[.\-/](\d{1,2})$/);
    if (m && !asOf) asOf = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  }));
  for (const r0 of rows) {
    const r = r0 || [];
    const a = hk(r[0]);
    if (!a) continue;
    if (a === '발행회사') {
      head = r.map(hk);
      if (label && /사모/.test(label)) section = '사모'; else if (label && /공모/.test(label)) section = '공모';
      continue;
    }
    if (a.length > 60) { foot.push(txt(r[0])); continue; }        // 아래 안내 문단
    const filled = r.filter((v) => v != null && String(v).trim() !== '').length;
    if (!head || filled <= 1) { label = a; continue; }              // '사모' 같은 구역 이름, 제목 줄
    const col = (re) => head.findIndex((h) => re.test(h));
    const at = (re) => { const i = col(re); return i >= 0 ? r[i] : null; };
    const mpI = col(/^민평/);
    const issuer = txt(r[0]);
    const issue_txt = txt(at(/^발행(예정)?일$/));
    const dt = dateOf(issue_txt, asOf);
    const tenor = txt(at(/^만기$/));
    const amount_txt = txt(at(/^발행금액/));
    const rate_base = txt(at(/^금리기준$/));
    const band = txt(at(/^(금리밴드|발행금리)/));
    const mp_txt = pct(mpI >= 0 ? r[mpI] : null);
    let rate = firstNum(mp_txt), rate_src = rate != null ? '민평' : null;
    const sp = String(band || '').match(/민평\s*\+\s*(\d+)\s*bp/i); // 사모: '개별민평 +150bp' → 민평에 가산
    if (rate != null && sp) { rate = Math.round((rate + +sp[1] / 100) * 1000) / 1000; rate_src = `민평 ${mp_txt} + ${sp[1]}bp`; }
    if (rate == null && /절대/.test(rate_base || '') && firstNum(band) != null) { rate = firstNum(band); rate_src = '절대금리 하단'; }
    const mgrI = col(/^대표주관/);
    items.push({
      k: [issuer, issue_txt, tenor].join('|'), as_of: asOf, section, idx: items.length, issuer,
      rating: txt(at(/^신용등급$/)), co_rating: txt(at(/^회사신용등급$/)),
      demand_txt: txt(at(/^수요예측일$/)), issue_txt, issue_on: dt.d, warn: dt.warn || null, tenor,
      amount_txt, amount: firstNum(amount_txt), rate_base, band, mp_txt,
      mp_head: mpI >= 0 ? (head[mpI].match(/\((.*)\)/)?.[1] || null) : null, rate, rate_src,
      managers: mgrI >= 0 ? txt(r[mgrI]) : null, note: txt(at(/^비고$/)),
    });
  }
  return { as_of: asOf, items, foot };
}

// 당사(SK증권)가 대표주관·인수단에 든 건: 자료 각주상 그 트랜치 수요예측 참여 불가
export const ourUnderwriter = (managers) => /(^|[\s,(])SK([\s,)]|$)/.test(String(managers || ''));

// 만기 성격: '2/3년' → 짧은(2년)·긴(3년) 트랜치 둘 다, '영구NC5'·'30NC2'·신종 → 영구
export function bondTenor(b) {
  const t = String(b.tenor || ''), perp = /영구|NC|신종/i.test(t + ' ' + (b.issuer || ''));
  const ys = perp ? [] : (t.match(/[\d.]+(?=\s*(?:\/|년))/g) || []).map(Number);
  const sh = ys.filter((y) => y <= 2), lo = ys.filter((y) => y >= 3);
  return { perp, short: sh.length > 0, long: lo.length > 0, shortT: sh.length ? Math.min(...sh) : null, longT: lo.length ? lo.join('/') : null };
}

// 사진으로 올린 발행정보: Claude 앱이 표를 읽어 준 글(탭 또는 | 로 칸 구분)을 엑셀과 같은 줄 목록으로 바꿉니다.
// 첫 줄 기준일(2026.12.28), 머리글 줄(발행회사 …), 종목 줄, '사모' 같은 구역 줄, 아래 안내 문단을 그대로 받습니다.
export function bondTextRows(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n').map((l) => l.trim()).filter((l) => l && !/^```/.test(l) && !/^\|?\s*:?-{3,}/.test(l));
  return lines.map((l) => {
    const cells = l.includes('\t') ? l.split('\t') : l.includes('|') ? l.replace(/^\|/, '').replace(/\|$/, '').split('|') : [l];
    return cells.map((c) => { const v = c.trim(); return v === '' || v === '-' ? null : v; });
  });
}
