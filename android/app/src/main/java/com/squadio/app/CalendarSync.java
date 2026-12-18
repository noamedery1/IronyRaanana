package com.squadio.app;

import android.Manifest;
import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Color;
import android.net.Uri;
import android.os.SystemClock;
import android.provider.CalendarContract;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TimeZone;

// Writes a parent's team schedule straight into the phone calendar and keeps it in step with the
// live schedule. Why native: the Google Calendar app on Android can't subscribe to a feed URL, and a
// downloaded .ics is a frozen copy (or fails to import), so nothing on the web side can do this.
//
// - The web board (live site, no Capacitor bridge) asks for it by navigating to
//   squadio://calsync?club=<slug>&team=<label> — CalendarSyncPlugin intercepts that.
// - Events go into a device-local "Squadio" calendar (shows in Google / Samsung calendar apps), not
//   the user's own calendars, so a re-sync can safely wipe-and-rewrite only what we own.
// - The source is the same per-team ICS feed the iPhone subscription uses (/api/<club>/calendar.ics),
//   so both platforms show the same events (cancelled sessions dropped, coach-change fallback, etc).
// - Re-sync: on app open (MainActivity.onResume) + a ~hourly inexact alarm, re-armed after reboot.
//   A failed download aborts the sync before anything is deleted, so offline never empties it.
public class CalendarSync extends BroadcastReceiver {
    static final String BASE = "https://squadio.techbynoam.com"; // apex serves /api for every club
    static final String PREFS = "squadio_cal";
    static final String KEY_TEAMS = "teams";                    // JSON array of {club, team}
    static final String ACCOUNT = "Squadio";
    static final String ACTION_SYNC = "com.squadio.app.CAL_SYNC";
    static final String TZ = "Asia/Jerusalem";                  // feed times are Israel wall-clock

    @Override
    public void onReceive(final Context context, Intent intent) {
        if (Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) schedule(context);
        final PendingResult pending = goAsync();
        new Thread(() -> {
            try { sync(context); } catch (Exception ignored) {} finally { pending.finish(); }
        }).start();
    }

    static boolean hasPermission(Context c) {
        return c.checkSelfPermission(Manifest.permission.WRITE_CALENDAR) == PackageManager.PERMISSION_GRANTED
            && c.checkSelfPermission(Manifest.permission.READ_CALENDAR) == PackageManager.PERMISSION_GRANTED;
    }

