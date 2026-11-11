import { create } from "zustand";
import toast from "react-hot-toast";
import { useAuthStore } from "./useAuthStore";
import { startRingtone, stopRingtone, startVibration } from "../lib/audioUnlock";
import { axiosInstance } from "../lib/axios";

const STUN_FALLBACK = [{ urls: "stun:stun.l.google.com:19302" }];
let ICE_SERVERS = { iceServers: STUN_FALLBACK, iceTransportPolicy: "all" };
let statsLoggedCallId = null;

async function loadIceServers() {
  try {
    const { data } = await axiosInstance.get("/calls/ice-servers");
    ICE_SERVERS = {
      iceServers: data.iceServers?.length ? data.iceServers : STUN_FALLBACK,
      iceTransportPolicy: data.iceTransportPolicy || "all",
    };
  } catch (error) {
    console.warn("CALL: ICE config unavailable; using STUN fallback", error.message);
    ICE_SERVERS = { iceServers: STUN_FALLBACK, iceTransportPolicy: "all" };
  }
  return ICE_SERVERS;
}
let peerConnection = null;
let callSocketHandlers = null;
let callEndTimer = null;
let remoteDescriptionPending = false;
let connectTimer = null;
let disconnectTimer = null;
let iceRestartAttempted = false;
let localIceRestartInProgress = false;
let remoteIceRestartReady = false;
let remoteRestartOfferReceived = false;
let isCallInitiator = false;
const endedCallIds = new Set();

function safeCallEffect(name, action) {
  try {
    const result = action();
    result?.catch?.((error) => console.warn(`CALL: ${name} failed`, error.message));
    return result;
  } catch (error) {
    console.warn(`CALL: ${name} failed`, error.message);
    return null;
  }
}

// ICE candidates that arrived before we could use them.
//
// The caller starts emitting candidates the moment it sets its local
// description — while the callee is still just *ringing* and has no
// RTCPeerConnection at all. Those candidates used to hit `if (!peerConnection)
// return` and be thrown away, so by the time the callee answered, the caller's
// entire first burst was gone. addIceCandidate also throws if the remote
// description isn't set yet, which is a second window where they were lost.
//
// Buffer candidates until the matching remote description is ready.
let pendingCandidates = [];

