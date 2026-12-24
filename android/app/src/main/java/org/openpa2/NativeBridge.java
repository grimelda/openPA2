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
            else if ("ftp".equals(t)) ftp(m);
            else if ("saveFile".equals(t)) saveFile(m.optString("name"), m.optString("text"), m.optBoolean("share", false));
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

    // ---------------- FTP (preset files) ----------------
    // The official app moves preset files with FTP (port 21). Minimal passive-mode client: LIST or RETR one
    // path, binary. Replies {t:"ftp", id, ok, data (base64), log (control-channel transcript), error}.
    private void ftp(final JSONObject m) {
        worker.execute(new Runnable() {
            public void run() {
                StringBuilder log = new StringBuilder();
                JSONObject r = new JSONObject();
                Socket c = new Socket();
                try {
                    r.put("t", "ftp");
                    r.put("id", m.optString("id"));
                    Network wifi = wifiNetwork();
                    if (wifi != null) wifi.bindSocket(c);
                    String host = m.optString("host");
                    c.connect(new InetSocketAddress(host, m.optInt("port", 21)), 6000);
                    c.setSoTimeout(8000);
                    BufferedReader in = new BufferedReader(new InputStreamReader(c.getInputStream(), StandardCharsets.ISO_8859_1));
                    OutputStream o = c.getOutputStream();
                    ftpReply(in, log);
                    ftpCmd(o, in, log, "USER " + m.optString("user"));
                    ftpCmd(o, in, log, "PASS " + m.optString("pass"));
                    ftpCmd(o, in, log, "TYPE I");
                    String pasv = ftpCmd(o, in, log, "PASV");
                    Matcher pm = Pattern.compile("(\\d+),(\\d+),(\\d+),(\\d+),(\\d+),(\\d+)").matcher(pasv);
                    if (!pm.find()) throw new IOException("no PASV address in: " + pasv);
                    int dport = Integer.parseInt(pm.group(5)) * 256 + Integer.parseInt(pm.group(6));
                    Socket d = new Socket();
                    if (wifi != null) wifi.bindSocket(d);
                    d.connect(new InetSocketAddress(host, dport), 6000); // the unit's own address, whatever PASV says
                    d.setSoTimeout(8000);
                    String op = m.optString("op");
                    String path = m.optString("path");
                    java.io.ByteArrayOutputStream buf = new java.io.ByteArrayOutputStream();
                    if ("put".equals(op)) {
                        // Upload: STOR, write the bytes on the data connection, close it, read 226.
                        byte[] data = android.util.Base64.decode(m.optString("data"), android.util.Base64.DEFAULT);
                        String rep = ftpCmd(o, in, log, "STOR " + path);
                        if (rep.startsWith("1")) {
                            OutputStream dout = d.getOutputStream();
                            dout.write(data);
                            dout.flush();
                            d.close();
                            r.put("ok", ftpReply(in, log).startsWith("2"));
                        } else {
                            d.close();
                            r.put("ok", false);
                        }
                        r.put("size", data.length);
                        try { ftpCmd(o, in, log, "QUIT"); } catch (IOException ignored) { }
                        return;
                    }
                    String reply = ftpCmd(o, in, log, ("list".equals(op) ? "LIST " : "nlst".equals(op) ? "NLST " : "RETR ") + path);
                    if (reply.startsWith("1")) {
                        java.io.InputStream di = d.getInputStream();
                        byte[] b = new byte[8192];
                        int n;
                        while ((n = di.read(b)) > 0) { buf.write(b, 0, n); if (buf.size() > 4 * 1024 * 1024) break; }
                        d.close();
                        String done = ftpReply(in, log);
                        r.put("ok", done.startsWith("2"));
                    } else {
                        d.close();
                        r.put("ok", false);
                    }
                    r.put("data", android.util.Base64.encodeToString(buf.toByteArray(), android.util.Base64.NO_WRAP));
                    r.put("size", buf.size());
                    try { ftpCmd(o, in, log, "QUIT"); } catch (IOException ignored) { }
                } catch (Exception e) {
                    try { r.put("ok", false); r.put("error", String.valueOf(e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage())); } catch (JSONException ignored) { }
                } finally {
                    try { c.close(); } catch (IOException ignored) { }
                    try { r.put("log", log.toString()); } catch (JSONException ignored) { }
                    emit(r);
                }
            }
        });
    }

    private static String ftpCmd(OutputStream o, BufferedReader in, StringBuilder log, String cmd) throws IOException {
        log.append("> ").append(cmd.startsWith("PASS ") ? "PASS ***" : cmd).append('\n');
        o.write((cmd + "\r\n").getBytes(StandardCharsets.ISO_8859_1));
        o.flush();
        return ftpReply(in, log);
    }

    /** One FTP reply, multi-line ("123-" … "123 ") included; returns its last line. */
    private static String ftpReply(BufferedReader in, StringBuilder log) throws IOException {
        String line = in.readLine();
        if (line == null) throw new IOException("FTP connection closed");
        log.append("< ").append(line).append('\n');
        if (line.length() >= 4 && line.charAt(3) == '-') {
            String code = line.substring(0, 3);
            while ((line = in.readLine()) != null) {
                log.append("< ").append(line).append('\n');
                if (line.startsWith(code + " ")) break;
            }
            if (line == null) throw new IOException("FTP connection closed");
        }
        return line;
    }

    // ---------------- save / share a text report ----------------
    // Writes to Downloads (Android 10+, no permission needed) and optionally opens the share sheet for it.
    private void saveFile(final String name, final String text, final boolean share) {
        worker.execute(new Runnable() {
            public void run() {
                JSONObject r = new JSONObject();
                try {
                    r.put("t", "saved");
                    r.put("name", name);
                    android.net.Uri uri = null;
                    if (Build.VERSION.SDK_INT >= 29) {
                        android.content.ContentValues v = new android.content.ContentValues();
                        v.put(android.provider.MediaStore.MediaColumns.DISPLAY_NAME, name);
                        v.put(android.provider.MediaStore.MediaColumns.MIME_TYPE, "text/plain");
                        v.put(android.provider.MediaStore.MediaColumns.RELATIVE_PATH, android.os.Environment.DIRECTORY_DOWNLOADS);
                        uri = activity.getContentResolver().insert(android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
                        if (uri != null) {
                            OutputStream os = activity.getContentResolver().openOutputStream(uri);
                            os.write(text.getBytes(StandardCharsets.UTF_8));
                            os.close();
                        }
                    }
                    r.put("ok", uri != null);
                    r.put("where", uri != null ? "Downloads/" + name : "");
                    final android.net.Uri shareUri = uri;
                    if (share) activity.runOnUiThread(new Runnable() {
                        public void run() {
                            android.content.Intent i = new android.content.Intent(android.content.Intent.ACTION_SEND);
                            i.setType("text/plain");
                            i.putExtra(android.content.Intent.EXTRA_SUBJECT, name);
                            if (shareUri != null) {
                                i.putExtra(android.content.Intent.EXTRA_STREAM, shareUri);
                                i.addFlags(android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION);
                            } else {
                                i.putExtra(android.content.Intent.EXTRA_TEXT, text.length() > 400000 ? text.substring(0, 400000) : text);
                            }
                            try { activity.startActivity(android.content.Intent.createChooser(i, name)); } catch (Exception ignored) { }
                        }
                    });
                } catch (Exception e) {
                    try { r.put("ok", false); r.put("error", String.valueOf(e.getMessage())); } catch (JSONException ignored) { }
                }
                emit(r);
            }
        });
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
