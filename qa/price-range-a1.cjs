// A1 acceptance check: Centre Court prices are shown as the day's indicative range from the
// app's price table (standard tickets, not live availability), never as an unverified single
// band; the card, the sample ticket and the recommender agree; the budget filter answers honestly.
//
// Usage: serve app/ (e.g. `python3 -m http.server 4173` inside app/), then
//   BASE=http://127.0.0.1:4173 COMMIT=<sha> node qa/price-range-a1.cjs
// Exit code 0 = every check passed; 1 = at least one check failed (each is listed by name).
//
// Negative control: on a build from before the price range was added, this test must FAIL.
// Note: the table below is copied from the app's PRICES table. It proves what the app displays,
// not that the table matches official prices (no dated official source is held in the repo).
const { chromium } = require('playwright');
const BASE = process.env.BASE || 'http://127.0.0.1:4173';
const HIGH = [130, 130, 155, 155, 200, 200, 250, 250, 295, 295, 345, 345, 400, 400];
const LOW = [85, 85, 105, 105, 130, 130, 165, 165, 190, 190, 225, 225, 255, 255];
const range = d => `£${LOW[d - 1]}–£${HIGH[d - 1]}`;
// 5 gangways on 4 levels x 3 row positions = 15 samples. A missing gangway is a failure.
const SAMPLES = [['1', '101'], ['2', '204'], ['3', '312'], ['5', '503'], ['5', '510']];
const DEPTHS = ['0', '50', '100'];
const EXPECTED_SAMPLES = SAMPLES.length * DEPTHS.length;

const results = [];
const check = (name, ok, detail = '') => results.push({ name, ok: !!ok, detail: ok ? '' : detail });

