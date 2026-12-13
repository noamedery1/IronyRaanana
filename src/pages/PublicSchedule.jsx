import { useState, useEffect } from 'react';
import Papa from 'papaparse';
import { Link, useNavigate } from 'react-router-dom';
import '../App.css';
import { flattenScheduleData, exportToExcel, parseHeaderDate, parseTime, createICSFile, parseCellContent, sessionsToRows } from '../utils/scheduleUtils';
import LeagueGamesBanner from '../components/LeagueGamesBanner';
import HallView from '../components/HallView';
import DailyView from '../components/DailyView';
import TrainerEditModal from '../components/TrainerEditModal'; // Import the Modal
import RegisterUpdatesModal from '../components/RegisterUpdatesModal';
import NavButton from '../components/NavButton';
import CalendarSubscribe from '../components/CalendarSubscribe';
import { useI18n, LanguageSwitcher } from '../i18n.jsx';
import ThemeToggle from '../components/ThemeToggle';
import { getActiveClub } from '../clubConfig.js';
import { sportEmoji, sportName, venues } from '../sportLabels.js';
import { getIdentity, getMemberships, setActiveTeam, membershipSegment, getOperatorToken, switchToOperator, switchToMember, removeMembership, removeOperator, getNickname } from '../userIdentity.js';
import FamilyToday from '../components/FamilyToday.jsx';
import PlayerNamePrompt from '../components/PlayerNamePrompt.jsx';
import { syncReminders } from '../nativeReminders.js';
import { encodePathSeg } from '../encodeSeg.js';
import { isNativeApp } from '../native.js';

// Alias for compatibility if needed, or just use parseCellContent directly
const parseScheduleContent = parseCellContent;

