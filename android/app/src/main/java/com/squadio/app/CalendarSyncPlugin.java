package com.squadio.app;

import android.net.Uri;

import com.getcapacitor.Plugin;
import com.getcapacitor.annotation.CapacitorPlugin;

// The live site runs in the WebView without the Capacitor bridge, so it can't call a plugin method.
// Instead its "phone calendar" button navigates to squadio://calsync?club=<slug>&team=<label>, and
// every WebView navigation passes through Bridge.launchIntent → plugin.shouldOverrideLoad, so we
// catch it here, swallow the navigation, and hand off to MainActivity (permission + sync).
@CapacitorPlugin(name = "CalendarSync")
public class CalendarSyncPlugin extends Plugin {
    @Override
    public Boolean shouldOverrideLoad(Uri url) {
        if (!"squadio".equals(url.getScheme()) || !"calsync".equals(url.getHost())) return null;
        String club = url.getQueryParameter("club");
        String team = url.getQueryParameter("team");
        if (club != null && !club.isEmpty() && team != null && !team.isEmpty() && getActivity() instanceof MainActivity) {
            CalendarSync.addTeam(getContext(), club, team);
            ((MainActivity) getActivity()).enableCalendar();
        }
        return true;
    }
}
