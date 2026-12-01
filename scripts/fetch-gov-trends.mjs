// 정부정책 동향 자동 수집 스크립트
// 대상: 대한민국 정책브리핑(korea.kr) 부처별 뉴스/보도자료 목록(5개 명시 부처)
//      + 전체 정책뉴스 통합 피드(그 외 모든 부처, '기타부처'로 태깅 — fetchUnifiedPolicyNews 참고)
// 실행: 매일 00:00 / 12:00 (KST) — .github/workflows/fetch-gov-trends.yml
//
// 자동 수집되는 항목: 부처, 제목, 요약(lead), 날짜, 링크, 신규/계속 여부(직전 실행 대비 diff)
// 우선순위 '높음'이고 아직 분석이 없는 신규 항목은 기사 본문을 읽어 "실시간 주요 정책 및 사업 현황" 섹션의 7개 필드
// (추진배경/주요내용/지원자격/사업규모/접수기간/시사점/대응전략) 초안을 Claude API로 자동 생성한다(generateAnalysis 참고).
// '본교 영향'은 본교 고유 현황을 알아야 정확히 기재할 수 있어 필드 자체를 두지 않는다 — '시사점/대응 전략'은
// 본교 고유의 내부 사정을 알지 못한 채 기사 내용만으로 추정한 것이므로 aiGenerated:true로 표시되며,
// 담당자가 반드시 검토·보완해야 한다. 개별 필드를 본문에서 확인할 수 없으면 null로 남기고, 프런트엔드가
// 이를 "별도 추가 확인 필요"로 표시한다. ANTHROPIC_API_KEY가 설정되지 않았거나 호출이 실패하면
// 조용히 건너뛰고 기존처럼 모든 필드가 비어 있는 상태로 남는다.
// 소관 부처 재확인 등 그 외 사람 판단이 필요한 항목은 이 스크립트가 채우지 않음 —
// data/trends.json을 직접 열어 수동으로 보완하거나, 별도 검토 절차를 거쳐야 함.
// (우선순위는 담당자가 아직 값을 지정하지 않은 모든 항목에 대해 autoPriority()가 매번
// 자동으로 '높음'/'중간'/'낮음' 중 하나를 잠정 태깅한다 — 기준은 autoPriority 함수 주석 참고.)
//
// 수집 범위: 대학·대학 구성원(교원·연구자·학생)에게 적용될 만한 항목만 남기도록
// RELEVANT_KEYWORDS 키워드 필터를 거친다 (isRelevant 함수 참고). 본교는 사립대이므로
// '국공립대'는 이 목록에서 뺐다 — 국공립대만 콕 집어 언급하는 기사가 다른 관련 키워드
// (대학·교수·학생 등) 없이 그 단어 하나만으로 걸러지는 일은 막되, 국공립·사립을 가리지 않고
// 대학 전반에 적용되는 일반 고등교육 정책까지 걸러내는 것은 아니다(그런 정책은 대개 '대학'
// 등 다른 키워드로도 함께 걸린다).
// 이 페이지의 목적은 "공문 수신 이전 단계에서 정부 정책 정보를 선제적으로 확보"하는 것이므로,
// 이미 결과가 확정·발표됐거나 이미 벌어진 일을 사후 보고하는 성격의 보도자료(예: 특정 대학
// 선정 결과 발표, 신청·접수가 이미 마감된 뒤의 집계 결과, 민원에 대한 해명)는 더 이상 직접
// 대응할 수 없는 사안이므로 "전체 동향" 데이터셋 자체에서 제외한다 (isConfirmedOutcome 함수 참고).

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import Anthropic from '@anthropic-ai/sdk';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const WINDOW_DAYS = 21;
const OUT_PATH = 'data/trends.json';

// 담당자 소관 매핑 (전략기획팀 정부정책 동향 리포트 담당 매트릭스 기준)
const DEPTS = [
  { name: '기획예산처', repCode: 'A00040', owner: '백승엽' },
  { name: '교육부', repCode: 'A00002', owner: '정주원' }, // 세부 owner는 아래 classifyEduOwner()로 보정
  { name: '과기정통부', repCode: 'A00033', owner: '이수연' },
  { name: '중기부', repCode: 'A00032', owner: '서원석' },
  { name: '농식품부', repCode: 'A00008', owner: '서원석' },
];

// 교육부는 담당자가 백승엽(정책·법령·기본계획) / 정주원(재정지원사업)으로 나뉘어 있어
// 제목의 키워드로 1차 분류. 애매한 건은 정주원(재정지원사업) 기본값.
function classifyEduOwner(title) {
  const policyKeywords = ['법령', '시행령', '시행규칙', '개정', '기본계획', '국무회의', '고시', '훈령'];
  return policyKeywords.some(k => title.includes(k)) ? '백승엽' : '정주원';
}

