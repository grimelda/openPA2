package org.openpa2;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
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
import java.net.DatagramSocket;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Native side of the transport: one TCP connection to the PA2 (port 19272) plus UDP discovery.
 * Speaks the same JSON messages as bridge/pa2-bridge.mjs (see PROTOCOL.md, "Bridge messages").
 *
 * Stability fixes over the original app:
 *  - sockets are bound to the Wi-Fi network, so a PA2 router without internet doesn't make Android
 *    send the traffic over mobile data instead;
 *  - the app asks Android for Wi-Fi while it is open, because Android drops a Wi-Fi network without
 *    internet when mobile data works and no app has asked for that Wi-Fi;
 *  - connect timeout, TCP keepalive and a dedicated writer thread (no network I/O on the UI thread);
 *  - every connection has a generation number, so late events from an old socket are ignored.
 */
final class NativeBridge {
    private static final int PA2_PORT = 19272;

    private final MainActivity activity;
    private final WebView web;
    private final ExecutorService writer = Executors.newSingleThreadExecutor();
    private final ExecutorService worker = Executors.newCachedThreadPool();
    private volatile Socket socket;
    private volatile OutputStream out;
    private volatile int generation = 0;
    private final ConnectivityManager cm;
    private final ConnectivityManager.NetworkCallback wifiHold = new ConnectivityManager.NetworkCallback() {
        @Override
        public void onAvailable(Network network) { emit(obj("t", "network")); }
    };

    NativeBridge(MainActivity activity, WebView web) {
        this.activity = activity;
        this.cm = (ConnectivityManager) activity.getSystemService(Context.CONNECTIVITY_SERVICE);
        this.web = web;
        holdWifi();
    }

    @JavascriptInterface
    public void post(String json) {
        try {
            JSONObject m = new JSONObject(json);
            String t = m.optString("t");
            if ("connect".equals(t)) connect(m.optString("host"), m.optInt("port", PA2_PORT));
            else if ("send".equals(t)) send(m.optString("line"));
            else if ("close".equals(t)) close("closed by app");
            else if ("discover".equals(t)) discover(m.optString("host"));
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
                    Network n = networkFor(host);
                    // Refused when a VPN doesn't allow going around it; the VPN may still let local traffic through.
                    if (n != null) try { n.bindSocket(s); } catch (IOException e) { s.close(); s = new Socket(); }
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
        try { if (cm != null) cm.unregisterNetworkCallback(wifiHold); } catch (RuntimeException ignored) { }
        Socket s = socket;
        if (s != null) try { s.close(); } catch (IOException ignored) { }
        writer.shutdownNow();
        worker.shutdownNow();
    }

    // ---------------- discovery ----------------
    // Ends with {t:"discoverDone", addresses:["192.168.1.23/24"], vpn, error?}, so the app can say why nothing was found.
    private void discover(final String lastHost) {
        worker.execute(new Runnable() {
            public void run() {
                WifiManager wm = (WifiManager) activity.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
                WifiManager.MulticastLock lock = wm != null ? wm.createMulticastLock("pa2-discovery") : null;
                List<Discovery.Link> links = new ArrayList<>();
                JSONArray addresses = new JSONArray();
                String error = null;
                try {
                    if (lock != null) { lock.setReferenceCounted(false); lock.acquire(); }
                    for (LocalNet ln : localNets()) {
                        addresses.put(ln.address.getHostAddress() + "/" + ln.prefix);
                        DatagramSocket ds = new DatagramSocket();
                        if (ln.network != null) try {
                            ln.network.bindSocket(ds);
                        } catch (IOException e) { // see connect()
                            error = e.getMessage();
                            ds.close();
                            ds = new DatagramSocket();
                        }
                        links.add(new Discovery.Link(ds, ln.address, ln.prefix));
                    }
                    if (!links.isEmpty()) new Discovery(PA2_PORT, new Discovery.Listener() {
                        public void found(String ip, String key, String value) {
                            emit(obj("t", "device", "ip", ip, key, value));
                        }
                    }).run(links, lastHost);
                } catch (IOException | RuntimeException e) {
                    error = String.valueOf(e.getMessage());
                } finally {
                    for (Discovery.Link l : links) l.socket.close();
                    if (lock != null && lock.isHeld()) lock.release();
                    JSONObject done = obj("t", "discoverDone");
                    try {
                        done.put("addresses", addresses);
                        done.put("vpn", vpnActive());
                        if (error != null) done.put("error", error);
                    } catch (JSONException ignored) { }
                    emit(done);
                }
            }
        });
    }

    // ---------------- networks ----------------
    /** A local IPv4 network the phone is on. network is null for one Android doesn't list, such as the phone's own hotspot. */
    private static final class LocalNet {
        final Network network;
        final InetAddress address;
        final int prefix;

        LocalNet(Network network, InetAddress address, int prefix) {
            this.network = network;
            this.address = address;
            this.prefix = prefix;
        }
    }

    /** Ask for Wi-Fi, with or without internet, for as long as the app is open. */
    private void holdWifi() {
        if (cm == null) return;
        try {
            cm.requestNetwork(new NetworkRequest.Builder()
                    .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
                    .removeCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                    .build(), wifiHold);
        } catch (RuntimeException ignored) { // the app still works on a Wi-Fi network that Android keeps by itself
        }
    }

    /** Wi-Fi and Ethernet networks. A VPN over Wi-Fi also reports the Wi-Fi transport, but can't reach the PA2. */
    private List<Network> lanNetworks() {
        List<Network> out = new ArrayList<>();
        if (cm == null) return out;
        for (Network n : cm.getAllNetworks()) {
            NetworkCapabilities c = cm.getNetworkCapabilities(n);
            if (c == null || c.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) continue;
            if (c.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) || c.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) out.add(n);
        }
        return out;
    }

