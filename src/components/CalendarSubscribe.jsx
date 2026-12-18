import { useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../i18n.jsx';
import { getActiveClub } from '../clubConfig.js';
import { openExternal, isNativeApp } from '../native.js';
import { isIOS } from '../inAppBrowser.js';

// "Auto calendar" button + a centered chooser modal (not clipped by the hero card). Only a live
// subscription keeps updating when the schedule changes, so every option here is one:
//  - iPhone / Mac: webcal:// → the OS "Subscribe to calendar?" sheet (auto-updates).
//  - Google on a computer: one-click "Add calendar?" with the live feed (auto-updates, syncs to phones).
//  - Squadio Android app (UA tag "SquadioCal/1"): the app itself writes the team into a phone
//    calendar and keeps it updated — the board asks via squadio://calsync (see the native
//    CalendarSyncPlugin; the live site has no Capacitor bridge, so it's a navigation, not a call).
// No direct .ics download: on Android Chrome it only downloads a file the Google Calendar app can't
// import ("can't launch event"), and even where it imports, it's a frozen copy that never updates.
export default function CalendarSubscribe({ teamLabel }) {
    const { t } = useI18n();
    const [open, setOpen] = useState(false);
    const [copied, setCopied] = useState(false);

    if (!teamLabel) return null;

    const native = isNativeApp();
    const ios = isIOS();
    const phoneCal = !ios && /SquadioCal\//.test(navigator.userAgent || '');
    const host = window.location.host;
    const slug = getActiveClub().slug;
    const q = encodeURIComponent(teamLabel);
    const path = `/api/${slug}/calendar.ics?team=${q}`;
    const httpsUrl = `${window.location.protocol}//${host}${path}`;
    const webcalUrl = `webcal://${host}${path}`;

    // openExternal routes through the OS (`_system`) inside the native app, so webcal:// and Google
    // open in the real calendar/browser instead of being blocked by the WebView.
    const apple = () => { openExternal(webcalUrl); setOpen(false); };
    const google = () => {
        openExternal(`https://calendar.google.com/calendar/r?cid=${encodeURIComponent(webcalUrl)}`, { webTarget: '_blank' });
        setOpen(false);
    };
    const addToPhone = () => { window.location.href = `squadio://calsync?club=${encodeURIComponent(slug)}&team=${q}`; setOpen(false); };
    const copy = async () => {
        try { await navigator.clipboard.writeText(httpsUrl); setCopied(true); setTimeout(() => setCopied(false), 1800); }
        catch { window.prompt(t('cal_copy'), httpsUrl); }
    };

    return (
        <>
            <button onClick={() => setOpen(true)} className="action-btn" style={{ background: 'linear-gradient(135deg,#38bdf8,#0284c7)' }} title={t('cal_live_title')}>
                <span>{t('cal_live')}</span><span>📲</span>
            </button>
            {open && createPortal((
                <div onClick={() => setOpen(false)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.55)', backdropFilter: 'blur(4px)', zIndex: 1200, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem' }}>
                    <div onClick={(e) => e.stopPropagation()} style={{ background: 'var(--ink2)', border: '1px solid var(--bd2)', borderRadius: '18px', padding: '1.2rem', width: 'min(360px, 92vw)', boxShadow: '0 30px 80px -20px rgba(0,0,0,.9)' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.9rem' }}>
                            <span style={{ fontWeight: 800, fontSize: '1.05rem' }}>📲 {t('cal_choose')}</span>
                            <button onClick={() => setOpen(false)} style={{ background: 'var(--glass-2)', border: '1px solid var(--glass-border)', color: 'var(--text)', width: '30px', height: '30px', borderRadius: '50%', cursor: 'pointer', fontSize: '1rem' }}>✕</button>
                        </div>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                            {/* Apple webcal only where a webcal handler exists (iPhone / Mac / desktop web). */}
                            {phoneCal && <button onClick={addToPhone} style={item('#3ddc84')}>📲 {t('cal_phone')}</button>}
                            {(!native || ios) && <button onClick={apple} style={item('#e5e7eb')}>🍎 {t('cal_apple')}</button>}
                            {/* Google's subscribe link can't complete on an Android phone — the app path replaces it. */}
                            {!phoneCal && <button onClick={google} style={item('#4285f4')}>📅 {t('cal_google')}</button>}
                            <button onClick={copy} style={item('#38bdf8')}>{copied ? t('cal_copied') : `🔗 ${t('cal_copy')}`}</button>
                        </div>
                        <p style={{ fontSize: '0.72rem', color: 'var(--text-dim)', lineHeight: 1.6, marginTop: '0.8rem' }}>
                            {phoneCal ? t('cal_hint_phone') : [(!native || ios) && t('cal_hint_apple'), t('cal_hint_google')].filter(Boolean).join(' · ')}
                        </p>
                    </div>
                </div>
            ), document.body)}
        </>
    );
}

const item = (accent) => ({
    display: 'flex', alignItems: 'center', gap: '0.6rem', textAlign: 'start',
    background: 'var(--glass-2)', color: 'var(--text)', border: '1px solid var(--glass-border)',
    borderRadius: '12px', padding: '0.85rem 0.9rem', cursor: 'pointer', fontFamily: 'Rubik, sans-serif',
    fontWeight: 700, fontSize: '0.95rem', borderInlineStart: `4px solid ${accent}`, width: '100%'
});
