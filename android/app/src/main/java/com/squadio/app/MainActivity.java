package com.squadio.app;

import android.Manifest;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.os.Bundle;
import android.view.Gravity;
import android.webkit.WebView;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.Toast;

import androidx.activity.OnBackPressedCallback;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    // Capacitor serves the bundled home screen at the app's local origin.
    static final String HOME_URL = "https://localhost/";

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(CalendarSyncPlugin.class); // must precede super.onCreate (bridge init)
        super.onCreate(savedInstanceState);

        // Back → walk the WebView history so no page is a dead-end; backing out reaches the home screen.
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView webView = getBridge() != null ? getBridge().getWebView() : null;
                if (webView != null && webView.canGoBack()) {
                    webView.goBack();
                } else {
                    setEnabled(false);
                    getOnBackPressedDispatcher().onBackPressed();
                }
            }
        });

        // A floating home button → always one tap back to the Squadio home (switch club / add a link),
        // independent of the hardware/gesture Back button (which some launchers intercept).
        addHomeButton();
    }

    // ---- Phone-calendar sync (see CalendarSync) ----
    static final int REQ_CALENDAR = 4711;

    @Override
    public void onResume() {
        super.onResume();
        if (!CalendarSync.teams(this).isEmpty() && CalendarSync.hasPermission(this)) runCalendarSync(false);
    }

    // Called by CalendarSyncPlugin when the board's "phone calendar" button is tapped.
    void enableCalendar() {
        if (CalendarSync.hasPermission(this)) { runCalendarSync(true); return; }
        requestPermissions(new String[]{Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR}, REQ_CALENDAR);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != REQ_CALENDAR) return;
        if (CalendarSync.hasPermission(this)) runCalendarSync(true);
        else Toast.makeText(this, "בלי הרשאת יומן אי אפשר להוסיף את האימונים ליומן", Toast.LENGTH_LONG).show();
    }

    private void runCalendarSync(final boolean announce) {
        CalendarSync.schedule(this);
        new Thread(() -> {
            String msg;
            try {
                int n = CalendarSync.sync(this);
                msg = "✓ האימונים נוספו ליומן הטלפון (יומן Squadio" + (n >= 0 ? ", " + n + " אירועים" : "") + ") ויתעדכנו אוטומטית";
            } catch (Exception e) {
                msg = "לא הצלחנו לעדכן את היומן — בדקו חיבור ונסו שוב";
            }
            if (!announce) return;
            final String m = msg;
            runOnUiThread(() -> Toast.makeText(this, m, Toast.LENGTH_LONG).show());
        }).start();
    }

    private void addHomeButton() {
        try {
            Button home = new Button(this);
            home.setText("⌂");
            home.setTextColor(Color.WHITE);
            home.setTextSize(20);
            home.setAllCaps(false);
            home.setPadding(0, 0, 0, 0);

            GradientDrawable bg = new GradientDrawable();
            bg.setShape(GradientDrawable.OVAL);
            bg.setColor(Color.parseColor("#E60C1324"));
            bg.setStroke(dp(1), Color.parseColor("#3B82F6"));
            home.setBackground(bg);

            int size = dp(46);
            FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(size, size);
            lp.gravity = Gravity.BOTTOM | Gravity.LEFT;
            lp.setMargins(dp(12), 0, 0, dp(96));
            home.setLayoutParams(lp);

            home.setOnClickListener(v -> {
                WebView webView = getBridge() != null ? getBridge().getWebView() : null;
                if (webView != null) webView.loadUrl(HOME_URL);
            });

            addContentView(home, lp);
        } catch (Exception ignored) {
        }
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }
}
