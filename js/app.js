// 画面の動き：場所の入力、見える回の一覧、空の図、地図（日時の欄は 2026-10-07 オーナー判断でなくした。予報はいつも開いた時刻から）
import {
  makeSat, makeObserver, snapshot, groundTrack, displayName, dirName, heightWord,
  sunElevation, SUN_LIMIT,
} from './astro.js';
import {
  $, esc, DEFAULT_PLACE, scrollBehavior,
  jstParts, hm, md, mdShort, nightKey, nightNoon,
  loadPlace, savePlace, searchPlace, useGeolocation,
} from './shared.js';
import { PHOTOS } from './images.js';

// 予報を出すのは「今夜から7夜分」まで（今日から7日先の朝まで）。先ほど軌道の予報がずれやすいため（2026-09-29 オーナー判断）
const NIGHTS = 7;
const EASY_EL = 40; // 見やすい回＝最も高いところが40°以上（宇宙ステーションは STATION_MIN_EL）
const ISS_RANGE_KM = 1390; // 高さ約420kmのISSが高さ10°以上に見える範囲の目安
// 宇宙ステーションのページ（iss.html・tiangong.html）では、その衛星の回だけをいつも出す（<body data-sat="番号">）
const FIXED_SAT = Number(document.body.dataset.sat) || null;
// 7夜とも見えないとき、その先どこまで「次に見え始める日」を探すか（今日から約3週間。2026-10-02 オーナー判断：日付だけ出す）
const AHEAD_DAYS = 14;

const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

const savedPlace = loadPlace();
const state = {
  sats: [],
  satById: new Map(),
  place: savedPlace || DEFAULT_PLACE,
  firstVisit: !savedPlace, // まだ場所を選んだことがない（仮に東京で表示している）
  baseTime: Date.now(),
  passes: [],
  night: null,
  minEl: EASY_EL,
  onlyBig: true, // 最初は明るい衛星だけ
  onlyStations: false,
  onlySat: null, // 図鑑の「この衛星が見える時間を調べる」から来たとき、その衛星の番号（その衛星の回だけを出す）
  jumpToSat: false, // その衛星が見える最初の夜を選ぶ（計算が終わったときに1回だけ。場所や日時を変えたときも選び直す）
  ahead: null, // 宇宙ステーションのページで7夜とも見えないときの、その先の回（null＝探していない／'loading'／見つかった回の配列）
  computing: false, // 見える回を計算しているあいだ（「見える回がありません」を早まって出さないため）
  scrollToList: false, // 図鑑から来たとき、最初の計算が終わったら一覧へ移る（1回だけ）
  selected: null, // 選んだ回
  anchor: Date.now(), // 時刻つまみの中心
  offset: 0, // 分
  playTimer: null,
  live: true, // 地図と空の図が「いま」を見ている（時間に合わせて自動で動く）。つまみ・▶︎・回を選ぶと止まり、「今」で戻る
  reqId: 0,
  data: 'loading', // 軌道データ：loading／ok／error
  skyMode: 'front', // 回を選んだときの空の図：front（正面の空）／dome（空全体＝丸い図）。選んでいないときはいつも丸い図（2026-12-29 オーナー判断）
  colorMode: 'vis', // 地図の点の色分け：vis（見えるかどうか）／country（国別）。開くたびに「見えるかどうか」から始める（2026-09-30 オーナー判断）
};

// ---------- 日時 ----------
// その時刻から見た「今夜」。午前中でも、空が明るくなって夜が終わっていれば、その日の夕方からの夜を指す
function currentNightKey(ms) {
  if (jstParts(ms).h < 12) {
    const obs = makeObserver(state.place.lat, state.place.lon);
    if (sunElevation(obs, new Date(ms)) > SUN_LIMIT) return nightKey(ms + 12 * 3600000);
  }
  return nightKey(ms);
}

