package io.modularmonolith.common;

import java.net.InetAddress;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

/**
 * Resolves the real client address behind the gateway. X-Forwarded-For is read only when the connection comes
 * from a trusted proxy, and entries are taken from the right until the first untrusted one, so a client cannot
 * choose its own address (and rate-limit bucket) by sending the header itself. Loopback is always trusted;
 * {@code ForwardedHeaders__TrustedProxies} adds comma-separated IPs or CIDR ranges.
 */
public final class TrustedProxies {
    private record Network(byte[] address, int prefix) {
        boolean contains(byte[] candidate) {
            if (candidate.length != address.length) {
                return false;
            }
            int fullBytes = prefix / 8;
            if (!Arrays.equals(candidate, 0, fullBytes, address, 0, fullBytes)) {
                return false;
            }
            int remainingBits = prefix % 8;
            if (remainingBits == 0) {
                return true;
            }
            int mask = (0xFF << (8 - remainingBits)) & 0xFF;
            return (candidate[fullBytes] & mask) == (address[fullBytes] & mask);
        }
    }

    private static final List<Network> LOOPBACK = List.of(
            new Network(new byte[] {127, 0, 0, 0}, 8),
            new Network(new byte[] {0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1}, 128));

    private final List<Network> networks;

    private TrustedProxies(List<Network> networks) {
        this.networks = List.copyOf(networks);
    }

    public static TrustedProxies loopbackOnly() {
        return new TrustedProxies(LOOPBACK);
    }

    /** Reads comma-separated IPs or CIDR ranges; loopback is always trusted. */
    public static TrustedProxies parse(String value) {
        List<Network> networks = new ArrayList<>(LOOPBACK);
        for (String raw : (value == null ? "" : value).split(",")) {
            String entry = raw.trim();
            if (entry.isEmpty()) {
                continue;
            }
            int slash = entry.indexOf('/');
            byte[] address = parseAddress(slash < 0 ? entry : entry.substring(0, slash));
            Integer prefix = address == null ? null
                    : slash < 0 ? Integer.valueOf(address.length * 8) : parsePrefix(entry.substring(slash + 1));
            if (address == null || prefix == null || prefix > address.length * 8) {
                throw new IllegalStateException(
                        "ForwardedHeaders__TrustedProxies: '" + entry + "' is not an IP address or CIDR range.");
            }
            networks.add(new Network(address, prefix));
        }
        return new TrustedProxies(networks);
    }

    private static Integer parsePrefix(String raw) {
        try {
            int prefix = Integer.parseInt(raw.trim());
            return prefix < 0 ? null : prefix;
        } catch (NumberFormatException e) {
            return null;
        }
    }

    /** The address bytes of an IP literal ({@code ::ffff:10.0.0.1} is {@code 10.0.0.1}), or null; never DNS. */
    static byte[] parseAddress(String raw) {
        String literal = raw == null ? "" : raw.trim();
        if (literal.isEmpty()) {
            return null;
        }
        try {
            byte[] bytes = InetAddress.ofLiteral(literal).getAddress();
            if (bytes.length == 16 && isIpv4Mapped(bytes)) {
                return Arrays.copyOfRange(bytes, 12, 16);
            }
            return bytes;
        } catch (IllegalArgumentException e) {
            return null;
        }
    }

    private static boolean isIpv4Mapped(byte[] bytes) {
        for (int i = 0; i < 10; i++) {
            if (bytes[i] != 0) {
                return false;
            }
        }
        return bytes[10] == (byte) 0xFF && bytes[11] == (byte) 0xFF;
    }

    private boolean trusts(byte[] address) {
        return networks.stream().anyMatch(n -> n.contains(address));
    }

    private static String format(byte[] address) {
        try {
            return InetAddress.getByAddress(address).getHostAddress();
        } catch (java.net.UnknownHostException e) {
            throw new IllegalArgumentException(e);
        }
    }

    /** The address of the client that made the request. */
    public String clientIp(String peer, String forwardedFor) {
        byte[] client = parseAddress(peer);
        if (client == null) {
            return peer == null ? "unknown" : peer;
        }
        if (!trusts(client)) {
            return format(client);
        }
        String[] hops = (forwardedFor == null ? "" : forwardedFor).split(",");
        for (int i = hops.length - 1; i >= 0; i--) {
            byte[] hop = parseAddress(hops[i]);
            if (hop == null) {
                break;
            }
            client = hop;
            if (!trusts(client)) {
                break;
            }
        }
        return format(client);
    }
}
