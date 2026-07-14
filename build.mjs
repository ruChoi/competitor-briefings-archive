// 아카이브 빌드 스크립트
// content/briefings/*.md → dist/ (카드 인덱스 + 브리핑 상세 페이지)
//
// 계약(STRUCTURE.md §②): frontmatter 필수 필드 = date, title, competitors[], importance, summary
// 검증 실패한 파일은 빌드를 중단시킨다 (깨진 카드가 공개되는 것 방지).
//
// 산출물 특성:
//  - 상세 페이지 = CSS·데이터·차트(SVG)가 모두 박힌 "독립 HTML 한 파일" — 서버 없이 파일만 열어도 그대로 보임
//  - 각 상세 페이지 상단에 정량(스탯 타일·중요도 분포·경쟁사 비교)·정성(시사점·주요 헤드라인) 대시보드 포함
//  - 인덱스 카드 = 날짜·제목·핵심 요약·주요 수치(항목/중요도/출처)

import { readFileSync, writeFileSync, mkdirSync, rmSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { marked } from 'marked';

const ROOT = dirname(fileURLToPath(import.meta.url));
const CONTENT_DIR = join(ROOT, 'content', 'briefings');
const DIST_DIR = join(ROOT, 'dist');

const WEEKDAYS_KO = ['일', '월', '화', '수', '목', '금', '토'];

// 중요도 램프 (순서형 → 명도 단조 인코딩, 모노크롬)
// 밝은 단계(하)는 대비가 낮으므로 직접 라벨 + 표 뷰를 항상 함께 제공한다.
const IMP_COLORS = { high: '#111111', medium: '#7c7c78', low: '#c9c9c4' }; // 오프화이트 서피스 대비 조정
const IMP_LABELS = { high: '상', medium: '중', low: '하' };

// ---------- 파싱 및 검증 ----------

function parseBriefing(filename) {
  const raw = readFileSync(join(CONTENT_DIR, filename), 'utf8');
  const m = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) throw new Error(`${filename}: frontmatter(---)가 없습니다`);

  const fm = yaml.load(m[1]);
  const body = m[2].trim();

  // js-yaml은 date를 Date 객체로 파싱할 수 있음 → YYYY-MM-DD 문자열로 정규화
  if (fm.date instanceof Date) fm.date = fm.date.toISOString().slice(0, 10);

  // 필수 필드 검증 (계약)
  const errors = [];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(fm.date ?? ''))) errors.push('date (YYYY-MM-DD)');
  if (!fm.title) errors.push('title');
  if (!Array.isArray(fm.competitors) || fm.competitors.length === 0) errors.push('competitors[]');
  if (!fm.importance || typeof fm.importance !== 'object') errors.push('importance {high,medium,low}');
  if (!fm.summary) errors.push('summary');
  if (errors.length) throw new Error(`${filename}: 필수 필드 누락/형식 오류 → ${errors.join(', ')}`);

  const slug = filename.replace(/\.md$/, '');
  return {
    slug,
    date: String(fm.date),
    title: String(fm.title),
    competitors: fm.competitors.map(String),
    importance: {
      high: Number(fm.importance.high ?? 0),
      medium: Number(fm.importance.medium ?? 0),
      low: Number(fm.importance.low ?? 0),
    },
    summary: String(fm.summary).trim(),
    body,
    stats: analyzeBody(body),
  };
}

// ---------- 본문 정량·정성 분석 ----------
// 본문 md 구조(계약): H2 = 경쟁사 섹션, H3 = "이모지 [상|중|하] 헤드라인" 항목