// 대학·대학 구성원(교원·연구자·학생)에게 적용될 만한 항목만 남기기 위한 키워드 필터.
// 제목·요약에 아래 키워드가 하나도 없으면 (일반 국정·산업·농정 뉴스 등으로 판단해) 제외한다.
// 본교는 사립대이므로 '국공립대'는 넣지 않는다(국공립대 전용 사안이 다른 키워드 없이 그
// 단어 하나만으로 걸러지는 것을 막기 위함 — 위 주석 참고).
// 완벽한 의미 분류는 아니며, 1차 스크리닝 목적 — 애매하게 걸러진 항목은 담당자가 원문 링크로 확인.
const RELEVANT_KEYWORDS = [
  '대학', '대학교', '사립대', '전문대', '대학원', '캠퍼스',
  '교원', '교수', '강사', '겸임', '연구자', '연구원', '연구교수',
  '학생', '재학생', '대학생', '대학원생', '유학생', '조교',
  '등록금', '장학금', '학자금', '국가장학',
  '산학협력', '산학연', '창업', '창업지원', '창업보육',
  '연구개발', 'R&D', '연구비', '연구지원', '학술연구', '기초연구', '국책연구',
  'BK21', '라이즈', 'RISE', '글로컬대학', '지역혁신',
  '입시', '대입', '수시모집', '정시모집', '학생부',
  '정원', '학사구조', '대학평가', '대학기본역량진단', '등록금심의',
  '직업훈련', 'K-디지털트레이닝', '평생교육', '재직자', '고등직업교육',
];
function isRelevant(item) {
  const text = item.title + ' ' + item.desc;
  return RELEVANT_KEYWORDS.some(k => text.includes(k));
}

// isRelevant()에 안 걸려 "전체 동향"에서는 빠지지만, 기사에 대학이 명시적으로 배제되어 있지
// 않고 향후 대학도 해당될 수 있는 주제(예: 데이터센터 — 대학·출연연이 직접 구축·참여하는
// 사례가 실제로 있음)는 "제외된 항목도 보기"에서 일반 무관 항목과 구분해 보여준다. 담당자가
// 본문까지 읽고 실제 대학 연관 여부를 판단해야 하므로 자동으로 "전체 동향"에 포함시키지는
// 않고, 눈에 띄게 표시만 해서 수동 확인을 유도한다(isConfirmedOutcome처럼 자동 포함/제외를
// 확정하는 필터가 아니라, RELEVANT_KEYWORDS보다 느슨한 "검토 후보" 신호).
const BORDERLINE_KEYWORDS = [
  '데이터센터',
];
function isBorderlineTopic(item) {
  const text = item.title + ' ' + item.desc;
  return BORDERLINE_KEYWORDS.some(k => text.includes(k));
}

// "전체 동향"의 모든 항목에 우선순위를 자동으로 매긴다(담당자가 수기로 값을 넣기 전까지는
// null로 방치하지 않는다). 두 개의 독립된 신호를 축으로 삼는다:
//   ① 전략적 중요도 — 제목에 PRIORITY_KEYWORDS(파급력이 큰 사업·정책 유형)가 포함되는가
//   ② 대응 가능성 — isActionable()(공모·접수·시행 예정 등 향후 대응 여지를 시사하는 표현)이
//     참인가 — 즉 아직 결과가 확정되지 않아 사립대학이 실제로 준비·대응할 수 있는 시점인가
// 이 페이지의 목적은 "공문 수신 이전 단계에서 정부 정책 정보를 선제적으로 확보"하는 것이므로
// (index.html의 hero-sub 참고), 두 신호가 모두 있어야 정말 급한 사안이라고 보수적으로 판단한다.
//   ①② 모두 해당 → '높음'  (전략적으로 중요 + 지금 대응할 수 있음 — 즉시 검토 필요)
//   ①② 중 하나만 해당 → '중간'  (둘 중 하나만 맞음 — 계속 지켜볼 필요는 있으나 최우선은 아님)
//   ①② 모두 해당 없음 → '낮음'  (전략 키워드도 없고 당장 취할 조치도 없는 일반 정보성 사안)
// 이미 담당자가 우선순위를 수기로 지정했거나 이전에 자동 태깅된 값이 있으면 절대 덮어쓰지
// 않는다(merge 단계에서 prev.priority가 있으면 그 값을 그대로 쓴다) — 재계산은 아직 값이 없는
// (null) 항목에 한해서만 일어난다.
const PRIORITY_KEYWORDS = [
  'RISE', '라이즈', '글로컬대학', '대학혁신지원사업', 'LINC', '링크사업',
  '첨단인재', '산학협력', '무전공', '자율전공', '직업훈련', '정원 감축', '정원감축',
  '기본계획', '재정지원', '국가장학',
];
const ACTIONABLE_KEYWORDS = [
  '공모', '모집', '접수', '신청', '설명회', '공고', '입법예고', '의견수렴',
  '시행 예정', '도입 예정', '추진 예정', '확대', '추가 선정', '개편안', '검토', '계획',
];
function isActionable(item) {
  const text = item.title + ' ' + item.desc;
  return ACTIONABLE_KEYWORDS.some(k => text.includes(k));
}
function isPriorityKeywordMatch(item) {
  return PRIORITY_KEYWORDS.some(k => item.title.includes(k));
}
function autoPriority(item) {
  const strategic = isPriorityKeywordMatch(item);
  const actionable = isActionable(item);
  if (strategic && actionable) return '높음';
  if (strategic || actionable) return '중간';
  return '낮음';
}