function PublicSchedule() {
    // Data sources come from the active club (resolved from the URL path).
    const club = getActiveClub();
    const LIVE_SHEET_API = club.sheetApi;
    const DATA_URL = club.dataUrl;

    // A "member" (parent/trainee via invite) is locked to their own team; an operator/
    // manager sees the full board. memberTeam is empty for non-members.
    const identity = getIdentity();
    // A member may belong to several teams (e.g. two kids). memberTeam is the ACTIVE one.
    const memberships = identity.role === 'member' ? getMemberships() : [];
    const [memberTeam, setMemberTeam] = useState(identity.role === 'member' ? identity.team : '');
    const [pendingLeave, setPendingLeave] = useState(''); // team whose ✕ was tapped once (two-tap confirm)

    // Who is this device? Members are locked to their team; operators/managers/trainers
    // get the full board. Anyone the system doesn't recognise is "anonymous" — they see
    // an explainer with a link to the product page, not the club's schedule.
    const isAdmin = localStorage.getItem('isAdmin') === 'true';
    const isTrainer = !!localStorage.getItem('trainerToken');
    const isAnonymous = !memberTeam && identity.role !== 'operator' && !isAdmin && !isTrainer;

    // The installed PWA always opens at /<club> (the fixed manifest start_url), so we route
    // by how the device joined: a trainer (logged in, or installed from the trainer link)
    // lands in the trainer portal; a registered member stays on their team; everyone else
    // sees the welcome. The "לוח ההורים" link carries ?view=parent to opt out of the bounce.
    const navigate = useNavigate();
    const viewParent = new URLSearchParams(window.location.search).get('view') === 'parent';
    const entryRole = localStorage.getItem('entryRole');
    const entryTeam = localStorage.getItem('entryTeam');
    useEffect(() => {
        // Already registered (member/operator) or explicitly viewing the parent board → stay put.
        if (viewParent || memberTeam || identity.role === 'operator') return;
        // Only a REAL trainer login (trainerToken) bounces to the portal — never a stale
        // breadcrumb, so a parent who once glanced at the trainer page isn't trapped there.
        if (isTrainer) { navigate(`/${club.slug}/trainer`, { replace: true }); return; }
        // Came in via a parent/operator invite but haven't registered yet → open that registration.
        if (entryRole === 'member' && entryTeam) { navigate(`/${club.slug}/join/member/${encodePathSeg(entryTeam)}`, { replace: true }); return; }
        if (entryRole === 'operator') { navigate(`/${club.slug}/join/operator`, { replace: true }); return; }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Carry the sign-in into the installed app. iOS gives a standalone PWA its OWN storage and
    // strips the query from the manifest start_url, so a home-screen icon that opens plain "/<club>"
    // lands anonymous (the "use your personal link" gate) even though the parent registered in
    // Safari. Point the manifest start_url at a PATH personal-link (/<club>/u/<token>/<role>/<team>)
    // — the path survives, and boot's applyIdentityLink signs them in on open. Needs a token.
    useEffect(() => {
        const tok = localStorage.getItem('userToken');
        const role = localStorage.getItem('userRole');
        if (!tok || (role !== 'member' && role !== 'operator')) return;
        const team = localStorage.getItem('userTeam') || '';
        const start = role === 'operator'
            ? `/${club.slug}/u/${encodeURIComponent(tok)}/operator`
            : `/${club.slug}/u/${encodeURIComponent(tok)}/member/${encodePathSeg(team)}`;
        const link = document.querySelector('link[rel="manifest"]');
        if (!link) return;
        const prev = link.getAttribute('href');
        link.setAttribute('href', `/clubs/${club.slug}.webmanifest?start=${encodeURIComponent(start)}`);
        return () => { if (prev) link.setAttribute('href', prev); };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [club.slug, memberTeam]);

    // Per-club brand logo (falls back to the PWA icon, then the built-in crest).
    const clubLogo = club.logo || club.icon512 || club.icon192 || '/men_logo.png';
    // Header display name: drop any " — …" suffix (e.g. 'עירוני רעננה — לו"ז' -> 'עירוני רעננה').
    const clubBrandName = (club.name || '').split('—')[0].trim() || club.name;

    const [locations, setLocations] = useState([]); // Store active halls for dropdown
    const [data, setData] = useState([]);
    const [teams, setTeams] = useState([]); // Array of objects
    const [rosterNames, setRosterNames] = useState([]); // club's real team roster (incl. teams with no sessions this week)
    const [rosterLoaded, setRosterLoaded] = useState(false); // guard: don't judge a team "foreign" before the roster is in
    const [headers, setHeaders] = useState([]);
    const [dayStart, setDayStart] = useState(1);

    const [selectedTeamId, setSelectedTeamId] = useState('');
    const [banners, setBanners] = useState(null); // { general:{text,enabled}, teams:{name:{text,enabled}} }
    const [loading, setLoading] = useState(true);
    const [rsvpMap, setRsvpMap] = useState({}); // occurrence key -> 'in'|'out' (per team+date+time, so marking one child's team never shows on another)
    const [unified, setUnified] = useState(localStorage.getItem('squadioUnified') === '1'); // F1: merge all my kids into one agenda (opt-in)
    const [rsvpBusy, setRsvpBusy] = useState(false);
    const [namePrompt, setNamePrompt] = useState(null); // pending RSVP status waiting for the player name
    const [viewMode, setViewMode] = useState('team'); // 'team' or 'halls'
    const [isRegisterModalOpen, setIsRegisterModalOpen] = useState(false);

    // Edit Modal State
    const [isEditModalOpen, setIsEditModalOpen] = useState(false);
    const [selectedSessionForEdit, setSelectedSessionForEdit] = useState(null);
    const { t, localizeDay, localizeHall } = useI18n();

    // Per-device view prefs: show games / goalkeeper-training lines. GK is niche → hidden by default;
    // games shown. Saved in localStorage so each parent's choice sticks across visits.
    const prefBool = (k, def) => { try { const v = localStorage.getItem(k); return v === null ? def : v === '1'; } catch { return def; } };
    const [showGames, setShowGames] = useState(() => prefBool('pref:showGames', true));
    const [showGK, setShowGK] = useState(() => prefBool('pref:showGK', false));
    const toggleGames = () => setShowGames((v) => { const n = !v; try { localStorage.setItem('pref:showGames', n ? '1' : '0'); } catch { /* */ } return n; });
    const toggleGK = () => setShowGK((v) => { const n = !v; try { localStorage.setItem('pref:showGK', n ? '1' : '0'); } catch { /* */ } return n; });

    // Week switcher: several weeks can be published at once (e.g. this week + next week). The board
    // defaults to the current week; `availableWeeks` (from the API) drives a prev/this/next switcher.
    const [availableWeeks, setAvailableWeeks] = useState([]);
    const [activeWeek, setActiveWeek] = useState(null);
    const pad2 = (n) => String(n).padStart(2, '0');
    const sundayStr = (offsetWeeks = 0) => { const c = new Date(); c.setHours(0, 0, 0, 0); c.setDate(c.getDate() - c.getDay() + offsetWeeks * 7); return `${c.getFullYear()}-${pad2(c.getMonth() + 1)}-${pad2(c.getDate())}`; };

    // Shared: take an array-of-arrays sheet model (from the DB or from CSV) and
    // populate all the view state. Identical logic for both data sources.
    const processRows = (rows) => {
            let headerRowIndex = -1;
            for (let i = 0; i < rows.length; i++) {
                if (rows[i][0] && rows[i][0].includes('קבוצות')) { headerRowIndex = i; break; }
            }
            if (headerRowIndex === -1) return;

            const headerRow = rows[headerRowIndex];
            const dataRows = rows.slice(headerRowIndex + 1);

            // Dynamic Column Detection
            const teamIndex = 0;
            let coachIndex = headerRow.findIndex(h => h && (h.includes('מאמן') || h.toLowerCase().includes('coach') || h.toLowerCase().includes('trainer')));
            let typeIndex = headerRow.findIndex(h => h && (h.toLowerCase() === 'type' || h.includes('סוג') || h.includes('מגדר')));
            let dayStartIndex = headerRow.findIndex(h => h && h.includes('ראשון'));
            if (dayStartIndex === -1) {
                dayStartIndex = (coachIndex !== -1) ? coachIndex + 1 : 1;
            }
            setDayStart(dayStartIndex);

            // Extract Halls
            const locSet = new Set();
            dataRows.forEach(r => {
                for (let d = dayStartIndex; d < dayStartIndex + 7; d++) {
                    const c = r[d];
                    if (c && c.trim() && !c.toLowerCase().includes('xxx')) {
                        c.split('\n').forEach(p => {
                            const { location } = parseCellContent(p);
                            if (location && location.trim().length > 1) locSet.add(location.trim());
                        });
                    }
                }
            });
            setLocations(Array.from(locSet).sort());

            // Extract teams with unique identifiers
            const teamObjects = [];
            dataRows.forEach((row, rowIndex) => {
                const name = row[teamIndex];
                if (!name || name.trim() === '') return;
                if (['באנר', 'banner'].some(b => name.trim().toLowerCase().includes(b))) return;

                const typeVal = (typeIndex !== -1 && row[typeIndex]) ? row[typeIndex].trim().toUpperCase() : 'M';
                const coach = (coachIndex !== -1) ? row[coachIndex] : '';
                const label = coach ? `${name} - ${coach}` : name;
                const absoluteRow = headerRowIndex + 2 + rowIndex;

                teamObjects.push({
                    label, value: rowIndex.toString(), name: name.trim(),
                    coach: coach ? coach.trim() : '', type: typeVal,
                    row, rowIndex, absoluteRow,
                });
            });

            setHeaders(headerRow);
            setTeams(teamObjects);
            setData(dataRows);

            const menTeams = teamObjects.filter(t => t.type !== 'W');
            const urlParams = new URLSearchParams(window.location.search);
            const sharedTeam = urlParams.get('team');
            let defaultTeamId = '';
            if (memberTeam) {
                const found = teamObjects.find(t => t.label === memberTeam || t.name === memberTeam);
                if (found) defaultTeamId = found.value;
            }
            if (!defaultTeamId && sharedTeam) {
                const found = teamObjects.find(t => t.label === sharedTeam || t.name === sharedTeam);
                if (found) defaultTeamId = found.value;
            }
            if (!defaultTeamId && !memberTeam && menTeams.length > 0) {
                defaultTeamId = menTeams[0].value;
            }
            setSelectedTeamId(defaultTeamId);
        };

    // Load a week's schedule (null = default = current week). Reused by the initial load and the
    // week switcher. Also captures the list of published weeks for the switcher.
    const loadWeek = async (week) => {
        setLoading(true);
        try {
            // 1) Prefer the DB-backed live schedule (published via the manager screen).
            try {
                const apiRes = await fetch(`/api/${club.slug}/schedule${week ? `?week=${encodeURIComponent(week)}` : ''}`);
                if (apiRes.ok) {
                    const payload = await apiRes.json();
                    if (Array.isArray(payload.weeks)) setAvailableWeeks(payload.weeks);
                    if (payload && Array.isArray(payload.sessions) && payload.sessions.length) {
                        const ws = payload.publication?.week_start;
                        setActiveWeek(ws || week || null);
                        // An explicitly chosen week shows its real dates. The DEFAULT view rolls a
                        // past week forward to the current week (recurring weekly schedules).
                        const displayWs = week ? ws : ((ws && ws < sundayStr(0)) ? sundayStr(0) : ws);
                        processRows(sessionsToRows(payload.sessions, displayWs));
                        setLoading(false);
                        return;
                    }
                    if (week) { // chosen week has no sessions — clear the board
                        setActiveWeek(week); setData([]); setTeams([]); setHeaders([]); setSelectedTeamId('');
                        setLoading(false); return;
                    }
                }
            } catch { /* DB/API unavailable — fall back to CSV */ }

            // 2) Fallback: the live Google Sheet CSV (legacy / not-yet-published clubs).
            const response = await fetch(DATA_URL);
            const reader = response.body.getReader();
            const result = await reader.read();
            const decoder = new TextDecoder('utf-8');
            const csv = decoder.decode(result.value);
            Papa.parse(csv, {
                header: false,
                complete: (results) => { processRows(results.data); setLoading(false); },
                error: (error) => { console.error('Error parsing CSV:', error); setLoading(false); },
            });
        } catch (error) {
            console.error('Error fetching data:', error);
            setLoading(false);
        }
    };

    useEffect(() => { loadWeek(null); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);

    // Restore my saved RSVP marks after a reload (POST persists to the DB; without this the buttons
    // looked unmarked on refresh). Fetch per child token; existing in-session marks keep priority.
    useEffect(() => {
        const today = new Date().toISOString().slice(0, 10);
        const toks = [...new Set(memberships.map((m) => m.token).filter(Boolean))];
        if (!toks.length) return;
        Promise.all(toks.map((tok) => fetch(`/api/${club.slug}/rsvp/mine?from=${today}`, { headers: { 'x-member-token': tok } })
            .then((r) => r.ok ? r.json() : { responses: [] }).catch(() => ({ responses: [] }))))
            .then((all) => {
                const m = {};
                all.forEach(({ responses }) => (responses || []).forEach((x) => { m[`${x.team}|${x.date}|${x.start_time || ''}`] = x.status; }));
                setRsvpMap((prev) => ({ ...m, ...prev }));
            });
        /* eslint-disable-next-line react-hooks/exhaustive-deps */
    }, [club.slug]);

    // Native app only: (re)schedule local reminders for reminder-enabled teams. No-op on the web.
    useEffect(() => { syncReminders(club.slug, memberships); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [club.slug]);

    // Phase-1 FA auto-sync: on load, opportunistically poke the fa-proxy worker. Parents sit on
    // many different Israeli connections, so across them at least one lands on an FA-trusted
    // Cloudflare colo each window; the worker throttles real pulls to ~1/3h per club and arms the
    // throttle only on success. Fire-and-forget (no-cors), no key, per club. Unknown clubs 404 (noop).
    useEffect(() => {
        try {
            const k = 'faKick:' + club.slug;
            if (Date.now() - (+localStorage.getItem(k) || 0) > 30 * 60 * 1000) {
                localStorage.setItem(k, String(Date.now()));
                fetch('https://fa-proxy.techbynoam.workers.dev/?club=' + encodeURIComponent(club.slug), { mode: 'no-cors' }).catch(() => { });
            }
        } catch { /* localStorage/fetch unavailable — ignore */ }
        /* eslint-disable-next-line react-hooks/exhaustive-deps */
    }, []);

    // Club settings: banners (general + per-team) + hall addresses (bridged to localStorage for nav).
    useEffect(() => {
        fetch(`/api/${club.slug}/banners`).then((r) => r.json())
            .then((d) => setBanners(d || null)).catch(() => { });
        fetch(`/api/${club.slug}/halls`).then((r) => r.json())
            .then((d) => { if (d.config) localStorage.setItem(`hallcfg:${club.slug}`, JSON.stringify(d.config)); })
            .catch(() => { });
    }, []);

    // When the active member team changes (multi-team parent switching), point the
    // schedule at that team once the board data is loaded.
    // The club's real team roster — so a team that simply has NO sessions this week (seasonal break,
    // off week) is still recognised as belonging to this club and a member stays connected to it.
    // Public endpoint; DB-backed clubs only — a sheet club just has an empty roster (prior behaviour).
    useEffect(() => {
        let alive = true;
        fetch(`/api/${club.slug}/teams`)
            .then((r) => (r.ok ? r.json() : { teams: [] }))
            .then((d) => { if (alive) setRosterNames((d.teams || []).map((x) => x.name).filter(Boolean)); })
            .catch(() => {})
            .finally(() => { if (alive) setRosterLoaded(true); });
        return () => { alive = false; };
    }, [club.slug]);

    useEffect(() => {
        if (!teams.length) return;
        const inClub = (name) => teams.some((t) => t.name === name || t.label === name)
            || rosterNames.includes(name);
        // Memberships are shared across clubs on the same origin. If the active team belongs to a
        // DIFFERENT club, switch to a membership that belongs to THIS club (or none) — so one club
        // never shows another club's teams.
        if (identity.role === 'member' && memberTeam && !inClub(memberTeam)) {
            // The roster fetch is async — until it's in, an off-week team of THIS club looks "foreign".
            // Don't switch/clear yet, or we'd bounce the parent off their (empty-this-week) team.
            if (!rosterLoaded) return;
            const mine = getMemberships().find((m) => inClub(m.team));
            setMemberTeam(mine ? mine.team : '');
            return;
        }
        if (!memberTeam) return;
        const f = teams.find((t) => t.name === memberTeam || t.label === memberTeam);
        setViewMode('team');
        // If this team isn't in the current published week, clear the selection so the
        // "not published yet" empty state shows — otherwise the board would keep displaying
        // the PREVIOUS team's schedule, making two teams look identical.
        setSelectedTeamId(f ? f.value : '');
    }, [memberTeam, teams, rosterNames, rosterLoaded]);

    const getTeamObj = () => {
        if (!selectedTeamId) return null;
        return teams.find(t => t.value === selectedTeamId);
    };

    const getSelectedTeamName = () => {
        const t = getTeamObj();
        return t ? t.label : '';
    };

    // Helper to open edit modal
    const handleEditSession = (content, dayHeader, colIndex) => {
        const teamObj = getTeamObj();
        if (!teamObj) return;

        const { time, location } = parseScheduleContent(content);
        const dayName = dayHeader.split(' ')[0];

        const row = teamObj.absoluteRow;

        setSelectedSessionForEdit({
            team: teamObj.label,
            coach: teamObj.coach,
            day: dayName,
            time: time,
            location: location,
            raw: content,
            row: row,
            col: colIndex
        });
        setIsEditModalOpen(true);
    };

    // ---- Share via WhatsApp (logic preserved) ----
    const shareWhatsApp = () => {
        const teamName = getSelectedTeamName();
        const teamObj = getTeamObj();
        if (!teamObj) return;

        const schedule = teamObj.row;
        const basketball = sportEmoji(); // sport-aware header icon for the shared message
        const muscle = '💪';

        let message = `${basketball} *לו"ז שבועי - ${teamName}* ${basketball}\n\n`;

        headers.slice(dayStart, dayStart + 7).forEach((dayHeader, index) => {
            const parts = dayHeader.split(' ');
            const dayName = parts[0];
            const date = parts[1] || '';
            const content = schedule[dayStart + index];

            if (!content || !content.trim() || content.toLowerCase().includes('xxx')) return;

            const lines = content.split('\n');

            lines.forEach(line => {
                if (!line.trim()) return;
                const { time, location, status, isMatch } = parseScheduleContent(line);

                let dayContent = `${time} ${location}`;

                if (status === 'cancelled') dayContent = `❌ [בוטל] ${dayContent}`;
                if (status === 'changed') dayContent = `⚠️ [שינוי] ${dayContent}`;
                if (isMatch) dayContent = `🎆 *משחק ${dayContent}* 🎆`;

                message += `${dayName} ${date}: ${dayContent}\n`;
            });
        });

        const baseUrl = `${window.location.origin}${window.location.pathname}`;
        const safeTeamParam = teamName
            .replace(/%/g, '%25')
            .replace(/&/g, '%26')
            .replace(/\+/g, '%2B')
            .replace(/#/g, '%23')
            .replace(/\?/g, '%3F')
            .replace(/=/g, '%3D')
            .replace(/ /g, '%20');
        const link = `${baseUrl}?team=${safeTeamParam}`;

        message += `\nלצפייה בלו"ז המלא:\n${link}\n\nבהצלחה! ${muscle}`;

        window.open(`https://api.whatsapp.com/send?text=${encodeURIComponent(message)}`, '_blank');
    };

    // ---- Save to calendar (ICS) (logic preserved) ----
    const saveToCalendar = () => {
        const schedule = getTeamObj()?.row;
        if (!schedule) return;
        const teamName = getSelectedTeamName();
        const events = headers.slice(dayStart, dayStart + 7).map((dayHeader, idx) => {
            const content = schedule[dayStart + idx];
            if (!content || !content.trim() || content.includes('xxx')) return null;
            const { location, time, isMatch } = parseScheduleContent(content);
            const date = parseHeaderDate(dayHeader);
            if (!date) return null;
            const timeParts = time.split('-');
            const startT = parseTime(timeParts[0]);
            const endT = timeParts[1] ? parseTime(timeParts[1]) : { h: startT.h + 1, m: startT.m + 30 };
            const startDate = new Date(date);
            startDate.setHours(startT.h, startT.m);
            const endDate = new Date(date);
            endDate.setHours(endT.h, endT.m);
            return {
                title: `${isMatch ? `${sportEmoji()} משחק` : 'אימון'} - ${teamName}`,
                location: location,
                details: `אימון קבוצת ${teamName}`,
                start: startDate,
                end: endDate
            };
        }).filter(Boolean);

        if (events.length > 0) {
            createICSFile(events, `Luaz_${teamName.replace(/\s+/g, '_')}`);
        }
    };

    // ---- Compute the nearest upcoming session for the hero card ----
    const getNextTraining = () => {
        const teamObj = getTeamObj();
        if (!teamObj) return null;
        const schedule = teamObj.row;
        const today = new Date();
        today.setHours(0, 0, 0, 0);

        const candidates = [];
        headers.slice(dayStart, dayStart + 7).forEach((dayHeader, index) => {
            const content = schedule[dayStart + index];
            if (!content || !content.trim() || content.toLowerCase().includes('xxx')) return;
            const firstLine = content.split('\n').filter(l => l.trim())[0];
            if (!firstLine) return;
            const parsed = parseScheduleContent(firstLine);
            const parts = dayHeader.split(' ');
            const date = parseHeaderDate(dayHeader);
            candidates.push({
                dayName: parts[0],
                dateText: parts[1] || '',
                date,
                ...parsed
            });
        });

        if (candidates.length === 0) return null;

        const upcoming = candidates.find(c => c.date && c.date >= today);
        const chosen = upcoming || candidates[0];
        const isToday = chosen.date && chosen.date.getTime() === today.getTime();
        return { ...chosen, isToday };
    };

    const schedule = getTeamObj() ? getTeamObj().row : null;
    const dropdownTeams = teams.filter(t => t.type !== 'W');
    const next = (viewMode === 'team') ? getNextTraining() : null;
    const teamObj = getTeamObj();

    // The active member's token (per-child token for the selected team, else the device token).
    const activeMemberToken = () => memberships.find((m) => m.team === memberTeam)?.token || localStorage.getItem('userToken') || '';
    // A parent marks their player in/out for the NEXT session. Occurrence = its date + start time.
    const ymd = (d) => d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : '';
    const rsvpKey = (team, d, startTime) => `${team}|${ymd(d)}|${startTime}`;
    const doMark = async (status) => {
        const token = activeMemberToken();
        if (!token || !next?.date || !memberTeam) return;
        const start_time = (String(next.time || '').match(/\d{1,2}:\d{2}/) || [''])[0];
        setRsvpBusy(true);
        try {
            const r = await fetch(`/api/${club.slug}/rsvp`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ token, team: memberTeam, date: ymd(next.date), start_time, status }),
            });
            if (r.ok) setRsvpMap((m) => ({ ...m, [rsvpKey(memberTeam, next.date, start_time)]: status }));
        } catch { /* offline — ignore */ } finally { setRsvpBusy(false); }
    };
    // Require the player name (what the coach sees) before the first mark. Once set it's remembered,
    // so this only interrupts the very first tap per team.
    const markRsvp = (status) => {
        if (memberTeam && !getNickname(memberTeam)) { setNamePrompt(status); return; }
        doMark(status);
    };
    // My current mark for the active team's next session (keyed per occurrence).
    const nextStart = (String(next?.time || '').match(/\d{1,2}:\d{2}/) || [''])[0];
    const rsvpStatus = (memberTeam && next?.date) ? (rsvpMap[rsvpKey(memberTeam, next.date, nextStart)] || '') : '';
    const hasWeek = schedule && headers.slice(dayStart, dayStart + 7).some((h, i) => {
        const c = schedule[dayStart + i];
        return c && c.trim() && !c.toLowerCase().includes('xxx');
    });

    // Week switcher (prev/this/next). Defined here so it can render in BOTH the schedule view AND the
    // empty-state: a parent who lands on a week their team has no sessions in must still be able to
    // switch back to a week that does — otherwise the switcher vanished with the schedule and they were
    // stranded on the empty week with no way back.
    const weekSwitcher = (() => {
        const prev = sundayStr(-1), cur = sundayStr(0), nxt = sundayStr(1);
        const near = [prev, cur, nxt].filter((w) => availableWeeks.includes(w));
        if (near.length < 2) return null;
        const label = (w) => (w === prev ? 'שבוע קודם' : w === cur ? 'השבוע' : 'שבוע הבא');
        const act = activeWeek || cur;
        return (
            <div style={{ display: 'flex', gap: '0.4rem', justifyContent: 'center', flexWrap: 'wrap', margin: '0 0 1rem' }}>
                {near.map((w) => (
                    <button key={w} onClick={() => { setActiveWeek(w); loadWeek(w); }}
                        className={`vtab ${act === w ? 'on' : ''}`} style={{ fontWeight: 700 }}>
                        {label(w)}
                    </button>
                ))}
            </div>
        );
    })();

    // Unregistered visitor: don't expose the club board — show a welcome/explainer
    // with a link to the product page. Parents reach their team via their invite link.
    if (isAnonymous) {
        return (
            <div className="app-container">
                <div style={{ position: 'fixed', top: 'max(14px, env(safe-area-inset-top))', insetInlineStart: 'max(14px, env(safe-area-inset-left))', zIndex: 20 }}><ThemeToggle /></div>
                <div className="welcome-gate">
                    <img src={clubLogo} alt={club.name} className="welcome-logo" />
                    <h1 className="welcome-title">{club.name}</h1>
                    {/* Parents are the vast majority of visitors — make the gate parent-first: the
                        primary message guides them to their personal invite link. Trainer/manager
                        entry are small secondary links below, not the hero. */}
                    <div className="welcome-parent-card">
                        <div className="welcome-parent-emoji">👋</div>
                        <p className="welcome-parent-title">הורים ושחקנים</p>
                        <p className="welcome-lead">
                            היכנסו דרך <b>הקישור האישי</b> שקיבלתם מהמועדון (וואטסאפ / הודעה).
                            אחרי הרשמה חד-פעמית הדף נפתח ישירות על הקבוצה שלכם — וגם מהאפליקציה המותקנת.
                        </p>
                        <p className="welcome-parent-note">אין לכם את הקישור? פנו למאמן/ת או למנהל/ת המועדון.</p>
                        {/* Simpler alternative to the link: a short code the coach/manager hands out. */}
                        <Link
                            to={`/${club.slug}/code`}
                            style={{
                                display: 'inline-flex', alignItems: 'center', gap: '0.5rem', marginTop: '0.9rem',
                                padding: '0.7rem 1.1rem', borderRadius: 12, textDecoration: 'none', fontWeight: 800,
                                background: 'linear-gradient(135deg,#34d399,#0d9488)', color: '#06281f',
                            }}
                        >🔢 יש לי קוד הצטרפות</Link>
                    </div>
                    {/* Deliberately NO trainer/manager entry links here: a parent must not even see that
                        those roles exist. Coaches and managers enter only via the code they were given
                        (🔢 above → routed to the trainer/admin login). Keeps guessers away from the gate. */}
                    <div style={{ display: 'flex', gap: '1.2rem', justifyContent: 'center', flexWrap: 'wrap', marginTop: '0.4rem' }}>
                        <a className="welcome-admin" href="/sales-landing.html">מה זה Squadio?</a>
                    </div>
                </div>
            </div>
        );
    }

    return (
        <div className="app-container">
            {/* ===== top bar ===== */}
            <nav className="topbar">
                <div className="brand">
                    <img src={clubLogo} alt={club.name} className="brand-logo" />
                    <div>
                        <div className="brand-name">{clubBrandName}</div>
                        <div className="brand-sub">{sportName(club.sport) ? `מחלקת ה${sportName(club.sport)} · לו"ז שבועי` : t('brand_sub')}</div>
                    </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                    <ThemeToggle />
                    <LanguageSwitcher />
                    {(memberTeam || identity.role === 'operator') && <Link to={`/${club.slug}/account`} className="admin-gear" title="החשבון שלי">👤</Link>}
                    {/* No ⚙ admin link in the public top bar — the manager option stays invisible to
                        parents/operators. Managers return via the token-gated pill (RoleReturn). */}
                </div>
            </nav>

            {(() => {
                // Build the ticker messages: the general (club-wide) banner for everyone, plus a
                // banner for each team the viewer belongs to (a multi-team parent sees all of theirs,
                // one after another). Team banners are prefixed with the team name to disambiguate.
                if (!banners) return null;
                const lines = (t) => (t || '').split('\n').map((m) => m.trim()).filter(Boolean);
                const msgs = [];
                const g = banners.general || {};
                if (g.enabled && g.text) lines(g.text).forEach((m) => msgs.push(m));
                const myTeams = memberTeam ? (memberships.length ? memberships.map((m) => m.team) : [memberTeam]) : [];
                myTeams.forEach((tn) => {
                    const tb = (banners.teams || {})[tn];
                    if (tb && tb.enabled && tb.text) lines(tb.text).forEach((m) => msgs.push(`${tn}: ${m}`));
                });
                if (!msgs.length) return null;
                // Container is dir=ltr so the strip is anchored to the LEFT and is full of text from
                // the first frame (a dir=rtl block right-anchors the overflowing track, so at the
                // animation's start offset it sits off-screen → seconds of blank before any text).
                // Two grouped copies with the spacing carried as each item's trailing margin (not a
                // flex gap) make translateX(-50%) land on exactly one copy → a seamless endless loop.
                // Each message stays dir=rtl for correct Hebrew.
                return (
                    <div className="club-ticker" dir="ltr" aria-label="הודעות מהמועדון">
                        <div className="club-ticker-track">
                            {[0, 1].map((copy) => (
                                <div className="club-ticker-group" key={copy} aria-hidden={copy === 1}>
                                    {msgs.map((m, i) => (
                                        <span className="club-ticker-item" dir="rtl" key={i}>📣 {m}</span>
                                    ))}
                                </div>
                            ))}
                        </div>
                    </div>
                );
            })()}

            <LeagueGamesBanner data={data} headers={headers} targetGender="M" />

            {loading ? (
                <div className="loading-container">
                    <div className="bouncing-ball"></div>
                </div>
            ) : (
                <main style={{ marginTop: '1.4rem', paddingBottom: '96px' }}>
                    {/* ===== controls (hidden for members — they only see their team) ===== */}
                    {!memberTeam && (
                    <div className="controls">
                        <select
                            className="team-select"
                            value={selectedTeamId}
                            onChange={(e) => { setSelectedTeamId(e.target.value); setViewMode('team'); }}
                        >
                            <option value="" disabled>{t('select_team')}</option>
                            {dropdownTeams.map((team) => (
                                <option key={team.value} value={team.value}>{team.label}</option>
                            ))}
                        </select>

                        <div className="view-tabs">
                            <button className={`vtab ${viewMode === 'team' ? 'on' : ''}`} onClick={() => setViewMode('team')}>{t('tab_team')}</button>
                            <button className={`vtab ${viewMode === 'halls' ? 'on' : ''}`} onClick={() => setViewMode('halls')}>📍 {venues()}</button>
                            <button className={`vtab ${viewMode === 'daily' ? 'on' : ''}`} onClick={() => setViewMode('daily')}>📅 {t('tab_daily')}</button>
                        </div>
                    </div>
                    )}

                    {/* Operators/managers scan all teams → prominent games / goalkeeper filters at the top.
                        Parents get the same filters beside the "full week" heading (below). Saved per device. */}
                    {!memberTeam && (
                    <div style={{ display: 'flex', gap: '0.6rem', justifyContent: 'center', flexWrap: 'wrap', margin: '0.2rem 0 1.1rem' }}>
                        <button onClick={toggleGames} title="הצג/הסתר משחקים"
                            style={{ border: `1.5px solid ${showGames ? 'rgba(251,191,36,0.6)' : 'var(--hair)'}`, borderRadius: 999, padding: '0.5rem 1.1rem', fontSize: '0.95rem', fontWeight: 800, cursor: 'pointer', fontFamily: 'inherit', background: showGames ? 'rgba(251,191,36,0.2)' : 'transparent', color: showGames ? '#fde68a' : 'var(--text-dim)' }}>
                            {sportEmoji()} משחקים {showGames ? '✓' : '✕'}
                        </button>
                        <button onClick={toggleGK} title="הצג/הסתר אימון שוערים"
                            style={{ border: `1.5px solid ${showGK ? 'rgba(168,85,247,0.6)' : 'var(--hair)'}`, borderRadius: 999, padding: '0.5rem 1.1rem', fontSize: '0.95rem', fontWeight: 800, cursor: 'pointer', fontFamily: 'inherit', background: showGK ? 'rgba(168,85,247,0.22)' : 'transparent', color: showGK ? '#e9d5ff' : 'var(--text-dim)' }}>
                            🧤 שוערים {showGK ? '✓' : '✕'}
                        </button>
                    </div>
                    )}

                    {/* Identity switcher (top tabs): the parent's teams in this club — each removable via
                        ✕ (two-tap confirm; window.confirm is unreliable in the app WebView) — plus an
                        "operator" tab when this device also holds an operator identity. Shown in BOTH the
                        parent and operator views so you can switch either way. Replaces the old floating
                        account bar (which duplicated these teams and whose exit didn't work in-app). */}
                    {(() => {
                        const clubMemberships = getMemberships().filter((m) => teams.some((tt) => tt.name === m.team || tt.label === m.team) || rosterNames.includes(m.team));
                        const hasOperator = !!getOperatorToken();
                        if (clubMemberships.length + (hasOperator ? 1 : 0) < 2) return null;
                        const role = localStorage.getItem('userRole');
                        const activeTeam = localStorage.getItem('userTeam') || '';
                        const pickTeam = (name) => {
                            if (role === 'member') { setActiveTeam(name); setMemberTeam(name); setPendingLeave(''); }
                            else { switchToMember(name); window.location.href = `/${club.slug}`; }
                        };
                        const toOperator = () => { if (switchToOperator()) window.location.href = `/${club.slug}`; };
                        const leaveOperator = () => {
                            if (pendingLeave !== '__operator__') { setPendingLeave('__operator__'); return; } // first ✕ tap = arm confirm
                            removeOperator(); // local only — never deletes the shared operator account on the server
                            window.location.href = `/${club.slug}`;
                        };
                        const leave = async (name, token) => {
                            if (pendingLeave !== name) { setPendingLeave(name); return; } // first ✕ tap = arm confirm
                            try {
                                await fetch(`/api/${club.slug}/account/delete`, {
                                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                                    body: JSON.stringify({ tokens: [token], keepEmail: true }),
                                });
                            } catch { /* still remove locally */ }
                            removeMembership(name);
                            window.location.href = `/${club.slug}`;
                        };
                        return (
                            <div style={{ margin: '0 0 1.2rem', padding: '0.7rem 0.8rem 0.8rem', background: 'var(--surf)', border: '1px solid var(--hair)', borderRadius: 14 }}>
                              <div style={{ fontSize: '0.78rem', fontWeight: 800, color: 'var(--a2)', textAlign: 'center', marginBottom: '0.55rem', letterSpacing: '0.01em' }}>
                                👨‍👩‍👧 הקבוצות שלך · לחצו כדי להחליף
                              </div>
                              <div style={{ display: 'flex', gap: '0.5rem', justifyContent: 'center', flexWrap: 'wrap' }}>
                                {clubMemberships.map((m) => (
                                    <span key={m.team} className={`vtab ${role === 'member' && activeTeam === m.team ? 'on' : ''}`} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontWeight: 700 }}>
                                        <button onClick={() => pickTeam(m.team)} style={{ all: 'unset', cursor: 'pointer' }}>👨‍👩‍👧 {m.team}</button>
                                        <button
                                            onClick={() => leave(m.team, m.token)}
                                            title="הסרת קבוצה מהמכשיר"
                                            style={{ all: 'unset', cursor: 'pointer', fontWeight: 800, fontSize: '0.78rem', borderRadius: 6, padding: '0.05rem 0.35rem', color: pendingLeave === m.team ? '#fff' : '#f87171', background: pendingLeave === m.team ? '#dc2626' : 'transparent' }}
                                        >{pendingLeave === m.team ? 'להסיר?' : '✕'}</button>
                                    </span>
                                ))}
                                {hasOperator && (
                                    <span className={`vtab ${role === 'operator' ? 'on' : ''}`} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontWeight: 700 }}>
                                        <button onClick={toOperator} style={{ all: 'unset', cursor: 'pointer' }}>🛠️ מפעיל</button>
                                        <button
                                            onClick={leaveOperator}
                                            title="הסרת המפעיל מהמכשיר"
                                            style={{ all: 'unset', cursor: 'pointer', fontWeight: 800, fontSize: '0.78rem', borderRadius: 6, padding: '0.05rem 0.35rem', color: pendingLeave === '__operator__' ? '#fff' : '#f87171', background: pendingLeave === '__operator__' ? '#dc2626' : 'transparent' }}
                                        >{pendingLeave === '__operator__' ? 'להסיר?' : '✕'}</button>
                                    </span>
                                )}
                              </div>
                            </div>
                        );
                    })()}

                    {memberships.length >= 2 && (
                        <div style={{ display: 'flex', justifyContent: 'center', gap: 6, margin: '0 auto 1rem', maxWidth: 360 }}>
                            {[['classic', 'לפי קבוצה'], ['unified', 'הכל']].map(([mode, label]) => {
                                const on = (mode === 'unified') === unified;
                                return (
                                    <button key={mode} onClick={() => { const u = mode === 'unified'; setUnified(u); localStorage.setItem('squadioUnified', u ? '1' : '0'); }}
                                        style={{ flex: 1, padding: '0.5rem', borderRadius: 10, border: '1px solid var(--bd2)', cursor: 'pointer', fontWeight: 700, fontSize: '0.85rem', background: on ? 'linear-gradient(135deg,#38bdf8,#0284c7)' : 'var(--ink2)', color: on ? '#fff' : 'var(--text-dim)' }}>{label}</button>
                                );
                            })}
                        </div>
                    )}

                    {(unified && memberships.length >= 2) ? (
                        <FamilyToday clubSlug={club.slug} memberships={memberships} />
                    ) : viewMode === 'halls' ? (
                        <HallView data={data} headers={headers} teams={teams} dayStart={dayStart} defaultGender="M" />
                    ) : viewMode === 'daily' ? (
                        <DailyView data={data} headers={headers} teams={teams} dayStart={dayStart} defaultGender="M" />
                    ) : !selectedTeamId ? (
                        <>
                            {weekSwitcher}
                            <div className="empty-state">
                                {memberTeam
                                    ? <><h3>שלום! את/ה רשום/ה לקבוצת {memberTeam} ✅</h3>
                                        <p style={{ color: 'var(--text-dim)', marginTop: '0.6rem' }}>אין אימונים מתוכננים לקבוצה לשבוע זה. תקבלו התראה כאן ברגע שיתווסף אימון.</p></>
                                    : <h3>{t('pick_team')}</h3>}
                            </div>
                        </>
                    ) : (
                        <>
                            {/* ===== HERO: next training ===== */}
                            <section className="hero">
                                <div className="hero-card">
                                    <div className="hero-label">{t('next_training')} · {teamObj?.name}</div>
                                    <div className="hero-time">{next ? (next.time || '—') : t('no_next')}</div>
                                    <div className="hero-meta">
                                        <div className="m"><b>{next ? localizeDay(next.dayName) : '—'}</b><span>{next ? (next.isToday ? t('today') : next.dateText) : ''}</span></div>
                                        <div className="m"><b>{next?.location ? localizeHall(next.location) : '—'}</b><span>{next?.isMatch ? `${sportEmoji()} ${t('match')}` : t('training')}</span></div>
                                        <div className="m"><b>{teamObj?.coach || '—'}</b><span>{t('coach')}</span></div>
                                    </div>
                                    <div className="hero-actions">
                                        {memberTeam && next?.date && (
                                            <>
                                                <button onClick={() => markRsvp('in')} disabled={rsvpBusy} className="action-btn" style={{ background: rsvpStatus === 'in' ? '#16a34a' : 'rgba(34,197,94,0.16)', color: rsvpStatus === 'in' ? '#fff' : '#86efac', border: '1px solid rgba(34,197,94,0.4)' }}>
                                                    <span>{rsvpStatus === 'in' ? 'מגיע ✓' : 'מגיע'}</span><span>✅</span>
                                                </button>
                                                <button onClick={() => markRsvp('out')} disabled={rsvpBusy} className="action-btn" style={{ background: rsvpStatus === 'out' ? '#dc2626' : 'rgba(239,68,68,0.16)', color: rsvpStatus === 'out' ? '#fff' : '#fca5a5', border: '1px solid rgba(239,68,68,0.4)' }}>
                                                    <span>{rsvpStatus === 'out' ? 'לא מגיע ✓' : 'לא מגיע'}</span><span>🚫</span>
                                                </button>
                                            </>
                                        )}
                                        <button onClick={shareWhatsApp} className="whatsapp-btn action-btn" style={{ background: '#25D366' }}>
                                            <span>{t('share_whatsapp')}</span><span>💬</span>
                                        </button>
                                        {/* Live calendar subscribe shows everywhere, including the native app —
                                            it adds the team's schedule to the phone's own calendar and keeps it
                                            auto-updated (webcal feed). In-app the links open via the OS (_system).
                                            The static one-time .ics save stays web-only (an app user already has
                                            the live schedule; a frozen export only confuses). */}
                                        <CalendarSubscribe teamLabel={getSelectedTeamName()} />
                                        {!isNativeApp() && (
                                            <button onClick={saveToCalendar} className="action-btn ghost" title={t('cal_save_title')}>
                                                <span>{t('cal_save')}</span><span>📅</span>
                                            </button>
                                        )}
                                        <button onClick={() => setIsRegisterModalOpen(true)} className="action-btn ghost">
                                            <span>{t('updates')}</span><span>🔔</span>
                                        </button>
                                    </div>
                                    <div className="hero-ball" aria-hidden="true"></div>
                                </div>

                                <div className="hero-card map-card">
                                    <div className="map-info">
                                        <div className="hero-label">📍 {t('location')}</div>
                                        <h4>{next?.location ? localizeHall(next.location) : t('venue_default')}</h4>
                                        <p>{next ? `${localizeDay(next.dayName)} ${next.isToday ? `(${t('today')})` : next.dateText} · ${next.time || ''}` : t('pick_team_location')}</p>
                                        {next?.location && <NavButton location={next.location} label={`${t('navigate')} ‹`} navWith={t('nav_with')} />}
                                    </div>
                                    <div className="map-box"><div className="map-pin"></div></div>
                                </div>
                            </section>

                            {/* ===== week switcher (only when more than one week is published) ===== */}
                            {weekSwitcher}

                            {/* ===== full weekly schedule ===== */}
                            {memberTeam ? (
                                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap', margin: '1.4rem 0 0.2rem' }}>
                                    <h2 className="section-title" style={{ margin: 0 }}>{t('full_week')}</h2>
                                    {/* Parents: filters beside the heading (saved on this device). */}
                                    <div style={{ display: 'flex', gap: '0.4rem', marginInlineStart: 'auto' }}>
                                        <button onClick={toggleGames} title="הצג/הסתר משחקים"
                                            style={{ border: '1px solid var(--hair)', borderRadius: 999, padding: '0.3rem 0.7rem', fontSize: '0.8rem', fontWeight: 700, cursor: 'pointer', fontFamily: 'inherit', background: showGames ? 'rgba(251,191,36,0.2)' : 'transparent', color: showGames ? '#fde68a' : 'var(--text-dim)' }}>
                                            {sportEmoji()} משחקים{showGames ? '' : ' ✕'}
                                        </button>
                                        <button onClick={toggleGK} title="הצג/הסתר אימון שוערים"
                                            style={{ border: '1px solid var(--hair)', borderRadius: 999, padding: '0.3rem 0.7rem', fontSize: '0.8rem', fontWeight: 700, cursor: 'pointer', fontFamily: 'inherit', background: showGK ? 'rgba(168,85,247,0.22)' : 'transparent', color: showGK ? '#e9d5ff' : 'var(--text-dim)' }}>
                                            🧤 שוערים{showGK ? '' : ' ✕'}
                                        </button>
                                    </div>
                                </div>
                            ) : (
                                <h2 className="section-title">{t('full_week')}</h2>
                            )}
                            <div className="schedule-grid">
                                {!hasWeek && <div className="empty-state"><h3>{t('no_week')} {sportEmoji()}</h3></div>}
                                {headers.slice(dayStart, dayStart + 7).map((dayHeader, index) => {
                                    const parts = dayHeader.split(' ');
                                    const dayName = parts[0];
                                    const date = parts[1] || '';
                                    const colIndex = dayStart + index;
                                    const content = schedule[colIndex];

                                    const isOffDay = !content || content.trim() === '' || content.toLowerCase().includes('xxx');
                                    if (isOffDay) return null;

                                    const allLines = content.split('\n').filter(l => l.trim().length > 0);
                                    // Apply the parent's per-device filters (hide games / GK lines).
                                    const lines = allLines.filter(l => {
                                        if ((/משחק/.test(l) || l.includes('🏀')) && !showGames) return false;
                                        if ((/שוער/.test(l) || l.includes('🧤')) && !showGK) return false;
                                        return true;
                                    });
                                    if (lines.length === 0) return null; // whole day hidden by the filters
                                    const anyMatch = lines.some(l => l.includes('משחק') || l.includes('🏀'));
                                    const anyGK = lines.some(l => /שוער/.test(l) || l.includes('🧤'));
                                    const anyChanged = lines.some(l => l.includes('!') || l.includes('⚠️') || l.includes('שינוי'));
                                    const allCancelled = lines.every(l => l.match(/x|בוטל|canceled|cancelled/i));

                                    let cardClass = 'schedule-card';
                                    if (allCancelled) cardClass += ' is-cancelled';
                                    else if (anyMatch) cardClass += ' is-match';
                                    else if (anyGK) cardClass += ' is-gk';
                                    else if (anyChanged) cardClass += ' is-changed';

                                    return (
                                        <div key={index} className={cardClass}>
                                            {/* No coach "edit" button on the parent board — coaches have their own page + code.
                                                Showing it to parents is clutter and invites password-guessing. */}
                                            <div className="day-header">
                                                <span className="day-name">{localizeDay(dayName)}</span>
                                                <span className="day-date">{date}</span>
                                            </div>
                                            <div className="events-container">
                                                {lines.map((line, lIdx) => {
                                                    const { location, time, status, isMatch, isGK } = parseScheduleContent(line);
                                                    const isCancelled = status === 'cancelled';
                                                    const isChanged = status === 'changed';
                                                    return (
                                                        <div key={lIdx} className="event-item" style={{ textDecoration: isCancelled ? 'line-through' : 'none' }}>
                                                            {isCancelled && <span className="status-tag cancelled">❌ {t('cancelled')}</span>}
                                                            {isChanged && <span className="status-tag changed">⚠️ {t('changed')}</span>}
                                                            <div className="event-time">{time}</div>
                                                            {location && <div className="event-location">{localizeHall(location)}</div>}
                                                            {isMatch && <div className="match-badge">{sportEmoji()} {t('match')}</div>}
                                                            {isGK && !isMatch && <div className="gk-badge">🧤 אימון שוערים</div>}
                                                        </div>
                                                    );
                                                })}
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>
                        </>
                    )}
                </main>
            )}

            <TrainerEditModal
                isOpen={isEditModalOpen}
                onClose={() => setIsEditModalOpen(false)}
                sessionData={selectedSessionForEdit}
                sheetUrl={LIVE_SHEET_API}
                availableLocations={locations}
            />

            <RegisterUpdatesModal
                isOpen={isRegisterModalOpen}
                onClose={() => setIsRegisterModalOpen(false)}
                teamName={getSelectedTeamName()}
                pushSegment={membershipSegment(teams.map((t) => t.name)) || (getTeamObj()?.name ? `team:${getTeamObj().name}` : '')}
                sheetUrl={LIVE_SHEET_API}
            />

            {namePrompt && (
                <PlayerNamePrompt
                    team={memberTeam}
                    slug={club.slug}
                    token={activeMemberToken()}
                    onSaved={() => { const s = namePrompt; setNamePrompt(null); doMark(s); }}
                    onClose={() => setNamePrompt(null)}
                />
            )}
        </div>
    );
}

export default PublicSchedule;
