import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
const root = path.resolve(import.meta.dirname, '..')
const license = fs.readFileSync(path.join(root, 'LICENSE'), 'utf8')
assert.equal(fs.readFileSync(path.join(root, 'public/about/LICENSE.txt'), 'utf8'), license)
for (const suffix of ['', '/en']) {
  const html = fs.readFileSync(path.join(root, `public/about${suffix}/index.html`), 'utf8')
  assert.ok(html.includes(`href="https://interact.ehuayu.org/about${suffix}"`))
  assert.ok(html.includes('href="https://supabase.com/dashboard"'))
  assert.match(html, /href="\/about\/about.css\?v=[a-f0-9]{12}"/)
  assert.ok(!html.includes('LingoAct'))
  assert.ok(!html.includes('undefined'))
  for (const anchor of ['features', 'deployment', 'start', 'editions', 'license', 'faq']) assert.ok(html.includes(`id="${anchor}"`))
  assert.ok(html.includes('https://supabase.com/dashboard/account/tokens'))
  assert.ok(html.includes('deployment-steps'))
  assert.ok(html.includes('sb_secret_'))
  const grading = html.match(/<div class="written-guide" id="written-grading"[^>]*>([\s\S]*?)<\/div>/)?.[1]
  assert.ok(grading)
  assert.ok(html.includes('href="#written-grading"'))
  assert.ok(grading.includes('href="#deployment"'))
  const guideLabels = suffix
    ? ['Enable individual AI grading', 'Submit answer', 'Answered questions', 'View classroom report', 'Export Excel', 'rerun backend deployment']
    : ['啟用 AI 個別評分', '送出答案', '已作答題目', '下課並產生報告', '檢視課堂報告', '匯出 Excel', '開始自動部署']
  for (const label of guideLabels) assert.ok(grading.includes(label), label)
}
const startup = fs.readFileSync(path.join(root, 'src/routes/PresenterNewPage.tsx'), 'utf8')
assert.ok(startup.includes('href="https://interact.ehuayu.org/about"'))
const setup = fs.readFileSync(path.join(root, 'src/components/BackendSetup.tsx'), 'utf8')
assert.match(setup, /InterAct 使用你自己的 <a href="https:\/\/supabase.com\/dashboard"/)
assert.ok(setup.includes('href="https://interact.ehuayu.org/about/#deployment"'))
console.log('About pages, license, assets and application links verified.')