// "전체 동향" 자체가 위 목적(아직 확정되지 않아 대응을 준비할 수 있는 사안)에 집중해야 하므로,
// 우선순위 태깅뿐 아니라 수집 대상 포함 여부도 걸러낸다. 이미 결과가 확정·발표되었거나 이미
// 벌어진 일(신청·접수 마감 후 집계, 이미 처리된 민원에 대한 최종 구제 인원 발표, 사실관계
// 해명 등)을 사후 보고하는 성격의 보도자료는 정부 "정책"이라기보다 이미 종료된 사안의 기록에
// 가까우므로(사립대학이 더 이상 취할 수 있는 직접적인 대응이 없음) 이 데이터셋에서 제외한다 —
// 특정 대학 선정 결과처럼 자동으로 어느 경쟁대학 항목인지까지 정확히 분류하기는 어려우므로,
// 제외만 하고 필요 시 담당자가 data/competitors.json에 수동으로 옮겨 담는다
// (index.html MOCK_COMPETITORS의 '기타대학' 카드가 그 사람 손을 거친 결과의 예시).
const CONFIRMED_OUTCOME_KEYWORDS = [
  '선정 완료', '선정 발표', '최종 선정', '선정 결과', '지정 완료',
  '수상작 발표', '수상자 발표', '합격자 발표', '결과 발표',
  '신청 마감', '접수 마감', '모집 마감', '집계 결과',
  '운영하고 있습니다', '사실과 다릅니다',
];
function isConfirmedOutcome(item) {
  const text = item.title + ' ' + item.desc;
  if (CONFIRMED_OUTCOME_KEYWORDS.some(k => text.includes(k))) return true;
  // "1차보다 3만 명 늘어"처럼 이전 회차 대비 증감을 보고하는 문장 — 이미 마감된 신청·접수
  // 결과를 사후 보도하는 것이므로, 그 안에 '접수'·'신청' 같은 ACTIONABLE_KEYWORDS 단어가
  // 함께 있어도(이미 끝난 접수를 가리키는 것일 뿐 새로 열린 접수가 아니므로) 예외 없이 제외한다.
  if (text.includes('보다') && /(늘어|줄어|증가했|감소했)/.test(text)) return true;
  // "최종 354명 구제"처럼 이미 완료된 조치의 최종 인원·건수를 보고하는 문장 — 위와 같은 이유로
  // ACTIONABLE_KEYWORDS 매칭 여부와 무관하게 제외한다.
  if (text.includes('최종') && /(구제|선정|합격|당첨)/.test(text)) return true;
  // '선정'을 언급하면서도 향후 대응 여지를 시사하는 표현(ACTIONABLE_KEYWORDS)이 전혀 없다면,
  // 이미 선정이 끝난 사후 보도일 가능성이 높다고 보수적으로 판단한다.
  return text.includes('선정') && !isActionable(item);
}

function stripTags(s) {
  return s.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

// korea.kr이 간헐적으로 빈 응답/타임아웃을 반환하는 경우가 확인되어(같은 URL을 잠시 후
// 다시 요청하면 정상 응답함 — 일시적 네트워크 장애로 추정), 최대 3회까지 짧은 대기 후 재시도한다.
async function fetchHtmlWithRetry(url, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      if (text.length < 500) throw new Error('empty/short response');
      return text;
    } catch (e) {
      lastErr = e;
      if (i < tries - 1) await new Promise(r => setTimeout(r, 1500 * (i + 1)));
    }
  }
  throw lastErr;
}

