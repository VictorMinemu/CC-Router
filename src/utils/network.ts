import os from "os";

/** Return non-internal IPv4 addresses, plus IPv6 when the listener supports it. */
export function getLocalIPs(includeIPv6 = false): string[] {
  const interfaces = os.networkInterfaces();
  const ips: string[] = [];
  for (const addrs of Object.values(interfaces)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (!addr.internal && (addr.family === "IPv4" || includeIPv6 && addr.family === "IPv6")) {
        ips.push(addr.address);
      }
    }
  }
  return ips;
}