// ---------- 場所 ----------
function setColorMode(mode) {
  state.colorMode = mode;
  document.querySelectorAll('.seg button[data-mode]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.mode === mode)));
  $('legend-vis').hidden = mode !== 'vis';
  $('legend-country').hidden = mode !== 'country';
  // 国別は凡例がないと色の意味が分からない（中国の黄色を「見える」と読み違える）ので、自動で開く
  if (mode === 'country') setLegendOpen(true);
  renderView();
}
function setLegendOpen(open) {
  $('legends').classList.toggle('is-collapsed', !open);
  $('legend-toggle').setAttribute('aria-expanded', String(open));
  $('legend-arrow').textContent = open ? ' ▴' : ' ▾';
}

// 現在地を使っているあいだは「現在地」ボタンに「✓」と黄色の枠を付ける（2026-10-07 オーナー判断。別の場所を選んだら元に戻す）。
// 付けるのは、このページを開いているあいだにボタンで現在地を取ったときだけ。開き直したときに前回の現在地へ付けると、
// 出かけた先で「いまいる場所の予報」と見誤るため（2026-10-07 sat-designer の指摘）。
// 押すたびに現在地を取り直すボタンなので、切り替えのボタン（aria-pressed）にはせず、読み上げには「（使用中）」と添える。✓は読み上げない
function markGeoBtn(on) {
  $('geo-btn').classList.toggle('is-current', on);
  $('geo-btn').innerHTML = on ? '<span class="geo-check" aria-hidden="true">✓</span>現在地<span class="sr-only">（使用中）</span>' : '現在地';
}

// 予報はいつも開いた時刻から出す（日時の欄はなくした。2026-10-07 オーナー判断）。
// 開いたまま時間がたってからこのページに戻ってきたときは、いまの時刻で取り直す（iPhone はタブに戻っても読み込み直さないため）。
// 選んでいた回がまだ終わっていなければ選び直し、選んでいた夜も残す（見上げる直前に戻ってきて、選んだ回が消えないように。
// 2026-10-07 sat-reviewer の指摘）。3時間以上たっていれば軌道データも読み直す（失敗したら今のデータのまま）
// quiet：「いま」を見たまま開いているときの取り直し。計算が終わるまで前の一覧を残す（PC では一覧がいつも見えているため）
async function refreshIfStale(quiet = false) {
  if (state.data !== 'ok' || state.refreshing || Date.now() - state.baseTime < 30 * 60000) return;
  state.refreshing = true;
  if (Date.now() - state.loadedAt > 3 * 3600000) {
    try { applySatData(await loadSatData()); } catch { /* 読み直せなければ今のデータで続ける */ }
  }
  showDataAge(state.lastData); // データが古くなっていれば注意を出す
  const sel = state.selected;
  const restore = { night: state.night, satId: sel?.satId, t: sel?.start.t, e: sel?.end.t };
  state.restore = restore;
  setBaseTime(Date.now(), quiet === true);
  state.refreshing = false;
}

// 軌道データを読む・計算係に渡す（開いたときと、時間がたって戻ってきたとき）
async function loadSatData() {
  const res = await fetch('data/sats.json', { cache: 'no-cache' });
  if (!res.ok) throw new Error(res.status);
  return res.json();
}
function applySatData(data) {
  state.sats = data.sats.map(makeSat);
  state.satById.clear();
  state.sats.forEach((s) => state.satById.set(s.id, s));
  worker.postMessage({ type: 'data', sats: data.sats });
  state.lastData = data;
  state.loadedAt = Date.now();
  showDataAge(data);
}

function setPlace(p) {
  state.place = p;
  savePlace(p);
  state.firstVisit = false;
  $('place-notice').hidden = true;
  $('place-name').textContent = p.name;
  markGeoBtn(false); // 現在地ボタンから来たときは、呼んだ側で付け直す
  updateSummary();
  // スマホでも「場所」の欄は開いたままにする（閉じるのは「閉じる」ボタンで。2026-10-05 オーナー判断）
  $('place-results').hidden = true;
  // 欄が開いたままなので、切り替わったことを一言で知らせる（#place-msg は読み上げにも伝わる）
  $('place-msg').classList.remove('is-error');
  // ボタンのありかの案内は付けない（一覧がすぐ下にあり、ボタンの名前で分かるため。2026-10-07 オーナー判断）
  $('place-msg').textContent = `${p.name}の予報に切り替えました。`;
  $('to-list').hidden = false; // スマホだけに出る（CSS）。見える時間（一覧）へひと押しで移れるように
  unselect();
  state.restore = null; // 取り直しの途中で場所を変えたら、前の場所で選んでいた夜・回は当てはめない
  if (state.onlySat) state.jumpToSat = true; // 1機に絞っているときは、新しい場所でその衛星が見える最初の夜を選び直す
  updateObserverOnMap(true);
  requestPasses();
  renderView();
}

// スマホで畳んでいる「場所」の欄の要約と開け閉め
function updateSummary() {
  // 仮の場所（東京）のときは要約で伝える（スマホ・タブレット。開いていても畳んでいても。2026-12-13 sat-designer の点検で、
  // 案内の枠と要約の地名が続けて2回出ていたので、要約の1行にまとめた。PC は要約がないので案内の枠 #place-notice で伝える）
  // 仮の場所のときは「東京（千代田区）」「で表示しています」を途中で割らない（狭い画面で「千代田／区」「表／示」と切れないように）
  if (state.firstVisit) $('sum-place').innerHTML = '仮に<span class="nowrap">東京（千代田区）</span><span class="nowrap">で表示しています</span>';
  else $('sum-place').textContent = state.place.name;
  // PC は仮の場所のあいだ、案内の枠と「選んでいる場所：東京都千代田区」が続けて出るので、後ろを隠す（2026-12-13 sat-designer）
  $('place-name').closest('.current-place').hidden = state.firstVisit;
  $('sum-msg').textContent = state.data === 'error' ? '軌道データを読み込めませんでした' : '';
}
function toggleControls(open) {
  $('controls').classList.toggle('is-collapsed', !open);
  $('controls-toggle').setAttribute('aria-expanded', String(open));
  // 「変える ▾」／「閉じる ▴」（2026-10-07 オーナー判断。言葉で何ができるか、矢印で開け閉めだと分かるように。凡例ボタンと同じ矢印）
  $('controls-toggle-label').textContent = open ? '閉じる' : '変える';
  $('controls-toggle-arrow').textContent = open ? ' ▴' : ' ▾';
  updateSummary();
}

// ---------- 見える回の計算（裏で行う） ----------
const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
worker.onmessage = (e) => {
  const m = e.data;
  if (m.id !== state.reqId) return; // 古い依頼の結果は捨てる
  if (m.type === 'progress') {
    if (!state.quiet) $('passes-status').textContent = `計算しています…（${Math.round(m.p * 100)}%）`;
  } else if (m.type === 'ahead') {
    state.ahead = m.passes;
    renderPasses();
    renderView();
  } else if (m.type === 'passes') {
    // 目立たない取り直し（quiet）の計算中に前の一覧で回を選んでいたら、新しい一覧の同じ回を選び直す（2026-12-06 sat-reviewer の指摘）
    const pickedMeanwhile = state.quiet && state.selected && !state.restore?.satId ? state.selected : null;
    state.passes = m.passes;
    state.computing = false;
    state.quiet = false;
    requestAhead();
    const keys = nightKeys();
    if (!keys.includes(state.night)) state.night = keys[0];
    // 図鑑から来たときは、その衛星が見える最初の夜を選んでおく
    if (state.jumpToSat) {
      state.jumpToSat = false;
      state.night = keys.find((k) => filteredPasses(k).length > 0) || state.night;
      // 図鑑から来たのはこの衛星の見える時間を知るためなので、一覧へ移る（最初の1回だけ）
      // （宇宙ステーションのページは、先頭の見出しと説明から読んでもらうので移らない）
      if (state.scrollToList) $('passes').scrollIntoView({ behavior: 'auto', block: 'start' });
      state.scrollToList = false;
    }
    // 戻ってきて取り直したとき：選んでいた夜がまだあれば残し、選んでいた回がまだ終わっていなければ選び直す
    let again = null;
    if (state.restore) {
      const { night, satId, t, e } = state.restore;
      state.restore = null;
      if (keys.includes(night)) state.night = night;
      // 同じ衛星で、選んでいた回と時間が重なる回を選び直す（計算し直すと始まりの時刻が少しずれることがあるため、時刻の一致では探さない）
      if (satId) again = state.passes.find((p) => p.satId === satId && p.start.t <= e && p.end.t >= t && p.end.t > Date.now()) || null;
    }
    if (pickedMeanwhile) {
      const { satId, start: { t }, end: { t: e } } = pickedMeanwhile;
      again = state.passes.find((p) => p.satId === satId && p.start.t <= e && p.end.t >= t && p.end.t > Date.now()) || null;
      state.night = nightKey(pickedMeanwhile.start.t);
      if (!again) unselect(); // 終わっていたら外して「いま」に戻す
      else state.selected = null; // 下の showPass で選び直す（同じ回を押した扱いで外れないように）
    }
    renderNightTabs();
    renderPasses();
    renderView(); // 「次に見える回」の案内を出すため
    if (again) showPass(again);
  }
};
worker.onerror = () => {
  $('passes-status').textContent = '計算できませんでした。ページを読み込み直してください。';
};

function requestPasses(quiet = false) {
  if (state.sats.length === 0) return;
  state.reqId += 1;
  state.quiet = quiet;
  // quiet のときは、計算が終わるまで前の一覧と夜のタブをそのまま出しておく
  if (!quiet) state.passes = [];
  state.computing = !quiet;
  if (!quiet) keepViewWhile(() => {
    renderNightTabs(); // 前の場所や日時の回数を出したままにしない（計算が終わるまで「…」）
    $('pass-list').innerHTML = '';
    $('passes-status').textContent = '計算しています…';
  });
  // 最後の夜も明け方まで計算する（途中で切れた夜を作らない）
  const keys = nightKeys();
  const end = nightNoon(keys[keys.length - 1]) + 86400000;
  // 開いた時刻より30分前から計算する（2026-10-08 sat-reviewer の指摘）。開いた時刻から計算すると、その時刻にもう見えている回が
  // 「開いた時刻に見え始めた」扱いになり、始まりの時刻・現れ方・「短い」の目印が事実と違ってしまうため。終わった回は一覧に出さない（visiblePass の作り）
  const from = state.baseTime - 30 * 60000;
  const days = (end - from) / 86400000;
  worker.postMessage({ type: 'passes', id: state.reqId, lat: state.place.lat, lon: state.place.lon, start: from, days });
}

// 宇宙ステーションのページで、7夜のうちに一度も見えない（低い回も含めて）とき、
// または低い回しかないとき（2026-10-05 オーナー判断）に、その先を探す。
// 7夜より先は軌道の変化で時刻がずれやすいので、画面には日付だけを出す
function requestAhead() {
  state.ahead = null;
  state.aheadEasyOnly = false;
  const sat = state.satById.get(FIXED_SAT);
  const mine = state.passes.filter((p) => p.satId === FIXED_SAT);
  if (!FIXED_SAT || !sat || mine.some((p) => isEasy(p, sat))) return;
  state.aheadEasyOnly = mine.length > 0; // 低い回はあるが、見やすい回（30°以上）がない
  state.ahead = 'loading';
  const keys = nightKeys();
  const start = nightNoon(keys[keys.length - 1]) + 86400000;
  worker.postMessage({ type: 'ahead', id: state.reqId, lat: state.place.lat, lon: state.place.lon, start, days: AHEAD_DAYS, satId: FIXED_SAT });
}
// 「次は○月○日ごろの明け方から見え始める見込み」の文（日付だけ。時刻は出さない）
function aheadText() {
  if (!Array.isArray(state.ahead)) return '';
  if (state.aheadEasyOnly) { // 7夜のうちに低い回しかないときは、「見やすい回」がいつからかだけを言う
    const easy = state.ahead.find((p) => Math.round(p.max.el) >= STATION_MIN_EL);
    return easy
      ? `見やすい回（高さ${STATION_MIN_EL}°以上）は、<b>${md(easy.start.t)}ごろの${whenWord(easy.start.t).split(' ')[1]}</b>から見える見込みです。日が近づいたら、もう一度確かめてください。`
      : `見やすい回（高さ${STATION_MIN_EL}°以上）は、その先${AHEAD_DAYS}日ほども無い見込みです。`;
  }
  const first = state.ahead[0];
  if (!first) return `その先${AHEAD_DAYS}日ほども見える回はない見込みです。`;
  const when = (p) => `<b>${md(p.start.t)}ごろの${whenWord(p.start.t).split(' ')[1]}</b>`; // 日付だけ太く（文の中で目で拾いやすく）
  const easy = state.ahead.find((p) => Math.round(p.max.el) >= STATION_MIN_EL);
  const high = easy && easy !== first ? `（見やすい回（高さ${STATION_MIN_EL}°以上）は${when(easy)}から）` : '';
  return `次は${when(first)}から見え始める見込みです${high}。日が近づいたら、もう一度確かめてください。`;
}

// 予報を出せる最後の夜（今日から見た「今夜」を含めて7夜目）
function lastNightKey() {
  return nightKey(nightNoon(currentNightKey(Date.now())) + (NIGHTS - 1) * 86400000 + 3600000);
}
// 予報を出す夜の一覧（開いた時刻から見た「今夜」から、最後の夜まで。多くて7夜分）
function nightKeys() {
  const first = nightNoon(currentNightKey(state.baseTime));
  const last = nightNoon(lastNightKey());
  const n = Math.max(1, Math.min(NIGHTS, Math.round((last - first) / 86400000) + 1));
  return Array.from({ length: n }, (_, i) => nightKey(first + i * 86400000 + 3600000));
}

// 見やすい回＝高さ40°以上。宇宙ステーションはとても明るいので30°以上も含める
const STATION_MIN_EL = 30; // 2026-12-29 オーナー判断で25°から上げた（30°未満は「低め」と書くので、「見やすい」と並ばないように。heightWord とそろえる）
const SHORT_SEC = 120; // 「短い」の目印：見えている時間が2分未満
// 見やすい回か（絞り込みの「見やすい回だけ」と同じ基準。札に「見やすい」を出すのに使う）
// 高さは画面に出す数字（四捨五入した値）で比べる。「40°」と出ているのに見やすい回に入らない、を防ぐ
const isEasy = (p, sat) => Math.round(p.max.el) >= (sat?.bright ? STATION_MIN_EL : EASY_EL);
// 絞り込み。f で一部の条件を外した数も数えられる（0回のときの案内に使う）
function filteredPasses(key, f = {}) {
  return state.passes.filter((p) => nightKey(p.start.t) === key && matchesFilters(p, f));
}
// いまの絞り込み（見やすい回だけ・明るい衛星だけ・宇宙ステーションだけ）に合う回か
function matchesFilters(p, f = {}) {
  if (p.end.t < Date.now()) return false; // もう終わった回は出さない（開いたまま時間がたったとき）
  const minEl = f.minEl ?? state.minEl;
  const onlyBig = f.onlyBig ?? state.onlyBig;
  const onlyStations = f.onlyStations ?? state.onlyStations;
  const sat = state.satById.get(p.satId);
  if (Math.round(p.max.el) < (sat?.bright ? Math.min(minEl, STATION_MIN_EL) : minEl)) return false; // 画面の数字とそろえて四捨五入で比べる
  return satMatches(sat, p.satId, onlyBig, onlyStations);
}
// 衛星そのものが絞り込み（1機だけ・宇宙ステーションだけ・明るい衛星だけ）に合うか
function satMatches(sat, id = sat?.id, onlyBig = state.onlyBig, onlyStations = state.onlyStations) {
  if (state.onlySat && id !== state.onlySat) return false;
  if (onlyStations && !sat?.bright) return false;
  if (onlyBig && !sat?.big) return false;
  return true;
}
// 1機に絞っていて、この先の夜に条件に合う回がないときの文。
// 「見やすい回だけ」で0回になっているだけなら、そう言い、外すと何回あるかも添える（「見える回がない」と言い切らない）
function satNoneText(name) {
  const keys = nightKeys();
  const easyOnly = state.minEl > 10;
  const low = easyOnly ? keys.reduce((n, k) => n + filteredPasses(k, { minEl: 10 }).length, 0) : 0;
  return `この先${keys.length}夜は、${name ? `${name}の` : ''}${easyOnly ? '見やすい回' : '見える回'}がありません。${low ? `「見やすい回だけ」を外すと${low}回あります。` : ''}`;
}

// ---------- 図鑑から来たとき：その衛星の回だけを出す ----------
// 図鑑の「この衛星が見える時間を調べる」は index.html?sat=番号 で来る。
// その衛星を見るのが目的なので、低い回も含めて全部出す（絞り込みのチェックも外して見せる。2026-10-01 オーナー判断）
function applySatFromUrl() {
  const id = FIXED_SAT || Number(new URLSearchParams(location.search).get('sat'));
  const sat = id && state.satById.get(id);
  // 宇宙ステーションのページで、その衛星が軌道データに入っていないとき：ほかの衛星を出さず、取れていないことを知らせる（renderPasses）
  if (FIXED_SAT && !sat) { state.onlySat = FIXED_SAT; return; }
  if (!sat) return;
  state.onlySat = id;
  state.jumpToSat = true;
  state.scrollToList = !FIXED_SAT;
  state.onlyBig = false; state.minEl = 10; state.onlyStations = false;
  $('only-big').checked = false; $('only-easy').checked = false; $('only-stations').checked = false;
  // 1機に絞っているあいだは「明るい衛星だけ」「宇宙ステーションだけ」を隠す（その衛星が当てはまらないと、全部の夜が0回になって
  // 「7夜とも見えない」と事実と違う知らせになるため。当てはまる衛星では押しても何も変わらない）
  setSatOnlyChips(true);
  $('sat-only-name').textContent = displayName(sat);
  $('sat-only').hidden = false;
}
function setSatOnlyChips(hide) {
  $('only-big').closest('.chip').hidden = hide;
  $('only-stations').closest('.chip').hidden = hide;
  // 「見やすい回だけ」の説明の高さも、いまの衛星に合わせる（宇宙ステーションは30°以上）。
  // 1機に絞っていないときは、宇宙ステーションの基準も添える（前は絞り込みの下の案内で伝えていた。2026-12-13）
  const sat = state.onlySat && state.satById.get(state.onlySat);
  // かっこの部分は折れない塊にする（「25°／以上）」と割れないように）
  $('only-easy').closest('.chip').querySelector('.chip-sub').innerHTML = !hide
    ? `高さ${EASY_EL}°以上<span class="nowrap">（ISS・天宮は${STATION_MIN_EL}°）</span>`
    : `高さ${sat?.bright ? STATION_MIN_EL : EASY_EL}°以上を通る`;
}
function clearOnlySat() {
  state.onlySat = null;
  $('sat-only').hidden = true;
  // 絞り込みも最初の状態（明るい衛星だけ・見やすい回だけ）に戻す（2026-10-01 オーナー判断）
  state.onlyBig = true; state.minEl = EASY_EL; state.onlyStations = false;
  $('only-big').checked = true; $('only-easy').checked = true; $('only-stations').checked = false;
  setSatOnlyChips(false);
  if (state.selected && !matchesFilters(state.selected)) unselect(); // 絞り込みを変えたときと同じく、条件に合わなくなった回は選ぶのをやめる
  history.replaceState(null, '', location.pathname); // 読み込み直しても戻らないよう、アドレスからも外す
  renderNightTabs();
  renderPasses();
  renderView();
  $('h-passes').focus({ preventScroll: true }); // 押したボタンが消えるので、操作位置を一覧の見出しへ
}

// 地図の時刻に見える衛星がないとき、次に見える回（いまの絞り込みに合うもの）を案内する
function nextPassAfter(t) {
  return state.passes.find((p) => p.end.t > t && matchesFilters(p)) || null;
}
// 選んでいた回を外して、地図と空の図を「いま」に戻す（2026-12-06 オーナー判断。「今」を押すと選んだ回が外れる作りと対にする。
// 外した回の時刻（何日も先のこともある）で地図が止まったままにならないように）
function unselect() {
  if (!state.selected) return;
  state.selected = null;
  stopPlay();
  state.live = true;
}
function showPass(p) {
  state.night = nightKey(p.start.t);
  renderNightTabs();
  selectPass(p);
}

function nightLabel(key) {
  const now = Date.now();
  const today = currentNightKey(now);
  const diff = Math.round((nightNoon(key) - nightNoon(today)) / 86400000);
  // 深夜0時すぎ〜夜明け（まだ前の晩の続き）は、前の晩を「明け方まで」、その日の夜を「今夜」と呼ぶ
  // （日付が変わってから見た人にとって「今夜」はその日の夜のため）
  const afterMidnight = jstParts(now).h < 12 && today !== nightKey(now + 12 * 3600000);
  if (afterMidnight) {
    if (diff === 0) return '明け方まで';
    if (diff === 1) return '今夜';
    if (diff === 2) return '明日の夜';
  } else {
    if (diff === 0) return '今夜';
    if (diff === 1) return '明日の夜';
    if (diff === -1) return '昨夜';
  }
  return mdShort(nightNoon(key));
}

const morningDate = (ms) => mdShort(ms).replace(/（.*/, ''); // 「1/3（日）」→「1/3」

const isMorning = (p) => { const { h } = jstParts(p.start.t); return h >= 3 && h < 12; }; // 翌朝（3時〜）の回か。日付のタブと一覧の「翌朝」の見出しで同じ基準

function renderNightTabs() {
  const box = $('night-tabs');
  box.innerHTML = nightKeys().map((k) => {
    // 計算しているあいだは回数を出さない（まだ回が無いので「0回」と出てしまうため）
    const list = state.computing ? [] : filteredPasses(k);
    const label = nightLabel(k);
    // 回数は夜（〜2時台）と翌朝（3時〜）に分けて出す：「夜2・翌朝5回」。合計だけだと、朝の回が混じっていることに気づけないため（2026-12-30 オーナー判断）。
    // 最後に「回」を付けるのは、「翌朝5」だけだと「翌朝5時」と読めるため（同日 sat-designer の指摘）
    // 片方しかない夜：夜だけなら「夜 3回」。全部が翌朝なら「1/3の朝 2回」と、その朝の日付で出す（「今夜 2回」だと今日の夜に見えると思われ、
    // 「1/2（土） 翌朝」だと土曜の朝と読まれて1日早く起きる人が出るため。2026-12-29 オーナー判断。「夜2・翌朝5回」は夜のすぐ後に続くので読み違えにくい）。
    // 「明け方まで」はもうその朝のことなので分けない
    const morning = list.filter(isMorning).length;
    const night = list.length - morning;
    const split = label !== '明け方まで' && list.length > 0;
    const n = state.computing ? '…'
      : !split ? `${list.length}回`
        : !morning ? `夜 ${night}回`
          : !night ? `${morningDate(list[0].start.t)}の朝 ${morning}回`
            : `夜${night}<span class="sr-only">回、</span><span class="tab-dot" aria-hidden="true">・</span>翌朝${morning}回`; // 読み上げは「夜2回、翌朝5回」
    const sel = k === state.night;
    const empty = !state.computing && !list.length ? ' data-empty' : ''; // 0回の夜は控えめに（回のある夜を見つけやすく）
    return `<button type="button" class="night-tab" data-k="${k}" aria-pressed="${sel}"${empty}>${esc(label)}<span class="sr-only">、</span><small${split && morning ? ' class="is-long"' : ''}>${n}</small></button>`;
  }).join('');
}

function routeText(p) {
  const s = p.start, m = p.max, e = p.end;
  const startTxt = {
    horizon: `<b>${dirName(s.az)}</b>の低い空から現れ`,
    shadow: `<b>${dirName(s.az)}</b>の空（高さ${Math.round(s.el)}°）で急に現れ`,
    dusk: `<b>${dirName(s.az)}</b>の空（高さ${Math.round(s.el)}°）で見え始め`,
  }[s.why];
  const maxTxt = `<b>${dirName(m.az)}</b>で最も高く <b>${Math.round(m.el)}°（${heightWord(m.el)}）</b>`;
  const endTxt = {
    horizon: `<b>${dirName(e.az)}</b>の低い空へ沈む`,
    shadow: `<b>${dirName(e.az)}</b>の空で消える（地球の影に入る）`,
    dawn: `<b>${dirName(e.az)}</b>の空で見えなくなる（空が明るくなる）`,
  }[e.why];
  return `${startTxt}、${maxTxt}、${endTxt}。`;
}

// 絞り込みを変えたとき。選んでいた回が条件に合わなくなったら、選択を外す（地図に「選んだ回」が残らないように）
function onFilterChange() {
  if (state.selected && !matchesFilters(state.selected)) unselect();
  renderNightTabs();
  renderPasses();
  renderView();
}

// 1機に絞っているときの帯：低い回まで出しているか、7夜とも見えないかを、いまの計算と絞り込みに合わせて出し直す
function updateSatOnlyBar() {
  const keys = nightKeys();
  const none = !state.computing && !keys.some((k) => filteredPasses(k).length > 0);
  // 7夜とも見えないときは、帯の中で知らせる（一覧の上の案内文は、スマホでは画面の外になりやすいため）。
  // 低い回しかないときも、見やすい回がいつからかを帯で知らせる
  const lowOnly = !state.computing && !none && state.aheadEasyOnly && Array.isArray(state.ahead);
  $('sat-only-low').hidden = state.minEl > 10 || lowOnly; // 低い回しかないときは、すぐ下の文と重なるので出さない
  $('sat-only-none').innerHTML = none ? `${satNoneText()}${aheadText()}`
    : lowOnly ? `この先${keys.length}夜は、低い空を通る回だけです。${aheadText()}` : '';
  $('sat-only-none').hidden = !(none || lowOnly);
  // 場所をまだ選んでいない人（図鑑から初めて来た人）には、仮に東京の予報だと帯でも伝える（一覧へ移ると上の案内が見えなくなるため）。
  // 宇宙ステーションのページは一覧へ移らず、すぐ上の「場所」の要約（PC は案内の枠）で伝わっているので出さない（2026-10-08 オーナー判断。同じ案内が2回続かないように）
  $('sat-only-place').hidden = !state.firstVisit || !!FIXED_SAT;
  // 宇宙ステーションのページは、知らせがないとき帯をボタンだけにする（帯の文は大見出しと同じことなので出さない。2026-12-13 オーナー判断）
  $('sat-only').classList.toggle('is-bare', !!FIXED_SAT && !(none || lowOnly));
}

// スマホでは一覧が地図より上にあるので、一覧が画面より上に流れているときに作り直すと、長さが変わったぶん地図が上下に飛ぶ。
// 地図（とその下）を見ているあいだは、見ている位置を保つ（2026-10-06 sat-designer の指摘。PC は一覧の箱の中だけが動くので関係ない）
function keepViewWhile(fn) {
  const passes = $('passes');
  const keep = !boxScrolls(passes) && passes.getBoundingClientRect().bottom < BAR_H;
  const before = keep ? $('view').getBoundingClientRect().top : 0;
  fn();
  if (keep) window.scrollBy({ top: $('view').getBoundingClientRect().top - before, behavior: 'instant' });
}
function renderPasses() { keepViewWhile(renderPassesInner); }
// 絞り込みの要約（スマホで畳んでいるときに出す）。隠している絞り込み（宇宙ステーションのページ）は数えない
function updateFilterSummary() {
  const on = [...document.querySelectorAll('.filters .chip:not([hidden]) input:checked')]
    .map((i) => i.closest('.chip').querySelector('.chip-title').textContent);
  // 条件1つにつき1行（2026-10-07 オーナー判断。スマホはどのみち条件の間で折り返すので高さは変わらず、行頭や行末に「・」が残らない）。
  // 名前の途中で改行しないよう1つずつ包む（名前はページの中の決まった文字なので、そのまま入れてよい）。読み上げで区切れるよう、見えない「、」を挟む。
  // 1機だけ出しているときは「すべての回」と言うと帯と食い違うので、「低い回も表示」と言う。「なし」と「（…）」の間でだけ折り返す
  $('filters-sum').innerHTML = on.length ? on.map((t) => `<span class="nowrap">${t}</span>`).join('<span class="sr-only">、</span><br>')
    : `<span class="nowrap">なし</span><span class="nowrap">（${state.onlySat ? '低い回も表示' : 'すべての回を表示'}）</span>`;
}
function toggleFilters(open) {
  $('filters-box').classList.toggle('is-collapsed', !open);
  $('filters-toggle').setAttribute('aria-expanded', String(open));
  $('filters-toggle-label').textContent = open ? '閉じる' : '変える'; // 読み上げ用の「絞り込みを」は残す
  $('filters-toggle-arrow').textContent = open ? ' ▴' : ' ▾';
}
// 0回のときの「『○○』を外して見る」ボタン（絞り込みが畳まれていて外す場所が見えないため。2026-10-07 sat-designer の指摘）
function showUndo(id, name) {
  const b = $('filter-undo');
  b.hidden = !id;
  if (id) { b.dataset.id = id; b.innerHTML = `<span class="nowrap">「${name}」</span><span class="nowrap">を外して見る</span>`; } // 言葉の途中で改行しない（名前は決まった文字）
}
function renderPassesInner() {
  updateFilterSummary();
  showUndo(null);
  const list = filteredPasses(state.night);
  const status = $('passes-status');
  status.classList.remove('is-error', 'is-notice');
  if (FIXED_SAT && !state.satById.get(FIXED_SAT)) {
    status.textContent = 'いまは、この衛星の軌道データを取得できていません。時間をおいて、ページを読み込み直してください。';
    status.classList.add('is-notice');
    $('pass-list').innerHTML = '';
    return;
  }
  if (state.computing) { // 計算が終わるまでは「回がない」と言わない
    status.textContent = '計算しています…';
    $('pass-list').innerHTML = '';
    if (state.onlySat) updateSatOnlyBar(); // 前の場所の「次は○日ごろから」を残さない（2026-12-13 sat-reviewer の指摘）
    return;
  }
  if (state.onlySat) updateSatOnlyBar();
  const label = nightLabel(state.night);
  if (list.length === 0) {
    // どの絞り込みを外せば回が出るかを、1つずつ試して案内する
    const tries = [
      [state.onlyStations, '宇宙ステーションだけ', { onlyStations: false }, 'only-stations'],
      [state.onlyBig, '明るい衛星だけ', { onlyBig: false }, 'only-big'],
      [state.minEl > 10, '見やすい回だけ', { minEl: 10 }, 'only-easy'],
    ];
    const hit = tries.map(([on, name, f, id]) => on && [name, filteredPasses(state.night, f).length, id]).find((x) => x && x[1] > 0);
    if (hit) showUndo(hit[2], hit[0]);
    // 1機だけで、7夜とも「見やすい回」がないが低い回はあるとき（帯で「外すと○回あります」と言っている）
    else if (state.onlySat && state.minEl > 10 && nightKeys().some((k) => filteredPasses(k, { minEl: 10 }).length > 0)) showUndo('only-easy', '見やすい回だけ');
    const only = state.onlySat && state.satById.get(state.onlySat);
    if (only && !hit) {
      // その衛星だけを出しているとき：ほかの夜に回があるかで言い分ける
      const any = nightKeys().some((k) => filteredPasses(k).length > 0);
      status.textContent = any
        ? `${label}は、${displayName(only)}の${state.minEl > 10 ? '見やすい回' : '見える回'}がありません。ほかの日を選んでください。`
        : ''; // 7夜とも無いことは、上の帯（#sat-only-none）で知らせている。同じ知らせを重ねると「次は○日ごろから」が埋もれるため
      status.classList.add('is-notice'); // 残念な知らせなので、件数の表示より目立たせる
    } else {
      status.textContent = hit
        ? `${label}は、条件に合う回がありません。「${hit[0]}」を外すと${hit[1]}回あります。`
        : `${label}は、見える回がありません。ほかの日を選んでください。`;
    }
  } else {
    // 開いた時刻が夜の途中なら、そこから後の分だけだと分かるようにする
    const noon = nightNoon(state.night);
    // 日付と時刻の範囲をそれぞれ折れない塊にする（狭い画面で「翌／朝」と言葉の途中で折れないように。2026-12-13 sat-designer）
    const [day, sep, span] = state.baseTime > noon
      ? [md(state.baseTime), ' ', `${hm(state.baseTime)}以降〜${jstParts(state.baseTime).h < 12 ? '朝' : '翌朝'}`]
      : [`${md(noon)}の夕方`, '', '〜翌朝'];
    const n = `${list.length}回`;
    status.innerHTML = label.includes('/')
      ? `<span class="nowrap">${esc(day)}</span>${sep}<span class="nowrap">${esc(span)}：${n}</span>`
      : `${esc(label)}<span class="nowrap">（${esc(day)}</span>${sep}<span class="nowrap">${esc(span)}）：${n}</span>`;
  }
  // 夜と翌朝の両方に回がある夜は、翌朝の最初の札の前に「翌朝（12/31）」の見出しを入れる（日付のタブの「夜4・翌朝4回」と同じ言葉で、
  // どこからが朝の回か分かるように。2026-12-30 オーナー判断）。タブを分けない「明け方まで」には入れない
  const dawnAt = label === '明け方まで' ? -1 : list.findIndex(isMorning);
  $('pass-list').innerHTML = list.map((p, at) => {
    const sat = state.satById.get(p.satId);
    const i = state.passes.indexOf(p);
    const sec = (p.end.t - p.start.t) / 1000;
    // 2分未満は「約2分間」と丸めると「短い（2分未満）」の目印と食い違うので、細かく言う
    const minsText = sec < 45 ? '1分未満' : sec < 75 ? '約1分間' : sec < SHORT_SEC ? '約1分半' : `約${Math.round(sec / 60)}分間`;
    // 「見やすい」はいつも出す（「明るい」と同じ扱い。2026-10-01 オーナー判断）
    const easy = isEasy(p, sat) ? '<span class="tag tag-easy">見やすい</span>' : '';
    // 「短い」：見えている時間が2分未満の回。見つけにくいことを前もって伝える（2026-10-02 オーナー判断。すべての一覧で同じ基準）
    const short = sec < SHORT_SEC ? '<span class="tag tag-short">短い（2分未満）</span>' : '';
    const tags = sat.bright
      ? `<span class="tag tag-station">とても明るい</span>${easy}${short}`
      : `${sat.big ? '<span class="tag tag-big">明るい</span>' : ''}${easy}${short}`;
    // 種類（「ロケットの一部」など）は目印ではなく説明なので、国・打ち上げ年と同じ1行にする。
    // 日本語の名前がある衛星（宇宙ステーション・「ロケットの一部（SL-16）」など）は名前で分かるので種類を出さない（「空に出ている衛星」と同じ基準）
    const origin = originHtml(sat, !sat.jp);
    const pressed = state.selected === p;
    // 札の中は「いつ → 時刻・名前 → どの方角 → 目印 → 種類・国・年 → 目的」の順（答えを上に。2026-12-13 sat-designer の点検）。
    // 宇宙ステーションのページはページ全体がその1機の予報なので、名前は読み上げだけにし、国・年と目的は出さない
    // （大見出しと下の「〜について」と重なるため。2026-12-13 オーナー判断）
    // 読み上げで時刻と名前が続けて読まれないよう、見えない「、」を挟む（2026-12-13 sat-reviewer）
    const name = `<span class="sr-only">、</span>` + (FIXED_SAT ? `<span class="sr-only">${esc(displayName(sat))}</span>` : `<span class="pass-name">${esc(displayName(sat))}</span>`);
    // 押せることを札そのもので伝える印（2026-12-13 オーナー判断。前は一覧の上の「回を押すと、地図と空の図に通り道が出ます。」で伝えていた）。
    // 押すと札が開き、下に「地図で通り道を見る」が出る。もう一度押すと閉じる。言葉と矢印は「変える ▾／閉じる ▴」と同じ考え
    const cue = `<span class="sr-only">、</span><span class="pass-cue">${pressed ? '閉じる' : '通り道を見る'}<span aria-hidden="true">${pressed ? ' ▴' : ' ▾'}</span></span>`;
    const part = at > 0 && at === dawnAt ? `<h3 class="pass-part">翌朝（${morningDate(p.start.t)}）</h3>` : '';
    return `<li>${part}<button type="button" class="pass" data-i="${i}" aria-pressed="${pressed}">
      <span class="pass-when">${esc(whenWord(p.start.t))}</span>
      <span class="pass-head"><span class="pass-time">${hm(p.start.t)}〜${hm(p.end.t)}</span>${name}</span>
      <span class="pass-route">${minsText}。${routeText(p)}</span>
      <span class="pass-tags">${tags}${cue}</span>
      ${FIXED_SAT ? '' : `<span class="pass-origin">${origin}</span>
      <span class="pass-purpose">目的：${esc(sat.purpose)}</span>`}
    </button>${pressed ? `<button type="button" class="btn pass-map">地図で通り道を見る</button>${zukanLink(sat)}` : ''}</li>`;
  }).join('');
  updateToTop(); // 日付を変えて一覧が短くなったとき、ボタンが残らないように
}

// 「先頭へ戻る」ボタン（一覧と空の図で共通）。PCはそれぞれの箱の中、スマホはページ全体がスクロールする。
// mark（日付タブ／空の図）が隠れたらボタンを出し、押すとそのエリアの見出しへ戻る
const BAR_H = 64; // スマホの上部の移動バーの高さ
const TO_TOP = [
  { box: 'passes', btn: 'to-top', heading: 'h-passes', mark: 'night-tabs', part: 1 },   // 日付タブの下端が隠れたら
  // 空の図：スマホは図が半分隠れたら。PC（箱の中だけ動く）は図の上端が隠れたら。
  // PC は箱の中が少ししか動かないことが多く、「半分」だと下まで送っても出ないため（2026-10-05 オーナーの指摘）
  { box: 'sky', btn: 'sky-top', heading: 'h-sky', mark: 'sky-svg', part: 0.5, pcPart: 0 },
];
const boxScrolls = (el) => getComputedStyle(el).overflowY === 'auto';
function updateToTop() {
  for (const t of TO_TOP) {
    const box = $(t.box), mark = $(t.mark);
    const m = mark.getBoundingClientRect();
    const pc = boxScrolls(box);
    const edge = m.top + m.height * (pc && t.pcPart != null ? t.pcPart : t.part); // この線が見えなくなったら出す
    const top = pc ? box.getBoundingClientRect().top : BAR_H;
    $(t.btn).hidden = edge > top;
  }
  // 「地図で通り道を見る」が右下の「先頭へ」の場所に来ているあいだは、「先頭へ」を隠す（重なって押し間違えないように）
  const pm = document.querySelector('.pass-map');
  if (pm && !$('to-top').hidden) {
    // ボタンの上端から、その札のいちばん下の部品（図鑑へのリンクがあればリンク）の下端までを見る
    const box = $('passes');
    const bottom = boxScrolls(box) ? Math.min(box.getBoundingClientRect().bottom, window.innerHeight) : window.innerHeight;
    const top = pm.getBoundingClientRect().top;
    const last = pm.closest('li').lastElementChild.getBoundingClientRect().bottom;
    // 「先頭へ」は下から24pxの位置に高さ48pxで貼り付く。まわりの輪のぶん少し広めに見る
    if (last > bottom - 24 - 48 - 12 && top < bottom - 12) $('to-top').hidden = true;
  }
}
function bindToTop() {
  for (const t of TO_TOP) {
    const box = $(t.box);
    box.addEventListener('scroll', updateToTop, { passive: true });
    $(t.btn).addEventListener('click', () => {
      if (boxScrolls(box)) box.scrollTo({ top: 0, behavior: scrollBehavior() });
      // スマホはページごと移動。PCでも、ページを下まで送って箱の上が画面の外に出ているときはページも動かす
      if (!boxScrolls(box) || box.getBoundingClientRect().top < 0) box.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
      $(t.heading).focus({ preventScroll: true }); // キーボード操作の位置もエリアの先頭へ
    });
  }
  window.addEventListener('scroll', updateToTop, { passive: true });
  window.addEventListener('resize', updateToTop);
}

// 図鑑に画像がある衛星だけ、図鑑のその衛星の札へのリンクを出す。
// 新しいタブで開く（このページの計算や選んだ回をそのまま残すため。2026-10-01 オーナー判断）
function zukanLink(sat) {
  if (!PHOTOS[sat.id]) return '';
  // 「別のタブ」と文字でも書く（元の画面が残ることを伝えるため）。\uFE0E：iPhone で↗が絵文字にならないように
  return `<a class="pass-zukan" href="zukan.html#sat-${sat.id}" target="_blank" rel="noopener">図鑑で画像を見る（別のタブ）<span aria-hidden="true">↗\uFE0E</span></a>`;
}

// 夕方〜夜の回か、明け方の回か（同じ「夜」のタブに両方が入るため）
// 「種類・国・打ち上げ年」を、「・」ごとの折れない塊にして返す（「1993年打ち／上げ」のように言葉の途中で折れないように。
// 「・」は前の塊の終わりに含め、行の頭に「・」が来ないようにする。2026-12-13 sat-designer の指摘）
function originHtml(sat, withKind) {
  const parts = [withKind ? sat.kind : '', sat.country, sat.launchYear && `${sat.launchYear}年打ち上げ`].filter(Boolean);
  return parts.map((t, i) => `<span class="nowrap">${esc(t)}${i < parts.length - 1 ? '・' : ''}</span>`).join('');
}

function whenWord(ms) {
  const h = jstParts(ms).h;
  // 0〜2時台は「未明」（「深夜」だと前の日の夜の続きと読まれ、1日遅れて外に出る人が出るため。2026-10-05 オーナー判断）。
  // 3時からは「明け方」（一覧の「翌朝」の見出し・日付のタブの区切り＝isMorning とそろえる。気象庁の用語も未明は3時ごろまで。2026-12-30 オーナー判断。前は4時から）
  return `${mdShort(ms)} ${h < 3 ? '未明' : h < 12 ? '明け方' : h < 19 ? '夕方' : '夜'}`;
}

function selectPass(p) {
  stopPlay();
  const sel = `.pass[data-i="${state.passes.indexOf(p)}"]`;
  const topBefore = document.querySelector(sel)?.getBoundingClientRect().top;
  if (state.selected === p) {
    unselect();
  } else {
    state.selected = p;
    state.anchor = p.max.t;
    state.offset = 0;
    state.live = false;
    placeBackOnMap();
  }
  renderPasses();
  renderView();
  // 一覧を作り直すとキーボードの操作位置が消えるので、押した回に戻す
  const btn = document.querySelector(sel);
  btn?.focus({ preventScroll: true });
  // 先に選んでいた上の札が縮むと、押した札が上へ飛ぶ。押した札が画面の同じ位置に残るよう、ずれた分だけ送り直す
  if (btn && topBefore !== undefined) {
    const shift = btn.getBoundingClientRect().top - topBefore;
    if (Math.abs(shift) > 1) {
      if (boxScrolls($('passes'))) $('passes').scrollTop += shift;
      else window.scrollBy({ top: shift, behavior: 'instant' });
    }
  }
  // ボタンのぶん札の下が伸びるので、「地図で通り道を見る」ボタンまで見える位置へ送る（地図へは移動しない）
  if (state.selected && btn) {
    const li = btn.closest('li');
    if (boxScrolls($('passes'))) {
      li.scrollIntoView({ block: 'nearest' }); // PC：一覧の箱の中で送る
    } else {
      // スマホ：はみ出した分だけ上へ送る。ただし札の上が上部の移動バーに隠れない範囲まで
      const over = li.getBoundingClientRect().bottom - (window.innerHeight - 16);
      const room = btn.getBoundingClientRect().top - (BAR_H + 8);
      if (over > 0 && room > 0) window.scrollBy({ top: Math.min(over, room), behavior: scrollBehavior() });
    }
  }
  updateToTop();
  // 回を選んでも地図へは自動で移動しない（2026-09-30 オーナー判断。当初の理由だった札の中の画像は 2026-10-01 にやめた）。
  // 地図へは、選んだ札の下に出る「地図で通り道を見る」ボタンで移動する
}

// ---------- 空の図 ----------
const R = 150;
function skyXY(az, el) {
  const r = (R * (90 - Math.max(0, el))) / 90;
  const a = (az * Math.PI) / 180;
  return [r * Math.sin(a), -r * Math.cos(a)];
}

// 「正面の空」：その回が見える方角を向いて立ったときの見え方。地平線がまっすぐ下に、真上がいちばん上に来る（平射図法。正面の地平線を中心にする）。
// 左右の端が真横、半円の外は自分の後ろ側。方角と左右が、外で見るときとそのまま同じになる
function frontView(p) {
  // 通り道の方角の広がりの真ん中を正面にする
  let u = p.track[0].az, prev = u, lo = u, hi = u;
  for (const q of p.track) {
    u += ((q.az - prev + 540) % 360) - 180;
    prev = q.az;
    lo = Math.min(lo, u);
    hi = Math.max(hi, u);
  }
  const mid = (lo + hi) / 2;
  const near = Math.round(mid / 45) * 45;
  // 8方位のどれかを真正面にしても通り道が収まるなら、そちらを向く（「北西を向く」と図の真ん中がそろうように）
  const face = Math.max(hi - near, near - lo) <= 88 ? near : mid;
  const raw = (az, el) => {
    const d = ((az - face) * Math.PI) / 180;
    const e = (el * Math.PI) / 180;
    const k = 1 / (1 + Math.cos(e) * Math.cos(d));
    return [k * Math.cos(e) * Math.sin(d), -k * Math.sin(e)];
  };
  // 方角の広がりは最大でも約181°（2026-12-29 に4都市・7夜の2,987回で確かめた）なので、縮めなくても必ず半円に収まる
  return {
    face: ((face % 360) + 360) % 360,
    xy: (az, el) => raw(az, el).map((v) => v * R),
    inFront: (az, el) => el > 0 && Math.cos(((az - face) * Math.PI) / 180) >= 0,
    // 選んだ衛星は、真横をわずかに過ぎても出す（ほぼ真上を通る回で、線の上の点が途中で消えないように）
    nearFront: (az, el) => el > 0 && Math.hypot(...raw(az, el)) * R <= R + 8,
  };
}

function renderSky(snap, viewTime) {
  const front = !!state.selected && state.skyMode === 'front';
  $('sky-mode').hidden = !state.selected;
  document.querySelectorAll('#sky-mode button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.sky === state.skyMode)));
  $('sky-note-dome').hidden = front;
  $('sky-note-front').hidden = !front;
  $('sky-face').hidden = !front;
  $('sky-svg').classList.toggle('is-front', front);
  skyTip.box = front ? FRONT_BOX : DOME_BOX;
  $('sky-svg').setAttribute('viewBox', skyTip.box.join(' '));
  if (front) renderSkyFront(snap);
  else renderSkyDome(snap);
}

// 選んだ回の通り道を言葉で（図の読み上げ用。2026-12-29 sat-designer の指摘）
// 言葉は一覧の札と同じ文を使う（「急に現れ」「見えなくなる」などが食い違わないように。同日 sat-reviewer の指摘）
const passWords = (p) => `${hm(p.start.t)}〜${hm(p.end.t)}。${routeText(p).replace(/<[^>]+>/g, '')}`;

// 点のあいだをなめらかな曲線で補う（予報の点は15秒ごとなので、高い回では線が角ばって見える）
function smooth(pts, n) {
  const out = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const [a, b, c, d] = [pts[Math.max(0, i - 1)], pts[i], pts[i + 1], pts[Math.min(pts.length - 1, i + 2)]];
    for (let k = 0; k < n; k++) {
      const t = k / n;
      out.push([0, 1].map((j) => 0.5 * (2 * b[j] + (c[j] - a[j]) * t + (2 * a[j] - 5 * b[j] + 4 * c[j] - d[j]) * t * t + (3 * b[j] - a[j] - 3 * c[j] + d[j]) * t * t * t)));
    }
  }
  out.push(pts[pts.length - 1]);
  return out;
}

function renderSkyFront(snap) {
  const p = state.selected;
  const v = frontView(p);
  const f = (n) => n.toFixed(1);
  const line = (pts) => pts.map(([az, el]) => v.xy(az, el).map(f).join(',')).join(' ');
  const range = (a, b, step) => Array.from({ length: Math.round((b - a) / step) + 1 }, (_, i) => a + i * step);
  // 8方位の間を向くときは「西と北西の間」と言う（図の真ん中と言葉がずれないように）
  const lower = Math.floor(v.face / 45) * 45;
  const off = v.face - lower;
  const faceName = off < 11 ? dirName(lower) : off > 34 ? dirName(lower + 45) : `${dirName(lower)}と${dirName(lower + 45)}の間`;
  $('sky-face').innerHTML = `<b>${faceName}を向いて</b><span class="nowrap">立ったときの見え方</span>`;
  const parts = [];
  // <title> はマウスを止めたときに長い札が出るので、読み上げの名前は aria-label で付ける
  $('sky-svg').setAttribute('aria-label', `空の図。${faceName}を向いて立ったときの見え方。${passWords(p)}`);
  parts.push(`<path class="sky-bg" d="M${f(-R)},0 A${f(R)},${f(R)} 0 0 1 ${f(R)},0 Z"/>`);
  for (const el of [30, 60]) {
    parts.push(`<polyline class="sky-ring" points="${line(range(v.face - 90, v.face + 90, 6).map((az) => [az, el]))}"/>`);
    parts.push(`<text class="sky-side" text-anchor="end" x="${f(-R * Math.cos((el * Math.PI) / 180) - 5)}" y="${f(-R * Math.sin((el * Math.PI) / 180) + 3)}">${el}°</text>`);
  }
  parts.push(`<text class="sky-side" text-anchor="middle" x="0" y="${f(-R - 8)}">真上</text>`);
  for (let az = 0; az < 360; az += 45) {
    const d = ((az - v.face + 540) % 360) - 180;
    if (Math.abs(d) > 91) continue;
    const [x] = v.xy(az, 0);
    if (Math.abs(d) < 88) parts.push(`<polyline class="sky-az" points="${line(range(0, 90, 6).map((el) => [az, el]))}"/>`);
    parts.push(`<line class="sky-ground" x1="${f(x)}" y1="0" x2="${f(x)}" y2="6"/>`);
    parts.push(`<text class="sky-dir${az % 90 ? ' sky-dir-sub' : ''}" x="${f(x)}" y="19">${dirName(az)}</text>`);
  }
  parts.push(`<line class="sky-ground" x1="-186" y1="0" x2="186" y2="0"/>`);

  const FINE = 4;
  const track = smooth(p.track.map((q) => v.xy(q.az, q.el)), FINE);
  parts.push(`<polyline class="sky-track" points="${track.map((q) => q.map(f).join(',')).join(' ')}"/>`);
  const [sx, sy] = v.xy(p.start.az, p.start.el);
  const [ex, ey] = v.xy(p.end.az, p.end.el);
  const [mx, my] = v.xy(p.max.az, p.max.el);
  parts.push(`<circle class="sky-start" cx="${f(sx)}" cy="${f(sy)}" r="9"/>`);
  parts.push(`<path class="sky-dot-vis" d="${headPath(track[track.length - 2], track[track.length - 1])}"/>`);
  // 途中にも向きの三角を置く。「現れる」〜「最も高い」、「最も高い」〜「消える」の、それぞれ道のりの真ん中
  const top = FINE * p.track.reduce((b, q, i) => (q.el > p.track[b].el ? i : b), 0);
  for (const [a, b] of [[0, top], [top, track.length - 1]]) {
    const h = midHead(track.slice(a, b + 1));
    if (h) parts.push(`<path class="sky-dot-vis" d="${h}"/>`);
  }

  const up = snap.list.filter((x) => (x.sat.id === p.satId ? v.nearFront : v.inFront)(x.st.az, x.st.el)).sort((a, b) => (a.vis === 'visible') - (b.vis === 'visible'));
  skyTip.dots = up.map((x) => ({ x, xy: v.xy(x.st.az, x.st.el) }));
  const labels = frontLabels(p, track, [sx, sy], [ex, ey], [mx, my], skyTip.dots);
  // 名前は、時刻の文字と重なるところでは出さない。選んだ衛星の名前も出さない（通り道の線と重なるため。地図の説明と下の一覧に出ている）
  const hideName = (x, y) => labels.some((l) => x + 60 > l.x && x - 60 < l.x + l.w && y + 12 > l.y && y - 26 < l.y + l.h);
  for (const { x, xy: [cx, cy] } of skyTip.dots) parts.push(skyDot(x, cx, cy, x.sat.id === p.satId || hideName(cx, cy)));

  parts.push(...labels.map((l) => l.svg));
  $('sky-svg').innerHTML = parts.join('');
  placeSkyTip();
}

// 「正面の空」の時刻の文字の置き場所。通り道の線・印・ほかの文字と重ならない組み合わせを、候補から選ぶ。
// 再生中に文字が動き回らないように、置き場所は回ごとに1回だけ決める（ほかの衛星の点は動くので、選んだ直後の位置だけを軽く避ける）
const labelCache = new WeakMap();
function frontLabels(p, track, start, end, top, dots = []) {
  if (labelCache.has(p)) return labelCache.get(p);
  const width = (t) => [...t].reduce((n, c) => n + (c.charCodeAt(0) < 0x80 || c === '°' ? 9.5 : 16), 0);
  // 線を約4単位ごとの点にして、文字の四角に何点入るかで重なりを測る
  const dense = [];
  let left = 0;
  for (let i = 1; i < track.length; i++) {
    const [a, b] = [track[i - 1], track[i]];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    for (; left < len; left += 4) dense.push([a[0] + ((b[0] - a[0]) * left) / len, a[1] + ((b[1] - a[1]) * left) / len]);
    left -= len;
  }
  // 目盛りの文字（真上・60°・30°）の場所
  const FIXED = [[-17, -174, 34, 20], [-114, -140, 34, 18], [-168, -85, 34, 18]];
  const make = ([x, y], lines, gap, sides) => {
    const w = Math.max(...lines.map(width));
    const h = 17 * lines.length;
    const at = {
      left: [x - gap - w, y - h / 2, 'end'], right: [x + gap, y - h / 2, 'start'],
      up: [x - w / 2, y - gap - h, 'middle'], down: [x - w / 2, y + gap, 'middle'],
      upLeft: [x - gap * 0.6 - w, y - gap * 0.6 - h, 'end'], upRight: [x + gap * 0.6, y - gap * 0.6 - h, 'start'],
      downLeft: [x - gap * 0.6 - w, y + gap * 0.6, 'end'], downRight: [x + gap * 0.6, y + gap * 0.6, 'start'],
    };
    return sides.map((side, rank) => {
      const [x0, y0, anchor] = at[side];
      // 図の端に少しはみ出すときは、内側へ寄せる
      const bx = Math.max(-188, Math.min(188 - w, x0));
      const by = Math.max(-172, Math.min(-2 - h, y0));
      const hits = dense.filter(([q, r]) => q > bx - 3 && q < bx + w + 3 && r > by - 2 && r < by + h + 2).length;
      const marks = [start, end, top].filter(([q, r]) => q > bx - 9 && q < bx + w + 9 && r > by - 9 && r < by + h + 9).length;
      const scale = FIXED.filter((r) => bx < r[0] + r[2] && bx + w > r[0] && by < r[1] + r[3] && by + h > r[1]).length;
      const near = dots.filter((d) => d.x.sat.id !== p.satId && d.xy[0] > bx - 5 && d.xy[0] < bx + w + 5 && d.xy[1] > by - 4 && d.xy[1] < by + h + 4).length;
      const tx = anchor === 'end' ? bx + w : anchor === 'start' ? bx : bx + w / 2;
      const svg = `<text class="sky-label" text-anchor="${anchor}">${lines.map((t, i) => `<tspan x="${tx.toFixed(1)}" y="${(by + 13.5 + 17 * i).toFixed(1)}">${t}</tspan>`).join('')}</text>`;
      return { x: bx, y: by, w, h, svg, cost: rank + hits * 8 + marks * 60 + scale * 30 + near * 6 };
    });
  };
  const goRight = end[0] >= start[0];
  const out = (first) => (first
    ? ['left', 'downLeft', 'upLeft', 'down', 'up', 'right', 'downRight', 'upRight']
    : ['right', 'downRight', 'upRight', 'down', 'up', 'left', 'downLeft', 'upLeft']);
  // 時刻と言葉は2行にする。端に寄った回では、1行にして内側の低いところに置く形も試す
  const both = (pt, time, word, gap, first) => [
    ...make(pt, [time, word], gap, out(first)),
    ...make([pt[0], pt[1] + 4], [`${time} ${word}`], gap, ['left', 'right', 'downLeft', 'downRight']).map((c) => ({ ...c, cost: c.cost + 6 })),
  ];
  // 「現れる」は来た側、「消える」は進む側を先に試す
  const groups = [
    both(start, hm(p.start.t), '現れる', 13, goRight),
    both(end, hm(p.end.t), '消える', 11, !goRight),
  ];
  // いちばん高いところは、両端から離れているときだけ書く
  if ([start, end].every(([x, y]) => Math.hypot(x - top[0], y - top[1]) > 40)) {
    const text = [`${hm(p.max.t)} 高さ${Math.round(p.max.el)}°`];
    groups.push([
      ...make(top, text, 12, ['up', 'down', 'upLeft', 'upRight', 'downLeft', 'downRight']),
      ...make(top, text, 34, ['up', 'down']).map((c) => ({ ...c, cost: c.cost + 7 })), // 低い回で両端の文字が近いときは、その上に離して置く
    ]);
  }
  const cross = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) + 6) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) + 2);
  let best;
  const walk = (i, chosen, cost) => {
    if (best && cost >= best.cost) return;
    if (i === groups.length) { best = { chosen, cost }; return; }
    for (const c of groups[i]) walk(i + 1, [...chosen, c], cost + c.cost + chosen.reduce((n, d) => n + (cross(c, d) > 0 ? 40 + cross(c, d) : 0), 0));
  };
  const solve = () => { best = null; walk(0, [], 0); };
  solve();
  // 低くて短い回で3つの文字がどうしても重なるときは、高さの文字をやめる（高さは一覧の札に出ている）
  if (best.cost >= 20 && groups.length > 2) { groups.pop(); solve(); }
  best.chosen.cost = best.cost;
  labelCache.set(p, best.chosen);
  return best.chosen;
}

