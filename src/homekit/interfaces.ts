/**
 * Which network interfaces the HomeKit accessories advertise and listen on.
 *
 * Left alone, ciao (HAP-NodeJS's mDNS) answers on every IPv4 interface, and on Linux a socket joined
 * on one interface still receives queries from all of them. With host networking that includes Docker
 * bridges, so the iPhone is told the accessory lives at e.g. 172.20.0.1, a cache-flush record that
 * replaces the LAN address, and adding the accessory hangs at "Connecting". Restricting HAP to the
 * interfaces that carry the default route keeps those bridges out.
 */
import { readFileSync } from "node:fs";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";

const RTF_UP = 0x1;

/** Interfaces with an IPv4 default route in `/proc/net/route` text, lowest metric first. */
export function defaultRouteInterfaces(routeTable: string): string[] {
  const routes: { name: string; metric: number }[] = [];
  for (const line of routeTable.split("\n").slice(1)) {
    const [name, destination, , flags, , , metric, mask] = line.trim().split(/\s+/);
    if (!name || destination !== "00000000" || mask !== "00000000") continue;
    if ((parseInt(flags ?? "0", 16) & RTF_UP) === 0) continue;
    routes.push({ name, metric: Number(metric) || 0 });
  }
  routes.sort((a, b) => a.metric - b.metric);
  return [...new Set(routes.map((r) => r.name))];
}

export interface HapBind {
  /** Passed to HAP-NodeJS `publish({ bind })`; undefined keeps its default of every interface. */
  bind: string[] | undefined;
  /** For the worker log. */
  reason: string;
}

/**
 * `HOMEKIT_INTERFACES` (comma-separated interface names or addresses) wins; otherwise the default
 * route's interfaces that hold an IPv4 address. Without a route table (not Linux) nothing is restricted.
 */
export function chooseHapBind(
  override: string | undefined,
  readRouteTable: () => string | null,
  nics: NodeJS.Dict<NetworkInterfaceInfo[]>,
): HapBind {
  const listed = (override ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (listed.length) return { bind: listed, reason: `HOMEKIT_INTERFACES=${listed.join(",")}` };
  const table = readRouteTable();
  if (table === null) return { bind: undefined, reason: "no /proc/net/route, using every interface" };
  const withIpv4 = defaultRouteInterfaces(table).filter((name) => nics[name]?.some((a) => a.family === "IPv4" && !a.internal));
  if (!withIpv4.length) return { bind: undefined, reason: "no default route with an IPv4 address, using every interface" };
  return { bind: withIpv4, reason: `${withIpv4.join(",")} (default route)` };
}

export function hapBindFromSystem(): HapBind {
  return chooseHapBind(
    process.env.HOMEKIT_INTERFACES,
    () => {
      try {
        return readFileSync("/proc/net/route", "utf8");
      } catch {
        return null;
      }
    },
    networkInterfaces(),
  );
}
