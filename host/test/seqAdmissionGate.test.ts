// Admission gate on the PM's manual dispatch path — the security-critical rule
// that onAny fires BEFORE socket.use, so RTC- and __env-carried events on a
// REAL socket must be gated inside the PM (a pending device must not reach
// feature handlers no matter which carrier or wrapper it uses).
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { ProtocolManager } from "../transport/ProtocolManager.js";
import { CONNECTION_STATE } from "../lib/connectionConstants.js";

/** Minimal real-socket stand-in: no dispatchAny (PM must invoke manually). */
type FakeSocket = EventEmitter & Record<string, any>;
function realSocket(): FakeSocket {
  const s = new EventEmitter() as FakeSocket;
  s.id = "sock1";
  s.connected = true;
  s.data = {};
  s.handshake = { auth: {}, headers: {}, address: "t" };
  s.broadcast = { emit: () => true };
  s.onAny = () => {};
  return s;
}

function makePm(socket: FakeSocket, connState: string | null) {
  socket.data.conn = connState
    ? { allows: (ev: string) => connState === "active" || ev === "device:tailProof", active: connState === "active" }
    : null;
  const pm = new ProtocolManager(socket as never, { enableWebRTC: false, maxControlBuffer: 500 } as never);
  const hits: string[] = [];
  socket.on("getSessions", () => hits.push("getSessions"));
  socket.on("device:tailProof", () => hits.push("tailProof"));
  return { pm, hits };
}

test("RTC event from a PENDING device never reaches feature handlers", () => {
  const socket = realSocket();
  const { pm, hits } = makePm(socket, "authenticating");
  pm._dispatch("getSessions", { event: "getSessions", args: [{}], sq: null, ep: null }, "rtc");
  assert.deepEqual(hits, [], "manual invocation must apply the socket.use rule itself");
});

test("RTC event from an APPROVED device reaches handlers", () => {
  const socket = realSocket();
  const { pm, hits } = makePm(socket, "active");
  pm._dispatch("getSessions", { event: "getSessions", args: [{}], sq: null, ep: null }, "rtc");
  assert.deepEqual(hits, ["getSessions"]);
});

test("WS __env wrapper from a PENDING device is gated the same as RTC", () => {
  const socket = realSocket();
  const { pm, hits } = makePm(socket, "authenticating");
  const wire = { event: "getSessions", args: [{}], ackId: null, sq: null, ep: null };
  pm._dispatch("__env", wire, "ws", [wire]);
  assert.deepEqual(hits, [], "__env must not become a gate bypass");
});

test("a WS __env envelope arms seqCtl on a fresh PM whose caps never arrived", () => {
  const socket = realSocket();
  const { pm } = makePm(socket, "active");
  assert.equal(pm._peerSeqCtl, false);
  pm._dispatch("getSessions", { v: 1 }, "ws", [{ v: 1 }]);
  assert.equal(pm._peerSeqCtl, false, "a plain WS event says nothing about the peer");
  const wire = { event: "getSessions", args: [{}], ackId: "c_1", sq: 1, ep: "e1" };
  pm._dispatch("__env", wire, "ws", [wire]);
  assert.equal(pm._peerSeqCtl, true, "acks must go back wrapped, or the client loses the ackId");
});

test("auth events still pass while pending — the handshake must not deadlock", () => {
  const socket = realSocket();
  const { pm, hits } = makePm(socket, "authenticating");
  pm._dispatch("device:tailProof", { event: "device:tailProof", args: [{}] }, "rtc");
  assert.deepEqual(hits, ["tailProof"]);
});

test("no conn yet (pre-setup): only auth events pass, mirroring socket.use", () => {
  const socket = realSocket();
  const { pm, hits } = makePm(socket, null);
  pm._dispatch("getSessions", { event: "getSessions", args: [{}] }, "rtc");
  pm._dispatch("device:tailProof", { event: "device:tailProof", args: [{}] }, "rtc");
  assert.deepEqual(hits, ["tailProof"]);
});

test("plain WS events on a real socket are NOT manually invoked (socket.io dispatches them)", () => {
  const socket = realSocket();
  const { pm, hits } = makePm(socket, "active");
  pm._dispatch("getSessions", { v: 1 }, "ws", [{ v: 1 }]);
  assert.deepEqual(hits, [], "socket.io's own (gated) dispatch owns plain WS — manual invoke would double-fire");
});

test("HostBus (virtual) sessions keep their own listener-side gate", async () => {
  const { HostBus } = await import("../transport/HostBus.js");
  const bus = new HostBus({ deviceId: "d1", peerId: "d1:t", apiKey: "k" });
  bus.on("getSessions", () => {});
  bus.data.conn = { allows: () => false } as never; // pending
  assert.equal(bus.listeners("getSessions").length, 0, "HostBus.filters by conn.allows");
  bus.data.conn = { allows: () => true } as never;
  assert.equal(bus.listeners("getSessions").length, 1);
});


// A gated REQUEST used to vanish: the sender waited out its own timeout with no
// way to tell "lost" from "refused". The gate now answers it, and tells a peer
// whose connection closed (once per episode) to re-admit.
test("a gated request is answered not-admitted, never left to time out", () => {
  const socket = realSocket();
  const { pm } = makePm(socket, "authenticating");
  const sent: Array<[string, unknown[]]> = [];
  pm._sendAck = (ackId: string, resp: unknown[]) => { sent.push([ackId, resp]); };
  pm._dispatch("getSessions", { event: "getSessions", args: [{}], ackId: "c_9", sq: null, ep: null }, "rtc");
  assert.deepEqual(sent, [["c_9", [{ ok: false, success: false, error: "not-admitted" }]]]);
});

test("a closed connection tells the peer to re-admit — once per burst", () => {
  const socket = realSocket();
  const { pm } = makePm(socket, "closed");
  socket.data.conn.closed = true;
  const notices: string[] = [];
  pm._sendAck = () => {};
  pm._sendControl = (ev: string) => { notices.push(ev); };
  for (let i = 0; i < 4; i++) pm._dispatch("getSessions", { event: "getSessions", args: [{}], ackId: `c_${i}` }, "rtc");
  assert.deepEqual(notices, ["conn:notAdmitted"]);
});