// 空に出ている衛星1機の点（2つの空の図で共通）。noName＝近くに時刻の文字があるので名前を出さない
function skyDot(x, cx, cy, noName) {
  const isSel = x.sat.id === state.selected?.satId;
  const at = `cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}"`;
  let s;
  // 選んだ衛星は「白＋黄色のふち」（見えないときは灰色＋黄色のふち）。地図と同じ描き方
  if (isSel) s = `<circle class="${x.vis === 'visible' ? 'sky-now' : 'sky-sel-shadow'}" ${at} r="7"/>`;
  else if (x.vis === 'visible') s = `<circle class="${x.sat.bright ? 'sky-dot-station' : 'sky-dot-vis'}" ${at} r="${x.sat.bright ? 6 : 4}"/>`;
  else s = `<circle class="sky-dot-shadow" ${at} r="${x.sat.bright ? 5 : 3}"/>`;
  if ((x.sat.bright || isSel) && !noName) s += skyLabel(cx, cy, esc(shortName(x.sat)), 9, -8);
  if (x.sat.id === skyTip.id) s += `<circle class="sky-hover" ${at} r="10"/>`;
  return s;
}

function renderSkyDome(snap) {
  const parts = [];
  $('sky-svg').setAttribute('aria-label', `空の図${state.selected ? `。${passWords(state.selected)}` : ''}`);
  parts.push(`<circle class="sky-bg" r="${R}"/>`);
  for (const el of [30, 60]) parts.push(`<circle class="sky-ring" r="${(R * (90 - el)) / 90}"/>`);
  for (const [t, az] of [['北', 0], ['東', 90], ['南', 180], ['西', 270]]) {
    const a = (az * Math.PI) / 180;
    parts.push(`<text class="sky-dir" x="${(R + 12) * Math.sin(a)}" y="${-(R + 12) * Math.cos(a)}">${t}</text>`);
  }

  const sel = state.selected;
  let selEnds = []; // 選んだ回の「現れる」「消える」の位置（ほかの文字と重ならないようにするため）
  const selLabels = []; // 選んだ回の時刻の文字。点をすべて描いたあとに足す（いまの衛星の点に隠れないように）
  if (sel) {
    const pts = sel.track.map((q) => skyXY(q.az, q.el).map((v) => v.toFixed(1)).join(',')).join(' ');
    parts.push(`<polyline class="sky-track" points="${pts}"/>`);
    const [sx, sy] = skyXY(sel.start.az, sel.start.el);
    const [ex, ey] = skyXY(sel.end.az, sel.end.el);
    // 現れる位置は中を塗らない輪にする（黄色の丸だと「見える衛星がもう1機ある」と見誤るため）。
    // 選んだ直後は、いまの衛星の点（半径7）が同じ場所に来るので、その外にのぞく大きさにする
    parts.push(`<circle class="sky-start" cx="${sx}" cy="${sy}" r="9"/>`);
    parts.push(`<path class="sky-dot-vis" d="${arrowHead(sel)}"/>`);
    // とても短い回で「現れる」「消える」が近いときは、文字を左右に振り分ける（「現れる」は来た側、「消える」は進む側）
    const close = Math.hypot(sx - ex, sy - ey) < 30;
    const goRight = ex >= sx;
    selLabels.push(skyLabel(sx, sy, `${hm(sel.start.t)} 現れる`, 12, 4, close ? (goRight ? 'left' : 'right') : null));
    selLabels.push(skyLabel(ex, ey, `${hm(sel.end.t)} 消える`, 10, 4, close ? (goRight ? 'right' : 'left') : null));
    selEnds = [[sx, sy], [ex, ey]];
  }
  const nearSelEnd = (x, y, d) => selEnds.some(([qx, qy]) => Math.hypot(qx - x, qy - y) < d);
  // 高さの目盛り（30°・60°）。通り道の線より上に描く。選んだ回の時刻の文字と重なるところでは出さない
  for (const [deg, r] of [['30°', (R * 60) / 90], ['60°', (R * 30) / 90]]) {
    if (!nearSelEnd(17, -r + 9, 40)) parts.push(`<text class="sky-deg" x="3" y="${-r + 14}">${deg}</text>`);
  }

  // 空に出ている衛星（見えないものを先に描き、見えるものを上に重ねる）
  const up = snap.list.filter((x) => x.st.el > 0).sort((a, b) => (a.vis === 'visible') - (b.vis === 'visible'));
  for (const x of up) {
    const [cx, cy] = skyXY(x.st.az, x.st.el);
    // 名前は、選んだ回の「現れる」「消える」の近くでは出さない（時刻の文字と重なるため。選んだ衛星の名前は地図の説明に出ている）
    parts.push(skyDot(x, cx, cy, nearSelEnd(cx, cy, sel && x.sat.id === sel.satId ? 30 : 40)));
  }
  parts.push(...selLabels);
  $('sky-svg').innerHTML = parts.join('');
  skyTip.dots = up.map((x) => ({ x, xy: skyXY(x.st.az, x.st.el) }));
  placeSkyTip();
}