function makeCallId() {
  return globalThis.crypto?.randomUUID?.() || `call-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function rememberEndedCall(callId) {
  if (!callId) return;
  endedCallIds.add(String(callId));
  if (endedCallIds.size > 100) endedCallIds.delete(endedCallIds.values().next().value);
}

async function addOrQueueCandidate(candidate, callId, iceRestart = false) {
  if (!candidate || (callId && endedCallIds.has(String(callId)))) return;
  const activeCallId = useCallStore.getState().callId;
  if (activeCallId && callId && String(activeCallId) !== String(callId)) return;
  if (iceRestart && !remoteRestartOfferReceived) remoteIceRestartReady = false;
  if (!peerConnection || !peerConnection.remoteDescription || remoteDescriptionPending || (iceRestart && !remoteIceRestartReady)) {
    pendingCandidates.push({ candidate, callId: callId ? String(callId) : null, iceRestart });
    return;
  }
  try {
    await peerConnection.addIceCandidate(new RTCIceCandidate(candidate));
  } catch (error) {
    console.warn("CALL: ICE candidate rejected", error.message);
  }
}

async function flushPendingCandidates(callId) {
  if (!peerConnection || !peerConnection.remoteDescription) return;
  const queued = [];
  pendingCandidates = pendingCandidates.filter((item) => {
    if ((!item.callId || String(item.callId) === String(callId)) && (!item.iceRestart || remoteIceRestartReady)) {
      queued.push(item);
      return false;
    }
    return true;
  });
  for (const item of queued) {
    try {
      await peerConnection.addIceCandidate(new RTCIceCandidate(item.candidate));
    } catch (error) {
      console.warn("CALL: ICE candidate rejected during flush", error.message);
    }
  }
}

function clearCallTimers() {
  clearTimeout(callEndTimer);
  clearTimeout(connectTimer);
  clearTimeout(disconnectTimer);
  callEndTimer = null;
  connectTimer = null;
  disconnectTimer = null;
}

function startConnectTimeout(get) {
  if (connectTimer) return;
  const callId = String(get().callId || "");
  connectTimer = setTimeout(() => {
    if (String(get().callId || "") !== callId || get().callState === "active") return;
    get().endCall();
    toast.error("Couldn't connect the call. Check your connection.");
  }, 20_000);
}

function markConnected(set, get, pc) {
  if (peerConnection !== pc) return;
  clearTimeout(connectTimer);
  connectTimer = null;
  clearTimeout(disconnectTimer);
  disconnectTimer = null;
  remoteIceRestartReady = true;
  localIceRestartInProgress = false;
  const state = get();
  set({ callState: "active", callStartedAt: state.callStartedAt || Date.now() });
  if (statsLoggedCallId !== state.callId) {
    statsLoggedCallId = state.callId;
    logSelectedCandidatePair(pc);
  }
}

async function logSelectedCandidatePair(pc) {
  try {
    const stats = await pc.getStats();
    const reports = [];
    stats.forEach((report) => reports.push(report));
    let pair = reports.find((report) => report.type === "candidate-pair" && report.selected);
    pair ||= reports.find((report) => report.type === "candidate-pair" && report.state === "succeeded" && report.nominated);
    if (!pair) {
      const transport = reports.find((report) => report.type === "transport" && report.selectedCandidatePairId);
      pair = transport && reports.find((report) => report.id === transport.selectedCandidatePairId);
    }
    const local = pair && reports.find((report) => report.id === pair.localCandidateId);
    const remote = pair && reports.find((report) => report.id === pair.remoteCandidateId);
    console.info("CALL: selected candidate pair", `${local?.candidateType || "unknown"}/${remote?.candidateType || "unknown"}`);
  } catch (error) {
    console.warn("CALL: selected candidate pair stats unavailable", error.message);
  }
}

function isPeerConnected(pc) {
  return pc.connectionState === "connected" || pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed";
}

function scheduleIceRestart(pc, get) {
  clearTimeout(disconnectTimer);
  disconnectTimer = setTimeout(async () => {
    const state = get();
    if (peerConnection !== pc || (!(["disconnected", "failed"].includes(pc.connectionState)) && !(["disconnected", "failed"].includes(pc.iceConnectionState))) || iceRestartAttempted || !state.peer || !state.callId) return;
    iceRestartAttempted = true;
    remoteIceRestartReady = false;
    useCallStore.setState({ callState: "reconnecting" });
    startConnectTimeout(get);
    try { pc.restartIce?.(); } catch (error) { console.warn("CALL: restartIce failed", error.message); }
    if (!isCallInitiator) return;
    localIceRestartInProgress = true;
    try {
      const offer = await pc.createOffer({ iceRestart: true, offerToReceiveAudio: true, ...(state.callType === "video" ? { offerToReceiveVideo: true } : {}) });
      if (peerConnection !== pc || String(get().callId) !== String(state.callId)) return;
      await pc.setLocalDescription(offer);
      if (peerConnection !== pc || String(get().callId) !== String(state.callId)) return;
      useAuthStore.getState().socket?.emit("callUser", { to: state.peer.id, offer, callType: state.callType, callId: state.callId, iceRestart: true });
    } catch (error) {
      console.warn("CALL: ICE restart failed", error.message);
    }
  }, pc.connectionState === "failed" || pc.iceConnectionState === "failed" ? 0 : 5000);
}

async function answerRestartOffer(offer, callId, get) {
  const pc = peerConnection;
  if (!pc || String(get().callId) !== String(callId)) return;
  remoteRestartOfferReceived = true;
  remoteIceRestartReady = false;
  try {
    remoteDescriptionPending = true;
    await pc.setRemoteDescription(new RTCSessionDescription(offer));
    remoteDescriptionPending = false;
    if (peerConnection !== pc || String(get().callId) !== String(callId)) return;
    remoteIceRestartReady = true;
    await flushPendingCandidates(callId);
    const answer = await pc.createAnswer();
    localIceRestartInProgress = true;
    await pc.setLocalDescription(answer);
    if (peerConnection !== pc || String(get().callId) !== String(callId)) return;
    useAuthStore.getState().socket?.emit("answerCall", { to: get().peer.id, answer, callId, iceRestart: true });
  } catch (error) {
    remoteDescriptionPending = false;
    console.warn("CALL: ICE restart answer failed", error.message);
  }
}

function createPeerConnection(getTargetId, callId, callType, set, get) {
  const pc = new RTCPeerConnection(ICE_SERVERS);
  peerConnection = pc;

  pc.onicecandidate = (event) => {
    if (event.candidate) {
      const socket = useAuthStore.getState().socket;
      const to = getTargetId();
      const type = event.candidate.candidate.match(/\btyp\s+(host|srflx|relay)\b/)?.[1] || "unknown";
      console.log("CALL: ICE candidate type", type);
      if (socket && to) socket.emit("iceCandidate", { to, candidate: event.candidate, callId, iceRestart: localIceRestartInProgress });
    } else {
      console.log("CALL: ICE candidate end");
    }
  };
  pc.oniceconnectionstatechange = () => {
    const state = pc.iceConnectionState;
    console.info("CALL: ICE connection state", state);
    if (state === "connected" || state === "completed") markConnected(set, get, pc);
    if (state === "disconnected" || state === "failed") scheduleIceRestart(pc, get);
  };
  pc.onconnectionstatechange = () => {
    const state = pc.connectionState;
    console.info("CALL: connection state", state);
    if (state === "connected") markConnected(set, get, pc);
    if (state === "disconnected" || state === "failed") scheduleIceRestart(pc, get);
  };
  pc.onicegatheringstatechange = () => console.log("CALL: ICE gathering state", pc.iceGatheringState);

  pc.ontrack = (event) => {
    const stream = event.streams?.[0] || new MediaStream([event.track]);
    useCallStore.setState({ remoteStream: stream });
  };

  return pc;
}

export const useCallStore = create((set, get) => ({
  callState: "idle", // idle | calling | ringing | active
  callType: null, // "audio" | "video"
  peer: null, // { id, name, avatar }
  callId: null,
  incomingOffer: null,
  localStream: null,
  remoteStream: null,
  isMuted: false,
  isCameraOff: false,
  callStartedAt: null,
  // True when the browser refused to autoplay the ringtone, so the incoming
  // call modal can surface a "tap for sound" control instead of ringing
  // silently with no explanation.
  ringtoneBlocked: false,
  // Cleanup handle for the vibration fallback; called from resetCall.
  stopVibration: null,

  startCall: async (targetUser, callType) => {
    const socket = useAuthStore.getState().socket;
    if (!socket) return toast.error("Not connected");
    if (get().callState !== "idle") return toast.error("You're already in a call");

    try {
      const localStream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: callType === "video",
      });

      clearCallTimers();
      pendingCandidates = [];
      iceRestartAttempted = false;
      localIceRestartInProgress = false;
      remoteIceRestartReady = false;
      remoteRestartOfferReceived = false;
      isCallInitiator = true;
      const callId = makeCallId();
      set({ callId, callState: "calling", callType, peer: { id: targetUser._id, name: targetUser.fullName, avatar: targetUser.profilePic, isBadged: targetUser.isBadged }, localStream, callStartedAt: null });
      await loadIceServers();
      console.log("CALL: ICE server URLs", ICE_SERVERS.iceServers.map((server) => server.urls));
      peerConnection = createPeerConnection(() => get().peer?.id, callId, callType, set, get);
      localStream.getTracks().forEach((track) => peerConnection.addTrack(track, localStream));
      const offer = await peerConnection.createOffer({ offerToReceiveAudio: true, ...(callType === "video" ? { offerToReceiveVideo: true } : {}) });
      await peerConnection.setLocalDescription(offer);
      socket.emit("callUser", { to: targetUser._id, offer, callType, callId });
    } catch (error) {
      console.log("CALL: startCall failed", error.message);
      toast.error("Couldn't access camera/microphone");
      get().resetCall();
    }
  },

  acceptCall: async () => {
    const socket = useAuthStore.getState().socket;
    const { incomingOffer, peer, callType, callId, stopVibration } = get();
    if (!socket || !incomingOffer || !peer) return;

    // Answering doesn't pass through resetCall, so the ringtone has to be
    // silenced here or it keeps looping over the live conversation.
    safeCallEffect("stop ringtone", stopRingtone);
    if (stopVibration) safeCallEffect("stop vibration", stopVibration);
    set({ ringtoneBlocked: false, stopVibration: null });

    try {
      const localStream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: callType === "video",
      });

      if (String(get().callId) !== String(callId) || get().callState === "idle") {
        localStream.getTracks().forEach((track) => { try { track.stop(); } catch {} });
        return;
      }
      await loadIceServers();
      console.log("CALL: ICE server URLs", ICE_SERVERS.iceServers.map((server) => server.urls));
      peerConnection = createPeerConnection(() => get().peer?.id, get().callId, callType, set, get);
      localStream.getTracks().forEach((track) => peerConnection.addTrack(track, localStream));
      remoteDescriptionPending = true;
      await peerConnection.setRemoteDescription(new RTCSessionDescription(incomingOffer));
      remoteDescriptionPending = false;
      remoteIceRestartReady = true;
      // Candidates that arrived while this side was merely ringing are now
      // addable — without this flush the caller's first burst stays stranded.
      await flushPendingCandidates(get().callId);
      const answer = await peerConnection.createAnswer();
      await peerConnection.setLocalDescription(answer);

      socket.emit("answerCall", { to: peer.id, answer, callId: get().callId });

      set({ localStream, incomingOffer: null });
      if (isPeerConnected(peerConnection)) {
        markConnected(set, get, peerConnection);
      } else if (get().callState !== "active") {
        set({ callState: "connecting", callStartedAt: null });
        startConnectTimeout(get);
      }
    } catch (error) {
      remoteDescriptionPending = false;
      console.log("CALL: acceptCall failed", error.message);
      toast.error("Couldn't access camera/microphone");
      get().declineCall();
    }
  },

  declineCall: () => {
    const socket = useAuthStore.getState().socket;
    const { peer } = get();
    if (socket && peer) socket.emit("declineCall", { to: peer.id, callId: get().callId });
    get().resetCall();
  },

  endCall: () => {
    const socket = useAuthStore.getState().socket;
    const { peer } = get();
    if (socket && peer) socket.emit("endCall", { to: peer.id, callId: get().callId, callType: get().callType, duration: get().callStartedAt ? Math.floor((Date.now() - get().callStartedAt) / 1000) : 0 });
    get().resetCall();
  },

  toggleMute: () => {
    const { localStream, isMuted } = get();
    localStream?.getAudioTracks().forEach((track) => (track.enabled = isMuted));
    set({ isMuted: !isMuted });
  },

  toggleCamera: () => {
    const { localStream, isCameraOff } = get();
    localStream?.getVideoTracks().forEach((track) => (track.enabled = isCameraOff));
    set({ isCameraOff: !isCameraOff });
  },

  resetCall: () => {
    clearCallTimers();
    const { localStream, stopVibration, callId } = get();
    rememberEndedCall(callId);

    // Every path out of a call funnels through here — decline, hang up, remote
    // end, remote decline, unavailable, and accept. Stopping the ringtone in
    // this one place is what guarantees it can't keep playing after the call is
    // over, which is the failure mode of stopping it in a component cleanup.
    safeCallEffect("stop ringtone", stopRingtone);
    if (stopVibration) safeCallEffect("stop vibration", stopVibration);

    localStream?.getTracks().forEach((track) => {
      try { track.stop(); } catch (error) { console.warn("CALL: track cleanup failed", error.message); }
    });
    if (peerConnection) {
      peerConnection.onicecandidate = null;
      peerConnection.ontrack = null;
      peerConnection.oniceconnectionstatechange = null;
      peerConnection.onconnectionstatechange = null;
      peerConnection.onicegatheringstatechange = null;
      try { peerConnection.close(); } catch (error) { console.warn("CALL: peer cleanup failed", error.message); }
      peerConnection = null;
    }
    // Don't let one call's stranded candidates leak into the next one.
    pendingCandidates = [];
    remoteDescriptionPending = false;
    iceRestartAttempted = false;
    localIceRestartInProgress = false;
    remoteIceRestartReady = false;
    remoteRestartOfferReceived = false;
    isCallInitiator = false;
    set({
      callState: "idle",
      callType: null,
      peer: null,
      callId: null,
      incomingOffer: null,
      localStream: null,
      remoteStream: null,
      isMuted: false,
      isCameraOff: false,
      callStartedAt: null,
      ringtoneBlocked: false,
      stopVibration: null,
    });
  },

  subscribeToCallEvents: () => {
    const socket = useAuthStore.getState().socket;
    if (!socket) return;
    // Guard against double-registration. This is now called from an effect that
    // re-runs on authUser changes, and two copies of these handlers would mean
    // every incoming call fires twice — including the auto-decline branch,
    // which would decline the call it just accepted.
    if (callSocketHandlers) return;

    const handlers = {
      incomingCall: (payload) => {
        const { callId, from, fromName, fromAvatar, fromIsBadged, offer, callType, iceRestart } = payload;
        const current = get();
        if (iceRestart && String(current.callId) === String(callId) && String(current.peer?.id) === String(from)) {
          remoteRestartOfferReceived = true;
          remoteIceRestartReady = false;
          answerRestartOffer(offer, callId, get);
          return;
        }
        if (get().callState !== "idle") {
          // Busy — auto-decline so the caller isn't left hanging.
          socket.emit("declineCall", { to: from, callId });
          return;
        }
        clearCallTimers();
        pendingCandidates = pendingCandidates.filter((item) => String(item.callId) === String(callId));
        iceRestartAttempted = false;
        isCallInitiator = false;
        localIceRestartInProgress = false;
        remoteIceRestartReady = false;
        remoteRestartOfferReceived = false;
        set({
          callState: "ringing",
          callId,
          callType,
          peer: { id: from, name: fromName, avatar: fromAvatar, isBadged: fromIsBadged },
          incomingOffer: offer,
        });

        // Ring from here, where the event actually lands, rather than from the
        // modal's mount effect. The modal only renders on a route that has
        // <IncomingCallModal /> mounted, so a call arriving while the user is
        // on Settings, the admin dashboard, or any non-chat route set the state
        // but never played a sound — the call was "silenced" purely because
        // nothing rendered to start it.
        safeCallEffect("start ringtone", () => startRingtone())?.then((playing) => {
          // Ignore a late resolve for a call that's already been handled.
          if (get().callState !== "ringing") {
            safeCallEffect("stop ringtone", stopRingtone);
            return;
          }
          if (!playing) {
            // Autoplay refused: vibrate instead and let the modal offer a
            // tap-to-enable-sound control.
            const stopVibration = safeCallEffect("start vibration", startVibration);
            set({ ringtoneBlocked: true, stopVibration: typeof stopVibration === "function" ? stopVibration : null });
          }
        }).catch((error) => console.warn("CALL: ringtone failed", error.message));
      },
      callAnswered: async ({ answer, from, callId, iceRestart }) => {
        if (!peerConnection || String(get().peer?.id) !== String(from)) return;
        const pc = peerConnection;
        try {
          remoteDescriptionPending = true;
          await pc.setRemoteDescription(new RTCSessionDescription(answer));
          remoteDescriptionPending = false;
          if (peerConnection !== pc || String(get().callId) !== String(callId || get().callId)) return;
          if (iceRestart || iceRestartAttempted) {
            remoteRestartOfferReceived = true;
            remoteIceRestartReady = true;
          }
          await flushPendingCandidates(callId || get().callId);
          if (isPeerConnected(pc)) markConnected(set, get, pc);
          else {
            set({ callState: "connecting", callStartedAt: null });
            startConnectTimeout(get);
          }
        } catch (error) {
          remoteDescriptionPending = false;
          console.warn("CALL: remote answer could not be applied", error.message);
        }
      },
      callNoAnswer: ({ callId } = {}) => {
        if (callId && String(get().callId) !== String(callId)) return;
        rememberEndedCall(get().callId);
        set({ callState: "noAnswer" });
        toast.error("No answer");
        if (callEndTimer) clearTimeout(callEndTimer);
        callEndTimer = setTimeout(() => get().resetCall(), 1800);
      },
      callStarted: ({ callId }) => set({ callId }),
      callRinging: ({ callId, state }) => { if (state === "ringing offline") set({ callId, callState: "ringing-offline" }); },
      iceCandidate: async ({ candidate, from, callId, iceRestart }) => {
        // Queues instead of dropping when the connection isn't ready yet.
        if (get().peer && String(get().peer.id) !== String(from)) return;
        await addOrQueueCandidate(candidate, callId, iceRestart);
      },
      callDeclined: ({ from, callId }) => {
        if (String(get().peer?.id) !== String(from) || String(get().callId) !== String(callId)) return;
        toast.error(`${get().peer?.name || "They"} declined the call`);
        get().resetCall();
      },
      callEnded: ({ from, callId }) => {
        if (String(get().peer?.id) !== String(from) || String(get().callId) !== String(callId)) return;
        toast(`Call ended`);
        get().resetCall();
      },
      callUnavailable: ({ reconnecting, message } = {}) => {
        const name = get().peer?.name || "User";
        // `reconnecting` means they're still online but between sockets (screen
        // just locked, app switcher, tunnel). Saying "offline" there sends
        // people chasing a problem that resolves itself in seconds.
        toast.error(message || (reconnecting ? `${name} is reconnecting — try again in a moment` : `${name} is offline`));
        get().resetCall();
      },
    };

    Object.entries(handlers).forEach(([event, handler]) => socket.on(event, handler));
    callSocketHandlers = handlers;
  },

  // The handler slot is released even if the socket is already gone (logout
  // nulls it before ChatPage unmounts). Returning early there would leave the
  // slot populated, and the next subscribe call would treat the session as
  // already wired and never attach — so incoming calls would never ring again.
  unsubscribeFromCallEvents: () => {
    const socket = useAuthStore.getState().socket;
    if (!callSocketHandlers) return;
    if (socket) {
      Object.entries(callSocketHandlers).forEach(([event, handler]) => socket.off(event, handler));
    }
    callSocketHandlers = null;
  },
}));
