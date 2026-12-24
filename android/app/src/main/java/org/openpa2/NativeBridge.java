package org.openpa2;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Native side of the transport: one TCP connection to the PA2 (port 19272) plus UDP discovery.
 * Speaks the same JSON messages as bridge/pa2-bridge.mjs (see PROTOCOL.md, "Bridge messages").
 *
 * Stability fixes over the original app:
 *  - sockets are bound to the Wi-Fi network, so a PA2 router without internet doesn't make Android
 *    send the traffic over mobile data instead;
 *  - the app asks Android for Wi-Fi while it is open, because Android can drop a Wi-Fi network without
 *    internet when mobile data works and no app has asked for that Wi-Fi;
 *  - connect timeout, TCP keepalive and a dedicated writer thread (no network I/O on the UI thread);
 *  - every connection has a generation number, so late events from an old socket are ignored.
 */
final class NativeBridge {
    private static final int PA2_PORT = 19272;
    private static final Pattern DISCOVERY = Pattern.compile(
            "^(?:get|subr)\\s+\"?\\\\\\\\Node\\\\AT\\\\(Class_Name|Instance_Name|Software_Version)\"?\\s+\"?([^\"]*)\"?");

    private final MainActivity activity;
    private final WebView web;
    private final ExecutorService writer = Executors.newSingleThreadExecutor();
    private final ExecutorService worker = Executors.newCachedThreadPool();
    private volatile Socket socket;
    private volatile OutputStream out;
    private volatile int generation = 0;
    private final ConnectivityManager cm;
    private final ConnectivityManager.NetworkCallback wifiHold = new ConnectivityManager.NetworkCallback();