    private boolean vpnActive() {
        if (cm == null) return false;
        for (Network n : cm.getAllNetworks()) {
            NetworkCapabilities c = cm.getNetworkCapabilities(n);
            if (c != null && c.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) return true;
        }
        return false;
    }

    private List<LocalNet> localNets() {
        List<LocalNet> out = new ArrayList<>();
        Set<String> listed = new HashSet<>();
        for (Network n : lanNetworks()) {
            LinkProperties lp = cm.getLinkProperties(n);
            if (lp == null) continue;
            for (LinkAddress la : lp.getLinkAddresses()) {
                if (!(la.getAddress() instanceof Inet4Address)) continue;
                listed.add(la.getAddress().getHostAddress());
                out.add(new LocalNet(n, la.getAddress(), la.getPrefixLength()));
            }
        }
        try {
            for (NetworkInterface ni : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!ni.isUp() || ni.isLoopback() || ni.isPointToPoint()) continue;
                for (InterfaceAddress ia : ni.getInterfaceAddresses()) {
                    // Mobile data has no broadcast address, so this leaves hotspot and similar interfaces.
                    if (!(ia.getAddress() instanceof Inet4Address) || ia.getBroadcast() == null) continue;
                    if (listed.add(ia.getAddress().getHostAddress())) out.add(new LocalNet(null, ia.getAddress(), ia.getNetworkPrefixLength()));
                }
            }
        } catch (IOException | RuntimeException ignored) { // some phones refuse the list; the networks above are enough
        }
        return out;
    }

    /** The network to reach host through: the one whose subnet it is in, else Wi-Fi or Ethernet, else Android's choice. */
    private Network networkFor(String host) {
        InetAddress a = Discovery.literal(host);
        if (a != null) for (LocalNet ln : localNets()) {
            if (Discovery.sameSubnet(a.getAddress(), ln.address.getAddress(), ln.prefix)) return ln.network;
        }
        return wifiNetwork();
    }

    /** The Wi-Fi (or Ethernet) network, even when Android considers it to have no internet. */
    private Network wifiNetwork() {
        List<Network> l = lanNetworks();
        return l.isEmpty() ? null : l.get(0);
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