async function fetchMinistryItems(dept) {
  const url = `https://www.korea.kr/news/ministryNewsList.do?repCode=${dept.repCode}&pWiseMinistry=ministryNews`;
  const html = await fetchHtmlWithRetry(url);

  const ITEM_RE = /<a\s+href="([^"]+)"\s+onclick="goDetailView\([^)]*\);return false;"\s*>([\s\S]*?)<\/a>\s*<\/li>/g;
  const items = [];
  let m;
  while ((m = ITEM_RE.exec(html)) !== null) {
    const href = m[1].replace(/&amp;/g, '&');
    const inner = m[2];

    const titleMatch = inner.match(/<strong>([\s\S]*?)<\/strong>/);
    const leadMatch = inner.match(/<span class="lead">([\s\S]*?)<\/span>/);
    const dateMatch = inner.match(/<span class="source">\s*<span>(\d{4}-\d{2}-\d{2})<\/span>/);
    if (!titleMatch || !dateMatch) continue;

    const title = stripTags(titleMatch[1]);
    const lead = leadMatch ? stripTags(leadMatch[1]) : '';
    const date = dateMatch[1];
    const newsIdMatch = href.match(/newsId=(\d+)/);
    const newsId = newsIdMatch ? newsIdMatch[1] : href;

    items.push({
      id: `${dept.repCode}-${newsId}`,
      dept: dept.name,
      category: '정책예고',
      title,
      desc: (lead && lead !== title) ? lead : '',
      date,
      url: href.startsWith('http') ? href : `https://www.korea.kr${href}`,
      owner: dept.name === '교육부' ? classifyEduOwner(title) : dept.owner,
    });
  }
  return items;
}

// 정책브리핑 전체 정책뉴스 통합 피드 — 5개 명시 부처 외에 고용노동부·여성가족부·산업통상자원부 등
// 그 외 모든 부처의 보도자료가 섞여 나온다. 목록/상세 페이지 어디에도 출처 부처명이 파싱 가능한
// 형태로 노출되지 않아(정책브리핑 자체 출처 표기만 있음) 자동으로 정확한 소관 부처를 특정할 수 없다.
// 그래서 dept를 '기타부처'로, owner를 '미배정'으로 잠정 태깅해 수집 범위를 넓히고,
// 담당자가 원문을 확인해 실제 소관 부처·담당자를 수동으로 배정하도록 한다(우선순위 등과 동일한 패턴).
async function fetchUnifiedPolicyNews(knownNewsIds) {
  const url = `https://www.korea.kr/news/policyNewsList.do`;
  const html = await fetchHtmlWithRetry(url);

  const ITEM_RE = /<a\s+href="([^"]+)"\s+onclick="goDetailView\([^)]*\);return false;"\s*>([\s\S]*?)<\/a>\s*<\/li>/g;
  const items = [];
  let m;
  while ((m = ITEM_RE.exec(html)) !== null) {
    const href = m[1].replace(/&amp;/g, '&');
    const inner = m[2];

    const titleMatch = inner.match(/<strong>([\s\S]*?)<\/strong>/);
    const leadMatch = inner.match(/<span class="lead">([\s\S]*?)<\/span>/);
    const dateMatch = inner.match(/<span class="source">\s*<span>(\d{4}-\d{2}-\d{2})<\/span>/);
    if (!titleMatch || !dateMatch) continue;

    const newsIdMatch = href.match(/newsId=(\d+)/);
    const newsId = newsIdMatch ? newsIdMatch[1] : href;
    if (knownNewsIds.has(newsId)) continue; // 이미 5개 명시 부처에서 수집된 항목은 중복 제외

    items.push({
      id: `etc-${newsId}`,
      dept: '기타부처',
      category: '정책예고',
      title: stripTags(titleMatch[1]),
      desc: (() => { const lead = leadMatch ? stripTags(leadMatch[1]) : ''; return lead !== stripTags(titleMatch[1]) ? lead : ''; })(),
      date: dateMatch[1],
      url: href.startsWith('http') ? href : `https://www.korea.kr${href}`,
      owner: '미배정',
    });
  }
  return items;
}

