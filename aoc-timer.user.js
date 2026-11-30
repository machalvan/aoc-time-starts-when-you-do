// ==UserScript==
// @name         AoC personal timer
// @namespace    https://github.com/machalvan/aoc-personal-timer
// @version      1.0.1
// @description  Times your Advent of Code solves from when you first open each puzzle, and shows everyone's times on our private leaderboard.
// @author       Marcus Hansson
// @homepageURL  https://github.com/machalvan/aoc-personal-timer
// @match        https://adventofcode.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @run-at       document-end
// @updateURL    https://raw.githubusercontent.com/machalvan/aoc-personal-timer/main/aoc-timer.user.js
// @downloadURL  https://raw.githubusercontent.com/machalvan/aoc-personal-timer/main/aoc-timer.user.js
// ==/UserScript==

(function () {
  'use strict';

  const CONFIG = {
    supabaseUrl: 'https://wiglcecwkgqhysnyjppg.supabase.co',
    supabaseKey: 'sb_publishable_VCcfxOlhNIPDnKthsJ5pyg_CCAtezGG',
    leaderboardId: '1518258',
  };

  // AoC asks clients not to request leaderboard JSON more than once per 15 minutes.
  const LEADERBOARD_CACHE_MS = 15 * 60 * 1000;
  const MEMBER_LOOKUP_THROTTLE_MS = 10 * 60 * 1000;

  const configured = ![CONFIG.supabaseUrl, CONFIG.supabaseKey, String(CONFIG.leaderboardId)].some((v) =>
    v.includes('YOUR-'),
  );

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
      #aoc-timer-badge { margin-left: 1em; white-space: nowrap; cursor: help; }
      #aoc-timer-badge.ok { color: #009900; }
      #aoc-timer-badge.warn { color: #ffff66; }
      #aoc-timer-badge.error { color: #ff6666; }
      #aoc-timer { margin-bottom: 3em; }
      #aoc-timer h2 { color: #ffffff; font-size: 1em; font-weight: normal; margin-bottom: 1em; }
      #aoc-timer .days { margin-bottom: 1em; }
      #aoc-timer .days a { margin-right: 0.5em; text-decoration: none; }
      #aoc-timer .days a.selected { color: #ffff66; text-shadow: 0 0 5px #ffff66; }
      #aoc-timer .days span { color: #333340; margin-right: 0.5em; }
      #aoc-timer table { border-collapse: collapse; }
      #aoc-timer th { color: #cccccc; font-weight: normal; text-align: left; padding: 0 2em 0.3em 0; }
      #aoc-timer td { padding: 0 2em 0 0; white-space: pre; }
      #aoc-timer td.num { text-align: right; }
      #aoc-timer .part-a { color: #9999cc; }
      #aoc-timer .part-b { color: #ffff66; }
      #aoc-timer .quiet { color: #666666; }
      #aoc-timer tr.me td.name { color: #ffffff; text-shadow: 0 0 5px #ffffff; }
      #aoc-timer .footnote { color: #666666; margin-top: 1em; }
    `;
    document.head.appendChild(style);
  }

  function setStatus(kind, text, title) {
    let badge = document.getElementById('aoc-timer-badge');
    if (!badge) {
      const host = document.querySelector('header > div');
      if (!host) return;
      badge = document.createElement('span');
      badge.id = 'aoc-timer-badge';
      host.appendChild(badge);
    }
    badge.className = kind;
    badge.textContent = `[${text}]`;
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
        console.warn('[AoC timer] Dropping failed request', fn, args, e);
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

  function currentEventYear() {
    const now = new Date();
    return now.getUTCMonth() === 11 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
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

    if (!userName) return null;
    const { data } = await getLeaderboard(currentEventYear(), CONFIG.leaderboardId);
    const matches = Object.values(data.members).filter((m) => m.name === userName);
    return matches.length === 1 ? matches[0].id : null;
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
    if (!document.querySelector('article.day-desc')) return;

    const form = document.querySelector('form[action$="answer"]');
    form?.addEventListener('submit', () => {
      const level = Number(form.querySelector('input[name="level"]')?.value);
      if (level === 1 || level === 2) GM_setValue(`level:${year}-${day}`, level);
    });

    const openedKey = `opened:${memberId}:${year}-${day}`;
    if (GM_getValue(openedKey)) return;
    // Days that unlocked before the script first ran use the midnight fallback.
    if (unlockAt(year, day) < firstRunAt) return;
    if (document.querySelector('main').textContent.includes('Your puzzle answer was')) return;

    await callOrQueue('record_open', { p_member_id: memberId, p_year: year, p_day: day });
    GM_setValue(openedKey, true);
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
        name: member.name || `(anonymous user #${member.id})`,
        fallback,
        a: partA !== null ? partA - start : null,
        b: partB !== null ? partB - start : null,
      });
    }

    const rank = (r) => (r.b !== null ? [0, r.b] : r.a !== null ? [1, r.a] : [2, 0]);
    return results.sort((x, y) => {
      const [gx, vx] = rank(x);
      const [gy, vy] = rank(y);
      return gx - gy || vx - vy || x.name.localeCompare(y.name);
    });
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

  function renderTable(results, memberId) {
    if (!results.length) return el('p', { className: 'quiet', textContent: 'Nobody has started this day yet.' });

    const header = el('tr', {}, ['#', 'Name', 'Part A', 'Part B', 'B − A'].map((t) => el('th', { textContent: t })));
    const rows = results.map((r, i) => {
      const time = (ms, className) =>
        ms === null ? el('td', { className: 'num quiet', textContent: '—' }) : el('td', { className: `num ${className}`, textContent: formatDuration(ms) });
      return el('tr', { className: r.id === memberId ? 'me' : '' }, [
        el('td', { className: 'num', textContent: r.a !== null ? `${i + 1})` : '' }),
        el('td', { className: 'name', textContent: r.fallback ? `${r.name} †` : r.name, title: r.fallback ? 'Counted from midnight EST' : '' }),
        r.a === null ? el('td', { className: 'num quiet', textContent: 'started' }) : time(r.a, 'part-a'),
        time(r.b, 'part-b'),
        r.a !== null && r.b !== null ? time(r.b - r.a, 'quiet') : el('td'),
      ]);
    });
    return el('table', {}, [header, ...rows]);
  }

  async function onLeaderboardPage(year, leaderboardId, memberId) {
    const container = el('div', { id: 'aoc-timer' }, [
      el('h2', { textContent: '--- Personal solve times (from first open) ---' }),
      el('p', { className: 'quiet', textContent: 'Loading…' }),
    ]);
    document.querySelector('main')?.prepend(container);

    let leaderboard, dbRows;
    try {
      [leaderboard, dbRows] = await Promise.all([
        getLeaderboard(year, leaderboardId),
        supabase(`puzzle_events?year=eq.${year}&select=member_id,day,opened_at,part1_at,part2_at`),
      ]);
    } catch (e) {
      container.replaceChildren(container.firstChild, el('p', { className: 'quiet', textContent: `Could not load times: ${e.message}` }));
      throw e;
    }

    const members = Object.values(leaderboard.data.members);
    const rows = new Map(dbRows.map((r) => [`${r.member_id}:${r.day}`, r]));
    const lastDay = Math.min(
      daysInEvent(year),
      Math.max(1, ...Array.from({ length: 25 }, (_, i) => i + 1).filter((d) => unlockAt(year, d) <= Date.now())),
    );
    let selectedDay = lastDay;

    const days = el('div', { className: 'days' });
    const content = el('div');
    const footnote = el('p', {
      className: 'footnote',
      textContent:
        `† No recorded first open, so counted from midnight EST. ` +
        `Official star times refresh at most every 15 minutes (last at ${new Date(leaderboard.fetchedAt).toLocaleTimeString()}); ` +
        `solves made with the timer show up immediately.`,
    });

    function render() {
      days.replaceChildren(
        ...Array.from({ length: daysInEvent(year) }, (_, i) => {
          const day = i + 1;
          if (day > lastDay) return el('span', { textContent: String(day) });
          const link = el('a', { href: '#', textContent: String(day), className: day === selectedDay ? 'selected' : '' });
          link.addEventListener('click', (e) => {
            e.preventDefault();
            selectedDay = day;
            render();
          });
          return link;
        }),
      );
      content.replaceChildren(renderTable(dayResults(year, selectedDay, members, rows), memberId));
    }

    render();
    container.replaceChildren(container.firstChild, days, content, footnote);
  }

  // ---------------------------------------------------------------------------
  // Main
  // ---------------------------------------------------------------------------

  async function main() {
    addStyles();
    if (!configured) {
      setStatus('error', 'timer: not configured', 'The script is missing its Supabase or leaderboard settings.');
      return;
    }
    if (!isLoggedIn()) {
      setStatus('warn', 'timer: log in', 'Log in to Advent of Code so the timer knows who you are.');
      return;
    }

    const memberId = await getMemberId().catch((e) => {
      console.warn('[AoC timer] Member ID lookup failed', e);
      return null;
    });
    if (memberId) setStatus('ok', 'timer on', `Timing puzzles for AoC member #${memberId}.`);
    else setStatus('warn', 'timer: who are you?', 'Could not find your AoC member ID. Open the Settings page once, then reload.');

    const path = location.pathname;
    let match;
    try {
      if (memberId) await flushQueue();
      if (memberId && (match = path.match(/^\/(\d{4})\/day\/(\d{1,2})\/?$/))) {
        await onPuzzlePage(Number(match[1]), Number(match[2]), memberId);
      } else if (memberId && (match = path.match(/^\/(\d{4})\/day\/(\d{1,2})\/answer\/?$/))) {
        await onAnswerPage(Number(match[1]), Number(match[2]), memberId);
      } else if ((match = path.match(/^\/(\d{4})\/leaderboard\/private\/view\/(\d+)\/?$/)) && match[2] === String(CONFIG.leaderboardId)) {
        await onLeaderboardPage(Number(match[1]), match[2], memberId);
      }
    } catch (e) {
      console.error('[AoC timer]', e);
      setStatus('error', 'timer: error', e.message);
      return;
    }

    if (memberId && GM_getValue('queue', []).length) {
      setStatus('warn', 'timer: retrying', 'Could not reach the timer database. Times are saved and will be sent on your next page load.');
    }
  }

  main();
})();
