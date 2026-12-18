// Phase 1: "publish schedule" — pull a club's Google Sheet (the manager's draft),
// parse it into normalized session rows, and snapshot it into the DB as the live
// schedule for a dated week. Reuses the existing CSV parsing from scheduleCore.
import Papa from 'papaparse';
import { pool, withTx } from './db.js';
import { parseCellContent, parseHeaderDate, parseTime, buildICS } from './scheduleCore.js';
import { getClub } from './clubsStore.js';
import { seedTeamsFromSessions } from './people.js';

const pad = (n) => String(n).padStart(2, '0');
const fmtDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const sundayOf = (d) => { const x = new Date(d); x.setDate(x.getDate() - x.getDay()); return x; };

function classifyType(team, isMatch) {
    if (isMatch) return 'match';
    const t = team || '';
    if (t.includes('השכרה')) return 'rental';
    if (t.includes('בית ספר')) return 'school';
    if (t.includes('טקס')) return 'event';
    return 'training';
}
const statusOf = (s) => (s === 'cancelled' ? 'cancelled' : s === 'changed' ? 'changed' : 'active');

// CSV text -> { sessions[], weekStart }. Pure (no DB) so it's easy to test.
export function parseSheetToSessions(csvText) {
    const raw = (csvText || '').replace(/^﻿/, '').trim();
    if (!raw) throw new Error('הקובץ ריק.');
    if (/^\s*<(!doctype|html)/i.test(raw)) {
        throw new Error('הקישור החזיר דף HTML ולא CSV. ודא שהגיליון "פורסם לאינטרנט" כ‑CSV (קובץ ← שיתוף ← פרסום באינטרנט ← CSV), או העלה קובץ אקסל ישירות.');
    }
    const rows = Papa.parse(raw, { header: false }).data;
    const clean = (x) => (x || '').toString().replace(/^﻿/, '').trim();
    const hasDay = (r) => Array.isArray(r) && r.some((c) => /ראשון|שני|שלישי|רביעי|חמישי|שישי|שבת/.test(clean(c)));
    let h = -1;
    for (let i = 0; i < rows.length; i++) {
        if (clean(rows[i][0]).includes('קבוצות')) { h = i; break; }
    }
    // Fallback: a header row that has a day-name column even if the first cell isn't exactly "קבוצות".
    if (h === -1) for (let i = 0; i < rows.length; i++) { if (clean(rows[i][0]) && hasDay(rows[i])) { h = i; break; } }
    if (h === -1) throw new Error('לא נמצאה שורת כותרת. הקובץ צריך לכלול שורה עם העמודה "קבוצות" ועמודות ימים (ראשון, שני, …).');

    const header = rows[h];
    const dataRows = rows.slice(h + 1);
    const coachIdx = header.findIndex((x) => x && (x.includes('מאמן') || /coach|trainer/i.test(x)));
    const typeIdx = header.findIndex((x) => x && (x.toLowerCase() === 'type' || x.includes('סוג') || x.includes('מגדר')));
    // Map each DAY column to its weekday by NAME (ראשון=0 … שבת=6), NOT by position — so a
    // file that omits an empty day (e.g. no Sunday training) still aligns every day correctly
    // instead of shifting the whole week back one day.
    const DAY_IDX = { 'ראשון': 0, 'שני': 1, 'שלישי': 2, 'רביעי': 3, 'חמישי': 4, 'שישי': 5, 'שבת': 6 };
    const dayCols = [];
    header.forEach((hh, ci) => {
        const nm = clean(hh);
        const hit = Object.keys(DAY_IDX).find((dn) => nm.includes(dn));
        if (hit) dayCols.push({ ci, dow: DAY_IDX[hit], hdr: hh });
    });
    if (!dayCols.length) { // no day-name headers → assume days start right after team/coach
        const start = coachIdx !== -1 ? coachIdx + 1 : 1;
        for (let i = 0; i < 7; i++) dayCols.push({ ci: start + i, dow: i, hdr: header[start + i] });
    }

    const sessions = [];
    const dates = [];
    for (const row of dataRows) {
        const name = (row[0] || '').trim();
        if (!name || /באנר|banner/i.test(name)) continue;
        const coach = coachIdx !== -1 ? (row[coachIdx] || '').trim() : '';
        const rawType = typeIdx !== -1 ? (row[typeIdx] || '').trim() : '';
        const gender = /\bw\b|women|female|נשים|בנות|נערות|ילדות/i.test(rawType) ? 'W' : 'M';

        for (const dc of dayCols) {
            const cell = row[dc.ci];
            if (!cell || !cell.trim() || cell.toLowerCase().includes('xxx')) continue;
            const date = parseHeaderDate(dc.hdr || '');
            cell.split('\n').forEach((line) => {
                if (!line.trim()) return;
                const { time, location, isMatch, status } = parseCellContent(line);
                if (!location && !time) return;
                const parts = (time || '').split('-');
                const st = parseTime(parts[0]);
                const startMin = st.h * 60 + st.m;
                let endMin;
                if (parts[1]) { const e = parseTime(parts[1]); endMin = e.h * 60 + e.m; }
                else { endMin = startMin + 90; } // default 90-min session
                const hhmm = (m) => `${pad(Math.floor((m % 1440) / 60))}:${pad(m % 60)}`;
                sessions.push({
                    team: name, coach, gender,
                    hall: location || null,
                    date: date ? fmtDate(date) : null,
                    day_of_week: dc.dow,
                    start_time: time ? hhmm(startMin) : null,
                    end_time: time ? hhmm(endMin) : null,
                    type: classifyType(name, isMatch),
                    status: statusOf(status),
                    note: line.trim(),
                });
                if (date) dates.push(date);
            });
        }
    }

    let weekStart = null;
    if (dates.length) weekStart = fmtDate(sundayOf(new Date(Math.min(...dates.map((d) => d.getTime())))));
    return { sessions, weekStart };
}

