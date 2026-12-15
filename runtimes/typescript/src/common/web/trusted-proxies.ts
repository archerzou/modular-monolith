import { BlockList, isIP } from "node:net";

/** `::ffff:10.0.0.1` and `10.0.0.1` are the same client. */
function unmap(address: string): string {
  const lower = address.trim().toLowerCase();
  return lower.startsWith("::ffff:") && isIP(lower.slice(7)) === 4 ? lower.slice(7) : lower;
}

function family(address: string): "ipv4" | "ipv6" | null {
  const version = isIP(address);
  return version === 4 ? "ipv4" : version === 6 ? "ipv6" : null;
}

/**
 * Resolves the real client address behind the gateway. X-Forwarded-For is read only when the connection
 * comes from a trusted proxy, and entries are taken from the right until the first untrusted one, so a
 * client cannot choose its own address (and rate-limit bucket) by sending the header itself.
 */
export class TrustedProxies {
  private readonly trusted = new BlockList();

  private constructor() {
    this.trusted.addSubnet("127.0.0.0", 8, "ipv4");
    this.trusted.addAddress("::1", "ipv6");
  }

  /** Reads comma-separated IPs or CIDR ranges; loopback is always trusted. */
  public static parse(value: string | undefined): TrustedProxies {
    const proxies = new TrustedProxies();
    for (const raw of (value ?? "").split(",")) {
      const entry = raw.trim();
      if (entry.length === 0) {
        continue;
      }
      const [rawAddress = "", rawPrefix] = entry.split("/", 2);
      const address = unmap(rawAddress);
      const type = family(address);
      const maxPrefix = type === "ipv4" ? 32 : 128;
      const prefix = rawPrefix === undefined ? maxPrefix : Number(rawPrefix);
      if (type === null || !Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) {
        throw new Error(`ForwardedHeaders__TrustedProxies: '${entry}' is not an IP address or CIDR range.`);
      }
      proxies.trusted.addSubnet(address, prefix, type);
    }
    return proxies;
  }

  private trusts(address: string): boolean {
    const type = family(address);
    return type !== null && this.trusted.check(address, type);
  }

  /** The address of the client that made the request. */
  public clientIp(peer: string, forwardedFor: string | undefined): string {
    let client = unmap(peer);
    if (!this.trusts(client)) {
      return client;
    }
    const hops = (forwardedFor ?? "").split(",");
    for (let i = hops.length - 1; i >= 0; i--) {
      const hop = unmap(hops[i] ?? "");
      if (family(hop) === null) {
        break;
      }
      client = hop;
      if (!this.trusts(client)) {
        break;
      }
    }
    return client;
  }
}
