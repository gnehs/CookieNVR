import { describe, expect, test } from "bun:test";
import type { NetworkInterfaceInfo } from "node:os";
import { chooseHapBind, defaultRouteInterfaces } from "./interfaces.ts";

// An Unraid host with host networking: LAN on br0, a compose network, docker0 and a veth.
const UNRAID_ROUTES = [
  "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT",
  "br0\t00000000\t01537B0A\t0003\t0\t0\t0\t00000000\t0\t0\t0",
  "br0\t00537B0A\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0",
  "br-1a2b3c4d5e6f\t000014AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0",
  "docker0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0",
  "",
].join("\n");

const ipv4 = (address: string): NetworkInterfaceInfo =>
  ({ address, netmask: "255.255.255.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: null }) as NetworkInterfaceInfo;

const UNRAID_NICS = {
  lo: [{ ...ipv4("127.0.0.1"), internal: true }],
  br0: [ipv4("10.123.83.13")],
  "br-1a2b3c4d5e6f": [ipv4("172.20.0.1")],
  docker0: [ipv4("172.17.0.1")],
};

describe("defaultRouteInterfaces", () => {
  test("keeps only the default route, lowest metric first", () => {
    expect(defaultRouteInterfaces(UNRAID_ROUTES)).toEqual(["br0"]);
    const twoUplinks = [
      "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask",
      "wlan0\t00000000\t0101A8C0\t0003\t0\t0\t600\t00000000",
      "eth0\t00000000\t0100000A\t0003\t0\t0\t100\t00000000",
    ].join("\n");
    expect(defaultRouteInterfaces(twoUplinks)).toEqual(["eth0", "wlan0"]);
  });

  test("ignores a default route that is down", () => {
    expect(defaultRouteInterfaces("header\neth0\t00000000\t0100000A\t0002\t0\t0\t0\t00000000")).toEqual([]);
  });
});

describe("chooseHapBind", () => {
  test("binds to the LAN interface, not the Docker bridges", () => {
    expect(chooseHapBind(undefined, () => UNRAID_ROUTES, UNRAID_NICS).bind).toEqual(["br0"]);
  });

  test("HOMEKIT_INTERFACES overrides the route table", () => {
    expect(chooseHapBind(" eth1, 10.0.0.2 ", () => UNRAID_ROUTES, UNRAID_NICS).bind).toEqual(["eth1", "10.0.0.2"]);
  });

  test("leaves HAP unrestricted without a route table or a usable default route", () => {
    expect(chooseHapBind(undefined, () => null, UNRAID_NICS).bind).toBeUndefined();
    expect(chooseHapBind(undefined, () => UNRAID_ROUTES, { lo: UNRAID_NICS.lo }).bind).toBeUndefined();
  });
});