    NativeBridge(MainActivity activity, WebView web) {
        this.activity = activity;
        this.web = web;
        cm = (ConnectivityManager) activity.getSystemService(Context.CONNECTIVITY_SERVICE);
        cm.requestNetwork(new NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_WIFI).build(), wifiHold);
    }

    @JavascriptInterface
    public void post(String json) {
        try {
            JSONObject m = new JSONObject(json);
            String t = m.optString("t");
            if ("connect".equals(t)) connect(m.optString("host"), m.optInt("port", PA2_PORT));
            else if ("send".equals(t)) send(m.optString("line"));
            else if ("close".equals(t)) close("closed by app");
            else if ("discover".equals(t)) discover();
        } catch (JSONException ignored) {
        }
    }

    @JavascriptInterface
    public void keepScreenOn(boolean on) {
        activity.setKeepScreenOn(on);
    }

    @JavascriptInterface
    public String platform() {
        return "android " + Build.VERSION.RELEASE;
    }

    // ---------------- TCP ----------------
    private void connect(final String host, final int port) {
        closeQuietly();
        final int gen = ++generation;
        worker.execute(new Runnable() {
            public void run() {
                Socket s = new Socket();
                try {
                    Network wifi = wifiNetwork();
                    if (wifi != null) wifi.bindSocket(s);
                    s.setTcpNoDelay(true);
                    s.setKeepAlive(true);
                    s.connect(new InetSocketAddress(host, port), 6000);
                    if (gen != generation) { s.close(); return; }
                    socket = s;
                    out = s.getOutputStream();
                    emit(obj("t", "open"));
                    BufferedReader in = new BufferedReader(new InputStreamReader(s.getInputStream(), StandardCharsets.ISO_8859_1), 16384);
                    String line;
                    while ((line = in.readLine()) != null) {
                        if (gen != generation) continue; // hanging up: drain until the unit closes its side
                        if (!line.isEmpty()) emitLine(line);
                    }
                    if (gen == generation) closed("connection closed");
                } catch (IOException e) {
                    if (gen == generation) closed(e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage());
                } finally {
                    try { s.close(); } catch (IOException ignored) { }
                }
            }
        });
    }

    private void send(final String line) {
        final int gen = generation;
        writer.execute(new Runnable() {
            public void run() {
                OutputStream o = out;
                if (o == null || gen != generation) return;
                try {
                    o.write((line.replace("\r", "").replace("\n", "") + "\n").getBytes(StandardCharsets.ISO_8859_1));
                    o.flush();
                } catch (IOException e) {
                    closeQuietly();
                    closed(e.getMessage());
                }
            }
        });
    }

    // Runs on the writer thread, after every line the app queued before it (its unsubscribes).
    private void close(final String reason) {
        final int gen = generation;
        writer.execute(new Runnable() {
            public void run() {
                if (gen != generation) return; // a newer connection replaced this one
                boolean wasOpen = socket != null;
                generation++;
                closeQuietly();
                if (wasOpen) closed(reason);
            }
        });
    }

    // Hang up gently: send FIN and let the reader drain until the unit closes its side (closed for good after 2 s),
    // rather than resetting the connection under it.
    private void closeQuietly() {
        final Socket s = socket;
        socket = null;
        out = null;
        if (s == null) return;
        try { s.shutdownOutput(); } catch (IOException ignored) { }
        worker.execute(new Runnable() {
            public void run() {
                try { Thread.sleep(2000); } catch (InterruptedException ignored) { }
                try { s.close(); } catch (IOException ignored) { }
            }
        });
    }

    private void closed(String reason) {
        socket = null;
        out = null;
        emit(obj("t", "closed", "reason", reason == null ? "closed" : reason));
    }

    void shutdown() {
        generation++;
        cm.unregisterNetworkCallback(wifiHold);
        Socket s = socket;
        if (s != null) try { s.close(); } catch (IOException ignored) { }
        writer.shutdownNow();
        worker.shutdownNow();
    }

    // ---------------- discovery ----------------
    // Broadcasts, like the original app. Some phones and access points drop broadcasts, so if nothing answers
    // within 1.5 s it asks every address near the phone directly; that stays UDP, so it opens no control session.
    private void discover() {
        worker.execute(new Runnable() {
            public void run() {
                WifiManager wm = (WifiManager) activity.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
                WifiManager.MulticastLock lock = wm != null ? wm.createMulticastLock("pa2-discovery") : null;
                DatagramSocket ds = null;
                JSONArray addresses = new JSONArray();
                try {
                    if (lock != null) { lock.setReferenceCounted(false); lock.acquire(); }
                    ds = new DatagramSocket();
                    Network wifi = wifiNetwork();
                    if (wifi != null) wifi.bindSocket(ds);
                    ds.setBroadcast(true);
                    ds.setSoTimeout(300);
                    String[] queries = {
                            "get \\\\Node\\AT\\Class_Name", "get \\\\Node\\AT\\Instance_Name", "get \\\\Node\\AT\\Software_Version"};
                    Set<InetAddress> targets = new LinkedHashSet<>();
                    targets.add(InetAddress.getByName("255.255.255.255"));
                    List<InterfaceAddress> local = localAddresses();
                    for (InterfaceAddress ia : local) {
                        targets.add(ia.getBroadcast());
                        addresses.put(ia.getAddress().getHostAddress());
                    }
                    long start = System.currentTimeMillis();
                    long end = start + 3000;
                    boolean answered = false;
                    boolean direct = false;
                    long nextSend = 0;
                    int sends = 0;
                    byte[] buf = new byte[2048];
                    while (System.currentTimeMillis() < end) {
                        if (sends < 3 && System.currentTimeMillis() >= nextSend) {
                            for (InetAddress a : targets) for (String q : queries) {
                                ask(ds, a, q);
                            }
                            sends++;
                            nextSend = System.currentTimeMillis() + 800;
                        }
                        if (!answered && !direct && System.currentTimeMillis() >= start + 1500) {
                            direct = true;
                            for (InterfaceAddress ia : local) askNeighbours(ds, ia.getAddress().getAddress(), queries[0]);
                            end = System.currentTimeMillis() + 1500;
                        }
                        DatagramPacket p = new DatagramPacket(buf, buf.length);
                        try { ds.receive(p); } catch (SocketTimeoutException e) { continue; }
                        String ip = p.getAddress().getHostAddress();
                        String text = new String(p.getData(), 0, p.getLength(), StandardCharsets.ISO_8859_1);
                        for (String line : text.split("\\r?\\n")) {
                            Matcher m = DISCOVERY.matcher(line);
                            if (!m.find()) continue;
                            String key = m.group(1).equals("Class_Name") ? "model" : m.group(1).equals("Instance_Name") ? "name" : "version";
                            if (!answered && direct) for (String q : queries) ask(ds, p.getAddress(), q);
                            answered = true;
                            emit(obj("t", "device", "ip", ip, key, m.group(2), "via", direct ? "direct" : "broadcast"));
                        }
                    }
                } catch (IOException e) {
                    emit(obj("t", "error", "msg", "discovery: " + e.getMessage()));
                } finally {
                    if (ds != null) ds.close();
                    if (lock != null && lock.isHeld()) lock.release();
                    JSONObject done = obj("t", "discoverDone");
                    try { done.put("addresses", addresses); } catch (JSONException ignored) { }
                    emit(done);
                }
            }
        });
    }

    private static void ask(DatagramSocket ds, InetAddress to, String query) {
        byte[] b = (query + "\n").getBytes(StandardCharsets.ISO_8859_1);
        try { ds.send(new DatagramPacket(b, b.length, to, PA2_PORT)); } catch (IOException ignored) { }
    }

    /** Ask each address in the /24 around own. One query each: packets to unused addresses pile up and block the socket. */
    private static void askNeighbours(DatagramSocket ds, byte[] own, String query) throws IOException {
        for (int i = 1; i < 255; i++) {
            if (i != (own[3] & 255)) ask(ds, InetAddress.getByAddress(new byte[]{own[0], own[1], own[2], (byte) i}), query);
        }
    }

    /** The phone's own IPv4 addresses on local networks; mobile data has no broadcast address. */
    private static List<InterfaceAddress> localAddresses() {
        List<InterfaceAddress> out = new ArrayList<>();
        try {
            for (NetworkInterface ni : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!ni.isUp() || ni.isLoopback()) continue;
                for (InterfaceAddress ia : ni.getInterfaceAddresses()) {
                    if (ia.getAddress() instanceof Inet4Address && ia.getBroadcast() != null) out.add(ia);
                }
            }
        } catch (Exception ignored) {
        }
        return out;
    }

    /** The Wi-Fi (or Ethernet) network, even when Android considers it to have no internet. */
    private Network wifiNetwork() {
        for (Network n : cm.getAllNetworks()) {
            NetworkCapabilities c = cm.getNetworkCapabilities(n);
            // A VPN over Wi-Fi also reports the Wi-Fi transport, but can't reach the PA2.
            if (c != null && !c.hasTransport(NetworkCapabilities.TRANSPORT_VPN) && (c.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) || c.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET))) return n;
        }
        return null;
    }

    // ---------------- JS plumbing ----------------
    private static JSONObject obj(String... kv) {
        JSONObject o = new JSONObject();
        try { for (int i = 0; i + 1 < kv.length; i += 2) o.put(kv[i], kv[i + 1]); } catch (JSONException ignored) { }
        return o;
    }

    // Lines are batched (one evaluateJavascript per frame) so meter traffic can't flood the UI thread.
    private final java.util.ArrayList<String> pending = new java.util.ArrayList<>();
    private boolean flushScheduled = false;

    private void emitLine(String line) {
        synchronized (pending) {
            pending.add(line);
            if (pending.size() > 2000) pending.subList(0, 1000).clear();
            if (flushScheduled) return;
            flushScheduled = true;
        }
        web.postDelayed(new Runnable() {
            public void run() {
                org.json.JSONArray arr;
                synchronized (pending) {
                    arr = new org.json.JSONArray(pending);
                    pending.clear();
                    flushScheduled = false;
                }
                JSONObject o = new JSONObject();
                try { o.put("t", "lines"); o.put("lines", arr); } catch (JSONException ignored) { }
                web.evaluateJavascript("window.PA2NativeEmit && window.PA2NativeEmit(" + JSONObject.quote(o.toString()) + ")", null);
            }
        }, 16);
    }

    private void emit(JSONObject o) {
        final String js = "window.PA2NativeEmit && window.PA2NativeEmit(" + JSONObject.quote(o.toString()) + ")";
        web.postDelayed(new Runnable() {
            public void run() { web.evaluateJavascript(js, null); }
        }, 20);
    }
}