// 空の図の文字。図の右寄りでは点の左に、下の端では点の上に置いて、図の外に切れないようにする。
// side（'left'／'right'）を渡すと、その側に置く。文字の幅をおおまかに見積もり、図の外にはみ出すなら反対側に置く
const SKY_EDGE = 168;
function skyLabel(x, y, text, dx, dy, side = null) {
  const w = [...text.replace(/&[a-z]+;/g, '&')].reduce((n, c) => n + (/[A-Z0-9]/.test(c) ? 11 : c.charCodeAt(0) < 0x80 ? 9 : 16), 0); // 文字の大きさ16の目安（英大文字・数字は広め）
  const fitsStart = x + dx + w <= SKY_EDGE; // 点の右に置いて収まるか
  const fitsEnd = x - dx - w >= -SKY_EDGE; // 点の左に置いて収まるか
  let ty = y + dy;
  if (y > 140) ty = y - 10;
  else if (y < -140) ty = y + 18;
  if (!fitsStart && !fitsEnd) {
    // どちらに置いてもはみ出す長い名前は、点の上（上の端では下）に、図の中に収まるよう中央寄せで置く
    const mx = Math.max(-SKY_EDGE + w / 2, Math.min(SKY_EDGE - w / 2, x));
    return `<text class="sky-label" text-anchor="middle" x="${mx.toFixed(1)}" y="${(y < -130 ? y + 22 : y - 12).toFixed(1)}">${text}</text>`;
  }
  let right = side ? side === 'left' : x > 40; // right＝点の左に置く（右寄せ）
  if (!right && !fitsStart) right = true;
  else if (right && !fitsEnd) right = false;
  return `<text class="sky-label" text-anchor="${right ? 'end' : 'start'}" x="${(right ? x - dx : x + dx).toFixed(1)}" y="${ty.toFixed(1)}">${text}</text>`;
}

