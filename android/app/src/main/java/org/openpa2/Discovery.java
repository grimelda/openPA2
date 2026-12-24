package org.openpa2;

import java.io.IOException;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.InetAddress;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Finds PA2 units over UDP. Plain Java without Android classes, so test/discovery.test.mjs can run it.
 *
 * It broadcasts like the original app. Some phones and access points drop broadcasts, so if nothing has
 * answered after BROADCAST_MS it asks every address in the subnet directly. That stays UDP on purpose:
 * no control session is opened on a unit that may be in use.
 */
final class Discovery {
    static final long BROADCAST_MS = 1500;
    static final long TOTAL_MS = 4500;
    private static final int MIN_SWEEP_PREFIX = 24; // larger networks: only the /24 around the phone
    private static final String CLASS_NAME = "get \\\\Node\\AT\\Class_Name";
    private static final String[] QUERIES = {
            CLASS_NAME, "get \\\\Node\\AT\\Instance_Name", "get \\\\Node\\AT\\Software_Version"};
    private static final Pattern REPLY = Pattern.compile(
            "^(?:get|subr)\\s+\"?\\\\\\\\Node\\\\AT\\\\(Class_Name|Instance_Name|Software_Version)\"?\\s+\"?([^\"]*)\"?");

    /** One local IPv4 network, with a socket that sends into it. */
    static final class Link {
        final DatagramSocket socket;
        final byte[] address;
        final int prefix;

        Link(DatagramSocket socket, InetAddress address, int prefix) {
            this.socket = socket;
            this.address = address.getAddress();
            this.prefix = prefix;
        }
    }

    interface Listener {
        void found(String ip, String key, String value);
    }

    private final int port;
    private final Listener listener;
    private final Set<String> answered = new HashSet<>();
    private final Set<String> reported = new HashSet<>();

    Discovery(int port, Listener listener) {
        this.port = port;
        this.listener = listener;
    }

    /** Blocks until the search is over. lastHost is the unit used last time, or null. */
    void run(List<Link> links, String lastHost) throws IOException {
        for (Link l : links) {
            l.socket.setBroadcast(true);
            l.socket.setSoTimeout(40);
        }
        InetAddress last = literal(lastHost);
        long start = System.nanoTime();
        int rounds = 0;
        boolean swept = false;
        while (true) {
            long t = (System.nanoTime() - start) / 1000000;
            if (t >= TOTAL_MS || (!answered.isEmpty() && t >= 3000)) return;
            if (rounds < 3 && t >= rounds * 700L) {
                rounds++;
                for (Link l : links) {
                    ask(l, InetAddress.getByAddress(new byte[]{-1, -1, -1, -1}), QUERIES);
                    ask(l, broadcast(l.address, l.prefix), QUERIES);
                    if (last != null) ask(l, last, QUERIES);
                }
            }
            if (!swept && t >= BROADCAST_MS && answered.isEmpty()) {
                swept = true;
                for (Link l : links) sweep(l);
            }
            for (Link l : links) receive(l);
        }
    }

    private void sweep(Link l) throws IOException {
        int prefix = Math.max(l.prefix, MIN_SWEEP_PREFIX);
        int own = toInt(l.address);
        int mask = mask(prefix);
        int first = (own & mask) + 1;
        int last = (own | ~mask) - 1;
        for (int a = first; a <= last; a++) {
            if (a == own) continue;
            ask(l, InetAddress.getByAddress(toBytes(a)), CLASS_NAME);
            // Paced: a burst of 254 address lookups overflows the phone's queue and loses packets.
            if ((a & 7) == 0) receive(l);
        }
    }

    private void ask(Link l, InetAddress to, String... queries) {
        for (String q : queries) {
            byte[] b = (q + "\n").getBytes(StandardCharsets.ISO_8859_1);
            try { l.socket.send(new DatagramPacket(b, b.length, to, port)); } catch (IOException ignored) { }
        }
    }

    /** Handles every reply that is waiting; returns once none came for the socket's timeout. */
    private void receive(Link l) {
        byte[] buf = new byte[2048];
        for (int i = 0; i < 64; i++) {
            DatagramPacket p = new DatagramPacket(buf, buf.length);
            try {
                l.socket.receive(p);
            } catch (SocketTimeoutException e) {
                return;
            } catch (IOException e) {
                continue; // e.g. "port unreachable" from another host
            }
            String ip = p.getAddress().getHostAddress();
            String text = new String(p.getData(), 0, p.getLength(), StandardCharsets.ISO_8859_1);
            for (String line : text.split("\\r?\\n")) {
                Matcher m = REPLY.matcher(line);
                if (!m.find()) continue;
                if (answered.add(ip)) ask(l, p.getAddress(), QUERIES); // the sweep only asked for the class name
                String key = m.group(1).equals("Class_Name") ? "model" : m.group(1).equals("Instance_Name") ? "name" : "version";
                if (reported.add(ip + " " + key)) listener.found(ip, key, m.group(2));
            }
        }
    }

    // ---------------- addresses ----------------
    /** An IPv4 address typed as numbers, or null; never does a DNS lookup. */
    static InetAddress literal(String host) {
        if (host == null || !host.matches("\\d{1,3}(\\.\\d{1,3}){3}")) return null;
        try { return InetAddress.getByName(host); } catch (IOException e) { return null; }
    }

    static boolean sameSubnet(byte[] a, byte[] b, int prefix) {
        return a.length == 4 && b.length == 4 && ((toInt(a) ^ toInt(b)) & mask(prefix)) == 0;
    }

    static InetAddress broadcast(byte[] address, int prefix) throws IOException {
        return InetAddress.getByAddress(toBytes(toInt(address) | ~mask(prefix)));
    }

    private static int mask(int prefix) {
        return prefix <= 0 ? 0 : -1 << (32 - prefix);
    }

    private static int toInt(byte[] b) {
        return (b[0] & 255) << 24 | (b[1] & 255) << 16 | (b[2] & 255) << 8 | (b[3] & 255);
    }

    private static byte[] toBytes(int i) {
        return new byte[]{(byte) (i >> 24), (byte) (i >> 16), (byte) (i >> 8), (byte) i};
    }
}