// 기사 상세페이지에서 본문 텍스트를 추출한다(<div class="article_body">...<div class="article_footer">).
// GitHub Actions 러너로 실제 페이지 구조를 확인해 확정한 선택자 — 사이트 구조가 바뀌면
// generateAnalysis()가 조용히 null을 반환하고 "분석 대기" 상태로 남을 뿐, 파이프라인은 계속 동작한다.
async function fetchArticleBody(url) {
  try {
    const html = await fetchHtmlWithRetry(url);
    const m = html.match(/<div class="article_body"[^>]*>([\s\S]*?)<div class="article_footer"/);
    if (!m) return null;
    const text = m[1]
      .replace(/<script[\s\S]*?<\/script>/g, '')
      .replace(/<[^>]+>/g, '\n')
      .replace(/&nbsp;/g, ' ')
      .replace(/\n{2,}/g, '\n')
      .trim();
    return text || null;
  } catch {
    return null;
  }
}

const ANALYSIS_MODEL = 'claude-opus-5-5';
let anthropicClient;
// ANTHROPIC_API_KEY가 없으면 null을 반환해 AI 분석 생성 전체를 건너뛴다(로컬 실행·키 미설정 시 안전한 기본값).
function getAnthropicClient() {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  if (anthropicClient === undefined) anthropicClient = new Anthropic();
  return anthropicClient;
}

// 우선순위 '높음'이면서 아직 분석(배경 등)이 없는 항목에 한해, 기사 본문을 읽고 "실시간 주요 정책 및 사업 현황"
// 섹션의 7개 필드 초안을 생성한다. '추진 배경'/'주요 내용'은 기사 본문에 실제로 명시된 사실만
// 근거로 작성하도록 프롬프트에서 강제하고(지어내기 금지), 본교(건국대) 내부 실적·현황은 알 수
// 없으므로 '시사점/대응 전략'은 그 사실을 바탕으로 한 사립대학 일반 관점의 추정임 — 반드시 담당자
// 검토가 필요하다(aiGenerated 플래그). '본교 영향'은 본교 고유 현황을 알아야 정확히 기재할 수
// 있는 항목이라 필드 자체를 두지 않는다. '접수기간'은 이전에는 body 문단 안에 묻혀 있었으나,
// 신청 준비에 중요한 정보라 지원자격·사업규모와 같은 수준의 독립 필드로 분리했다.
async function generateAnalysis(item) {
  const client = getAnthropicClient();
  if (!client || !item.url) return null;

  const bodyText = await fetchArticleBody(item.url);
  if (!bodyText) return null;

  const prompt = `다음은 대한민국 정부 부처의 보도자료다. 이 정책이 사립대학(건국대학교)에 미치는 영향을 분석하는
전략기획팀 보고서에 넣을 7개 항목의 초안을 작성하라. 반드시 아래 JSON 형식으로만 답하고, 다른 텍스트는 절대 포함하지 마라.

[사실 기반 필드 — bg, body, eligibility, budget, period]
아래 [본문]에 실제로 명시된 사실(숫자·기관명·일정·경위 등)만 근거로 작성하라. 본문에 없는 내용은
절대 추측하거나 지어내지 말고, 본문에 나온 표현·수치를 최대한 그대로 활용해 요약하라.
- "bg": 이 정책·사업이 추진된 배경·경위 (본문에 명시된 사실만, 2~3문장)
- "body": 보도자료의 핵심 내용 (본문에 명시된 사실만 — 대상·규모의 개괄, 추진 경과 등). 지원자격·
  사업규모·접수기간은 아래 별도 필드(eligibility, budget, period)에서 다루므로 body에서 다시 반복하지 마라.
- "eligibility": 지원자격 — 신청 대상·자격 요건·선정 방식 (본문에 명시된 사실만, 1~2문장).
  본문에 지원자격 관련 내용이 없으면 반드시 null로 답하라(지어내지 마라).
- "budget": 사업규모·사업비 — 총예산·지원금액·지원 규모·지원 기간 (본문에 명시된 사실만, 1~2문장).
  본문에 사업규모 관련 내용이 없으면 반드시 null로 답하라(지어내지 마라).
- "period": 접수기간 — 공고일·접수 시작일·접수 마감일·신청 기간 등 신청·접수와 관련된 일정
  (본문에 명시된 사실만, 1문장). 본문에 접수기간 관련 내용이 없으면 반드시 null로 답하라(지어내지 마라).

[분석 필드 — implication, strategy]
본교(건국대학교)의 실제 내부 실적·현황은 알 수 없으므로, 위 사실을 근거로 한 사립대학 일반
관점의 합리적 추정으로 작성하되, 본문에 없는 구체적 수치나 사실을 새로 지어내지는 마라. 본교
고유의 현황을 알아야만 판단할 수 있는 내용(예: 본교의 기존 실적·정원·재정 현황과 직접 비교하는
서술)은 다루지 마라 — 그런 판단은 본교 담당자가 직접 채워야 할 몫이다.
- "implication": 정책적 시사점 (2~3문장, 사립대 전반 관점)
- "strategy": 사립대학이 취할 수 있는 일반적 대응 방향 (2~3문장). 단, 본문 내용이 이미 결과가
  확정·발표되어 더 이상 신청·지원 등 직접적인 대응 수단이 없는 사안(예: 특정 기관 선정 결과 발표,
  이미 마감된 공모의 사후 조치)이라면, 억지로 "준비·대응하라"는 식의 조언을 지어내지 말고
  "이 사안은 결과가 확정되어 직접 대응은 어려우며, [구체적으로 어떤 관점에서] 모니터링이 필요하다"는
  식으로 정직하게 작성하라.

{"bg": "...", "body": "...", "eligibility": "...", "budget": "...", "period": "...", "implication": "...", "strategy": "..."}

[제목]
${item.title}

[본문]
${bodyText.slice(0, 4000)}`;

  try {
    const response = await client.messages.create({
      model: ANALYSIS_MODEL,
      max_tokens: 2000,
      messages: [{ role: 'user', content: prompt }],
    });
    const textBlock = response.content.find(b => b.type === 'text');
    if (!textBlock) return null;
    const jsonMatch = textBlock.text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return null;
    const parsed = JSON.parse(jsonMatch[0]);
    if (!parsed.bg || !parsed.body || !parsed.implication || !parsed.strategy) return null;
    return {
      bg: parsed.bg,
      body: parsed.body,
      eligibility: parsed.eligibility || null,
      budget: parsed.budget || null,
      period: parsed.period || null,
      implication: parsed.implication,
      strategy: parsed.strategy,
    };
  } catch (e) {
    console.error(`[WARN] AI 분석 생성 실패 (${item.title}):`, e.message);
    return null;
  }
}