(async () => {
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  // Record every string the ticket canvas draws, so the ticket can be compared with the card.
  await context.addInitScript(() => {
    window.__drawn = [];
    const fill = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (t, ...a) { window.__drawn.push(String(t)); return fill.call(this, t, ...a); };
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  const text = async sel => ((await page.textContent(sel)) || '').replace(/\s+/g, ' ').trim();
  const openCentreCourt = async () => {
    await page.goto(BASE + '/index.html?test=1');
    await page.click('[data-go="cc"]');
    await page.waitForFunction(() => /£\d/.test(document.getElementById('price')?.textContent || ''), null, { timeout: 60000 });
  };
  const selectSeat = async (level, gangway, depth) => {
    await page.selectOption('#level', level);
    // The gangway list is rebuilt after a level change: wait for it, and fail if it never appears.
    // Options carry no value attribute (value = text), so match on option.value, not [value=...].
    const has = await page.waitForFunction(g => [...document.getElementById('gangway').options].some(o => o.value === g), gangway, { timeout: 5000 }).catch(() => null);
    if (!has) return false;
    await page.selectOption('#gangway', gangway);
    await page.$eval('#depth', (el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); }, depth);
    return true;
  };
  const openTicket = async () => {
    await page.evaluate(() => { window.__drawn = []; });
    await page.click('#book');
    await page.waitForFunction(() => window.__drawn.some(s => /£\d/.test(s)), null, { timeout: 15000 });
    const drawn = await page.evaluate(() => window.__drawn.slice());
    await page.click('.tix button:has-text("Done")');
    await page.waitForTimeout(300);
    return drawn;
  };
  const recommend = async budget => {
    await page.$eval('#f28Budget', (el, v) => {
      // Boundary budgets (84, 85, 130, 131) are not menu options: add them for the test only.
      if (![...el.options].some(o => o.value === v)) el.add(new Option('test £' + v, v));
      el.value = v; el.dispatchEvent(new Event('change', { bubbles: true }));
    }, String(budget));
    await page.waitForTimeout(300);
    return text('#f28Results');
  };

  await openCentreCourt();

  // 1. Card and day list for all 14 days.
  for (let d = 1; d <= 14; d++) {
    await page.selectOption('#day', String(d));
    const price = await text('#price');
    check(`card range day ${d}`, price === range(d), `card shows "${price}", expected "${range(d)}"`);
  }
  const sub = await text('#priceSub');
  check('card says indicative and row band not verified', /indicative/.test(sub) && /not verified/.test(sub), `priceSub "${sub}"`);
  const dayLabels = await page.$$eval('#day option', o => o.map(x => x.textContent));
  check('day list says indicative, not published', dayLabels.length === 14 && dayLabels.every(t => /indicative £/.test(t) && !/published/.test(t)), dayLabels[0]);
  const note = await text('#demo');
  check('card note says not live availability', /not live availability/.test(note), `note "${note.slice(0, 160)}"`);

  // 2. 15 real samples on day 1: every gangway must exist; every sample shows the range.
  await page.selectOption('#day', '1');
  let sampled = 0;
  for (const [level, g] of SAMPLES) {
    const seen = [];
    for (const depth of DEPTHS) {
      const ok = await selectSeat(level, g, depth);
      check(`gangway ${g} present on level ${level} (depth ${depth})`, ok, `gangway ${g} not offered on level ${level}`);
      if (!ok) break;
      sampled++;
      const price = await text('#price');
      seen.push(await text('#seatline'));
      check(`sample ${g} depth ${depth} range`, price === range(1), `card shows "${price}"`);
    }
    if (seen.length === DEPTHS.length) check(`gangway ${g} samples are distinct seats`, new Set(seen).size === DEPTHS.length, seen.join(' / '));
  }
  check(`sample count = ${EXPECTED_SAMPLES}`, sampled === EXPECTED_SAMPLES, `sampled ${sampled}`);

  // 3. Card and sample ticket agree; day change; saved ticket reopened after reload.
  await selectSeat('1', '108', '0');
  let drawn = await openTicket();
  check('ticket price = card (day 1)', drawn.includes(range(1)), `ticket drew ${JSON.stringify(drawn.filter(s => /£/.test(s)))}`);
  check('ticket note indicative (day 1)', drawn.includes('indicative · unverified'), JSON.stringify(drawn.filter(s => /day|indicative/i.test(s))));
  check('ticket disclaimer says not live availability', drawn.some(s => /not live availability/.test(s)), 'no "not live availability" drawn');
  await page.selectOption('#day', '14');
  check('card updates on day change', (await text('#price')) === range(14), await text('#price'));
  drawn = await openTicket();
  check('ticket price = card (day 14)', drawn.includes(range(14)), JSON.stringify(drawn.filter(s => /£/.test(s))));
  check('ticket note indicative (day 14)', drawn.includes('indicative · unverified'), JSON.stringify(drawn.filter(s => /day|indicative/i.test(s))));
  await openCentreCourt();
  await page.selectOption('#day', '14');
  await selectSeat('1', '108', '0');
  const bookLabel = await text('#book');
  check('saved ticket is offered again after reload', /View sample ticket/.test(bookLabel), `book button "${bookLabel}"`);
  drawn = await openTicket();
  check('reopened ticket price = card', drawn.includes(range(14)) && (await text('#price')) === range(14), JSON.stringify(drawn.filter(s => /£/.test(s))));

  // 4. Recommender: honest answers at the boundaries, two-person range, selection lands on the seat.
  await page.selectOption('#day', '1');
  check('"Lowest sampled price" option removed', !(await page.$('#f28Pref option[value="value"]')), 'option still present');
  const r75 = await recommend(75);
  check('budget 75: no match, starts at £85', /No Centre Court seat in the price table is within £75/.test(r75) && /indicative prices start at £85 each \(£170 for two\)/.test(r75) && /not live/.test(r75), r75.slice(0, 200));
  const r84 = await recommend(84);
  check('budget 84: no match', /within £84/.test(r84) && !(await page.$('#f28Results [data-rec]')), r84.slice(0, 200));
  const r85 = await recommend(85);
  check('budget 85: seats, may fit', /£85–£130 each/.test(r85) && /may fit your budget/.test(r85), r85.slice(0, 200));
  const r100 = await recommend(100);
  check('budget 100: seats, may fit', /£85–£130 each/.test(r100) && /may fit your budget/.test(r100), r100.slice(0, 200));
  const r130 = await recommend(130);
  check('budget 130: covers whole range', /£85–£130 each/.test(r130) && /covers the whole indicative range/.test(r130) && !/may fit/.test(r130), r130.slice(0, 200));
  const r131 = await recommend(131);
  check('budget 131: covers whole range', /covers the whole indicative range/.test(r131), r131.slice(0, 200));
  const r150 = await recommend(150);
  check('budget 150: covers whole range', /covers the whole indicative range/.test(r150), r150.slice(0, 200));
  const r0 = await recommend(0);
  check('any budget: range and two-person range', /£85–£130 each/.test(r0) && /2 people: £170–£260/.test(r0) && !/may fit|covers/.test(r0), r0.slice(0, 200));
  const gn = await page.$eval('#f28Rec .gn-note', el => el.textContent);
  check('recommender note says not live availability', /Not live availability/.test(gn) && !/published/.test(gn), gn.slice(0, 160));
  await recommend(100);
  const first = await page.$('#f28Results [data-rec="0"]');
  check('recommendation offered for budget 100', !!first, 'no recommendation button');
  if (first) {
    const label = ((await first.$eval('b', el => el.textContent)) || '').match(/Gangway (\d+) · Row ([A-Z]+)/);
    await first.click();
    await page.waitForTimeout(800);
    const line = await text('#seatline');
    check('recommendation click lands on the stated seat', label && line.includes(`Gangway ${label[1]} · Row ${label[2]}`), `button "${label && label[0]}", card "${line}"`);
    check('selected recommendation shows the range', (await text('#price')) === range(1), await text('#price'));
  }

  check('no page errors', errors.length === 0, errors.join(' | '));
  await browser.close();

  const failed = results.filter(r => !r.ok);
  console.log(`A1 price-range test · base ${BASE} · commit ${process.env.COMMIT || 'not given'} · ${new Date().toISOString()}`);
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.ok ? '' : ' — ' + r.detail}`);
  console.log(`${failed.length ? 'FAIL' : 'PASS'}: ${results.length - failed.length}/${results.length} checks passed; samples ${sampled}/${EXPECTED_SAMPLES}`);
  process.exit(failed.length ? 1 : 0);
})().catch(e => { console.error('ERROR', e); process.exit(1); });
