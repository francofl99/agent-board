import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";
import {
  _resetVpnSwitchLockForTests,
  buildVpnFleetState,
  getNodeVpnState,
  orchestrateVpnSwitch,
  parseHelperShowOutput,
  parseLinuxStatusOutput,
  parseVpnAction,
  runNodeVpnAction,
  VpnActionError,
  type NodeVpnState,
  type VpnHostEntry,
} from "./vpn.js";

function makeNodeState(partial: Partial<NodeVpnState> = {}): NodeVpnState {
  return {
    available: true,
    connected: false,
    iface: null,
    handshake: null,
    rx: null,
    tx: null,
    endpoint: null,
    routes: 12,
    appConflict: false,
    needsHelper: false,
    platform: "linux",
    hostname: "pop-os",
    ...partial,
  };
}

describe("vpn parsers", () => {
  it("parses actions flexibly", () => {
    assert.equal(parseVpnAction("up"), "up");
    assert.equal(parseVpnAction("connect"), "up");
    assert.equal(parseVpnAction("down"), "down");
    assert.equal(parseVpnAction("disconnect"), "down");
    assert.equal(parseVpnAction("sync"), "sync");
    assert.equal(parseVpnAction("restart"), null);
    assert.equal(parseVpnAction(123), null);
  });

  it("parses helper show output", () => {
    const out = [
      "handshake 1735578000",
      "transfer 1048576 2097152",
      "endpoint 1.2.3.4:51820",
      "routes 18",
    ].join("\n");
    assert.deepEqual(parseHelperShowOutput(out), {
      handshake: 1735578000,
      rx: 1048576,
      tx: 2097152,
      endpoint: "1.2.3.4:51820",
      routes: 18,
    });
  });

  it("parses linux status output", () => {
    const out = ["connected 1", "iface picallex", "configured 1", "routes 14"].join("\n");
    assert.deepEqual(parseLinuxStatusOutput(out), {
      connected: true,
      iface: "picallex",
      configured: true,
      routes: 14,
    });
  });
});