function analyzeBody(body) {
  const perCompetitor = new Map(); // name → {high, medium, low, total}
  const highHeadlines = [];
  const insights = [];
  let current = null;
  let sources = 0;

  for (const line of body.split('\n')) {
    const h2 = line.match(/^##\s+(.+)$/);
    if (h2) {
      current = h2[1].trim() === '오늘 챙겨볼 것' ? null : h2[1].trim();
      if (current && !perCompetitor.has(current)) {
        perCompetitor.set(current, { high: 0, medium: 0, low: 0, total: 0 });
      }
      continue;
    }
    const item = line.match(/^###\s*(?:🔴|🟡|⚪)?\s*\[(상|중|하)\]\s*(.+)$/);
    if (item && current) {
      const key = item[1] === '상' ? 'high' : item[1] === '중' ? 'medium' : 'low';
      const c = perCompetitor.get(current);
      c[key]++; c.total++;
      if (key === 'high') highHeadlines.push({ competitor: current, headline: item[2].trim() });
      continue;
    }
    const insight = line.match(/^\*\*시사점\*\*:\s*(.+)$/);
    if (insight && current) insights.push({ competitor: current, text: insight[1].trim() });
    if (/^(출처|발표):/.test(line.trim())) sources += (line.match(/\]\(https?:\/\//g) ?? []).length;
  }

  return { perCompetitor: [...perCompetitor.entries()], highHeadlines, insights, sources };
}

// ---------- 렌더링 헬퍼 ----------

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function dateLabel(date) {
  const d = new Date(date + 'T00:00:00');
  return `${date} (${WEEKDAYS_KO[d.getDay()]})`;
}

function importanceBadges(imp) {
  const parts = [];
  if (imp.high > 0) parts.push(`<span class="badge badge-high">상 ${imp.high}</span>`);
  if (imp.medium > 0) parts.push(`<span class="badge badge-medium">중 ${imp.medium}</span>`);
  if (imp.low > 0) parts.push(`<span class="badge badge-low">하 ${imp.low}</span>`);
  return parts.join(' ');
}

// CSS를 페이지에 인라인 → 어느 HTML 파일이든 단독으로 열림 (독립 스냅샷)
const CSS = readFileSync(join(ROOT, 'src', 'style.css'), 'utf8');

function page({ title, bodyHtml }) {
  return `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/dist/web/variable/pretendardvariable-dynamic-subset.min.css">
<style>
${CSS}
</style>
</head>
<body>
${bodyHtml}
<footer class="site-footer">경쟁사 동향 브리핑 아카이브</footer>
</body>
</html>
`;
}

// ---------- 대시보드 (빌드 타임 SVG — JS 없이 렌더) ----------

// 가로 스택 바 1줄. 세그먼트 사이 2px 서피스 갭, 데이터 끝(오른쪽)만 4px 라운드.
function stackedBarSVG(counts, maxTotal, { width = 520, barH = 20 } = {}) {
  const total = counts.high + counts.medium + counts.low;
  if (total === 0) return '';
  const GAP = 2, R = 4;
  const usable = width - GAP * 2;
  const scale = usable / Math.max(maxTotal, 1);
  const segs = ['high', 'medium', 'low']
    .map((k) => ({ k, n: counts[k], w: counts[k] * scale }))
    .filter((s) => s.n > 0);

  let x = 0;
  const rects = segs.map((s, i) => {
    const isLast = i === segs.length - 1;
    const w = Math.max(s.w - (isLast ? 0 : GAP), 1);
    const label = `${IMP_LABELS[s.k]} ${s.n}건`;
    // 데이터 끝만 라운드 (baseline인 왼쪽은 직각 유지)
    const shape = isLast
      ? `<path d="M${x} 0 h${Math.max(w - R, 0)} a${R} ${R} 0 0 1 ${R} ${R} v${barH - R * 2} a${R} ${R} 0 0 1 -${R} ${R} h-${Math.max(w - R, 0)} z" fill="${IMP_COLORS[s.k]}"><title>${esc(label)}</title></path>`
      : `<rect x="${x}" y="0" width="${w}" height="${barH}" fill="${IMP_COLORS[s.k]}"><title>${esc(label)}</title></rect>`;
    // 세그먼트 내부 직접 라벨 — 충분히 넓을 때만 (잘림 방지), 채움 명도에 따라 잉크 선택
    const text = s.w >= 34
      ? `<text x="${x + w / 2}" y="${barH / 2 + 4}" text-anchor="middle" font-size="11" font-weight="600" fill="${s.k === 'low' ? '#111' : '#fff'}">${s.n}</text>`
      : '';
    x += s.w;
    return shape + text;
  }).join('');

  return `<svg width="${width}" height="${barH}" viewBox="0 0 ${width} ${barH}" role="img" aria-label="중요도 분포">${rects}</svg>`;
}

function dashboardHTML(b) {
  const { stats, importance } = b;
  const total = importance.high + importance.medium + importance.low;
  const multi = stats.perCompetitor.length > 1;
  const maxTotal = Math.max(...stats.perCompetitor.map(([, c]) => c.total), total, 1);

  // ── 정량: 스탯 타일(KPI 행)
  const tiles = [
    { label: '동향 항목', value: total },
    { label: '즉시 대응(상)', value: importance.high, hot: importance.high > 0 },
    { label: '경쟁사', value: b.competitors.length },
    { label: '출처', value: stats.sources },
  ].map((t) => `
    <div class="stat-tile${t.hot ? ' stat-hot' : ''}">
      <div class="stat-label">${esc(t.label)}</div>
      <div class="stat-value">${t.value}</div>
    </div>`).join('');

  // ── 정량: 중요도 분포 (전체) + 범례
  const legend = `<div class="viz-legend">${['high', 'medium', 'low']
    .map((k) => `<span class="lg"><span class="sw" style="background:${IMP_COLORS[k]}"></span>${IMP_LABELS[k]}</span>`).join('')}</div>`;
  const overallBar = `
    <div class="viz-block">
      <div class="viz-title">중요도 분포</div>
      ${stackedBarSVG(importance, total)}
      ${legend}
    </div>`;

  // ── 정량: 경쟁사별 비교 (2곳 이상일 때) — 공통 스케일의 스택 바 행
  const compareRows = multi ? stats.perCompetitor.map(([name, c]) => `
      <div class="cmp-row">
        <div class="cmp-name">${esc(name)}</div>
        <div class="cmp-bar">${stackedBarSVG(c, maxTotal, { width: 380 })}</div>
        <div class="cmp-total">${c.total}건</div>
      </div>`).join('') : '';
  const compareBlock = multi ? `
    <div class="viz-block">
      <div class="viz-title">경쟁사별 비교</div>
      ${compareRows}
    </div>` : '';

  // ── 정량: 표 뷰 (저대비 세그먼트의 접근성 릴리프)
  const tableRows = stats.perCompetitor.map(([name, c]) =>
    `<tr><td>${esc(name)}</td><td>${c.high}</td><td>${c.medium}</td><td>${c.low}</td><td>${c.total}</td></tr>`).join('');
  const table = `
    <details class="viz-table">
      <summary>표로 보기</summary>
      <table>
        <thead><tr><th>경쟁사</th><th>상</th><th>중</th><th>하</th><th>계</th></tr></thead>
        <tbody>${tableRows}</tbody>
      </table>
    </details>`;

  // ── 정성: 시사점 모아보기 + 주요 헤드라인(상)
  const hotList = stats.highHeadlines.length ? `
    <div class="viz-block">
      <div class="viz-title">즉시 확인이 필요한 동향</div>
      <ul class="hot-list">${stats.highHeadlines.map((h) =>
        `<li><b>${esc(h.competitor)}</b> — ${esc(h.headline)}</li>`).join('')}</ul>
    </div>` : '';
  const insightList = stats.insights.length ? `
    <div class="viz-block">
      <div class="viz-title">시사점 모아보기</div>
      <ul class="insight-list">${stats.insights.map((i) =>
        `<li><b>${esc(i.competitor)}</b> ${esc(i.text)}</li>`).join('')}</ul>
    </div>` : '';

  return `
<section class="dashboard">
  <div class="stat-row">${tiles}</div>
  ${overallBar}
  ${compareBlock}
  ${table}
  ${hotList}
  ${insightList}
</section>`;
}

// ---------- 인덱스 (카드 목록) ----------

function renderIndex(briefings) {
  const cards = briefings.map((b, i) => {
    const highlight = b.importance.high > 0 ? ' card-highlight' : '';
    const tags = b.competitors.map((c) => `<span class="tag">#${esc(c)}</span>`).join(' ');
    const total = b.importance.high + b.importance.medium + b.importance.low;
    return `  <a class="card${highlight}" href="briefings/${esc(b.slug)}/">
    <span class="card-idx">${String(i + 1).padStart(2, '0')}</span>
    <div class="card-date">${esc(dateLabel(b.date))}</div>
    <h2 class="card-title">${esc(b.title)}</h2>
    <p class="card-summary">${esc(b.summary)}</p>
    <div class="card-meta">
      <span class="card-nums">항목 ${total} · 출처 ${b.stats.sources}</span>
      <span class="badges">${importanceBadges(b.importance)}</span>
      <span class="tags">${tags}</span>
    </div>
  </a>`;
  }).join('\n');

  const body = `<header class="site-header">
  <h1>경쟁사 동향 브리핑</h1>
  <p class="subtitle">매일 아침 정리하는 경쟁사 동향 아카이브</p>
</header>
<main class="card-grid">
${cards}
</main>`;

  return page({ title: '경쟁사 동향 브리핑 아카이브', bodyHtml: body });
}

// ---------- 상세 페이지 (독립 스냅샷) ----------

function renderDetail(b, prev, next) {
  const tags = b.competitors.map((c) => `<span class="tag">#${esc(c)}</span>`).join(' ');
  const bodyHtml = marked.parse(b.body);

  const nav = `<nav class="detail-nav">
  <a href="../../">← 목록으로</a>
  <span class="nav-siblings">
    ${prev ? `<a href="../${esc(prev.slug)}/">← 이전 (${esc(prev.date)})</a>` : ''}
    ${next ? `<a href="../${esc(next.slug)}/">다음 (${esc(next.date)}) →</a>` : ''}
  </span>
</nav>`;

  const body = `${nav}
<article class="detail">
  <header class="detail-header">
    <div class="card-date">${esc(dateLabel(b.date))}</div>
    <h1>${esc(b.title)}</h1>
    <div class="card-meta">
      <span class="badges">${importanceBadges(b.importance)}</span>
      <span class="tags">${tags}</span>
    </div>
    <div class="detail-summary">
      <h2>핵심 요약</h2>
      <p>${esc(b.summary).replace(/\n/g, '<br>')}</p>
    </div>
  </header>
${dashboardHTML(b)}
  <div class="detail-body">
${bodyHtml}
  </div>
</article>
${nav}`;

  return page({ title: `${b.date} — ${b.title}`, bodyHtml: body });
}

// ---------- 메인 ----------

function build() {
  const files = readdirSync(CONTENT_DIR).filter((f) => f.endsWith('.md')).sort();
  if (files.length === 0) {
    console.error('content/briefings/ 에 브리핑이 없습니다');
    process.exit(1);
  }

  const briefings = files.map(parseBriefing);
  // 최신순 정렬 (파일명 = 날짜 기반이므로 slug 역순)
  briefings.sort((a, b) => b.slug.localeCompare(a.slug));

  rmSync(DIST_DIR, { recursive: true, force: true });
  mkdirSync(DIST_DIR, { recursive: true });

  writeFileSync(join(DIST_DIR, 'index.html'), renderIndex(briefings));

  briefings.forEach((b, i) => {
    const prev = briefings[i + 1] ?? null; // 더 과거
    const next = briefings[i - 1] ?? null; // 더 최신
    const dir = join(DIST_DIR, 'briefings', b.slug);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'index.html'), renderDetail(b, prev, next));
  });

  console.log(`빌드 완료: 브리핑 ${briefings.length}건 → dist/ (독립 HTML ${briefings.length + 1}개)`);
}

build();