// ---------- 空の図：点に合わせる（PC）／タップする（スマホ）と衛星名を出す ----------
// 空の図の viewBox（左・上・幅・高さ）。丸い図は index.html の最初の値と合わせる
const DOME_BOX = [-176, -176, 352, 352];
const FRONT_BOX = [-190, -174, 380, 206]; // 左右は、端で現れる・消える回の時刻の文字を外側に置ける幅
const skyTip = { id: null, dots: [], box: DOME_BOX };
const HIT_PX = 22; // 反応する範囲（半径）。指先の大きさ＝約44pxに合わせる

function nearestDot(e) {
  const svg = $('sky-svg');
  const rect = svg.getBoundingClientRect();
  const [bx, by, bw] = skyTip.box;
  const unit = bw / rect.width; // 画面の1pxが図の何単位か
  const px = (e.clientX - rect.left) * unit + bx;
  const py = (e.clientY - rect.top) * unit + by;
  let best = null, bestD = HIT_PX * unit;
  for (const d of skyTip.dots) {
    const dist = Math.hypot(d.xy[0] - px, d.xy[1] - py);
    if (dist <= bestD) { best = d; bestD = dist; }
  }
  return best;
}

function setSkyTip(id) {
  if (skyTip.id === id) return;
  skyTip.id = id;
  renderView();
}

function placeSkyTip() {
  const tip = $('sky-tip');
  const d = skyTip.dots.find((q) => q.x.sat.id === skyTip.id);
  if (!d) { // 地平線の下に沈んだら消す
    skyTip.id = null;
    tip.hidden = true;
    return;
  }
  const { sat, st, vis } = d.x;
  const kind = sat.jp ? '' : `（${esc(sat.kind)}）`;
  const origin = originHtml(sat, false);
  // 吹き出しに衛星の画像は入れない（大きくなって空の図を隠すため。2026-09-30 オーナー判断。地図の吹き出しと同じ）
  tip.innerHTML = `<b>${esc(displayName(sat))}</b>${kind}<br>${origin ? `<span class="tip-origin">${origin}</span><br>` : ''}<span class="tip-origin">目的：${esc(sat.purpose)}</span><br>${dirName(st.az)}・${heightText(st.el)}・<span class="${STATE_WORD[vis][1]}">${STATE_WORD[vis][0]}</span>`;
  tip.hidden = false;
  const fig = $('sky-svg').parentElement.getBoundingClientRect();
  const rect = $('sky-svg').getBoundingClientRect();
  const [bx, by, bw] = skyTip.box;
  const scale = rect.width / bw;
  const left = rect.left - fig.left + (d.xy[0] - bx) * scale;
  const top = rect.top - fig.top + (d.xy[1] - by) * scale;
  const w = tip.offsetWidth;
  tip.style.left = `${Math.max(0, Math.min(fig.width - w, left - w / 2))}px`;
  // 上に出すと図からはみ出すときは、点の下に出す
  const above = top - tip.offsetHeight - 14;
  tip.style.top = `${above >= 0 ? above : top + 14}px`;
}

// 通り道の終わりに向きを示す三角
function arrowHead(p) {
  const n = p.track.length;
  return headPath(skyXY(p.track[n - 2].az, p.track[n - 2].el), skyXY(p.track[n - 1].az, p.track[n - 1].el));
}
// 線の道のりの真ん中に置く三角。短い線（選んだ衛星の点や輪と重なる）には置かない
function midHead(pts) {
  const seg = pts.slice(1).map((q, i) => Math.hypot(q[0] - pts[i][0], q[1] - pts[i][1]));
  const total = seg.reduce((n, d) => n + d, 0);
  if (total < 56) return null;
  let left = total / 2 + 6; // 三角の先が真ん中より少し先に来るように（三角の長さ12の半分）
  for (let i = 0; i < seg.length; i++) {
    if (left <= seg[i]) {
      const r = left / seg[i];
      return headPath(pts[i], [pts[i][0] + (pts[i + 1][0] - pts[i][0]) * r, pts[i][1] + (pts[i + 1][1] - pts[i][1]) * r]);
    }
    left -= seg[i];
  }
  return null;
}
// 点1から点2へ向かう三角（先が点2）
function headPath([x1, y1], [x2, y2]) {
  const a = Math.atan2(y2 - y1, x2 - x1);
  const L = 12, W = 7;
  const bx = x2 - L * Math.cos(a), by = y2 - L * Math.sin(a);
  const pt = (x, y) => `${x.toFixed(1)},${y.toFixed(1)}`;
  return `M${pt(x2, y2)} L${pt(bx + W * Math.sin(a), by - W * Math.cos(a))} L${pt(bx - W * Math.sin(a), by + W * Math.cos(a))} Z`;
}

