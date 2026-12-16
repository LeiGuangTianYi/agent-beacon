package com.agentbeacon.app;

import android.app.NotificationManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Handles the "知道了" action on an alert notification. */
public class DismissReceiver extends BroadcastReceiver {

    public static final String ACTION_DISMISS = "com.agentbeacon.app.action.DISMISS_ALERT";
    public static final String EXTRA_ALERT_ID = "alert_id";

    @Override
    public void onReceive(Context context, Intent intent) {
        int notificationId = intent.getIntExtra(EXTRA_ALERT_ID, -1);
        if (notificationId <= 0) return;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager != null) {
            manager.cancel(BeaconService.ALERT_ID_BASE + notificationId);
        }
    }
}
