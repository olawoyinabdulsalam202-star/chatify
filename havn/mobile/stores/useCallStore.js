import { create } from "zustand";
import { mediaDevices, RTCPeerConnection, RTCSessionDescription, RTCIceCandidate, MediaStream } from "react-native-webrtc";
import InCallManager from "react-native-incall-manager";
import { api } from "../lib/api";
import { getSocket } from "../lib/socket";
import { dismissIncomingCall } from "../lib/callNotifications";
import { showDialog } from "../lib/dialog";

const STUN_FALLBACK = [{ urls: "stun:stun.l.google.com:19302" }];
let statsLoggedCallId = null;
let peerConnection = null;
let pendingCandidates = [];
let remoteDescriptionPending = false;
let callEndTimer = null;
let connectTimer = null;
let disconnectTimer = null;
let iceRestartAttempted = false;
let localIceRestartInProgress = false;
let remoteIceRestartReady = false;
let remoteRestartOfferReceived = false;
let isCallInitiator = false;
const endedCallIds = new Set();

function makeCallId() {
  return globalThis.crypto?.randomUUID?.() || `call-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function iceConfiguration() {
  try {
    const config = await api("/calls/ice-servers");
    return {
      iceServers: config.iceServers?.length ? config.iceServers : STUN_FALLBACK,
      iceTransportPolicy: config.iceTransportPolicy || "all",
    };
  } catch (error) {
    console.warn("CALL: ICE config unavailable; using STUN fallback", error.message);
    return { iceServers: STUN_FALLBACK, iceTransportPolicy: "all" };
  }
}

function safeNativeCall(name, action) {
  try {
    const result = action();
    result?.catch?.((error) => console.warn(`CALL: ${name} failed`, error.message));
  } catch (error) {
    console.warn(`CALL: ${name} failed`, error.message);
  }
}

function rememberEndedCall(callId) {
  if (!callId) return;
  endedCallIds.add(String(callId));
  if (endedCallIds.size > 100) endedCallIds.delete(endedCallIds.values().next().value);
}

async function addCandidate({ candidate, callId, iceRestart } = {}) {
  if (!candidate || (callId && endedCallIds.has(String(callId)))) return;
  const currentCallId = useCallStore.getState().callId;
  if (currentCallId && callId && String(currentCallId) !== String(callId)) return;
  if (iceRestart && !remoteRestartOfferReceived) remoteIceRestartReady = false;
  if (!peerConnection?.remoteDescription || remoteDescriptionPending || (iceRestart && !remoteIceRestartReady)) {
    pendingCandidates.push({ candidate, callId: callId ? String(callId) : null, iceRestart: !!iceRestart });
    return;
  }
  try {
    await peerConnection.addIceCandidate(new RTCIceCandidate(candidate));
  } catch (error) {
    console.warn("CALL: ICE candidate rejected", error.message);
  }
}

async function flushCandidates(callId) {
  if (!peerConnection?.remoteDescription) return;
  const matching = [];
  pendingCandidates = pendingCandidates.filter((item) => {
    if ((!item.callId || String(item.callId) === String(callId)) && (!item.iceRestart || remoteIceRestartReady)) {
      matching.push(item);
      return false;
    }
    return true;
  });
  for (const item of matching) await addCandidate({ candidate: item.candidate, callId: item.callId || callId, iceRestart: item.iceRestart });
}

function clearCallTimers() {
  clearTimeout(callEndTimer);
  clearTimeout(connectTimer);
  clearTimeout(disconnectTimer);
  callEndTimer = null;
  connectTimer = null;
  disconnectTimer = null;
}

function markConnected(set, get, pc) {
  if (peerConnection !== pc) return;
  clearTimeout(connectTimer);
  connectTimer = null;
  clearTimeout(disconnectTimer);
  disconnectTimer = null;
  remoteIceRestartReady = true;
  const state = get();
  set({ callState: "connected", connectionState: "connected", startedAt: state.startedAt || Date.now() });
  localIceRestartInProgress = false;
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

function startConnectTimeout(get) {
  if (connectTimer) return;
  const callId = String(get().callId || "");
  connectTimer = setTimeout(() => {
    if (String(get().callId || "") !== callId || get().callState === "connected") return;
    get().endCall();
    showDialog("Call failed", "Couldn't connect the call. Check your connection.");
  }, 20_000);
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
      getSocket()?.emit("callUser", { to: state.peer.id, offer, callType: state.callType, callId: state.callId, iceRestart: true });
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
    await flushCandidates(callId);
    const answer = await pc.createAnswer();
    localIceRestartInProgress = true;
    await pc.setLocalDescription(answer);
    if (peerConnection !== pc || String(get().callId) !== String(callId)) return;
    getSocket()?.emit("answerCall", { to: get().peer.id, answer, callId, iceRestart: true });
  } catch (error) {
    remoteDescriptionPending = false;
    console.warn("CALL: ICE restart answer failed", error.message);
  }
}

async function createConnection(targetId, localStream, callId, callType, set, get) {
  const configuration = await iceConfiguration();
  console.log("CALL: ICE server URLs", configuration.iceServers.map((server) => server.urls));
  const pc = new RTCPeerConnection(configuration);
  peerConnection = pc;
  localStream.getTracks().forEach((track) => pc.addTrack(track, localStream));
  pc.onicecandidate = ({ candidate }) => {
    if (!candidate) {
      console.log("CALL: ICE candidate end");
      return;
    }
    const candidateType = candidate.candidate.match(/\btyp\s+(host|srflx|relay)\b/)?.[1] || "unknown";
    console.log("CALL: ICE candidate type", candidateType);
    getSocket()?.emit("iceCandidate", { to: targetId, candidate, callId, iceRestart: localIceRestartInProgress });
  };
  pc.ontrack = ({ streams, track }) => {
    const remoteStream = streams?.[0] || new MediaStream([track]);
    set({ remoteStream });
    safeNativeCall("audio routing", () => {
      InCallManager.start({ media: callType === "video" ? "video" : "audio" });
      InCallManager.setSpeakerphoneOn(true);
    });
  };
  pc.oniceconnectionstatechange = () => {
    const state = pc.iceConnectionState;
    console.info("CALL: ICE connection state", state);
    if (state === "connected" || state === "completed") markConnected(set, get, pc);
    if (state === "disconnected" || state === "failed") {
      set({ connectionState: state });
      scheduleIceRestart(pc, get);
    }
  };
  pc.onconnectionstatechange = () => {
    const state = pc.connectionState;
    console.info("CALL: connection state", state);
    if (state === "connected") markConnected(set, get, pc);
    else {
      set({ connectionState: state });
      if (state === "disconnected" || state === "failed") scheduleIceRestart(pc, get);
    }
  };
  pc.onicegatheringstatechange = () => console.log("CALL: ICE gathering state", pc.iceGatheringState);
  return pc;
}

export const useCallStore = create((set, get) => ({
  callState: "idle",
  connectionState: "new",
  callType: null,
  peer: null,
  callId: null,
  incomingOffer: null,
  localStream: null,
  remoteStream: null,
  muted: false,
  cameraOff: false,
  speaker: true,
  startedAt: null,
  duration: 0,
  queuedCall: null,
  queueCall: (person, callType) => set({ queuedCall: { person, callType } }),
  resumeQueuedCall: async () => {
    const queuedCall = get().queuedCall;
    set({ queuedCall: null });
    if (queuedCall) await get().startCall(queuedCall.person, queuedCall.callType);
  },
  startCall: async (person, callType) => {
    if (get().callState !== "idle") return;
    if (!getSocket()?.connected) throw new Error("Reconnect to Havn before starting a call.");
    clearCallTimers();
    pendingCandidates = [];
    localIceRestartInProgress = false;
    remoteIceRestartReady = false;
    remoteRestartOfferReceived = false;
    isCallInitiator = true;
    iceRestartAttempted = false;
    const callId = makeCallId();
    try {
      const localStream = await mediaDevices.getUserMedia({ audio: true, video: callType === "video" ? { facingMode: "user" } : false });
      set({ callId, callState: "calling", callType, peer: { id: String(person._id), name: person.fullName || person.username, avatar: person.profilePic || "" }, connectionState: "connecting", localStream });
      const pc = await createConnection(String(person._id), localStream, callId, callType, set, get);
      const offer = await pc.createOffer({ offerToReceiveAudio: true, ...(callType === "video" ? { offerToReceiveVideo: true } : {}) });
      await pc.setLocalDescription(offer);
      set({ callState: "ringing" });
      getSocket()?.emit("callUser", { to: String(person._id), offer, callType, callId });
      safeNativeCall("start audio routing", () => InCallManager.start({ media: callType === "video" ? "video" : "audio" }));
      safeNativeCall("set speaker", () => InCallManager.setSpeakerphoneOn(true));
    } catch (error) {
      get().cleanup();
      throw error;
    }
  },
  receiveCall: (payload) => {
    const { callId, from, fromName, fromAvatar, offer, callType, iceRestart } = payload;
    const current = get();
    if (iceRestart && String(current.callId) === String(callId) && String(current.peer?.id) === String(from)) {
      remoteRestartOfferReceived = true;
      remoteIceRestartReady = false;
      answerRestartOffer(offer, callId, get);
      return;
    }
    if (current.callState !== "idle") {
      safeNativeCall("decline busy call", () => getSocket()?.emit("declineCall", { to: from, callId }));
      return;
    }
    clearCallTimers();
    pendingCandidates = pendingCandidates.filter((item) => String(item.callId) === String(callId));
    iceRestartAttempted = false;
    isCallInitiator = false;
    set({ callId, peer: { id: String(from), name: fromName || "Havn contact", avatar: fromAvatar || "" }, incomingOffer: offer, callType, callState: "incoming", connectionState: "new" });
    remoteIceRestartReady = false;
    remoteRestartOfferReceived = false;
    safeNativeCall("dismiss incoming notification", () => dismissIncomingCall(callId));
    safeNativeCall("start ringtone", () => InCallManager.startRingtone("_BUNDLE_", [500, 1000], "default", 45));
  },
  acceptCall: async () => {
    const { peer, incomingOffer, callId, callType } = get();
    if (!peer || !incomingOffer) return;
    safeNativeCall("stop ringtone", () => InCallManager.stopRingtone());
    try {
      const localStream = await mediaDevices.getUserMedia({ audio: true, video: callType === "video" ? { facingMode: "user" } : false });
      if (String(get().callId) !== String(callId) || get().callState === "idle") {
        localStream.getTracks().forEach((track) => { try { track.stop(); } catch {} });
        return;
      }
      set({ localStream, callState: "connecting", connectionState: "connecting" });
      const pc = await createConnection(peer.id, localStream, callId, callType, set, get);
      remoteDescriptionPending = true;
      await pc.setRemoteDescription(new RTCSessionDescription(incomingOffer));
      remoteDescriptionPending = false;
      remoteIceRestartReady = true;
      await flushCandidates(callId);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      getSocket()?.emit("answerCall", { to: peer.id, answer, callId });
      set({ incomingOffer: null });
      if (isPeerConnected(pc)) markConnected(set, get, pc);
      else startConnectTimeout(get);
      safeNativeCall("start audio routing", () => InCallManager.start({ media: callType === "video" ? "video" : "audio" }));
      safeNativeCall("set speaker", () => InCallManager.setSpeakerphoneOn(true));
    } catch (error) {
      remoteDescriptionPending = false;
      get().declineCall();
      throw error;
    }
  },
  onAnswered: async ({ answer, callId, iceRestart }) => {
    if (!peerConnection) return;
    const pc = peerConnection;
    try {
      remoteDescriptionPending = true;
      await pc.setRemoteDescription(new RTCSessionDescription(answer));
      remoteDescriptionPending = false;
      if (peerConnection !== pc || (callId && String(get().callId) !== String(callId))) return;
      if (iceRestart || iceRestartAttempted) {
        remoteRestartOfferReceived = true;
        remoteIceRestartReady = true;
      }
      await flushCandidates(callId || get().callId);
      set({ callId: callId || get().callId });
      if (isPeerConnected(pc)) markConnected(set, get, pc);
      else {
        set({ callState: "connecting", connectionState: "connecting", startedAt: null });
        startConnectTimeout(get);
      }
    } catch (error) {
      remoteDescriptionPending = false;
      console.warn("CALL: remote answer could not be applied", error.message);
    }
  },
  onCandidate: addCandidate,
  finishRemoteCall: (state = "ended") => {
    rememberEndedCall(get().callId);
    set({ callState: state, connectionState: "closed" });
    clearCallTimers();
    callEndTimer = setTimeout(() => get().cleanup(), 1800);
  },
  declineCall: () => {
    const { peer, callId } = get();
    if (peer) safeNativeCall("decline call", () => getSocket()?.emit("declineCall", { to: peer.id, callId }));
    get().cleanup();
  },
  endCall: () => {
    const { peer, callId, startedAt } = get();
    if (peer) safeNativeCall("end call", () => getSocket()?.emit("endCall", { to: peer.id, callId, callType: get().callType, duration: startedAt ? Math.floor((Date.now() - startedAt) / 1000) : 0 }));
    get().cleanup();
  },
  toggleMute: () => {
    const muted = !get().muted;
    get().localStream?.getAudioTracks().forEach((track) => { track.enabled = !muted; });
    set({ muted });
  },
  toggleCamera: () => {
    const cameraOff = !get().cameraOff;
    get().localStream?.getVideoTracks().forEach((track) => { track.enabled = !cameraOff; });
    set({ cameraOff });
  },
  switchCamera: () => get().localStream?.getVideoTracks().forEach((track) => track._switchCamera?.()),
  toggleSpeaker: () => {
    const speaker = !get().speaker;
    safeNativeCall("toggle speaker", () => InCallManager.setSpeakerphoneOn(speaker));
    set({ speaker });
  },
  tick: () => { if (get().startedAt) set({ duration: Math.floor((Date.now() - get().startedAt) / 1000) }); },
  cleanup: () => {
    clearCallTimers();
    const { callId, localStream } = get();
    rememberEndedCall(callId);
    if (callId) safeNativeCall("dismiss incoming notification", () => dismissIncomingCall(callId));
    safeNativeCall("stop ringtone", () => InCallManager.stopRingtone());
    localStream?.getTracks().forEach((track) => { try { track.stop(); } catch (error) { console.warn("CALL: track cleanup failed", error.message); } });
    if (peerConnection) {
      peerConnection.onicecandidate = null;
      peerConnection.ontrack = null;
      peerConnection.oniceconnectionstatechange = null;
      peerConnection.onconnectionstatechange = null;
      peerConnection.onicegatheringstatechange = null;
      try { peerConnection.close(); } catch (error) { console.warn("CALL: peer cleanup failed", error.message); }
    }
    peerConnection = null;
    pendingCandidates = [];
    remoteDescriptionPending = false;
    iceRestartAttempted = false;
    isCallInitiator = false;
    localIceRestartInProgress = false;
    remoteIceRestartReady = false;
    remoteRestartOfferReceived = false;
    safeNativeCall("stop audio routing", () => InCallManager.stop());
    set({ callState: "idle", connectionState: "new", callType: null, peer: null, callId: null, incomingOffer: null, localStream: null, remoteStream: null, muted: false, cameraOff: false, speaker: true, startedAt: null, duration: 0 });
  },
}));
