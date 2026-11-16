import { TRANSPORT_PROFILES, RTC_RESTART, SEQ_CTL } from "@/shared/constants/transport";
import { randomTag } from "./controlRouting";
import { IS_SELF_HOSTED } from "@/shared/constants/API";
import type { ProtocolManagerContext, TransportProfile } from "../types";
import { createOutboundLog, createIntake, newEpoch, STREAM_EVENTS } from "../seqStream.js";
import { termLog } from "@/shared/utils/termLog.js";
import { deliver } from "./pmMessaging.js";

// Legacy wsConfig/rtcConfig → the unified shape the manager runs on.
// Pure: no timers, no listeners, no adapters.
// Extracted verbatim from the ProtocolManager constructor.
type LegacyCallbacks = {
  onConnect?: (...args: unknown[]) => unknown;
  onDisconnect?: (...args: unknown[]) => unknown;
  onRetryStatus?: (...args: unknown[]) => unknown;
  onUrlUpdate?: (...args: unknown[]) => unknown;
  onApproval?: (...args: unknown[]) => unknown;
  onHostOffline?: () => unknown;
  [key: string]: unknown;
};
export type WsConfig = LegacyCallbacks & {
  tunnelUrl?: string | null;
  localIp?: string | null;
  apiKey?: string;
  tempKey?: string | null;
  deviceId: string;
  namespace?: string;
  socketOptions?: { auth?: Record<string, unknown>; [key: string]: unknown };
};
export type RtcConfig = LegacyCallbacks & {
  enableWebRTC?: boolean;
  enableTurn?: boolean;
  onUpgrade?: (...args: unknown[]) => unknown;
  onFallback?: (...args: unknown[]) => unknown;
  onTransportChange?: (...args: unknown[]) => unknown;
};

export function buildConfig(wsConfig: WsConfig, rtcConfig?: RtcConfig | null) {
  const profileId = rtcConfig?.enableWebRTC ? "remoteDesktop" : "clientApp";
  const profile: TransportProfile = { ...TRANSPORT_PROFILES[profileId] };
  // Self-hosted has no DO relay to signal RTC through, and plain HTTP has no crypto.subtle to verify the host's answer.
  if (!rtcConfig?.enableWebRTC || IS_SELF_HOSTED) profile.enabled = ["ws"];
  if (rtcConfig?.enableTurn) profile.rtc = { ...profile.rtc, enableTurn: true };

  const auth = {
    tunnelUrl: wsConfig.tunnelUrl,
    localIp: wsConfig.localIp,
    apiKey: wsConfig.apiKey,
    tempKey: wsConfig.tempKey,
    deviceId: wsConfig.deviceId,
    namespace: wsConfig.namespace,
    socketOptions: wsConfig.socketOptions
  };

  const wsCallbacks = {
    onConnect: wsConfig.onConnect,
    onDisconnect: wsConfig.onDisconnect,
    onRetryStatus: wsConfig.onRetryStatus,
    onUrlUpdate: wsConfig.onUrlUpdate,
    onApproval: wsConfig.onApproval,
    onHostOffline: wsConfig.onHostOffline
  };

  const rtcCallbacks = rtcConfig ? {
    onUpgrade: rtcConfig.onUpgrade,
    onFallback: rtcConfig.onFallback,
    onTransportChange: rtcConfig.onTransportChange
  } : {};

  // Signaling identity — per PM instance, so two tabs of the same browser
  // (same deviceId, shared localStorage) get independent RTC sessions.
  const peerId = `${wsConfig.deviceId}:${randomTag()}`;
  // Socket.io carries the peerId so the host can match a tunnel connection to
  // an existing RTC-only session instead of building a second PM.
  if (auth.socketOptions?.auth) auth.socketOptions.auth.peerId = peerId;

  return { profile, auth, wsCallbacks, rtcCallbacks, peerId };
}

