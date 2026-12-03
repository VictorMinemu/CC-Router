import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import { join } from "node:path";
import { ensureConfigDir } from "../config/manager.js";
import { CONFIG_DIR } from "../config/paths.js";
import { isProcessAlive } from "../daemon/pid.js";
import { getLocalIPs } from "./network.js";

const local = new BlockList();
local.addSubnet("10.0.0.0", 8);
local.addSubnet("100.64.0.0", 10);
local.addSubnet("169.254.0.0", 16);
local.addSubnet("172.16.0.0", 12);
local.addSubnet("192.168.0.0", 16);
local.addSubnet("fc00::", 7, "ipv6");
local.addSubnet("fe80::", 10, "ipv6");

const linkPath = (port: number) => join(CONFIG_DIR, `status-${port}.json`);

export function configuredStatusOrigin(value?: string): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return undefined;
    if (url.pathname !== "/" && url.pathname !== "/cc-router/status") return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

export function statusLink(
  host: string,
  port: number,
  token: string,
  publicOrigin?: string,
  addresses = getLocalIPs(host === "::"),
): string {
  let address = host;
  if (host === "0.0.0.0" || host === "::") {
    const candidates = addresses.filter(ip => !ip.includes("%") && (host === "::" || isIP(ip) === 4));
    address = candidates.find(ip => !local.check(ip, isIP(ip) === 6 ? "ipv6" : "ipv4")) ?? candidates[0] ?? "localhost";
  } else if (host === "127.0.0.1" || host === "::1") {
    address = "localhost";
  }

  const authority = isIP(address) === 6 ? `[${address}]` : address;
  const url = new URL("/cc-router/status", publicOrigin ?? `http://${authority}:${port}`);
  url.hash = new URLSearchParams({ token }).toString();
  return url.href;
}

/** Daemon and service logs only advertise the local command that reads this file. */
export function saveStatusLink(port: number, url: string): void {
  ensureConfigDir();
  const path = linkPath(port);
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify({ pid: process.pid, url }) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function readStatusLink(port: number): string | undefined {
  try {
    const { pid, url } = JSON.parse(readFileSync(linkPath(port), "utf8")) as { pid: number; url: string };
    if (Number.isSafeInteger(pid) && pid > 0 && typeof url === "string" && isProcessAlive(pid)) return url;
  } catch {
    // The router has not published a link for this port.
  }
  return undefined;
}