function shortName(sat) {
  if (sat.id === 25544) return 'ISS';
  if (sat.id === 48274) return '天宮';
  return (sat.jp || sat.name).replace(/（.*$/, '');
}

const heightText = (el) => (el < 1 ? '地平線すれすれ' : `高さ${Math.round(el)}°`);

const STATE_WORD = {
  visible: ['見える', 'state-vis'],
  shadow: ['地球の影に入っていて見えない', 'state-shadow'],
  daylight: ['空が明るくて見えない', 'state-daylight'],
  low: ['低すぎて見えにくい', 'state-low'],
};

function renderSkyList(snap) {
  const selId = state.selected?.satId;
  // 並びは「選んだ衛星 → 見える → 宇宙ステーション → 名前」で固定する。高さの順にすると、「いま」を見ているあいだ（2秒ごとに描き直す）
  // 行が10秒ほどごとに入れ替わり、読んでいる行や読み上げの位置が飛ぶため（2026-12-06 sat-designer・sat-reviewer の指摘）
  const up = snap.list.filter((x) => x.st.el > 0)
    .sort((a, b) => (b.sat.id === selId) - (a.sat.id === selId)
      || (b.vis === 'visible') - (a.vis === 'visible')
      || b.sat.bright - a.sat.bright
      || displayName(a.sat).localeCompare(displayName(b.sat), 'ja')
      || a.sat.id - b.sat.id);
  const ul = $('sky-list');
  const fixed = (text) => { ul.innerHTML = `<li>${text}</li>`; ul.dataset.ids = ''; };
  if (state.data !== 'ok') {
    fixed(state.data === 'error' ? '軌道データを読み込めませんでした。ページを読み込み直してください。' : '軌道データを読み込んでいます…');
    return;
  }
  if (up.length === 0) {
    fixed('この時刻は、空に出ている衛星がありません。');
    return;
  }
  const row = (x) => {
    const [w, c] = STATE_WORD[x.vis];
    const kind = `<span class="kind">${originHtml(x.sat, !x.sat.jp)}</span>`;
    // 目的はここには出さない（空の図の点を押したときの吹き出しには出す）。並ぶのはたいてい影に入って見えない衛星で、
    // 1機ごとに目的が1〜2行つくと縦に長くなるため（2026-12-13 オーナー判断。前は 2026-09-29 の決定で出していた）
    return `<span class="nm">${esc(displayName(x.sat))}${kind}</span><span class="pos">${dirName(x.st.az)}・${heightText(x.st.el)}</span><span class="${c}">${w}</span>`;
  };
  const ids = up.map((x) => x.sat.id).join(',');
  if (ul.dataset.ids !== ids) {
    // 並ぶ衛星が変わったとき（昇った・沈んだ・見え始めた）だけ、一覧を作り直す
    const rows = up.map(row);
    ul.innerHTML = rows.map((h) => `<li>${h}</li>`).join('');
    [...ul.children].forEach((li, i) => { li.dataset.html = rows[i]; });
    ul.dataset.ids = ids;
    return;
  }
  // 同じ並びなら、変わった行の中身だけを書き換える（読み上げで読んでいる位置が飛ばないように）
  [...ul.children].forEach((li, i) => {
    const html = row(up[i]);
    if (li.dataset.html !== html) { li.innerHTML = html; li.dataset.html = html; }
  });
}

// ---------- 地図 ----------
let map, observerMarker, observerCircle, trackLine;
let trackArrows = []; // 通り道の進む向きの三角（2026-12-13 オーナーの提案）
let lastMap = null; // 最後に描いた時刻の衛星の位置（地図を動かしたときに置き直すため）
const satMarkers = new Map();

// 点を描く係。地図の部品は「最後に止まったときの画面のまわり」しか描かないので、
// 動かしている最中も描く範囲を置き直す（下の move の処理）
let dotRenderer;
// 通り道は SVG で描く（進む向きの三角を、線に沿った向きのまま拡大・縮小できるように。canvas では矢じりの仕組みが使えない）
let trackRenderer;

function initMap() {
  // canvas で描くと「点のまわり何pxまで反応するか」（tolerance）を決められる。
  // 点は小さい（半径2.5〜8px）ので、まわり18pxまで反応させて、指先の大きさ（直径約44px）に近づける
  dotRenderer = L.canvas({ padding: 0.5, tolerance: 18 });
  map = L.map('map', {
    minZoom: 2, maxZoom: 8, // 地理院タイルはズーム2から
    renderer: dotRenderer,
    // マウスのホイールで拡大・縮小しない（PCで上へ戻るとき、地図の上でページが止まってしまうため。2026-10-01 オーナー判断）。
    // 拡大・縮小は ＋−ボタンで。ドラッグでの移動は PC（マウス）だけ。指の画面は2本の指で（setupTwoFingerMap）
    scrollWheelZoom: false,
  })
    .setView([state.place.lat, state.place.lon], window.matchMedia('(min-width: 960px)').matches ? 4 : 3);
  // 通り道と三角は、点（400）より下の層に描く（選んだ衛星の点に線が斜めに通って「⊘」に見えないように。2026-12-13 sat-designer）
  map.createPane('track').style.zIndex = 390;
  trackRenderer = L.svg({ padding: 0.5, pane: 'track' });
  setupTwoFingerMap();
  L.tileLayer('https://cyberjapandata.gsi.go.jp/xyz/pale/{z}/{x}/{y}.png', {
    attribution: '<a href="https://maps.gsi.go.jp/development/ichiran.html" target="_blank" rel="noopener">地理院タイル</a>',
    maxZoom: 8,
  }).addTo(map);
  observerCircle = L.circle([0, 0], { radius: ISS_RANGE_KM * 1000, color: css('--observer'), weight: 1.5, dashArray: '6 6', fill: false, interactive: false }).addTo(map);
  observerMarker = L.circleMarker([0, 0], { radius: 7, color: css('--white'), weight: 2, fillColor: css('--observer'), fillOpacity: 1 }).addTo(map);
  updateObserverOnMap(false);
  addGotoControl();
  // 地図を動かしている最中も、いま見ている範囲に合わせて点を置き直す（1コマに1回まで）
  let queued = false;
  map.on('move', () => {
    if (queued || !lastMap) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      dotRenderer._update(); // Leaflet 1.9 の内部の処理。版を上げるときは動作を確かめる
      if (trackRenderer._map) trackRenderer._update(); // 通り道（SVG）も同じく置き直す
      updateObserverOnMap(false);
      renderMap(lastMap.snap, lastMap.t);
    });
  });
}

// 「ISS の位置へ」ボタン（2026-12-06 オーナー判断）。地図は最初、選んでいる場所のまわりだけを出すので、ISS が写っているのは時間の1割ほど。
// 「issの位置」で探して来た人に、ひと押しで答えるため。押すと、地図の時刻の ISS の位置を地図の真ん中にする（拡大の度合いはそのまま）。
// 宇宙ステーションのページでは、その宇宙ステーション（天宮のページは「天宮の位置へ」）
// 図鑑から1機に絞って来たときは、その衛星へ（例「ハッブル宇宙望遠鏡の位置へ」。2026-12-06 オーナー判断。その人が知りたいのはその衛星の居場所のため）。
// 「解除」で絞るのをやめたら ISS に戻る
const gotoId = () => state.onlySat || FIXED_SAT || 25544;
function gotoName() {
  const sat = state.satById.get(gotoId());
  return sat ? shortName(sat) : gotoId() === 48274 ? '天宮' : 'ISS';
}
// ボタンに出す名前。長い名前は縮める（「ハッブル宇宙望遠鏡の位置へ」だと、狭い画面や文字を大きくした画面で左上の＋−に重なるため。
// 2026-12-06 sat-designer の指摘）。読み上げと名前の札は正式な名前のまま。
// 図鑑から来たときは、軌道データを読み込む前からその衛星の名前を出す（一瞬「ISS の位置へ」と出て幅が変わらないように）
const BTN_NAMES = { 25544: 'ISS', 48274: '天宮', 20580: 'ハッブル', 10967: 'シーサット', 25994: 'テラ', 27424: 'アクア' };
function gotoBtnLabel() {
  const id = state.data === 'loading' ? (FIXED_SAT || Number(new URLSearchParams(location.search).get('sat')) || 25544) : gotoId();
  const name = BTN_NAMES[id] || (state.satById.get(id) ? shortName(state.satById.get(id)) : 'ISS');
  // 名前と「の位置へ」の途中では折り返さない（足りないときだけ、その間で2行に折れる）
  // 英字の名前の後ろの空白は、2つの部品の間に置く（部品の末尾に入れると画面で消えるため）
  return `<span class="nowrap">${esc(name)}</span>${/^[A-Za-z]/.test(name) ? ' ' : ''}<span class="nowrap">の位置へ</span>`;
}
const spaced = (name) => (/^[A-Za-z]/.test(name) ? ` ${name} ` : name); // 英字の名前は前後を空ける（「ISS の位置へ」「天宮の位置へ」）
function addGotoControl() {
  const Ctl = L.Control.extend({
    onAdd() {
      const box = L.DomUtil.create('div', 'map-goto-box');
      const b = L.DomUtil.create('button', 'btn btn-ghost map-goto', box);
      b.type = 'button';
      b.id = 'goto-btn';
      b.innerHTML = gotoBtnLabel();
      b.disabled = true; // 軌道データを読み込むまで
      L.DomEvent.on(b, 'click', gotoSat);
      // 「選んでいる場所へ」（2026-12-06 オーナー判断）。選んでいる場所が地図の外にあるときだけ、「ISS の位置へ」の下に出す。
      // スマホは2本の指でしか地図を動かせず、ISS へ寄せたあと日本へ戻すのが大変なため。言葉は凡例の「選んでいる場所」にそろえる
      const back = L.DomUtil.create('button', 'btn btn-ghost map-goto', box);
      back.type = 'button';
      back.id = 'place-back-btn';
      back.textContent = '選んでいる場所へ';
      back.hidden = true;
      L.DomEvent.on(back, 'click', gotoPlace);
      L.DomEvent.disableClickPropagation(box);
      return box;
    },
  });
  new Ctl({ position: 'topright' }).addTo(map);
  map.on('moveend', updatePlaceBack);
}
// 選んでいる場所の印が地図に写っているかで、「選んでいる場所へ」を出し入れする
function updatePlaceBack() {
  const back = $('place-back-btn');
  if (!back) return;
  const out = !map.getBounds().contains([state.place.lat, nearLon(state.place.lon)]);
  if (back.hidden === !out) return;
  // 押して場所へ戻ったときは、ボタンが消えて操作位置がなくなるので、上の「ISS の位置へ」へ移す
  const hadFocus = document.activeElement === back;
  back.hidden = !out;
  if (hadFocus && !out) $('goto-btn').focus({ preventScroll: true });
}
function gotoPlace() {
  // 押したボタンは場所へ戻ると消えるので、先に操作位置を「ISS の位置へ」へ移す（地図が動き終わってから移すと、知らせの読み上げが途切れるため）
  if (document.activeElement === $('place-back-btn')) $('goto-btn').focus({ preventScroll: true });
  map.setView([state.place.lat, nearLon(state.place.lon)], map.getZoom());
  const msg = $('now-msg');
  msg.textContent = '';
  setTimeout(() => { msg.textContent = `地図の真ん中を、選んでいる場所（${state.place.name}）にしました`; }, 50);
}
function gotoSat() {
  const x = lastMap?.snap.list.find((q) => q.sat.id === gotoId());
  if (!x) return;
  map.setView([x.st.lat, nearLon(x.st.lon)], map.getZoom());
  // 地図は読み上げで伝わらないので、動かしたことを言う。どの時刻の位置か添える（回を選んで止まっているときは、いまの位置ではないため）。
  // 同じ文を続けて入れると読まない読み上げがあるので、いったん空にしてから入れる
  const when = state.live ? 'いま' : `地図の時刻（${hm(lastMap.t)}）`;
  const msg = $('now-msg');
  msg.textContent = '';
  setTimeout(() => { msg.textContent = `${when}の${spaced(gotoName())}の位置を、地図の真ん中にしました`; }, 50);
}

// 指で操作する画面（スマホ・タブレット）では、地図は2本の指で動かす（2026-11-16 オーナー判断）。
// 1本の指で地図に触れてページを送ろうとすると地図が動いてしまい、下へ進めなかったため。
// 1本の指の動きはページの送りに回し、2本の指の操作（動かす・広げる・縮める）は地図の部品の「ピンチ」が受け持つ。
// やり方は地図の下の添え書き（.map-touch-note）で伝える（地図の上の札は、同日オーナー判断でやめた）。PC（マウス）は今までどおりドラッグで動かす
function setupTwoFingerMap() {
  if (!window.matchMedia('(pointer: coarse)').matches) return;
  map.dragging.disable();
}

// 選んでいる場所が地図の外にあれば、場所を地図の真ん中に戻す（拡大の度合いはそのまま）。
// 回を選んだとき：選んだ回はその場所から見える回なので、場所が写っていれば通り道も写る（「ISS の位置へ」で地図を動かしたあとでも、
// 一覧と地図が対応するように。2026-12-06 sat-reviewer の指摘）。少し動かしただけの人の画面は跳ばさない
function placeBackOnMap() {
  if (!map) return;
  const ll = [state.place.lat, nearLon(state.place.lon)];
  if (!map.getBounds().pad(-0.1).contains(ll)) map.setView(ll, map.getZoom());
}

function updateObserverOnMap(pan) {
  if (!map) return;
  if (pan) map.setView([state.place.lat, state.place.lon], map.getZoom());
  const ll = [state.place.lat, nearLon(state.place.lon)];
  observerMarker.setLatLng(ll).bindTooltip(esc(state.place.name));
  observerCircle.setLatLng(ll);
}

// いま見ている地図の中心に近い側の経度に寄せる。
// 地図は横に何周もつながっているので、こうしないと点が画面の外の「隣の地球」に置かれてしまう
const nearLon = (lon) => {
  const ref = map ? map.getCenter().lng : state.place.lon;
  return lon + 360 * Math.round((ref - lon) / 360);
};