/** Mutable runtime state, all at their session-start values. */
export function initialState(): Pick<ProtocolManagerContext,
  "_adapters" | "_pendingAcks" | "_ackTimers" | "_ackSeq" |
  "_rtcRestartAttempts" | "_rtcRestartTimer" | "_rtcRestartDueAt" | "_probeAttempts" |
  "_rtcGivenUp" | "_giveUpIp" | "_lastStunProbeAt" | "_rejoinDebounceTimer" |
  "_netFingerprint" | "_awaitingApproval" | "_ackTimeoutMs" | "_hiddenAt" |
  "_resumeProbeTimer" | "_probeToken" | "_probeLive" | "_connected" | "_type" |
  "_connectionMode" | "_lastWsState" | "_rawSocket" | "_onConnectFired" |
  "_rtcSignalingHandler" | "_sig" | "_sigDestroyed" | "_sigBuffer" | "_wsFallbackTimer" |
  "_peerSeqCtl" | "_seqEpoch" | "_outLog" | "_intakeSeq" |
  "_ackReqs" | "_admitQueue" | "_admitKickAt" | "_wsCarryUntil" | "_rttPending" | "_rttSeq"> {
  return {
    _adapters: new Map(),   // id → adapter instance
    _pendingAcks: new Map(), // ackId → callback (carrier-agnostic)
    _ackTimers: new Map(),  // ackId → timeout (zombie detection)
    _ackSeq: 0,

    // RTC zombie recovery — restart with backoff when acks time out (dead-but-open DC)
    _rtcRestartAttempts: 0,
    _rtcRestartTimer: null,
    _rtcRestartDueAt: 0,   // when the pending rung fires — diagnostics for the SKIP guard
    _probeAttempts: 0,     // escalating-probe index (probeBackoffMs)
    _rtcGivenUp: false,    // hard NAT detected → WS-only until network changes
    _giveUpIp: null,       // public IP at give-up — re-arm only when it changes
    _lastStunProbeAt: 0,   // rate-limit the standalone STUN probe
    // Debounce a WS-driven rejoin while RTC is mid-handshake (resume case) so the
    // terminal isn't reset right before RTC opens — cleared on RTC open / disconnect.
    _rejoinDebounceTimer: null,
    // Public IP last seen via STUN — identity of the network we negotiated on.
    _netFingerprint: null,
    // Set when the host answers "not approved" — pauses RTC recovery until the
    // host acts, so we don't spin offers the host will only refuse again.
    _awaitingApproval: false,
    _ackTimeoutMs: RTC_RESTART.ackTimeoutMs,
    _wsCarryUntil: 0,       // control on WS until this time (dead RTC write path)
    // Carrier RTT probes in flight — id → {timer, resolve, adapter}.
    _rttPending: new Map(),
    _rttSeq: 0,

    // Resume-from-background probe state. OS suspends the tab → iceConnectionState
    // events deferred → RTC may report "open" while dead. Track when we went hidden
    // so the visibility handler can probe-then-restart instead of blind-restarting.
    _hiddenAt: null,
    _resumeProbeTimer: null,
    _probeToken: 0,
    _probeLive: null,       // { rtc, token } — the probe currently measuring

    _connected: false,
    _type: "ws",
    _connectionMode: "tunnel",
    _lastWsState: null,
    _rawSocket: null,
    // onConnect fires once when the FIRST adapter opens (RTC or WS) so the app is
    // usable before the tunnel comes up. Without this, workspace hooks wait for WS
    // and fail with "Connection Failed" when the tunnel is slow/dead.
    _onConnectFired: false,

    // Cross-adapter signaling — RTC pulls this from connect ctx
    _rtcSignalingHandler: null,
    // DO signaling relay (fallback carrier). Lazy-init in connect() once deviceId is known.
    _sig: null,
    _sigDestroyed: false,
    // Outbound signaling that arrived before any carrier was ready (RTC created
    // its offer before the tunnel WS or DO relay finished connecting). Flushed
    // the moment either carrier opens.
    _sigBuffer: [],
    _wsFallbackTimer: null,

    // Sequenced control stream — outbound replay ring + one-door inbound
    // sequencer. See seqStream.ts; armed once the host announces caps.seqCtl.
    _peerSeqCtl: false,
    // Requests the host refused as not-admitted: re-sent once it says device:approved.
    _ackReqs: new Map(),   // ackId → {event, args, tries}
    _admitQueue: [],       // ackIds waiting for re-admission
    _admitKickAt: 0,
    _seqEpoch: newEpoch(),
    _outLog: createOutboundLog({ maxBytes: SEQ_CTL.ringMaxBytes, maxEntries: SEQ_CTL.maxEntries }),
    _intakeSeq: null // built by the PM constructor (needs `deliver`, which needs the PM)
  };
}

/** Sequencer factory — separated so the PM can bind its own deliver(). */
export function createIntakeFor(pm: ProtocolManagerContext) {
  return createIntake({
    holdMax: SEQ_CTL.holdMax,
    gapDeadlineMs: SEQ_CTL.gapDeadlineMs,
    deliver: (env: Parameters<typeof deliver>[1]) => deliver(pm, env),
    requestGap: (from: number, to: number) => pm._sendStreamEvent(STREAM_EVENTS.GAP, { from, to }),
    onLoss: (from: number, to: number) => { pm._seqLosses = (pm._seqLosses || 0) + 1; termLog("switch", `seq skipped ${from}..${to} (ring evicted)`); },
    onDupe: () => { pm._seqDupes = (pm._seqDupes || 0) + 1; }
  });
}
