// ==UserScript==
// @name         AoC Time Starts When You Do
// @namespace    https://github.com/machalvan/aoc-time-starts-when-you-do
// @version      2.7.3
// @description  Times your Advent of Code solves from when you first open each puzzle, and scores your private leaderboards by those times.
// @author       Marcus Hansson
// @homepageURL  https://github.com/machalvan/aoc-time-starts-when-you-do
// @match        https://adventofcode.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @run-at       document-end
// @updateURL    https://raw.githubusercontent.com/machalvan/aoc-time-starts-when-you-do/main/aoc-time-starts-when-you-do.user.js
// @downloadURL  https://raw.githubusercontent.com/machalvan/aoc-time-starts-when-you-do/main/aoc-time-starts-when-you-do.user.js
// ==/UserScript==

(function () {
  'use strict';

  const CONFIG = {
    supabaseUrl: 'https://wiglcecwkgqhysnyjppg.supabase.co',
    supabaseKey: 'sb_publishable_VCcfxOlhNIPDnKthsJ5pyg_CCAtezGG',
  };

  // AoC asks clients not to request leaderboard JSON more than once per 15 minutes.
  const LEADERBOARD_CACHE_MS = 15 * 60 * 1000;
  const MEMBER_LOOKUP_THROTTLE_MS = 10 * 60 * 1000;

  const LOG_PREFIX = '[AoC Time Starts When You Do]';
  const LEADERBOARD_PATH = /^\/(\d{4})\/leaderboard\/private\/view\/(\d+)\/?$/;

  if (!GM_getValue('firstRunAt')) GM_setValue('firstRunAt', Date.now());
  const firstRunAt = GM_getValue('firstRunAt');

  const unlockAt = (year, day) => Date.UTC(year, 11, day, 5);

  // Since 2025 AoC has 12 puzzles per year instead of 25.
  const daysInEvent = (year) => (year >= 2025 ? 12 : 25);

  // ---------------------------------------------------------------------------
  // Status badge
  // ---------------------------------------------------------------------------

  function addStyles() {
    const style = document.createElement('style');
    style.textContent = `
      #aoc-tswyd-badge { margin-left: 1em; white-space: nowrap; cursor: help; }
      #aoc-tswyd-badge.ok { color: #009900; }
      #aoc-tswyd-badge.warn { color: #ffff66; }
      #aoc-tswyd-badge.error { color: #ff6666; }
      #aoc-tswyd { margin-bottom: 3em; }
      #aoc-tswyd h2 { color: #ffffff; font-size: 1em; font-weight: normal; margin-bottom: 1em; }
      #aoc-tswyd .tabs { margin-bottom: 1em; }
      #aoc-tswyd .tabs a { margin-right: 0.5em; text-decoration: none; }
      #aoc-tswyd .tabs a.selected { color: #ffff66; text-shadow: 0 0 5px #ffff66; }
      #aoc-tswyd .tabs span { color: #333340; margin-right: 0.5em; }
      #aoc-tswyd table { border-collapse: collapse; }
      #aoc-tswyd th { color: #cccccc; font-weight: normal; text-align: left; padding: 0 2em 0.3em 0; }
      #aoc-tswyd td { padding: 0 2em 0 0; white-space: pre; }
      #aoc-tswyd td.num, #aoc-tswyd th.num { text-align: right; }
      #aoc-tswyd th.day, #aoc-tswyd td.day { text-align: right; padding-right: 1em; }
      #aoc-tswyd th.day a { text-decoration: none; }
      #aoc-tswyd td.score { color: #ffffff; }
      #aoc-tswyd .medal { display: inline-block; width: 1.5em; text-align: center; }
      #aoc-tswyd .part-a, #aoc-tswyd .star-a { color: #9999cc; }
      #aoc-tswyd .part-b, #aoc-tswyd .star-b { color: #ffff66; }
      #aoc-tswyd .star-none { color: #333366; }
      #aoc-tswyd .star-locked { color: #333340; }
      #aoc-tswyd .quiet { color: #666666; }
      #aoc-tswyd tr.me td.name,
      #aoc-tswyd tr.me td.name a:not(.supporter-badge):not(.sponsor-badge) { color: #ffffff; text-shadow: 0 0 5px #ffffff; }
      #aoc-tswyd .footnote { color: #666666; margin-top: 1.5em; padding-left: 1.5em; list-style: disc; }
    `;
    document.head.appendChild(style);
  }

  function setStatus(kind, text, title) {
    let badge = document.getElementById('aoc-tswyd-badge');
    if (!badge) {
      const host = document.querySelector('header > div');
      if (!host) return;
      badge = document.createElement('span');
      badge.id = 'aoc-tswyd-badge';
      host.appendChild(badge);
    }
    badge.className = kind;
    badge.textContent = `[Time Starts When You Do: ${text}]`;
    badge.title = title;
  }

  // ---------------------------------------------------------------------------
  // Supabase
  // ---------------------------------------------------------------------------

  class RequestError extends Error {
    constructor(message, retryable) {
      super(message);
      this.retryable = retryable;
    }
  }

  async function supabase(path, { method = 'GET', body } = {}) {
    const headers = { apikey: CONFIG.supabaseKey, 'Content-Type': 'application/json' };
    // Legacy anon keys are JWTs and must also be sent as a bearer token.
    if (!CONFIG.supabaseKey.startsWith('sb_')) headers.Authorization = `Bearer ${CONFIG.supabaseKey}`;

    let res;
    try {
      res = await fetch(`${CONFIG.supabaseUrl}/rest/v1/${path}`, {
        method,
        headers,
        body: body && JSON.stringify(body),
      });
    } catch (e) {
      throw new RequestError(`Network error: ${e.message}`, true);
    }
    if (!res.ok) {
      const text = await res.text();
      const retryable = res.status >= 500 || res.status === 408 || res.status === 429;
      throw new RequestError(`Supabase ${res.status}: ${text}`, retryable);
    }
    return res.json();
  }

  const rpc = (fn, args) => supabase(`rpc/${fn}`, { method: 'POST', body: args });

  // Failed writes are retried on later page loads with the original time as p_at.
  async function callOrQueue(fn, args) {
    try {
      await rpc(fn, args);
    } catch (e) {
      if (!e.retryable) throw e;
      const queue = GM_getValue('queue', []);
      queue.push({ fn, args: { ...args, p_at: new Date().toISOString() } });
      GM_setValue('queue', queue);
    }
  }

  async function flushQueue() {
    const queue = GM_getValue('queue', []);
    while (queue.length) {
      const { fn, args } = queue[0];
      try {
        await rpc(fn, args);
      } catch (e) {
        if (e.retryable) break;
        console.warn(`${LOG_PREFIX} Dropping failed request`, fn, args, e);
      }
      queue.shift();
      GM_setValue('queue', queue);
    }
  }

  // ---------------------------------------------------------------------------
  // Who is logged in
  // ---------------------------------------------------------------------------

  const isLoggedIn = () => !document.querySelector('header a[href$="/auth/login"]');

  function headerUserName() {
    const user = document.querySelector('header .user');
    return user?.firstChild?.textContent.trim() || null;
  }

  async function lookUpMemberId(userName) {
    const anonymous = userName?.match(/anonymous user #(\d+)/);
    if (anonymous) return Number(anonymous[1]);

    const settingsHtml =
      location.pathname.endsWith('/settings')
        ? document.documentElement.innerHTML
        : await fetch('/settings', { credentials: 'same-origin' }).then((r) => r.text());
    const fromSettings = settingsHtml.match(/anonymous user #(\d+)/);
    if (fromSettings) return Number(fromSettings[1]);

    const leaderboard = location.pathname.match(LEADERBOARD_PATH);
    if (!userName || !leaderboard) return null;
    const { data } = await getLeaderboard(Number(leaderboard[1]), leaderboard[2]);
    const matches = Object.values(data.members).filter((m) => m.name === userName);
    return matches.length === 1 ? Number(matches[0].id) : null;
  }

  async function getMemberId() {
    const userName = headerUserName();
    const cached = GM_getValue('member');
    if (cached && (!userName || cached.userName === userName)) return cached.id;

    const lastLookup = GM_getValue('memberLookup');
    if (lastLookup?.userName === userName && Date.now() - lastLookup.at < MEMBER_LOOKUP_THROTTLE_MS) return null;
    GM_setValue('memberLookup', { at: Date.now(), userName });

    const id = await lookUpMemberId(userName);
    if (id) GM_setValue('member', { id, userName });
    return id;
  }

  // ---------------------------------------------------------------------------
  // Puzzle and answer pages
  // ---------------------------------------------------------------------------

  async function onPuzzlePage(year, day, memberId) {
    const skip = (reason) => console.info(`${LOG_PREFIX} Not recording a start for ${year} day ${day}: ${reason}`);
    if (!document.querySelector('article.day-desc')) return skip('no puzzle on this page');

    const form = document.querySelector('form[action$="answer"]');
    form?.addEventListener('submit', () => {
      const level = Number(form.querySelector('input[name="level"]')?.value);
      if (level === 1 || level === 2) GM_setValue(`level:${year}-${day}`, level);
    });

    const openedKey = `opened:${memberId}:${year}-${day}`;
    if (GM_getValue(openedKey)) return skip('already recorded');
    // Days that unlocked before the script first ran use the midnight fallback.
    if (unlockAt(year, day) < firstRunAt) {
      return skip(`the puzzle unlocked before the script first ran (${new Date(firstRunAt).toISOString()})`);
    }
    if (document.querySelector('main').textContent.includes('Your puzzle answer was')) return skip('Part A is already solved');

    await callOrQueue('record_open', { p_member_id: memberId, p_year: year, p_day: day });
    GM_setValue(openedKey, true);
    console.info(`${LOG_PREFIX} Recorded the start of ${year} day ${day} for member #${memberId}`);
  }

  async function onAnswerPage(year, day, memberId) {
    const text = document.querySelector('main')?.textContent ?? '';
    if (!/That.s the right answer/.test(text)) return;

    const levelKey = `level:${year}-${day}`;
    let part = GM_getValue(levelKey);
    if (part !== 1 && part !== 2) part = text.includes('Part Two') ? 1 : 2;
    GM_setValue(levelKey, null);

    const solvedKey = `solved:${memberId}:${year}-${day}-${part}`;
    if (GM_getValue(solvedKey)) return;
    await callOrQueue('record_solve', { p_member_id: memberId, p_year: year, p_day: day, p_part: part });
    GM_setValue(solvedKey, true);
    console.info(`${LOG_PREFIX} Recorded the Part ${part === 1 ? 'A' : 'B'} solve of ${year} day ${day} for member #${memberId}`);
  }

  // ---------------------------------------------------------------------------
  // Leaderboard page
  // ---------------------------------------------------------------------------

  async function getLeaderboard(year, id) {
    const key = `leaderboard:${year}:${id}`;
    const cached = GM_getValue(key);
    if (cached && Date.now() - cached.fetchedAt < LEADERBOARD_CACHE_MS) return cached;

    const res = await fetch(`/${year}/leaderboard/private/view/${id}.json`, { credentials: 'same-origin' });
    if (!res.ok) {
      if (cached) return cached;
      throw new Error(`Could not load the leaderboard JSON (${res.status})`);
    }
    const entry = { fetchedAt: Date.now(), data: await res.json() };
    GM_setValue(key, entry);
    return entry;
  }

  const toMs = (iso) => (iso ? Date.parse(iso) : null);

  function starMs(member, day, part) {
    const ts = member.completion_day_level?.[day]?.[part]?.get_star_ts;
    return ts ? ts * 1000 : null;
  }

  const memberName = (member) => member.name || `(anonymous user #${member.id})`;
  const isMe = (id, memberId) => memberId != null && String(id) === String(memberId);
  const seconds = (ms) => Math.floor(ms / 1000);

  // Same as AoC's local score: for each star, the fastest of N members gets N points,
  // the next N - 1, and so on. Equal times (to the second) get equal points.
  function awardPoints(results, memberCount) {
    for (const part of ['a', 'b']) {
      const solved = results.filter((r) => r[part] !== null).sort((x, y) => x[part] - y[part]);
      let rank = 0;
      solved.forEach((r, i) => {
        if (i > 0 && seconds(r[part]) !== seconds(solved[i - 1][part])) rank = i;
        r[`${part}Points`] = memberCount - rank;
      });
    }
    for (const r of results) r.points = (r.aPoints ?? 0) + (r.bPoints ?? 0);
  }

  function dayResults(year, day, members, rows) {
    const unlock = unlockAt(year, day);
    const results = [];
    for (const member of members) {
      const row = rows.get(`${member.id}:${day}`);
      const partA = starMs(member, day, 1) ?? toMs(row?.part1_at);
      const partB = starMs(member, day, 2) ?? toMs(row?.part2_at);
      const opened = toMs(row?.opened_at);
      if (!partA && !partB && !opened) continue;

      const fallback = !opened || (partA !== null && opened > partA);
      const start = fallback ? unlock : opened;
      results.push({
        id: member.id,
        name: memberName(member),
        fallback,
        a: partA !== null ? partA - start : null,
        b: partB !== null ? partB - start : null,
      });
    }
    awardPoints(results, members.length);

    const order = (r) => (r.b !== null ? [0, r.b] : r.a !== null ? [1, r.a] : [2, 0]);
    return results.sort((x, y) => {
      const [gx, vx] = order(x);
      const [gy, vy] = order(y);
      return y.points - x.points || gx - gy || vx - vy || x.name.localeCompare(y.name);
    });
  }

  function overviewResults(resultsByDay, members) {
    const totals = new Map(
      members.map((m) => [m.id, { id: m.id, name: memberName(m), score: 0, totalTime: 0, days: {}, starCount: 0 }]),
    );
    resultsByDay.forEach((results, day) => {
      const ranks = rankings(results, (r) => r.points);
      results.forEach((r, i) => {
        const total = totals.get(r.id);
        const stars = r.b !== null ? 2 : r.a !== null ? 1 : 0;
        total.days[day] = { points: r.points, stars, medal: ranks[i].medal };
        total.score += r.points;
        total.starCount += stars;
        if (r.b !== null) total.totalTime += r.b;
      });
    });
    return [...totals.values()].sort((x, y) => y.score - x.score || y.starCount - x.starCount || x.name.localeCompare(y.name));
  }

  function formatDuration(ms) {
    const total = Math.floor(ms / 1000);
    const pad = (n) => String(n).padStart(2, '0');
    const days = Math.floor(total / 86400);
    const h = Math.floor((total % 86400) / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return days ? `${days}d ${pad(h)}:${pad(m)}:${pad(s)}` : `${h}:${pad(m)}:${pad(s)}`;
  }

  function el(tag, props = {}, children = []) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  }

  const MEDALS = ['🥇', '🥈', '🥉'];

  // Ranks like AoC: tied entries share the rank of the first one, and the label is shown only once.
  // Medals go to ranks 1-3, so two members tied for first both get gold and the next gets bronze.
  function rankings(items, score) {
    let rank = 0;
    return items.map((item, i) => {
      if (!score(item)) return { label: '', medal: '' };
      const tied = i > 0 && score(items[i - 1]) === score(item);
      if (!tied) rank = i + 1;
      return { label: tied ? '' : `${rank})`, medal: MEDALS[rank - 1] ?? '' };
    });
  }

  // Medals for the three fastest times, with equal times (to the second) sharing a medal.
  function timeMedals(results, time) {
    const solved = results.filter((r) => time(r) !== null).sort((x, y) => time(x) - time(y));
    const medals = new Map();
    let rank = 0;
    solved.forEach((r, i) => {
      if (i === 0 || seconds(time(r)) !== seconds(time(solved[i - 1]))) rank = i + 1;
      if (rank <= MEDALS.length) medals.set(r.id, MEDALS[rank - 1]);
    });
    return medals;
  }

  // The leaderboard JSON has no profile links or AoC++ status, so reuse the official list's name markup.
  function officialNames() {
    const names = new Map();
    for (const node of document.querySelectorAll('.privboard-row .privboard-name')) {
      const plain = node.cloneNode(true);
      plain.querySelectorAll('.supporter-badge, .sponsor-badge').forEach((badge) => badge.remove());
      names.set(plain.textContent.trim(), node);
    }
    return names;
  }

  function nameCell(name, names, suffix = '', title = '') {
    const official = names.get(name);
    const content = official ? [...official.cloneNode(true).childNodes] : [name];
    return el('td', { className: 'name', title }, [...content, suffix]);
  }

  function renderDay(results, memberId, names) {
    if (!results.length) return el('p', { className: 'quiet', textContent: 'Nobody has started this day yet.' });

    const partB = (r) => (r.a !== null && r.b !== null ? r.b - r.a : null);
    const ranks = rankings(results, (r) => r.points);
    const partAMedals = timeMedals(results, (r) => r.a);
    const partBMedals = timeMedals(results, partB);
    const totalMedals = timeMedals(results, (r) => r.b);

    const rows = results.map((r, i) => {
      const time = (ms, className, medal = '') =>
        ms === null
          ? el('td', { className: 'num quiet', textContent: '—' })
          : el('td', { className: `num ${className}` }, [formatDuration(ms), el('span', { className: 'medal', textContent: medal })]);
      return el('tr', { className: isMe(r.id, memberId) ? 'me' : '' }, [
        el('td', { className: 'num', textContent: ranks[i].label }),
        r.fallback ? nameCell(r.name, names, ' †', 'Counted from midnight EST') : nameCell(r.name, names),
        el('td', { className: 'num', textContent: r.points ? String(r.points) : '' }),
        r.a === null ? el('td', { className: 'num quiet', textContent: 'started' }) : time(r.a, 'part-a', partAMedals.get(r.id)),
        time(partB(r), 'part-b', partBMedals.get(r.id)),
        time(r.b, 'total', totalMedals.get(r.id)),
      ]);
    });

    const header = el('tr', {}, [
      el('th', { textContent: '#' }),
      el('th', { textContent: 'Name' }),
      el('th', { textContent: 'Points' }),
      el('th', { textContent: 'Part A', title: 'From first open to solving Part A' }),
      el('th', { textContent: 'Part B', title: 'From solving Part A to solving Part B' }),
      el('th', { textContent: 'Total', title: 'From first open to solving Part B' }),
    ]);
    return el('table', {}, [header, ...rows]);
  }

  function renderOverview(allTotals, eventDays, lastDay, memberId, names, dayLink) {
    const totals = allTotals.filter((t) => t.score > 0);
    if (!totals.length) return el('p', { className: 'quiet', textContent: 'Nobody has any points yet.' });

    const ranks = rankings(totals, (t) => t.score);
    const days = Array.from({ length: eventDays }, (_, i) => i + 1);

    const header = el('tr', {}, [
      el('th', { textContent: '#' }),
      el('th', { textContent: 'Name' }),
      el('th', { className: 'num', textContent: 'Score' }),
      el('th', { className: 'num', textContent: 'Total time', title: 'Sum of Total for every day with both parts solved' }),
      ...days.map((day) => el('th', { className: 'day' }, [day <= lastDay ? dayLink(day) : String(day)])),
    ]);

    const dayCell = (t, day) => {
      if (day > lastDay) return el('td', { className: 'day star-locked', textContent: '' });
      const result = t.days[day];
      if (!result?.stars) return el('td', { className: 'day star-none', textContent: '·' });
      return el('td', { className: `day ${result.stars === 2 ? 'star-b' : 'star-a'}` }, [
        String(result.points),
        el('span', { className: 'medal', textContent: result.medal }),
      ]);
    };

    const rows = totals.map((t, i) =>
      el('tr', { className: isMe(t.id, memberId) ? 'me' : '' }, [
        el('td', { className: 'num', textContent: ranks[i].label }),
        nameCell(t.name, names),
        el('td', { className: 'num score', textContent: String(t.score) }),
        t.totalTime
          ? el('td', { className: 'num total', textContent: formatDuration(t.totalTime) })
          : el('td', { className: 'num quiet', textContent: '—' }),
        ...days.map((day) => dayCell(t, day)),
      ]),
    );
    return el('table', {}, [header, ...rows]);
  }

  function renderFootnote(items) {
    return el('ul', { className: 'footnote' }, items.map((text) => el('li', { textContent: text })));
  }

  async function onLeaderboardPage(year, leaderboardId, memberId) {
    const container = el('div', { id: 'aoc-tswyd' }, [
      el('h2', { textContent: '--- AoC Time Starts When You Do ---' }),
      el('p', { className: 'quiet', textContent: 'Loading…' }),
    ]);
    document.querySelector('main')?.prepend(container);

    let leaderboard, dbRows;
    try {
      leaderboard = await getLeaderboard(year, leaderboardId);
      // Supabase returns at most 1000 rows, so only ask for this leaderboard's members.
      const memberIds = Object.values(leaderboard.data.members).map((m) => Number(m.id));
      dbRows = await supabase(
        `puzzle_events?year=eq.${year}&member_id=in.(${memberIds.join(',')})&select=member_id,day,opened_at,part1_at,part2_at`,
      );
    } catch (e) {
      container.replaceChildren(container.firstChild, el('p', { className: 'quiet', textContent: `Could not load times: ${e.message}` }));
      throw e;
    }

    const members = Object.values(leaderboard.data.members);
    const rows = new Map(dbRows.map((r) => [`${r.member_id}:${r.day}`, r]));
    const eventDays = daysInEvent(year);
    let lastDay = 0;
    while (lastDay < eventDays && unlockAt(year, lastDay + 1) <= Date.now()) lastDay++;

    const resultsByDay = new Map();
    for (let day = 1; day <= lastDay; day++) resultsByDay.set(day, dayResults(year, day, members, rows));
    const totals = overviewResults(resultsByDay, members);
    const names = officialNames();

    let selected = 'overview';
    const tabs = el('div', { className: 'tabs' });
    const content = el('div');
    const startNote = 'Times count from when each member first opened the puzzle.';
    const refreshNote = `AoC's star times refresh every 15 minutes (last at ${new Date(leaderboard.fetchedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}).`;

    function tab(value, label) {
      const link = el('a', { href: '#', textContent: label, className: value === selected ? 'selected' : '' });
      link.addEventListener('click', (e) => {
        e.preventDefault();
        selected = value;
        render();
      });
      return link;
    }

    function render() {
      tabs.replaceChildren(
        tab('overview', '[Overview]'),
        ...Array.from({ length: eventDays }, (_, i) =>
          i + 1 <= lastDay ? tab(i + 1, String(i + 1)) : el('span', { textContent: String(i + 1) }),
        ),
      );
      if (selected === 'overview') {
        content.replaceChildren(
          renderOverview(totals, eventDays, lastDay, memberId, names, (day) => tab(day, String(day))),
          renderFootnote([startNote, refreshNote]),
        );
      } else {
        content.replaceChildren(
          renderDay(resultsByDay.get(selected), memberId, names),
          renderFootnote([startNote, refreshNote, '† = Script not installed this day, so the time counts from midnight EST.']),
        );
      }
    }

    render();
    container.replaceChildren(container.firstChild, tabs, content);
  }

  // ---------------------------------------------------------------------------
  // Main
  // ---------------------------------------------------------------------------

  async function main() {
    addStyles();
    if (!isLoggedIn()) {
      setStatus('warn', 'Log in required', 'Log in to Advent of Code so the script knows who you are.');
      return;
    }

    const memberId = await getMemberId().catch((e) => {
      console.warn(`${LOG_PREFIX} Member ID lookup failed`, e);
      return null;
    });
    if (memberId) setStatus('ok', 'Enabled', `Timing puzzles for AoC member #${memberId}.`);
    else setStatus('warn', 'Member ID not found', 'Could not find your AoC member ID. Open the Settings page once, then reload.');

    const path = location.pathname;
    let match;
    try {
      if (memberId) await flushQueue();
      if (memberId && (match = path.match(/^\/(\d{4})\/day\/(\d{1,2})\/?$/))) {
        await onPuzzlePage(Number(match[1]), Number(match[2]), memberId);
      } else if (memberId && (match = path.match(/^\/(\d{4})\/day\/(\d{1,2})\/answer\/?$/))) {
        await onAnswerPage(Number(match[1]), Number(match[2]), memberId);
      } else if ((match = path.match(LEADERBOARD_PATH))) {
        await onLeaderboardPage(Number(match[1]), match[2], memberId);
      }
    } catch (e) {
      console.error(LOG_PREFIX, e);
      setStatus('error', 'Error', e.message);
      return;
    }

    if (memberId && GM_getValue('queue', []).length) {
      setStatus('warn', 'Retrying', 'Could not reach the database. Times are saved and will be sent on your next page load.');
    }
  }

  main();
})();