// 国別の色（多い4か国と、その他）
const COUNTRY_VAR = { CIS: '--c-ru', US: '--c-us', PRC: '--c-cn', JPN: '--c-jp' };
function countryColor(sat) {
  return css(COUNTRY_VAR[sat.owner] || '--c-other');
}

function newSatMarker(sat) {
  const m = L.circleMarker([0, 0], { weight: 0, fillOpacity: 1 }).addTo(map);
  setSatLabel(m, sat, sat.bright ? 'right' : null);
  return m;
}
// 名前の札。宇宙ステーションと、図鑑から1機に絞って来たときのその衛星は、名前の札をいつも出す
// （「ハッブル宇宙望遠鏡の位置へ」で真ん中に寄せても、どの点か分かるように。2026-12-06）。ほかの衛星は合わせたときだけ
// always：名前の札をいつも出す向き（'right'＝宇宙ステーション／'top'＝1機に絞った衛星。真ん中に寄せたとき、長い名前が地図の右端で切れないよう上に出す）、null＝出さない
function setSatLabel(m, sat, always) {
  if (m.labelAlways === always) return;
  m.labelAlways = always;
  m.unbindTooltip();
  m.off('mouseover mouseout click');
  // 地図の吹き出しは名前と国だけ（目的まで入れると大きくなり、まわりの点を隠すため。目的は一覧と空の図に出す）
  const full = `<b>${esc(displayName(sat))}</b><br>${originHtml(sat, false)}`;
  if (always) {
    // 名前の札を常に出し、カーソルを合わせたときだけ札を詳しい説明に替える
    // （1つの点に付けられる札は1つだけなので、中身を入れ替える）
    const short = esc(shortName(sat));
    m.bindTooltip(short, { permanent: true, direction: always, className: 'sat-label', offset: always === 'top' ? [0, -6] : [6, 0] });
    m.on('mouseover', () => m.setTooltipContent(full));
    m.on('mouseout', () => m.setTooltipContent(short));
    // スマホ（カーソルがない）は、タップすると4秒だけ詳しい説明を出す
    let timer = null;
    m.on('click', () => {
      m.setTooltipContent(full);
      clearTimeout(timer);
      timer = setTimeout(() => m.setTooltipContent(short), 4000);
    });
  } else {
    m.bindTooltip(full);
  }
}

function renderMap(snap, viewTime) {
  if (!map) return;
  lastMap = { snap, t: viewTime };
  const colVis = css('--accent'), colStation = css('--station'), colShadow = css('--shadow-sat');
  // 縮めて世界が横に2回並んで見えるときは、両方に点を出す
  const bounds = map.getBounds();
  const west = bounds.getWest(), east = bounds.getEast();
  for (const x of snap.list) {
    const base = nearLon(x.st.lon);
    const lons = [base];
    if (base - 360 >= west) lons.push(base - 360);
    if (base + 360 <= east) lons.push(base + 360);
    const ms = satMarkers.get(x.sat.id) || [];
    while (ms.length < lons.length) ms.push(newSatMarker(x.sat));
    while (ms.length > lons.length) ms.pop().remove();
    satMarkers.set(x.sat.id, ms);

    ms.forEach((m) => setSatLabel(m, x.sat, x.sat.bright ? 'right' : x.sat.id === state.onlySat ? 'top' : null));
    const isSel = state.selected && x.sat.id === state.selected.satId;
    const visible = x.vis === 'visible';
    let style;
    if (state.colorMode === 'country') {
      // 国別：色＝国、大きさ＝見えるかどうか（色の意味を1つにするため）。
      // 見えないときは明るい衛星も小さくし、「大きい点＝見える」とそろえる。
      // 暗いふちを付けて、通り道の線（黄）と点を形で区別できるようにする
      const fill = countryColor(x.sat);
      if (visible) style = { radius: x.sat.bright ? 7 : 6, fillColor: fill, fillOpacity: 1 };
      else if (x.st.el > 0) style = { radius: 3.5, fillColor: fill, fillOpacity: 1 };
      else style = { radius: 2.5, fillColor: fill, fillOpacity: 0.8 };
      Object.assign(style, { weight: 1, color: css('--bg') });
    } else {
      // 見えるかどうか：宇宙ステーションは見えるときだけ橙。見えないときは灰色（大きさと名前で区別）。空の図と同じ基準
      if (x.sat.bright) style = { radius: 6, fillColor: visible ? colStation : colShadow, fillOpacity: 1 };
      else if (visible) style = { radius: 5, fillColor: colVis, fillOpacity: 1 };
      else if (x.st.el > 0) style = { radius: 3.5, fillColor: colShadow, fillOpacity: 1 };
      else style = { radius: 2.5, fillColor: colShadow, fillOpacity: 0.8 };
      style.weight = 0;
    }
    // 選んだ衛星は、どちらの色分けでも「白＋黄色のふち」（見えないときは灰色＋黄色のふち）
    if (isSel) Object.assign(style, { radius: 8, fillColor: visible ? css('--white') : colShadow, fillOpacity: 1, weight: 3, color: colVis });
    ms.forEach((m, i) => {
      m.setLatLng([x.st.lat, lons[i]]);
      m.setStyle(style);
      if (isSel) m.bringToFront();
    });
  }

  if (trackLine) { trackLine.remove(); trackLine = null; }
  trackArrows.forEach((a) => a.remove());
  trackArrows = [];
  if (state.selected) {
    const sat = state.satById.get(state.selected.satId);
    const BEFORE = 45; // 通り道は、地図の時刻の45分前から90分後まで（1分ごと）
    const pts = groundTrack(sat, new Date(viewTime), BEFORE, 90, 1);
    // 経度をつなげて、線が地図の端で折り返さないようにする
    let prev = null;
    const line = pts.map(([la, lo]) => {
      const l = prev === null ? lo : lo + 360 * Math.round((prev - lo) / 360);
      prev = l;
      return [la, l];
    });
    // つなげていくと、西向きに進む衛星などは線全体が「隣の地球」へずれるので、
    // 地図の時刻の地点が地図の中心に近くなるよう、線全体を地球1周分ずつ動かす
    const here = line[Math.min(BEFORE, line.length - 1)];
    if (here) {
      const shift = nearLon(here[1]) - here[1];
      line.forEach((q) => { q[1] += shift; });
    }
    trackLine = L.polyline(line, { color: colVis, weight: 2, opacity: 0.8, interactive: false, renderer: trackRenderer }).addTo(map);
    // 進む向きを三角で示す（地図だけで動きの向きが分かるように。2026-12-13 オーナーの提案。空の図の通り道の三角と同じ考え）。
    // 地図の時刻の3分後から5分ごと（前後とも）に置く。見える範囲の円の中にも1つ入りやすい間隔。衛星の点と重ならないよう、ちょうど地図の時刻には置かない。
    // 1分ぶんの短い線の終わりに SVG の矢じり（marker）を付けると、地図を拡大・縮小しても向きが線に沿ったままになる。
    // 画面の外の線は Leaflet が空（d="M0 0"）にする。矢じりだけが地図の決まった1点に浮いて出ないよう、css/style.css で隠している
    addTrackArrowDef(trackLine, colVis);
    for (let i = 0; i + 1 < line.length; i++) {
      if (((i - BEFORE) % 5 + 5) % 5 !== 2) continue; // 矢じりは line[i+1] に付くので、ここで「2」にすると3分後・2分前…に置かれる
      const seg = L.polyline([line[i], line[i + 1]], { stroke: false, fill: false, interactive: false, renderer: trackRenderer }).addTo(map);
      seg.getElement()?.setAttribute('marker-end', 'url(#track-arrow)');
      trackArrows.push(seg);
    }
  }
}
// 通り道の矢じりの形（地図の SVG に1回だけ入れる。色は通り道と同じ）
function addTrackArrowDef(line, color) {
  const svg = line.getElement()?.ownerSVGElement;
  if (!svg) return;
  let mk = svg.querySelector('#track-arrow');
  if (!mk) {
    const NS = 'http://www.w3.org/2000/svg';
    const defs = document.createElementNS(NS, 'defs');
    mk = document.createElementNS(NS, 'marker');
    Object.entries({ id: 'track-arrow', viewBox: '0 0 10 10', refX: '5', refY: '5', markerWidth: '16', markerHeight: '16', markerUnits: 'userSpaceOnUse', orient: 'auto' })
      .forEach(([k, v]) => mk.setAttribute(k, v));
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', 'M1,1 L9,5 L1,9 z');
    mk.appendChild(path);
    defs.appendChild(mk);
    svg.insertBefore(defs, svg.firstChild);
  }
  mk.firstChild.setAttribute('fill', color);
}

// ---------- 空の図と地図をまとめて描き直す ----------
function viewTime() {
  return state.anchor + state.offset * 60000;
}

function renderView() {
  // 「いま」を見ているあいだは、どこから描き直しても時刻をいまにする（2026-12-06 sat-reviewer の指摘）
  if (state.live && state.data === 'ok') { state.anchor = Date.now(); state.offset = 0; }
  const t = viewTime();
  // 軌道データがないあいだは、再生とつまみを押せないようにする
  $('play-btn').disabled = state.data !== 'ok';
  $('time-slider').disabled = state.data !== 'ok';
  $('now-btn').disabled = state.data !== 'ok';
  const goto = $('goto-btn');
  if (goto) {
    goto.disabled = state.data !== 'ok' || !state.satById.get(gotoId()); // データにない日は押せなくする（押しても何も起きないボタンにしない）
    const label = gotoBtnLabel(); // 絞る衛星が変わったら札も替える
    if (goto.innerHTML !== label) goto.innerHTML = label;
  }
  const obs = makeObserver(state.place.lat, state.place.lon);
  const snap = snapshot(state.sats, obs, new Date(t));
  const when = `${md(t)} ${hm(t)}`;
  // 「いま」を見ているあいだは、そう分かるように言う（点は時間に合わせて動く。2026-12-06 オーナー判断）
  // 1行に収める（つまみに触れて「いま」が終わったときに行数が変わり、地図とつまみが跳ばないように。2026-12-06 sat-designer の指摘）。
  // 「いま」で今日と分かり、空の図の見出しにも日付が出るので、日付は省く
  const live = state.live && state.data === 'ok';
  // 幅が359px以下では「衛星の」を省き、「いま」の説明を1行に収める（行数が変わると、つまみに触れた瞬間に地図が跳ぶため。2026-12-13 sat-designer）
  const head = live ? `いま ${hm(t)} の<span class="cap-sat">衛星の</span>位置<span class="nowrap">（自動で動きます）</span>` : `${when} の衛星の位置`;
  const bright = snap.sunEl > SUN_LIMIT ? '<br><span class="hint">空が明るい時間なので、衛星は見えません。</span>' : '';
  // 軌道データが3日より古いときは、地図のそばでも伝える（説明文で「リアルタイムの位置」とうたっているため。2026-12-06 sat-reviewer の指摘）
  const stale = live && state.dataDays > 3 ? '<br><span class="hint">軌道データが古いため、位置がずれていることがあります。</span>' : '';
  let cap = `${head}${bright}`;
  let nextIdx = -1;
  if (state.data === 'loading') {
    cap = '軌道データを読み込んでいます…';
  } else if (state.data === 'error') {
    cap = '<span class="msg is-error">軌道データを読み込めませんでした。ページを読み込み直してください。</span>';
  } else if (state.selected) {
    const sat = state.satById.get(state.selected.satId);
    cap += `<br><span class="hint">選んだ回：${esc(displayName(sat))}（${hm(state.selected.start.t)}〜${hm(state.selected.end.t)}）。黄色の線が通り道で、線の上の三角の向きに進みます。▶︎を押すと動きを見られます。</span>`;
  } else {
    // 回を選んでいないとき：いまの絞り込みに合う衛星が見えていなければ、次に見える回を案内する
    // （ISS・天宮のページで、ほかの衛星が見えている夕方にも「次の ISS」を出すため、絞り込みに合う衛星だけで調べる）
    const anyVisible = snap.list.some((x) => x.vis === 'visible');
    const seeing = snap.list.some((x) => x.vis === 'visible' && satMatches(x.sat));
    const next = seeing ? null : nextPassAfter(t);
    // 「いま」を見ているあいだは、衛星が影に出入りするたびにボタンが消えたり出たりしないよう、見えている衛星があっても次の回へのボタンを残す
    // （行き先は、これから見え始める回。2026-12-06 sat-designer の指摘）
    const nextBtnPass = next || (live && seeing ? state.passes.find((p) => p.start.t > t && matchesFilters(p)) : null);
    if (next) {
      const sat = state.satById.get(next.satId);
      const day = jstParts(next.start.t).d === jstParts(t).d ? '' : `${mdShort(next.start.t)} `; // 日付が変わるときだけ日付も出す
      const at = `<b>${day}${hm(next.start.t)}ごろ</b>（${esc(shortName(sat))}）`;
      // 昼間は「見えません」が2回続かないよう、1文にまとめる
      cap = snap.sunEl > SUN_LIMIT
        ? `${head}<br><span class="hint">空が明るい時間なので、衛星は見えません。次に見えるのは ${at}です。</span>`
        : `${head}<br><span class="hint">${!anyVisible ? 'この時刻は、見える衛星がありません。'
          : state.onlySat ? `この時刻は、${esc(shortName(state.satById.get(state.onlySat)))}は見えません。`
            : 'この時刻は、絞り込みの条件に合う衛星は見えません。'}次は ${at}です。</span>`;
    } else if (state.onlySat && !state.computing && state.satById.get(state.onlySat)
      && !nightKeys().some((k) => filteredPasses(k).length > 0)) {
      // 1機に絞っていて、7夜とも見える回がないとき（押せる回がないので、一覧へ誘わない）
      cap += `<br><span class="hint">${satNoneText(esc(displayName(state.satById.get(state.onlySat))))}${aheadText()}</span>`;
    } else {
      cap += '<br><span class="hint">見える時間の一覧から見たい時間を押すと、その衛星の通り道を出します。</span>';
    }
    nextIdx = nextBtnPass ? state.passes.indexOf(nextBtnPass) : -1;
  }
  // 「次の回の通り道を見る」ボタン（2026-10-05 オーナー判断で「その時刻を見る」から変更。押すと説明文の次の回を選んで通り道を出す）は作り直さず、出し入れだけする（再生中も押せるように）。
  // 回を選んでいないあいだはボタンの場所を常に取っておき、出たり消えたりしても地図が上下に動かないようにする
  // ただし、この先の夜に条件に合う回が1つもないときは場所も取らない（空白が「読み込み損ね」に見えるため）
  const anyPass = state.computing || nightKeys().some((k) => filteredPasses(k).length > 0);
  // 回を選んでいるあいだは、同じ場所に「↑ 一覧の選んだ回へ」を出す（スマホだけ。2026-10-08 オーナー判断。地図から一覧の先頭へ戻ると、選んだ札を探し直すことになるため）。
  // PC は一覧と地図が同じ画面にあるので出さない（CSS の .is-back）。場所を取り続けるので、選んでも地図は上下に動かない
  $('view-next').hidden = !(state.data === 'ok' && (state.selected || anyPass));
  $('view-next').classList.toggle('is-back', !!state.selected);
  $('next-btn').hidden = !!state.selected;
  $('back-btn').hidden = !state.selected;
  $('next-btn').classList.toggle('is-off', nextIdx < 0);
  $('next-btn').dataset.next = String(nextIdx);
  $('view-caption').innerHTML = state.data === 'ok' ? cap + stale : cap;
  $('sky-caption').innerHTML = `<b>${esc(state.place.name)}</b>の空　${when}${bright}`;
  // 何の時刻か分かるよう「地図の時刻」と添える（地図と空の図は、この時刻の位置を出している）
  $('slider-time').textContent = `地図の時刻 ${nightKey(t) === nightKey(state.anchor) ? '' : `${mdShort(t)} `}${hm(t)}`;
  $('time-slider').value = String(Math.round(state.offset));
  markNowBtn(state.live && state.data === 'ok');
  renderSky(snap, t);
  renderSkyList(snap);
  renderMap(snap, t);
}