function inWindow(dateStr, today) {
  const d = new Date(dateStr + 'T00:00:00+09:00');
  const diffDays = Math.floor((today - d) / 86400000);
  return diffDays >= 0 && diffDays < WINDOW_DAYS;
}

async function loadPrevious() {
  try {
    const raw = await readFile(OUT_PATH, 'utf-8');
    return JSON.parse(raw).items ?? [];
  } catch {
    return [];
  }
}

async function main() {
  const today = new Date();
  const previous = await loadPrevious();

  const collected = [];
  const sourceSummary = []; // 소스별 성공/실패 요약 — GITHUB_STEP_SUMMARY에 기록해 유지보수 시 한눈에 확인
  let successCount = 0;
  for (const dept of DEPTS) {
    console.log(`Fetching ${dept.name} (${dept.repCode})...`);
    try {
      // 한 부처의 사이트 구조 변경·일시 장애로 전체 수집이 중단되지 않도록 소스별로 독립 격리한다 —
      // 여기서 실패해도 나머지 부처는 계속 수집되고, 이번 실행에선 해당 부처만 이전 결과가 유지된다.
      const items = await fetchMinistryItems(dept);
      console.log(`  -> ${items.length} items found`);
      collected.push(...items);
      successCount++;
      sourceSummary.push(`| ${dept.name} | ✅ 성공 | ${items.length}건 |`);
    } catch (e) {
      console.error(`[WARN] ${dept.name} 수집 실패:`, e.message);
      sourceSummary.push(`| ${dept.name} | ❌ 실패 | ${e.message} |`);
    }
    await new Promise(r => setTimeout(r, 400)); // 사이트 부하 방지용 딜레이
  }

  // 5개 명시 부처 외 나머지 부처를 훑어 수집 범위를 넓히는 통합 피드 — 이미 수집된 newsId는 제외.
  console.log('Fetching 기타부처 (통합 피드)...');
  try {
    const knownNewsIds = new Set(collected.map(t => t.id.split('-').pop()));
    const etcItems = await fetchUnifiedPolicyNews(knownNewsIds);
    console.log(`  -> ${etcItems.length} items found`);
    collected.push(...etcItems);
    successCount++;
    sourceSummary.push(`| 기타부처(통합피드) | ✅ 성공 | ${etcItems.length}건 |`);
  } catch (e) {
    console.error('[WARN] 기타부처(통합피드) 수집 실패:', e.message);
    sourceSummary.push(`| 기타부처(통합피드) | ❌ 실패 | ${e.message} |`);
  }

  // 소스가 전부 실패하면(예: 러너의 일시적 네트워크 장애) 0건짜리 결과로 기존 data/trends.json을
  // 덮어쓰지 않고 중단한다 — 실제로 그날 새로 발견된 항목이 0건인 것과, 전체 수집 자체가 실패한
  // 것은 전혀 다른 상황인데 이 둘을 구분하지 않으면 일시적 장애만으로 기존 데이터가 통째로 날아간다.
  if (successCount === 0) {
    console.error('[ERROR] 모든 소스 수집이 실패했습니다 — 기존 data/trends.json을 덮어쓰지 않고 종료합니다. (일시적 네트워크 장애일 가능성이 높으니 다음 실행에서 재시도됨)');
    if (process.env.GITHUB_STEP_SUMMARY) {
      const summary = [
        '## 정부정책 동향 수집 결과 — 전체 실패',
        `수집 시각: ${today.toISOString()} · 모든 소스 수집 실패로 data/trends.json을 갱신하지 않음`,
        '',
        '| 부처 | 상태 | 결과 |',
        '|---|---|---|',
        ...sourceSummary,
      ].join('\n') + '\n';
      await writeFile(process.env.GITHUB_STEP_SUMMARY, summary, { flag: 'a' });
    }
    process.exitCode = 1;
    return;
  }

  const relevant = collected.filter(isRelevant);
  console.log(`\nRelevance filter: ${relevant.length}/${collected.length} items kept`);
  const inWindowItems = relevant.filter(t => inWindow(t.date, today));
  const confirmedOutcomes = inWindowItems.filter(isConfirmedOutcome);
  const windowed = inWindowItems.filter(t => !isConfirmedOutcome(t));
  if (confirmedOutcomes.length) {
    console.log(`Confirmed-outcome filter: ${confirmedOutcomes.length}건 제외(이미 결과가 확정됐거나 이미 벌어진 일의 사후 보도 — "전체 동향"에서 다룰 실익 없음, 필요 시 경쟁대학 동향으로 수동 이관):`);
    confirmedOutcomes.forEach(t => console.log(`  - [${t.dept}] ${t.title}`));
  }

  // isRelevant()/isConfirmedOutcome()은 둘 다 "1차 스크리닝"일 뿐 완벽하지 않은데(각 함수 주석 참고),
  // 지금까지는 걸러진 항목이 조용히 사라져 담당자가 오탐·누락 여부를 확인할 방법이 없었다.
  // "전체 동향"과 같은 21일 창 안에서 걸러진 항목만 골라 별도로 남겨, 프런트엔드가 "제외된 항목도
  // 보기" 토글로 노출하고 담당자가 직접 눈으로 필터 정확도를 검증할 수 있게 한다(수집 대상 자체를
  // 넓히는 것이 아니라 이미 수집된 것 중 걸러진 항목의 사유만 투명하게 공개하는 것).
  const excludedByRelevance = collected.filter(t => !isRelevant(t) && inWindow(t.date, today));
  const excludedItems = [
    ...excludedByRelevance.map(t => ({ dept: t.dept, title: t.title, desc: t.desc, date: t.date, url: t.url, reason: isBorderlineTopic(t) ? 'borderline' : 'relevance' })),
    ...confirmedOutcomes.map(t => ({ dept: t.dept, title: t.title, desc: t.desc, date: t.date, url: t.url, reason: 'confirmed_outcome' })),
  ].sort((a, b) => b.date.localeCompare(a.date));
  if (excludedByRelevance.length) {
    const borderlineCount = excludedByRelevance.filter(isBorderlineTopic).length;
    console.log(`Relevance filter(창 내부): ${excludedByRelevance.length}건이 대학 관련 키워드 미매칭으로 제외됨(이 중 ${borderlineCount}건은 데이터센터 등 검토 후보로 표시, excludedItems로 기록):`);
    excludedByRelevance.forEach(t => console.log(`  - [${t.dept}]${isBorderlineTopic(t) ? ' (검토 후보)' : ''} ${t.title}`));
  }

  // 직전 실행 대비 신규/계속 판정. 마감일·정책 분석(배경/내용/시사점/대응전략) 등 사람 판단이
  // 필요한 값은 자동 산출하지 않고, 기존에 담당자가 수기로 채워둔 값이 있으면 보존한다.
  // 우선순위만은 예외로, 아직 값이 없는(null) 항목이면 매번 autoPriority()로 자동 재계산해
  // "미지정" 상태로 방치되지 않게 한다 — 담당자가 한 번이라도 수기로 값을 지정하면(또는 이전
  // 실행에서 이미 자동 태깅됐으면) 그 값이 항상 우선하고 다시는 덮어쓰지 않는다.
  const prevById = new Map(previous.map(t => [t.id, t]));
  const merged = windowed.map(t => {
    const prev = prevById.get(t.id);
    return {
      ...t,
      status: prev ? (prev.status || '계속') : '신규',
      priority: prev?.priority ?? autoPriority(t),
      due: prev?.due ?? null,
      // 접수 마감일(YYYY-MM-DD, 정확한 날짜가 확인된 경우에만) — 프런트엔드에서 D-day 배지 계산에 사용.
      // 보도자료 원문만으로는 자동 추출이 어려워 담당자가 직접 채워 넣는 값.
      deadline: prev?.deadline ?? null,
      bg: prev?.bg ?? null,
      body: prev?.body ?? null,
      eligibility: prev?.eligibility ?? null,
      budget: prev?.budget ?? null,
      period: prev?.period ?? null,
      implication: prev?.implication ?? null,
      strategy: prev?.strategy ?? null,
      // AI가 생성한 초안인지 여부 — true인 동안은 프런트엔드에 "AI 초안 · 검토 필요"로 표시된다.
      // 담당자가 검토 후 내용을 수정하면 이 값도 false로 바꿔 검토 완료를 표시해야 한다.
      aiGenerated: prev?.aiGenerated ?? false,
      // 향후 대응 여지를 시사하는 표현(ACTIONABLE_KEYWORDS)이 제목·요약에 있는지 — 프런트엔드가
      // "✓ 직접 대응 가능" 배지를 붙이는 데 사용한다. 담당자가 수기로 덮어쓰는 값이 아니라 항상
      // 최신 제목·요약 기준으로 다시 계산한다(1차 스크리닝이라 완벽하지 않으므로 배지가 없다고
      // 해서 대응 불가로 단정하지는 않음 — isActionable 함수 주석 참고).
      actionable: isActionable(t),
    };
  });

  // 우선순위 '높음'이면서 아직 분석이 없는 항목에 한해 AI 초안 생성을 시도한다.
  // ANTHROPIC_API_KEY가 없으면 getAnthropicClient()가 null을 반환해 전체를 건너뛴다.
  if (getAnthropicClient()) {
    const pending = merged.filter(t => t.priority === '높음' && !t.bg);
    console.log(`\nGenerating AI draft analysis for ${pending.length} high-priority item(s) without existing analysis...`);
    for (const item of pending) {
      const analysis = await generateAnalysis(item);
      if (analysis) {
        Object.assign(item, analysis, { aiGenerated: true });
        console.log(`  -> AI 초안 생성됨: ${item.title}`);
      } else {
        console.log(`  -> AI 초안 생성 실패/스킵(분석 대기로 유지): ${item.title}`);
      }
      await new Promise(r => setTimeout(r, 500));
    }
  } else {
    console.log('\n[INFO] ANTHROPIC_API_KEY가 설정되지 않아 AI 분석 생성을 건너뜁니다(기존처럼 "분석 대기" 상태로 유지).');
  }

  merged.sort((a, b) => b.date.localeCompare(a.date));

  await mkdir('data', { recursive: true });
  await writeFile(OUT_PATH, JSON.stringify({
    generatedAt: today.toISOString(),
    windowDays: WINDOW_DAYS,
    items: merged,
    excludedItems,
  }, null, 2) + '\n');

  console.log(`\nWrote ${merged.length} items (within last ${WINDOW_DAYS} days) to ${OUT_PATH}, ${excludedItems.length} excluded item(s) recorded for transparency`);

  // GitHub Actions 실행 요약 화면에 소스별 성공/실패를 표로 남겨, 특정 부처 수집이
  // 조용히 실패한 채로 방치되지 않도록 한다(로컬 실행 시에는 GITHUB_STEP_SUMMARY가 없어 조용히 스킵).
  if (process.env.GITHUB_STEP_SUMMARY) {
    const summary = [
      '## 정부정책 동향 수집 결과',
      `수집 시각: ${today.toISOString()} · 총 ${merged.length}건 (최근 ${WINDOW_DAYS}일)`,
      '',
      '| 부처 | 상태 | 결과 |',
      '|---|---|---|',
      ...sourceSummary,
      '',
      ...(confirmedOutcomes.length ? [
        `### 결과 확정·사후 보도로 제외된 항목 (${confirmedOutcomes.length}건)`,
        '이미 결과가 확정·발표됐거나 이미 벌어진 일을 사후 보도하는 내용이라 "전체 동향"에서 제외됨. 특정 대학과 관련이 있다면 경쟁대학 동향에 수동 반영 검토 필요.',
        '',
        ...confirmedOutcomes.map(t => `- [${t.dept}] ${t.title}`),
      ] : []),
    ].join('\n') + '\n';
    await writeFile(process.env.GITHUB_STEP_SUMMARY, summary, { flag: 'a' });
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