describe("getNodeVpnState & runNodeVpnAction", () => {
  it("reads darwin state from local pvpn HTTP API", async () => {
    const fakeFetch = (async () =>
      new Response(
        JSON.stringify({
          connected: true,
          iface: "utun5",
          app_conflict: false,
          tunnel: { handshake: 1735578111, rx: 100, tx: 200, endpoint: "9.8.7.6:51820" },
          routes: 15,
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )) as unknown as typeof fetch;

    const st = await getNodeVpnState({
      platform: "darwin",
      hostname: "MacBook",
      fetchFn: fakeFetch,
      fileExists: () => false,
    });

    assert.equal(st.available, true);
    assert.equal(st.connected, true);
    assert.equal(st.iface, "utun5");
    assert.equal(st.handshake, 1735578111);
    assert.equal(st.routes, 15);
  });

  it("falls back to ip link show on linux when helper is missing", async () => {
    const st = await getNodeVpnState({
      platform: "linux",
      hostname: "pop-os",
      fileExists: () => false,
      run: async (file, args) => {
        assert.equal(file, "ip");
        assert.deepEqual(args, ["link", "show", "picallex"]);
        return { stdout: "33: picallex: <POINTOPOINT,NOARP,UP,LOWER_UP>", stderr: "" };
      },
    });

    assert.equal(st.available, false);
    assert.equal(st.connected, true);
    assert.equal(st.iface, "picallex");
    assert.equal(st.needsHelper, true);
  });

  it("reads and controls linux via sudo -n helper when installed", async () => {
    const calls: string[] = [];
    let connected = false;
    const run = async (file: string, args: string[]) => {
      calls.push(`${file} ${args.join(" ")}`);
      const cmd = args[args.length - 1];
      if (cmd === "up") {
        connected = true;
        return { stdout: "routes 14\n", stderr: "" };
      }
      if (cmd === "status") {
        return {
          stdout: `connected ${connected ? 1 : 0}\n${connected ? "iface picallex\n" : ""}configured 1\nroutes 14\n`,
          stderr: "",
        };
      }
      if (cmd === "show") {
        return { stdout: "handshake 1735579000\ntransfer 50 60\nendpoint 1.1.1.1:51820\nroutes 14\n", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };

    const st = await runNodeVpnAction("up", {
      platform: "linux",
      hostname: "pop-os",
      fileExists: () => true,
      linuxHelper: "/usr/local/libexec/picallex-vpn-linux-helper",
      run,
    });

    assert.equal(st.available, true);
    assert.equal(st.connected, true);
    assert.equal(st.iface, "picallex");
    assert.equal(st.handshake, 1735579000);
    assert.equal(calls[0], "sudo -n /usr/local/libexec/picallex-vpn-linux-helper up");
  });
});

describe("orchestrateVpnSwitch", () => {
  beforeEach(() => {
    _resetVpnSwitchLockForTests();
  });

  it("disconnects active host BEFORE connecting target host", async () => {
    const log: string[] = [];
    const stateMap: Record<string, boolean> = { local: true, pop: false };

    const readHosts = async (): Promise<VpnHostEntry[]> => [
      {
        id: "local",
        name: "Mac",
        isLocal: true,
        online: true,
        vpn: makeNodeState({ platform: "darwin", hostname: "Mac", connected: stateMap.local, iface: stateMap.local ? "utun4" : null }),
      },
      {
        id: "pop",
        name: "Pop!_OS",
        isLocal: false,
        online: true,
        vpn: makeNodeState({ connected: stateMap.pop, iface: stateMap.pop ? "picallex" : null }),
      },
    ];

    const res = await orchestrateVpnSwitch("pop", {
      readHosts,
      runAction: async (hostId, action) => {
        log.push(`${hostId}:${action}`);
        stateMap[hostId] = action === "up";
        return makeNodeState({ connected: stateMap[hostId] });
      },
    });

    assert.deepEqual(log, ["local:down", "pop:up"]);
    assert.deepEqual(res.disconnected, ["local"]);
    assert.equal(res.connected, "pop");
    assert.equal(res.state.activeHostId, "pop");
    assert.equal(res.state.conflict, false);
  });

  it("does NOT disconnect current host if target is offline", async () => {
    const log: string[] = [];
    const readHosts = async (): Promise<VpnHostEntry[]> => [
      {
        id: "local",
        name: "Mac",
        isLocal: true,
        online: true,
        vpn: makeNodeState({ platform: "darwin", connected: true, iface: "utun4" }),
      },
      {
        id: "pop",
        name: "Pop!_OS",
        isLocal: false,
        online: false,
        vpn: null,
        error: "Timeout",
      },
    ];

    await assert.rejects(
      () =>
        orchestrateVpnSwitch("pop", {
          readHosts,
          runAction: async (hostId, action) => {
            log.push(`${hostId}:${action}`);
            return makeNodeState();
          },
        }),
      (err: unknown) => err instanceof VpnActionError && err.status === 503
    );
    assert.deepEqual(log, []);
  });

  it("allows connecting target when the other host is offline", async () => {
    const log: string[] = [];
    let localUp = false;
    const readHosts = async (): Promise<VpnHostEntry[]> => [
      {
        id: "local",
        name: "Mac",
        isLocal: true,
        online: true,
        vpn: makeNodeState({ platform: "darwin", connected: localUp, iface: localUp ? "utun4" : null }),
      },
      {
        id: "pop",
        name: "Pop!_OS",
        isLocal: false,
        online: false,
        vpn: null,
      },
    ];

    const res = await orchestrateVpnSwitch("local", {
      readHosts,
      runAction: async (hostId, action) => {
        log.push(`${hostId}:${action}`);
        if (hostId === "local") localUp = action === "up";
        return makeNodeState({ connected: localUp });
      },
    });

    assert.deepEqual(log, ["local:up"]);
    assert.equal(res.state.activeHostId, "local");
    assert.equal(res.warnings.length, 1);
  });

  it("aborts connecting target if disconnecting active host fails", async () => {
    const log: string[] = [];
    const readHosts = async (): Promise<VpnHostEntry[]> => [
      {
        id: "local",
        name: "Mac",
        isLocal: true,
        online: true,
        vpn: makeNodeState({ platform: "darwin", connected: true }),
      },
      {
        id: "pop",
        name: "Pop!_OS",
        isLocal: false,
        online: true,
        vpn: makeNodeState({ connected: false }),
      },
    ];

    await assert.rejects(
      () =>
        orchestrateVpnSwitch("pop", {
          readHosts,
          runAction: async (hostId, action) => {
            log.push(`${hostId}:${action}`);
            if (hostId === "local" && action === "down") {
              throw new VpnActionError("boom", 502);
            }
            return makeNodeState({ connected: action === "up" });
          },
        }),
      (err: unknown) => err instanceof VpnActionError && err.status === 502
    );
    assert.deepEqual(log, ["local:down"]);
  });

  it("flags conflict when two hosts are connected simultaneously", () => {
    const fleet = buildVpnFleetState(
      [
        { id: "local", name: "Mac", isLocal: true, online: true, vpn: makeNodeState({ connected: true }) },
        { id: "pop", name: "Pop!_OS", isLocal: false, online: true, vpn: makeNodeState({ connected: true }) },
      ],
      false
    );
    assert.equal(fleet.conflict, true);
    assert.equal(fleet.activeHostId, null);
    assert.deepEqual(fleet.activeHostIds, ["local", "pop"]);
  });
});