// ---------- 時刻つまみと再生 ----------
function stopPlay() {
  if (state.playTimer) clearInterval(state.playTimer);
  state.playTimer = null;
  $('play-btn').textContent = '▶︎'; // 末尾の記号で、iPhone で絵文字にならないようにする
  $('play-btn').setAttribute('aria-label', '時間を進める');
}
function togglePlay() {
  if (state.playTimer) { stopPlay(); return; }
  state.live = false;
  // 選んだ回があれば、その回の始まりから終わりまでを再生する
  const from = state.selected ? (state.selected.start.t - state.anchor) / 60000 - 1 : -180;
  const to = state.selected ? Math.min(180, (state.selected.end.t - state.anchor) / 60000 + 1) : 180;
  if (state.offset >= to) state.offset = from;
  $('play-btn').textContent = '❚❚';
  $('play-btn').setAttribute('aria-label', '止める');
  state.playTimer = setInterval(() => {
    state.offset += 1 / 6; // 0.1秒ごとに10秒進む（実際の100倍の速さ）
    if (state.offset >= to) { state.offset = to; stopPlay(); }
    renderView();
  }, 100);
}

// 「いま」を見ているあいだ、地図と空の図を時間に合わせて動かす（2026-12-06 オーナー判断。「リアルタイム」「位置」で探して来た人に、
// 開いた時刻で止まった点ではなく、いまの位置を見せるため。ISS は5分で約2,300km進む）。
// 2秒ごと（ISS は約15km、日本のまわりを出した地図で数px進む）。地図か空の図が画面に出ていないとき・ほかのタブにいるときは描かない
// （電池を使わないため。スマホで下の「よくある質問」を読んでいるときに「空に出ている衛星」の行が増減して、読んでいる文が動かないように）
const LIVE_MS = 2000;
const onScreen = new Set();
function liveTick() {
  if (!state.live || state.data !== 'ok' || document.hidden) return;
  // 開いたまま30分たったら、一覧・夜のタブもいまの時刻で取り直す（地図だけ今で一覧に終わった回が残らないように。2026-12-06 sat-reviewer の指摘）
  refreshIfStale(true);
  if (onScreen.size === 0) return;
  renderView(); // renderView が時刻をいまにする
}
function startLive() {
  if ('IntersectionObserver' in window) {
    const io = new IntersectionObserver((entries) => {
      entries.forEach((e) => (e.isIntersecting ? onScreen.add(e.target) : onScreen.delete(e.target)));
      liveTick(); // 画面に入ったら、すぐいまの位置にする
    }, { rootMargin: '-60px 0px 0px 0px' });
    // 見張るのは図そのもの（節全体だと、下の一覧や「よくある質問」を読んでいるあいだも描き直してしまう）。
    // 上の移動ボタンの帯（約60px）の裏に隠れている分は数えない
    io.observe($('map'));
    io.observe(document.querySelector('figure.sky'));
  } else {
    onScreen.add($('map'));
  }
  setInterval(liveTick, LIVE_MS);
  document.addEventListener('visibilitychange', liveTick);
}
// 「いま」を見ているあいだは「✓ 今」と黄色の枠（「✓ 現在地」と同じ形）。押すたびに今へ戻すボタンなので、切り替え（aria-pressed）にはしない
function markNowBtn(on) {
  const b = $('now-btn');
  if (b.classList.contains('is-current') === on) return;
  b.classList.toggle('is-current', on);
  b.innerHTML = on ? '<span class="geo-check" aria-hidden="true">✓</span>今' : '今';
  b.setAttribute('aria-label', on ? '今の時刻（地図と空の図は時間に合わせて動いています）' : '今の時刻にする（地図と空の図）');
}

// ---------- 起動 ----------
function setBaseTime(ms, quiet = false) {
  stopPlay();
  state.baseTime = ms;
  state.anchor = ms;
  state.offset = 0;
  state.live = true;
  state.selected = null;
  // 目立たない取り直しのあいだは、見ている夜をそのままにする（前の一覧が出たままなので。結果が届いたら、なくなった夜だけ今夜に替える）
  if (!quiet) state.night = currentNightKey(ms);
  if (state.onlySat) state.jumpToSat = true; // 1機に絞っているときは、その衛星が見える最初の夜を選び直す
  updateSummary();
  requestPasses(quiet);
  renderView();
}

// 軌道データの古さ。取ってきた時刻ではなく、軌道そのものが作られた時刻（ISS の EPOCH）で測る
function showDataAge(data) {
  const el = $('data-age');
  const warn = $('data-warn');
  const t = Date.parse(data.updated);
  const iss = data.sats.find((o) => o.NORAD_CAT_ID === 25544);
  const epoch = iss ? Date.parse(`${iss.EPOCH}Z`) : NaN;
  state.dataDays = null; // 下で計算する（地図の説明に「位置がずれていることがあります」と添えるため）
  el.textContent = `軌道データの取得：${Number.isFinite(t) ? `${md(t)} ${hm(t)}` : '日時不明'}（${state.sats.length}機。ほぼ毎日、自動で取り直しています）`; // 取り直す仕組みは .github/workflows/update-data.yml（2026-10-07 オーナー判断で添え、2026-12-29 に「1日3回」から「ほぼ毎日」へ変えた。時刻は GitHub の都合でずれるので書かない）
  const days = Number.isFinite(epoch) ? (Date.now() - epoch) / 86400000 : Infinity;
  state.dataDays = days;
  if (days > 10) {
    warn.textContent = `軌道データが${Number.isFinite(days) ? `${Math.floor(days)}日前` : '古い'}ものです。予報の時刻や方角が大きくずれている可能性があります。`;
  } else if (days > 3) {
    warn.textContent = `軌道データが${Math.floor(days)}日前のものです。予報の時刻が数分ずれることがあります。`;
  }
  warn.hidden = !(days > 3);
  el.classList.toggle('is-old', days > 3);
}

async function start() {
  window.__appStarted = true;
  // 読み込みが遅くて見張り役（index.html）のエラー文が先に出ていたら消す
  for (const id of ['passes-status', 'place-msg']) {
    const el = $(id);
    if (el.classList.contains('is-error')) { el.classList.remove('is-error'); el.textContent = ''; }
  }
  $('passes-status').textContent = '軌道データを読み込んでいます…';
  $('place-name').textContent = state.place.name;
  updateSummary();
  // 「場所」の欄は最初は開いておく（2026-10-07 オーナー判断。絞り込みと同じく、変えられることに気づけるように。前は初めて来た人だけ開いていた）。
  // ただし宇宙ステーションのページは閉じたままにし、要約で仮の場所だと伝える（検索で来た人に、まず「いつ見えるか」を見せるため。2026-10-05 オーナー判断）
  if (state.firstVisit) $('place-notice').hidden = false;
  if (!FIXED_SAT) toggleControls(true);

  $('place-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = $('place-input').value.trim();
    if (q) searchPlace(q, setPlace);
  });
  // 現在地を選んだら、前に探した地名を入力欄から消す（残っていると、その地名の予報だと見誤るため）
  $('geo-btn').addEventListener('click', () => useGeolocation((p) => { $('place-input').value = ''; setPlace(p); markGeoBtn(true); }));
  // 帯の「見る場所を選ぶ」：「場所」の欄を開いてから、そこへ移る（移るのはリンクのふつうの動き）
  $('sat-only-place').addEventListener('click', (e) => {
    if (!e.target.closest('a')) return;
    e.preventDefault();
    toggleControls(true);
    $('controls').scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
    $('place-input').focus({ preventScroll: true }); // すぐ打ち込めるように
  });
  // 上の「場所」ボタン：畳んでいたら開いてから移る（移るのはリンクのふつうの動き。打ち込む欄にはフォーカスしない＝スマホでキーボードが急に出ないように）
  $('jump-controls').addEventListener('click', () => { if ($('controls').classList.contains('is-collapsed')) toggleControls(true); });
  $('to-list').addEventListener('click', () => {
    $('passes').scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
    $('h-passes').focus({ preventScroll: true });
  });
  $('filters-toggle').addEventListener('click', () => toggleFilters($('filters-box').classList.contains('is-collapsed')));
  $('filter-undo').addEventListener('click', (e) => {
    const cb = $(e.currentTarget.dataset.id);
    if (cb && cb.checked) cb.click(); // チェックを外したときと同じ動き（絞り込みの変更）
    $('h-passes').focus({ preventScroll: true });
  });
  $('controls-toggle').addEventListener('click', () => {
    const open = $('controls').classList.contains('is-collapsed');
    toggleControls(open);
  });
  $('night-tabs').addEventListener('click', (e) => {
    const b = e.target.closest('.night-tab');
    if (!b) return;
    state.night = b.dataset.k;
    renderNightTabs();
    renderPasses();
  });
  $('only-big').addEventListener('change', (e) => {
    state.onlyBig = e.target.checked;
    onFilterChange();
  });
  $('only-easy').addEventListener('change', (e) => {
    state.minEl = e.target.checked ? EASY_EL : 10;
    onFilterChange();
  });
  if (!FIXED_SAT) $('sat-only-clear').addEventListener('click', clearOnlySat); // 宇宙ステーションのページではリンクとして予報のページへ移る
  $('only-stations').addEventListener('change', (e) => {
    state.onlyStations = e.target.checked;
    onFilterChange();
  });
  $('next-btn').addEventListener('click', () => {
    const p = state.passes[+$('next-btn').dataset.next];
    if (!p) return;
    showPass(p);
    // 次の操作（▶︎で動きを見る）に操作位置を移す。一覧の回に移ると、もう一度押したとき選択が外れるため
    $('play-btn').focus({ preventScroll: true });
  });
  $('back-btn').addEventListener('click', () => {
    // 選んだあとに別の夜のタブを押していたら、選んだ回の夜に戻して一覧を作り直す（2026-10-08 sat-designer の指摘。札が見つからない行き止まりにしない）
    if (state.selected && nightKey(state.selected.start.t) !== state.night) {
      state.night = nightKey(state.selected.start.t);
      renderNightTabs();
      renderPasses();
    }
    // 選んだ札を、上の移動バーに隠れない位置（上から72px）へ送る。見つからなければ一覧の先頭へ
    const b = document.querySelector('#pass-list .pass[aria-pressed="true"]');
    if (!b) { $('passes').scrollIntoView({ behavior: scrollBehavior(), block: 'start' }); $('h-passes').focus({ preventScroll: true }); return; }
    window.scrollTo({ top: b.getBoundingClientRect().top + window.scrollY - 72, behavior: scrollBehavior() });
    b.focus({ preventScroll: true });
  });
  bindToTop();
  $('pass-list').addEventListener('click', (e) => {
    if (e.target.closest('.pass-map')) {
      $('view').scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
      $('play-btn').focus({ preventScroll: true }); // 次の操作（▶︎で動きを見る）へ
      return;
    }
    const b = e.target.closest('.pass');
    if (b) selectPass(state.passes[+b.dataset.i]);
  });
  $('time-slider').addEventListener('input', (e) => {
    stopPlay();
    state.live = false;
    state.offset = +e.target.value;
    renderView();
  });
  $('play-btn').addEventListener('click', togglePlay);
  // 「今」：地図と空の図をいまの時刻にする。選んでいた回は外す（選んでいるあいだは、つまみがその回の前後しか動かないため）
  $('now-btn').addEventListener('click', () => {
    stopPlay();
    const had = !!state.selected;
    state.selected = null;
    state.anchor = Date.now();
    state.offset = 0;
    state.live = true;
    if (had) keepViewWhile(renderPasses);
    renderView();
    // 外したことは画面では地図の線が消えるだけなので、読み上げで伝える
    $('now-msg').textContent = had ? `選んでいた回を外して、いまの時刻（${hm(state.anchor)}）にしました` : '';
    // 開いたまま30分以上たっていれば、一覧もいまの時刻で取り直す（地図だけ今になって一覧が古いままにならないように。選んでいた回は外したので選び直さない）
    refreshIfStale();
  });
  $('legend-toggle').addEventListener('click', () => setLegendOpen($('legends').classList.contains('is-collapsed')));
  document.querySelector('.seg').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (b) setColorMode(b.dataset.mode);
  });
  $('sky-mode').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    state.skyMode = b.dataset.sky;
    renderView();
  });
  const sky = $('sky-svg');
  sky.addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'mouse') return;
    const d = nearestDot(e);
    setSkyTip(d ? d.x.sat.id : null);
  });
  sky.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') setSkyTip(null); });
  sky.addEventListener('click', (e) => {
    const d = nearestDot(e);
    setSkyTip(d ? d.x.sat.id : null);
  });
  // スマホ：図の外をタップしたら消す
  document.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'mouse' && !sky.contains(e.target)) setSkyTip(null);
  });

  try {
    initMap();
  } catch {
    $('map').textContent = '地図を読み込めませんでした。通信状態を確かめて、ページを読み込み直してください。';
  }
  renderView(); // 読み込み中も、空の図の枠と案内を先に出しておく

  try {
    applySatData(await loadSatData());
    state.data = 'ok';
    applySatFromUrl();
  } catch {
    state.data = 'error';
    const st = $('passes-status');
    st.classList.add('is-error');
    st.textContent = '軌道データを読み込めませんでした。ページを読み込み直してください。';
    updateSummary();
    renderView();
    return;
  }
  setBaseTime(state.baseTime);
  startLive();
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshIfStale(); });
  window.addEventListener('pageshow', refreshIfStale);
}

start();