// Pull the club's sheet and snapshot it as a new live publication for its week.
export async function publishClub(slug, { weekStart: forced, publishedBy = 'admin' } = {}) {
    const club = await getClub(slug);
    if (!club) throw new Error('Unknown club: ' + slug);
    // The manager edits the dashboard sheet ("his Excel"); publish reads that (publishUrl),
    // falling back to dataUrl for clubs that edit the public sheet directly.
    const sourceUrl = club.publishUrl || club.dataUrl;
    if (!sourceUrl) throw new Error('Club has no publish source');

    const res = await fetch(sourceUrl);
    if (!res.ok) throw new Error('Failed to fetch sheet CSV: ' + res.status);
    const csv = await res.text();

    const { sessions, weekStart: detected } = parseSheetToSessions(csv);
    const weekStart = forced || detected;
    if (!weekStart) throw new Error('Could not determine week_start (no dated day headers); pass weekStart explicitly');

    return withTx(async (cx) => {
        const c = await cx.query(
            `INSERT INTO clubs (slug, name, sport, data_url) VALUES ($1,$2,$3,$4)
             ON CONFLICT (slug) DO UPDATE SET name=excluded.name, sport=excluded.sport, data_url=excluded.data_url
             RETURNING id`,
            [club.slug, club.name, club.sport || null, club.dataUrl],
        );
        const clubId = c.rows[0].id;

        await cx.query(
            `UPDATE schedule_publications SET status='archived' WHERE club_id=$1 AND week_start=$2 AND status='live'`,
            [clubId, weekStart],
        );
        const p = await cx.query(
            `INSERT INTO schedule_publications (club_id, week_start, status, source_url, published_by)
             VALUES ($1,$2,'live',$3,$4) RETURNING id`,
            [clubId, weekStart, sourceUrl, publishedBy],
        );
        const pubId = p.rows[0].id;

        for (const s of sessions) {
            await cx.query(
                `INSERT INTO sessions (publication_id, club_id, team, coach, gender, hall, date, day_of_week, start_time, end_time, type, status, note)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
                [pubId, clubId, s.team, s.coach || null, s.gender, s.hall, s.date, s.day_of_week, s.start_time, s.end_time, s.type, s.status, s.note],
            );
        }

        await seedTeamsFromSessions(cx, clubId, pubId); // keep the teams table in sync

        await cx.query(
            `INSERT INTO audit_log (club_id, actor, action, entity, entity_id, diff)
             VALUES ($1,$2,'publish','schedule_publication',$3,$4)`,
            [clubId, publishedBy, pubId, JSON.stringify({ weekStart, sessionCount: sessions.length })],
        );

        const conflicts = await cx.query(
            `SELECT hall, date::text, to_char(start_time,'HH24:MI') AS start_time,
                    count(*)::int AS count, array_agg(team) AS teams
             FROM sessions WHERE publication_id=$1 AND hall IS NOT NULL AND date IS NOT NULL
             GROUP BY hall, date, start_time HAVING count(*) > 1`,
            [pubId],
        );

        return { clubId, publicationId: pubId, weekStart, sessionCount: sessions.length, conflicts: conflicts.rows };
    });
}

// Sunday of the current week in Israel time (robust to the server's UTC clock).
function curWeekSundayIL() {
    const ymd = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });
    const [Y, M, D] = ymd.split('-').map(Number);
    const d = new Date(Date.UTC(Y, M - 1, D));
    d.setUTCDate(d.getUTCDate() - d.getUTCDay());
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

// Live schedule for the public site. Several weeks can be live at once (a manager may publish next
// week while this week is still running), so: a specific `week` returns that week; otherwise prefer
// the CURRENT week, then the most recent past week (display rolls it forward — recurring schedules),
// then the earliest future week. `weeks` lists every live week so the board can offer a switcher.
export async function getLiveSchedule(slug, week) {
    const club = await pool.query('SELECT id FROM clubs WHERE slug=$1', [slug]);
    if (!club.rows.length) return null;
    const clubId = club.rows[0].id;

    const cols = `id, club_id, week_start::text, status, source_url, published_by, published_at`;
    const all = await pool.query(`SELECT ${cols} FROM schedule_publications WHERE club_id=$1 AND status='live' ORDER BY week_start`, [clubId]);
    const weeks = all.rows.map((r) => r.week_start);
    const cur = curWeekSundayIL();
    let p = null;
    if (week) p = all.rows.find((r) => r.week_start === week) || null;
    else {
        p = all.rows.find((r) => r.week_start === cur)
            || [...all.rows].reverse().find((r) => r.week_start < cur)
            || all.rows.find((r) => r.week_start > cur)
            || null;
    }
    if (!p) return { publication: null, sessions: [], weeks };

    const s = await pool.query(
        `SELECT team, coach, gender, hall, date::text, day_of_week,
                to_char(start_time,'HH24:MI') AS start_time, to_char(end_time,'HH24:MI') AS end_time,
                type, status, note
         FROM sessions WHERE publication_id=$1 ORDER BY date, start_time`,
        [p.id],
    );
    return { publication: p, sessions: s.rows, weeks };
}

// Live, per-club calendar feed (ICS) for one team — built from the DB, not the Sheet.
export async function teamICS(slug, teamParam) {
    const t = (teamParam || '').trim();
    const data = await getLiveSchedule(slug);
    // Always return a VALID calendar (empty until the schedule is published) so a parent can
    // subscribe to the live/updating feed without hitting an error before there's a schedule.
    const sessions = (data && data.sessions) || [];
    const live = sessions.filter((s) => s.status !== 'cancelled' && s.team);
    let rows = live.filter((s) => s.team.trim() === t || `${s.team.trim()} - ${(s.coach || '').trim()}` === t);
    // A subscribed feed URL carries the "team - coach" label from when the parent subscribed. If the
    // coach changed since, that label matches nothing and the parent's calendar would silently empty.
    // Fall back to the team name alone — only when it's unambiguous (a single coach for that name).
    if (!rows.length && t.includes(' - ')) {
        const name = t.slice(0, t.lastIndexOf(' - ')).trim();
        const byName = live.filter((s) => s.team.trim() === name);
        if (new Set(byName.map((s) => (s.coach || '').trim())).size === 1) rows = byName;
    }

    // Match the parent board: use the published date, but if the published week is already fully in
    // the past, roll each event forward to the current week by day-of-week (recurring schedules
    // auto-advance). A current/future week is kept as published.
    const pad = (n) => String(n).padStart(2, '0');
    const fmt = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const cur = new Date(); cur.setHours(0, 0, 0, 0); cur.setDate(cur.getDate() - cur.getDay());
    const ws = data && data.publication && data.publication.week_start;
    const rollToCurrent = ws && ws < fmt(cur);
    const dateForDow = (dow) => { const d = new Date(cur); d.setDate(d.getDate() + Number(dow)); return fmt(d); };
    const events = rows.filter((s) => s.start_time && (s.date || Number.isInteger(s.day_of_week))).map((s, i) => {
        const [sh, sm] = s.start_time.split(':').map(Number);
        const dow = Number.isInteger(s.day_of_week) ? s.day_of_week : new Date(s.date + 'T00:00:00').getDay();
        const dateStr = rollToCurrent ? dateForDow(dow) : s.date;
        const start = new Date(dateStr + 'T00:00:00'); start.setHours(sh, sm, 0, 0);
        const end = new Date(dateStr + 'T00:00:00');
        if (s.end_time) { const [eh, em] = s.end_time.split(':').map(Number); end.setHours(eh, em, 0, 0); }
        else end.setHours(sh + 1, sm + 30, 0, 0);
        return {
            title: `${s.type === 'match' ? 'משחק' : 'אימון'} - ${s.team}`,
            location: s.hall || '',
            details: `קבוצת ${s.team}${s.coach ? ' · מאמן ' + s.coach : ''}`,
            start, end,
            uid: `${slug}-${s.team}-${dateStr}-${(s.start_time || '').replace(/\D/g, '')}-${i}`.replace(/\s+/g, '_'),
        };
    });
    return buildICS(events, `לו"ז ${t}`);
}

// Sessions of a specific publication (for viewing an archived week).
export async function getPublicationSessions(slug, pubId) {
    const r = await pool.query(
        `SELECT s.team, s.coach, s.hall, s.date::text, s.day_of_week,
                to_char(s.start_time,'HH24:MI') AS start_time, to_char(s.end_time,'HH24:MI') AS end_time,
                s.type, s.status
         FROM sessions s
         JOIN schedule_publications p ON p.id = s.publication_id
         JOIN clubs c ON c.id = p.club_id
         WHERE p.id = $1 AND c.slug = $2
         ORDER BY s.date, s.start_time`,
        [pubId, slug],
    );
    return { sessions: r.rows };
}

// Publication history (for the manager's "recent publications" panel / restore).
export async function listPublications(slug) {
    const r = await pool.query(
        `SELECT p.id, p.week_start::text, p.status, p.published_at, p.published_by,
                (SELECT count(*)::int FROM sessions s WHERE s.publication_id=p.id) AS sessions
         FROM schedule_publications p JOIN clubs c ON c.id=p.club_id
         WHERE c.slug=$1 ORDER BY p.published_at DESC`,
        [slug],
    );
    return r.rows;
}