    static List<String[]> teams(Context c) {
        List<String[]> out = new ArrayList<>();
        try {
            JSONArray a = new JSONArray(c.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY_TEAMS, "[]"));
            for (int i = 0; i < a.length(); i++) {
                JSONObject o = a.getJSONObject(i);
                out.add(new String[]{o.optString("club"), o.optString("team")});
            }
        } catch (Exception ignored) {}
        return out;
    }

    static void addTeam(Context c, String club, String team) {
        try {
            JSONArray out = new JSONArray();
            for (String[] t : teams(c)) {
                if (t[0].equals(club) && t[1].equals(team)) continue;
                out.put(new JSONObject().put("club", t[0]).put("team", t[1]));
            }
            out.put(new JSONObject().put("club", club).put("team", team));
            c.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(KEY_TEAMS, out.toString()).apply();
        } catch (Exception ignored) {}
    }

    // ~hourly, inexact (Doze batches it). Same PendingIntent each time, so re-arming just replaces it.
    static void schedule(Context c) {
        if (teams(c).isEmpty()) return;
        AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
        PendingIntent pi = PendingIntent.getBroadcast(c, 0,
            new Intent(c, CalendarSync.class).setAction(ACTION_SYNC),
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        am.setInexactRepeating(AlarmManager.ELAPSED_REALTIME,
            SystemClock.elapsedRealtime() + AlarmManager.INTERVAL_HOUR, AlarmManager.INTERVAL_HOUR, pi);
    }

    // Returns the number of events written, or -1 when there's nothing to do / no permission.
    // Throws on a failed download — before anything is deleted.
    static synchronized int sync(Context c) throws Exception {
        List<String[]> teams = teams(c);
        if (teams.isEmpty() || !hasPermission(c)) return -1;

        List<Map<String, String>> events = new ArrayList<>();
        for (String[] t : teams) events.addAll(parse(fetch(t[0], t[1])));

        ContentResolver cr = c.getContentResolver();
        long calId = ensureCalendar(cr);
        Uri eventsUri = asSyncAdapter(CalendarContract.Events.CONTENT_URI);

        // The feed covers the current (or upcoming published) week, so replace from this Sunday on and
        // keep earlier weeks as history.
        cr.delete(eventsUri, CalendarContract.Events.CALENDAR_ID + "=? AND " + CalendarContract.Events.DTSTART + ">=?",
            new String[]{String.valueOf(calId), String.valueOf(weekStart())});

        List<ContentValues> rows = new ArrayList<>();
        for (Map<String, String> e : events) {
            long start = time(e.get("DTSTART")), end = time(e.get("DTEND"));
            if (start <= 0 || end <= 0) continue;
            ContentValues v = new ContentValues();
            v.put(CalendarContract.Events.CALENDAR_ID, calId);
            v.put(CalendarContract.Events.DTSTART, start);
            v.put(CalendarContract.Events.DTEND, end);
            v.put(CalendarContract.Events.EVENT_TIMEZONE, TZ);
            v.put(CalendarContract.Events.TITLE, nz(e.get("SUMMARY")));
            v.put(CalendarContract.Events.EVENT_LOCATION, nz(e.get("LOCATION")));
            v.put(CalendarContract.Events.DESCRIPTION, nz(e.get("DESCRIPTION")));
            rows.add(v);
        }
        if (!rows.isEmpty()) cr.bulkInsert(eventsUri, rows.toArray(new ContentValues[0]));
        return rows.size();
    }

    static long ensureCalendar(ContentResolver cr) {
        String sel = CalendarContract.Calendars.ACCOUNT_NAME + "=? AND " + CalendarContract.Calendars.ACCOUNT_TYPE + "=?";
        String[] args = {ACCOUNT, CalendarContract.ACCOUNT_TYPE_LOCAL};
        try (Cursor cur = cr.query(CalendarContract.Calendars.CONTENT_URI, new String[]{CalendarContract.Calendars._ID}, sel, args, null)) {
            if (cur != null && cur.moveToFirst()) return cur.getLong(0);
        }
        ContentValues v = new ContentValues();
        v.put(CalendarContract.Calendars.ACCOUNT_NAME, ACCOUNT);
        v.put(CalendarContract.Calendars.ACCOUNT_TYPE, CalendarContract.ACCOUNT_TYPE_LOCAL);
        v.put(CalendarContract.Calendars.NAME, ACCOUNT);
        v.put(CalendarContract.Calendars.CALENDAR_DISPLAY_NAME, "Squadio");
        v.put(CalendarContract.Calendars.CALENDAR_COLOR, Color.parseColor("#0284C7"));
        v.put(CalendarContract.Calendars.CALENDAR_ACCESS_LEVEL, CalendarContract.Calendars.CAL_ACCESS_OWNER);
        v.put(CalendarContract.Calendars.OWNER_ACCOUNT, ACCOUNT);
        v.put(CalendarContract.Calendars.CALENDAR_TIME_ZONE, TZ);
        v.put(CalendarContract.Calendars.VISIBLE, 1);
        v.put(CalendarContract.Calendars.SYNC_EVENTS, 1);
        Uri uri = cr.insert(asSyncAdapter(CalendarContract.Calendars.CONTENT_URI), v);
        return Long.parseLong(uri.getLastPathSegment());
    }

    static Uri asSyncAdapter(Uri u) {
        return u.buildUpon()
            .appendQueryParameter(CalendarContract.CALLER_IS_SYNCADAPTER, "true")
            .appendQueryParameter(CalendarContract.Calendars.ACCOUNT_NAME, ACCOUNT)
            .appendQueryParameter(CalendarContract.Calendars.ACCOUNT_TYPE, CalendarContract.ACCOUNT_TYPE_LOCAL)
            .build();
    }

    static String fetch(String club, String team) throws Exception {
        String url = BASE + "/api/" + URLEncoder.encode(club, "UTF-8") + "/calendar.ics?team="
            + URLEncoder.encode(team, "UTF-8").replace("+", "%20");
        HttpURLConnection con = (HttpURLConnection) new URL(url).openConnection();
        con.setConnectTimeout(15000);
        con.setReadTimeout(15000);
        try {
            if (con.getResponseCode() != 200) throw new Exception("HTTP " + con.getResponseCode());
            try (InputStream in = con.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                byte[] buf = new byte[8192];
                for (int n; (n = in.read(buf)) > 0; ) out.write(buf, 0, n);
                return out.toString("UTF-8");
            }
        } finally { con.disconnect(); }
    }

    // Minimal VEVENT reader for our own feed (server/scheduleCore.js buildICS): unfolds lines, drops
    // property params, unescapes text.
    static List<Map<String, String>> parse(String ics) {
        List<Map<String, String>> out = new ArrayList<>();
        Map<String, String> cur = null;
        for (String line : ics.replace("\r\n ", "").replace("\n ", "").split("\r?\n")) {
            if (line.equals("BEGIN:VEVENT")) { cur = new HashMap<>(); continue; }
            if (line.equals("END:VEVENT")) { if (cur != null) out.add(cur); cur = null; continue; }
            int i = line.indexOf(':');
            if (cur == null || i <= 0) continue;
            String key = line.substring(0, i);
            int semi = key.indexOf(';');
            if (semi > 0) key = key.substring(0, semi);
            cur.put(key, line.substring(i + 1)
                .replace("\\n", "\n").replace("\\N", "\n").replace("\\,", ",").replace("\\;", ";").replace("\\\\", "\\"));
        }
        return out;
    }

    // "20261220T163000" = Israel wall-clock (floating in the feed); a trailing Z = UTC.
    static long time(String s) {
        if (s == null) return 0;
        try {
            boolean utc = s.endsWith("Z");
            SimpleDateFormat f = new SimpleDateFormat("yyyyMMdd'T'HHmmss", Locale.US);
            f.setTimeZone(TimeZone.getTimeZone(utc ? "UTC" : TZ));
            return f.parse(utc ? s.substring(0, s.length() - 1) : s).getTime();
        } catch (Exception e) { return 0; }
    }

    static long weekStart() {
        Calendar cal = Calendar.getInstance(TimeZone.getTimeZone(TZ));
        cal.set(Calendar.HOUR_OF_DAY, 0); cal.set(Calendar.MINUTE, 0); cal.set(Calendar.SECOND, 0); cal.set(Calendar.MILLISECOND, 0);
        cal.add(Calendar.DAY_OF_MONTH, Calendar.SUNDAY - cal.get(Calendar.DAY_OF_WEEK));
        return cal.getTimeInMillis();
    }

    static String nz(String s) { return s == null ? "" : s; }
}
