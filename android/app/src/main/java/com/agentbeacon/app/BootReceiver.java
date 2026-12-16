package com.agentbeacon.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;

/** Restarts the LAN listener after a reboot or an app update. */
public class BootReceiver extends BroadcastReceiver {

    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent.getAction();
        if (!Intent.ACTION_BOOT_COMPLETED.equals(action)
                && !Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) {
            return;
        }

        SharedPreferences prefs = context.getSharedPreferences(BeaconService.PREFS, Context.MODE_PRIVATE);
        if (!prefs.getBoolean("enabled", false) || !prefs.getBoolean("paired", false)) return;

        Intent service = new Intent(context, BeaconService.class).setAction(BeaconService.ACTION_START);
        try {
            context.startForegroundService(service);
        } catch (Exception ignored) {
            // Some OEM builds restrict background foreground-service starts. Opening the
            // app starts it again, and the failure must not crash the boot broadcast.
        }
    }
}
