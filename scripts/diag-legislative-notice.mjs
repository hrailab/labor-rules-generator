const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

async function fetchHtml(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  return { status: res.status, text: await res.text() };
}

function snippet(html, keyword, radius = 200) {
  const idx = html.indexOf(keyword);
  if (idx === -1) return null;
  return html.slice(Math.max(0, idx - radius), idx + radius).replace(/\s+/g, ' ');
}

async function check(label, url) {
  console.log(`\n=== ${label} ===`);
  console.log('URL:', url);
  try {
    const { status, text } = await fetchHtml(url);
    console.log('status:', status, '| length:', text.length);
    const titleMatch = text.match(/<title>([^<]*)<\/title>/);
    console.log('page title:', titleMatch ? titleMatch[1] : '(none)');
    for (const kw of ['입법예고', '법령', '개정(안)', '개정안', '행정예고']) {
      const count = (text.match(new RegExp(kw, 'g')) || []).length;
      if (count > 0) {
        console.log(`  contains "${kw}" x${count}`);
        const s = snippet(text, kw);
        if (s) console.log(`    snippet: ...${s}...`);
      }
    }
  } catch (e) {
    console.log('FETCH FAILED:', e.message);
  }
}

async function main() {
  await check('과기정통부 보도자료 목록 (현재 스크래퍼가 쓰는 URL)', 'https://www.korea.kr/news/ministryNewsList.do?repCode=A00033&pWiseMinistry=ministryNews');
  await check('korea.kr 입법예고 후보1', 'https://www.korea.kr/briefing/pastList.do');
  await check('korea.kr 입법예고 후보2', 'https://www.korea.kr/briefing/noticeList.do');
  await check('korea.kr 입법예고 후보2b (repCode 지정)', 'https://www.korea.kr/briefing/noticeList.do?repCode=A00033');
  await check('korea.kr 전체 정책뉴스 통합피드', 'https://www.korea.kr/news/policyNewsList.do');
  await check('과기정통부 자체 입법예고 페이지', 'https://www.msit.go.kr/bbs/list.do?sCode=user&mPid=112&mId=113');
}
main().catch(e => { console.error(e); process.exit(1); });
