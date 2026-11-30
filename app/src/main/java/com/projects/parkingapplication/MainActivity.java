package com.projects.parkingapplication;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.net.Uri;
import android.os.Bundle;
import android.os.SystemClock;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;

import java.io.IOException;
import java.util.HashSet;
import java.util.Set;

public class MainActivity extends Activity {
    private static final int LOCATION_PERMISSION = 1;
    private static final String ASSET_HOST = "parking.local";
    private static final String HOME = "https://" + ASSET_HOST + "/index.html";
    private final Set<String> activeProviders = new HashSet<>();
    private final LocationListener listener = new LocationListener() {
        @Override public void onLocationChanged(Location location) { publish(location); }
        @Override public void onProviderEnabled(String provider) { startLocation(); }
        @Override public void onProviderDisabled(String provider) { startLocation(); }
        @Override public void onStatusChanged(String provider, int status, Bundle extras) { }
    };

    private LocationManager locations;
    private WebView web;
    private Location latest;
    private boolean loaded;
    private boolean foreground;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        locations = getSystemService(LocationManager.class);
        if (hasLocationPermission()) {
            openHome();
        } else {
            requestPermissions(new String[]{
                    Manifest.permission.ACCESS_FINE_LOCATION,
                    Manifest.permission.ACCESS_COARSE_LOCATION
            }, LOCATION_PERMISSION);
        }
    }

    private boolean hasLocationPermission() {
        return checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
                || checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    @Override
    public void onRequestPermissionsResult(int request, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(request, permissions, results);
        if (request != LOCATION_PERMISSION) return;
        if (hasLocationPermission()) {
            openHome();
            if (foreground) startLocation();
        } else {
            closeForDeniedPermission();
        }
    }

    private void closeForDeniedPermission() {
        Toast.makeText(this, "Location permission is required to use Parking.", Toast.LENGTH_LONG).show();
        finishAndRemoveTask();
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void openHome() {
        web = new WebView(this);
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setAllowFileAccess(false);
        web.getSettings().setAllowContentAccess(false);
        web.getSettings().setUserAgentString(web.getSettings().getUserAgentString()
                + " Parking/2.0 (+https://github.com/RahulN12/parking)");
        web.addJavascriptInterface(new ScreenControl(), "ParkingScreen");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (!"https".equals(uri.getScheme()) || !ASSET_HOST.equals(uri.getHost())) return null;
                String path = uri.getEncodedPath();
                if (path == null || !path.matches("/(?:leaflet/)?[a-zA-Z0-9.-]+")) return null;
                String mime = "text/html";
                if (path.endsWith(".js")) mime = "text/javascript";
                if (path.endsWith(".css")) mime = "text/css";
                try {
                    return new WebResourceResponse(mime, "UTF-8", getAssets().open(path.substring(1)));
                } catch (IOException ignored) {
                    return new WebResourceResponse("text/plain", "UTF-8", null);
                }
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if ("https".equals(uri.getScheme()) && "www.openstreetmap.org".equals(uri.getHost())
                        && ("/copyright".equals(uri.getPath()) || "/fixthemap".equals(uri.getPath()))) {
                    Intent intent = new Intent(Intent.ACTION_VIEW, uri);
                    try {
                        startActivity(intent);
                    } catch (ActivityNotFoundException ignored) {
                        Toast.makeText(MainActivity.this, uri.toString(), Toast.LENGTH_LONG).show();
                    }
                }
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (!HOME.equals(url)) return;
                loaded = true;
                publishProviderState();
                if (latest != null) publish(latest);
            }
        });
        setContentView(web);
        web.loadUrl(HOME);
    }

    @Override
    protected void onResume() {
        super.onResume();
        foreground = true;
        if (web == null) return;
        if (hasLocationPermission()) {
            web.onResume();
            startLocation();
        } else {
            closeForDeniedPermission();
        }
    }

    @SuppressLint("MissingPermission")
    private void startLocation() {
        if (!foreground || !hasLocationPermission()) return;
        for (String provider : new String[]{LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER}) {
            if (!locations.getAllProviders().contains(provider) || activeProviders.contains(provider)) continue;
            try {
                locations.requestLocationUpdates(provider, 1000, 0, listener);
                activeProviders.add(provider);

            } catch (SecurityException | IllegalArgumentException ignored) {
                // Either provider may be unavailable for this permission or device.
            }
        }
        publishProviderState();
        for (String provider : activeProviders) {
            if (!locations.isProviderEnabled(provider)) continue;
            Location cached = locations.getLastKnownLocation(provider);
            if (cached != null && ageMillis(cached) < 15_000) publish(cached);
        }
    }

    private static long ageMillis(Location location) {
        return (SystemClock.elapsedRealtimeNanos() - location.getElapsedRealtimeNanos()) / 1_000_000;
    }

    private void publish(Location location) {
        if (latest != null && location != latest) {
            long delta = location.getElapsedRealtimeNanos() - latest.getElapsedRealtimeNanos();
            if (delta <= 0 || (delta < 5_000_000_000L
                    && location.getAccuracy() > latest.getAccuracy() + 30)) return;
        }
        latest = location;
        if (loaded) {
            web.evaluateJavascript("window.parkingLocation(" + location.getLatitude() + ","
                    + location.getLongitude() + "," + location.getAccuracy() + ","
                    + Math.max(0, ageMillis(location)) + ")", null);
        }
    }

    private void publishProviderState() {
        if (!loaded) return;
        boolean enabled = activeProviders.stream().anyMatch(locations::isProviderEnabled);
        web.evaluateJavascript("window.parkingLocationEnabled(" + enabled + ")", null);
    }

    @Override
    protected void onPause() {
        foreground = false;
        locations.removeUpdates(listener);
        activeProviders.clear();
        latest = null;
        if (web != null) {
            if (loaded) web.evaluateJavascript("window.parkingLocationPaused()", null);
            web.onPause();
        }
        super.onPause();
    }

    @Override
    public void onBackPressed() {
        if (!loaded) {
            super.onBackPressed();
            return;
        }
        web.evaluateJavascript("window.parkingBack()", handled -> {
            if (!"true".equals(handled)) super.onBackPressed();
        });
    }

    private final class ScreenControl {
        @JavascriptInterface
        public void setDriving(boolean driving) {
            runOnUiThread(() -> {
                if (!isDestroyed()) web.setKeepScreenOn(driving);
            });
        }
    }

    @Override
    protected void onDestroy() {
        if (web != null) {
            setContentView(new FrameLayout(this));
            web.destroy();
        }
        super.onDestroy();
    }
}
