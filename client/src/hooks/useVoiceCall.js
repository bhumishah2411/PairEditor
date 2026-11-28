/**
 * useVoiceCall – Production-ready multi-user WebRTC Voice & Video Calling hook.
 * Uses native RTCPeerConnection mesh with STUN + optional TURN servers.
 * Relays signaling over the existing Socket.IO connection.
 * Features:
 *   - Live audio and video calling between room participants
 *   - Instant camera on/off toggling with hardware LED deactivation
 *   - Local preview stream & reactive remote streams map
 *   - Automatic ICE candidate queueing & polite-peer glare handling
 *   - Dynamic ICE server config fetched from backend (/api/ice-servers)
 *   - ICE restart recovery on transient/failed network transitions
 *   - Microphone mute/unmute & deafen support
 *   - Local voice activity / volume analyzer for real-time speaking indicators
 */
import { useState, useEffect, useRef, useCallback } from "react";
import toast from "react-hot-toast";

const SERVER_URL = import.meta.env.VITE_SERVER_URL || "http://localhost:3001";

const DEFAULT_ICE_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
  { urls: "stun:stun2.l.google.com:19302" },
];

function getEnvIceServers() {
  const servers = [...DEFAULT_ICE_SERVERS];
  const turnUrl = import.meta.env.VITE_TURN_URL;
  if (turnUrl) {
    const entry = { urls: turnUrl };
    if (import.meta.env.VITE_TURN_USERNAME) {
      entry.username = import.meta.env.VITE_TURN_USERNAME;
    }
    if (import.meta.env.VITE_TURN_CREDENTIAL) {
      entry.credential = import.meta.env.VITE_TURN_CREDENTIAL;
    }
    servers.push(entry);
  }
  return servers;
}

function findVideoTransceiver(pc) {
  return pc
    .getTransceivers()
    .find(
      (t) =>
        t.sender?.track?.kind === "video" ||
        t.receiver?.track?.kind === "video"
    );
}

function formatMediaError(err, requestedVideo) {
  const name = err.name || "";
  const msg = err.message || "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return requestedVideo
      ? "Camera or microphone permission was denied. Please allow access in browser permissions."
      : "Microphone permission was denied. Please allow access in browser permissions.";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return requestedVideo
      ? "No camera or microphone found on this device."
      : "No microphone found on this device.";
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return "Your camera or microphone is in use by another application.";
  }
  if (name === "OverconstrainedError") {
    return "Device does not satisfy requested video/audio constraints.";
  }
  return msg || "Unable to access media devices.";
}

export default function useVoiceCall({ socket }) {
  const [isInCall, setIsInCall] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [isDeafened, setIsDeafened] = useState(false);
  const [isVideoEnabled, setIsVideoEnabled] = useState(false);
  const [callMode, setCallMode] = useState("voice"); // "voice" | "video"
  const [participants, setParticipants] = useState([]);
  const [localStream, setLocalStream] = useState(null);
  const [remoteStreams, setRemoteStreams] = useState(new Map()); // peerId -> MediaStream

  // Refs for WebRTC resources
  const localStreamRef = useRef(null);
  const peerConnectionsRef = useRef(new Map()); // socketId -> RTCPeerConnection
  const audioElementsRef = useRef(new Map()); // socketId -> HTMLAudioElement
  const remoteStreamsRef = useRef(new Map()); // socketId -> MediaStream
  const pendingCandidatesRef = useRef(new Map()); // socketId -> RTCIceCandidateInit[]
  const makingOfferRef = useRef(new Map()); // socketId -> boolean
  const ignoreOfferRef = useRef(new Map()); // socketId -> boolean
  const iceRestartAttemptsRef = useRef(new Map()); // socketId -> number
  const iceConfigRef = useRef({ iceServers: getEnvIceServers() });
  const audioContextRef = useRef(null);
  const analyserRef = useRef(null);
  const speakingIntervalRef = useRef(null);
  const isSpeakingRef = useRef(false);
  const isDeafenedRef = useRef(false);
  const isInCallRef = useRef(false);
  const isMutedRef = useRef(false);

  // Keep refs in sync
  useEffect(() => {
    isDeafenedRef.current = isDeafened;
  }, [isDeafened]);

  useEffect(() => {
    isInCallRef.current = isInCall;
  }, [isInCall]);

  useEffect(() => {
    isMutedRef.current = isMuted;
  }, [isMuted]);

  // Fetch ICE / STUN / TURN config from backend (if configured)
  const refreshIceConfig = useCallback(async () => {
    try {
      const res = await fetch(`${SERVER_URL}/api/ice-servers`);
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data?.iceServers) && data.iceServers.length > 0) {
          iceConfigRef.current = { iceServers: data.iceServers };
          console.log(
            `[VoiceCall] Loaded ${data.iceServers.length} ICE server(s) from backend`
          );
        }
      }
    } catch (err) {
      console.warn("[VoiceCall] Using fallback ICE servers:", err.message);
    }
  }, []);

  useEffect(() => {
    refreshIceConfig();
  }, [refreshIceConfig]);

  // ── Clean up a single peer connection ──────────────────────────────────────
  const closePeer = useCallback((peerId) => {
    const pc = peerConnectionsRef.current.get(peerId);
    if (pc) {
      pc.onicecandidate = null;
      pc.ontrack = null;
      pc.onnegotiationneeded = null;
      pc.oniceconnectionstatechange = null;
      pc.onconnectionstatechange = null;
      pc.onsignalingstatechange = null;
      pc.close();
      peerConnectionsRef.current.delete(peerId);
    }

    const audio = audioElementsRef.current.get(peerId);
    if (audio) {
      audio.pause();
      audio.srcObject = null;
      audio.remove();
      audioElementsRef.current.delete(peerId);
    }

    pendingCandidatesRef.current.delete(peerId);
    makingOfferRef.current.delete(peerId);
    ignoreOfferRef.current.delete(peerId);
    iceRestartAttemptsRef.current.delete(peerId);
    remoteStreamsRef.current.delete(peerId);
    setRemoteStreams(new Map(remoteStreamsRef.current));
  }, []);

  // ── Clean up all WebRTC connections & media tracks ────────────────────────
  const cleanupAll = useCallback(() => {
    Array.from(peerConnectionsRef.current.keys()).forEach((peerId) =>
      closePeer(peerId)
    );
    peerConnectionsRef.current.clear();
    audioElementsRef.current.clear();
    pendingCandidatesRef.current.clear();
    makingOfferRef.current.clear();
    ignoreOfferRef.current.clear();
    iceRestartAttemptsRef.current.clear();
    remoteStreamsRef.current.clear();
    setRemoteStreams(new Map());

    // Stop speaking detection
    if (speakingIntervalRef.current) {
      clearInterval(speakingIntervalRef.current);
      speakingIntervalRef.current = null;
    }
    if (audioContextRef.current && audioContextRef.current.state !== "closed") {
      audioContextRef.current.close().catch(() => {});
      audioContextRef.current = null;
    }

    // Stop all local tracks (mic + camera)
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((track) => track.stop());
      localStreamRef.current = null;
    }
    setLocalStream(null);

    isInCallRef.current = false;
    isMutedRef.current = false;
    isDeafenedRef.current = false;
    setIsInCall(false);
    setIsConnecting(false);
    setIsMuted(false);
    setIsDeafened(false);
    setIsVideoEnabled(false);
    setCallMode("voice");
  }, [closePeer]);

  // ── Helper to play remote audio & recover from browser autoplay blocks ─────
  const playRemoteAudio = useCallback((peerId, audio) => {
    audio.muted = isDeafenedRef.current;
    audio
      .play()
      .then(() => {
        console.log(`[VoiceCall][Audio] Playback active for peer ${peerId}`);
      })
      .catch((err) => {
        console.warn(
          `[VoiceCall][Audio] Playback blocked for ${peerId} (${err.name}):`,
          err.message
        );
        if (err.name === "NotAllowedError") {
          toast("Click anywhere to enable call audio", {
            id: "voice-autoplay-unlock",
            icon: "🔊",
          });
          const resumeAll = () => {
            audioElementsRef.current.forEach((el, id) => {
              el.muted = isDeafenedRef.current;
              el.play()
                .then(() => {
                  console.log(
                    `[VoiceCall][Audio] Resumed playback for peer ${id} after user interaction`
                  );
                })
                .catch(() => {});
            });
            window.removeEventListener("pointerdown", resumeAll);
            window.removeEventListener("keydown", resumeAll);
          };
          window.addEventListener("pointerdown", resumeAll, { once: true });
          window.addEventListener("keydown", resumeAll, { once: true });
        }
      });
  }, []);

  // ── Helper to update remote MediaStream with a fresh reference ─────────────
  const updateRemoteStream = useCallback((peerId, track, remove = false) => {
    const existing = remoteStreamsRef.current.get(peerId);
    const prevTracks = existing ? existing.getTracks() : [];

    let nextTracks;
    if (remove) {
      nextTracks = prevTracks.filter((t) => t.id !== track.id);
    } else {
      // Replace any previous ended or same-id track, keep active tracks of other kinds
      nextTracks = prevTracks.filter(
        (t) =>
          t.readyState !== "ended" &&
          t.id !== track.id &&
          t.kind !== track.kind
      );
      nextTracks.push(track);
    }

    const updatedStream = new MediaStream(nextTracks);
    remoteStreamsRef.current.set(peerId, updatedStream);
    setRemoteStreams(new Map(remoteStreamsRef.current));
    return updatedStream;
  }, []);

  // ── Create or get RTCPeerConnection for a peer ─────────────────────────────
  const createPeerConnection = useCallback(
    (peerId) => {
      const existingPc = peerConnectionsRef.current.get(peerId);
      if (
        existingPc &&
        existingPc.connectionState !== "closed" &&
        existingPc.signalingState !== "closed"
      ) {
        return existingPc;
      }
      if (existingPc) {
        closePeer(peerId);
      }

      const pc = new RTCPeerConnection(iceConfigRef.current);
      peerConnectionsRef.current.set(peerId, pc);
      pendingCandidatesRef.current.set(peerId, []);
      makingOfferRef.current.set(peerId, false);
      ignoreOfferRef.current.set(peerId, false);
      iceRestartAttemptsRef.current.set(peerId, 0);
      console.log("[VoiceCall] PeerConnection created for:", peerId);

      // 1. Add local audio tracks if available
      if (localStreamRef.current) {
        localStreamRef.current.getAudioTracks().forEach((track) => {
          pc.addTrack(track, localStreamRef.current);
        });
      }

      // 2. Add local video track if available; otherwise add a video transceiver
      // so video m-line is pre-negotiated and replaceTrack works seamlessly later.
      const videoTracks = localStreamRef.current
        ? localStreamRef.current.getVideoTracks()
        : [];
      if (videoTracks.length > 0) {
        videoTracks.forEach((track) => {
          pc.addTrack(track, localStreamRef.current);
        });
      } else {
        try {
          pc.addTransceiver("video", { direction: "sendrecv" });
        } catch (e) {
          console.warn("[VoiceCall] Transceiver add warning:", e);
        }
      }

      // 3. Send ICE candidates to peer
      pc.onicecandidate = (event) => {
        if (event.candidate && socket) {
          console.log(
            `[VoiceCall] Sending ICE candidate (${event.candidate.type || "host"}) to:`,
            peerId
          );
          socket.emit("voice-call-signal", {
            to: peerId,
            signal: { type: "candidate", candidate: event.candidate },
          });
        }
      };

      // 4. Receive remote audio/video tracks
      pc.ontrack = (event) => {
        const track = event.track;
        console.log(
          `[VoiceCall] Remote ${track.kind} track received from ${peerId} (id=${track.id}, readyState=${track.readyState}, muted=${track.muted})`
        );

        updateRemoteStream(peerId, track, false);

        // Dedicated background audio element for smooth, echo-free incoming sound
        if (track.kind === "audio") {
          let audio = audioElementsRef.current.get(peerId);
          if (!audio) {
            audio = document.createElement("audio");
            audio.autoplay = true;
            audio.playsInline = true;
            audio.style.display = "none";
            document.body.appendChild(audio);
            audioElementsRef.current.set(peerId, audio);
          }
          // Use a dedicated audio-only MediaStream so video tracks never interfere
          audio.srcObject = new MediaStream([track]);
          console.log(`[VoiceCall][Audio] Attached remote audio stream for ${peerId}`);
          playRemoteAudio(peerId, audio);
        }

        track.onended = () => {
          console.log(`[VoiceCall] Remote ${track.kind} track ended from ${peerId}`);
          updateRemoteStream(peerId, track, true);
        };

        track.onmute = () => {
          console.log(`[VoiceCall] Remote ${track.kind} track muted from ${peerId}`);
          setRemoteStreams(new Map(remoteStreamsRef.current));
        };

        track.onunmute = () => {
          console.log(`[VoiceCall] Remote ${track.kind} track unmuted from ${peerId}`);
          updateRemoteStream(peerId, track, false);
          if (track.kind === "audio") {
            const audio = audioElementsRef.current.get(peerId);
            if (audio && audio.paused) {
              playRemoteAudio(peerId, audio);
            }
          }
        };
      };

      // 5. Signaling & ICE state monitoring with recovery
      pc.onsignalingstatechange = () => {
        console.log(
          `[VoiceCall] Signaling state (${peerId}): ${pc.signalingState}`
        );
      };

      const attemptIceRestart = async () => {
        const attempts = iceRestartAttemptsRef.current.get(peerId) || 0;
        if (attempts >= 2) {
          console.error(
            `[VoiceCall] ICE recovery failed after ${attempts} attempts for ${peerId}`
          );
          toast.error("Video connection failed. Check network or TURN server settings.");
          closePeer(peerId);
          return;
        }
        iceRestartAttemptsRef.current.set(peerId, attempts + 1);
        console.warn(
          `[VoiceCall] Attempting ICE restart #${attempts + 1} for ${peerId}`
        );
        try {
          makingOfferRef.current.set(peerId, true);
          const offer = await pc.createOffer({ iceRestart: true });
          await pc.setLocalDescription(offer);
          socket?.emit("voice-call-signal", {
            to: peerId,
            signal: { type: "offer", sdp: pc.localDescription },
          });
        } catch (err) {
          console.warn("[VoiceCall] ICE restart error:", err);
        } finally {
          makingOfferRef.current.set(peerId, false);
        }
      };

      pc.oniceconnectionstatechange = () => {
        console.log(
          `[VoiceCall] ICE connection state (${peerId}): ${pc.iceConnectionState}`
        );
        if (
          pc.iceConnectionState === "connected" ||
          pc.iceConnectionState === "completed"
        ) {
          iceRestartAttemptsRef.current.set(peerId, 0);
        } else if (pc.iceConnectionState === "failed") {
          attemptIceRestart();
        }
      };

      pc.onconnectionstatechange = () => {
        console.log(
          `[VoiceCall] Connection state (${peerId}): ${pc.connectionState}`
        );
        if (pc.connectionState === "connected") {
          iceRestartAttemptsRef.current.set(peerId, 0);
        } else if (pc.connectionState === "failed") {
          attemptIceRestart();
        } else if (pc.connectionState === "closed") {
          closePeer(peerId);
        }
      };

      return pc;
    },
    [socket, closePeer, updateRemoteStream, playRemoteAudio]
  );

  // ── Setup Voice Activity (Speaking) Detection ──────────────────────────────
  const setupAudioAnalysis = useCallback(
    (stream) => {
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;

        const audioCtx = new AudioCtx();
        if (audioCtx.state === "suspended") {
          audioCtx.resume().catch(() => {});
        }
        audioContextRef.current = audioCtx;

        const source = audioCtx.createMediaStreamSource(stream);
        const analyser = audioCtx.createAnalyser();
        analyser.fftSize = 512;
        analyser.smoothingTimeConstant = 0.4;
        source.connect(analyser);
        analyserRef.current = analyser;

        const dataArray = new Uint8Array(analyser.frequencyBinCount);

        speakingIntervalRef.current = setInterval(() => {
          if (!analyserRef.current || isMutedRef.current) {
            if (isSpeakingRef.current) {
              isSpeakingRef.current = false;
              socket?.emit("voice-call-speaking", { speaking: false });
            }
            return;
          }

          analyserRef.current.getByteFrequencyData(dataArray);
          let sum = 0;
          for (let i = 0; i < dataArray.length; i++) {
            sum += dataArray[i];
          }
          const avg = sum / dataArray.length;
          const nowSpeaking = avg > 14;

          if (nowSpeaking !== isSpeakingRef.current) {
            isSpeakingRef.current = nowSpeaking;
            socket?.emit("voice-call-speaking", { speaking: nowSpeaking });
          }
        }, 120);
      } catch (err) {
        console.warn("[VoiceCall] Audio analysis setup error:", err);
      }
    },
    [socket]
  );

  // ── Join Call (Voice or Video) ─────────────────────────────────────────────
  const joinCall = useCallback(
    async ({ video = false } = {}) => {
      if (isInCall || isConnecting || !socket) return;
      setIsConnecting(true);

      let stream = null;
      let actualVideo = false;

      try {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          throw new Error(
            "WebRTC media calling is not supported in this browser (HTTPS required)."
          );
        }

        // Ensure latest ICE config is loaded before creating peer connections
        await refreshIceConfig();

        try {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
            },
            video: video
              ? { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: "user" }
              : false,
          });
          actualVideo = Boolean(video && stream.getVideoTracks().length > 0);
        } catch (err) {
          if (video) {
            console.warn(
              "[VoiceCall] Video capture failed, trying audio-only fallback:",
              err
            );
            toast(formatMediaError(err, true) + " Joining with audio only...", {
              icon: "⚠️",
            });
            stream = await navigator.mediaDevices.getUserMedia({
              audio: {
                echoCancellation: true,
                noiseSuppression: true,
                autoGainControl: true,
              },
              video: false,
            });
            actualVideo = false;
          } else {
            throw err;
          }
        }

        const audioTracks = stream.getAudioTracks();
        audioTracks.forEach((t) => {
          t.enabled = true;
        });

        const modeTag = actualVideo ? "[Video]" : "[Voice]";
        console.log(
          `[VoiceCall]${modeTag} Local media obtained: audioTracks=${audioTracks.length} (enabled=${audioTracks.map((t) => t.enabled).join(",")}), videoTracks=${stream.getVideoTracks().length}`
        );

        localStreamRef.current = stream;
        setLocalStream(stream);
        setIsMuted(false);
        isMutedRef.current = false;
        setIsVideoEnabled(actualVideo);
        setCallMode(actualVideo ? "video" : "voice");
        setupAudioAnalysis(stream);

        isInCallRef.current = true;
        setIsInCall(true);

        // Notify server that we joined the call
        socket.emit("voice-call-join", { video: actualVideo });

        if (actualVideo) {
          toast.success("Joined video call", { icon: "📹" });
        } else {
          toast.success("Joined voice call", { icon: "🎙️" });
        }
      } catch (err) {
        console.error("[VoiceCall] Join error:", err);
        toast.error(formatMediaError(err, video));
        cleanupAll();
      } finally {
        setIsConnecting(false);
      }
    },
    [isInCall, isConnecting, socket, refreshIceConfig, setupAudioAnalysis, cleanupAll]
  );

  const startVideoCall = useCallback(() => joinCall({ video: true }), [joinCall]);
  const startVoiceCall = useCallback(() => joinCall({ video: false }), [joinCall]);

  // ── Leave Call ─────────────────────────────────────────────────────────────
  const leaveCall = useCallback(() => {
    if (!isInCall) return;
    if (socket) {
      socket.emit("voice-call-leave");
    }
    cleanupAll();
    toast("Left call", { icon: "👋" });
  }, [isInCall, socket, cleanupAll]);

  // ── Toggle Mute Microphone ─────────────────────────────────────────────────
  const toggleMute = useCallback(() => {
    if (!localStreamRef.current) return;
    const nextMuted = !isMuted;
    localStreamRef.current.getAudioTracks().forEach((track) => {
      track.enabled = !nextMuted;
    });
    setIsMuted(nextMuted);
    isMutedRef.current = nextMuted;
    console.log(`[VoiceCall][Audio] Microphone ${nextMuted ? "muted" : "unmuted"}`);
    socket?.emit("voice-call-mute", { muted: nextMuted });
  }, [isMuted, socket]);

  // ── Toggle Camera / Video ──────────────────────────────────────────────────
  const toggleVideo = useCallback(async () => {
    if (!isInCall) return;

    if (isVideoEnabled) {
      // 1. Turn camera OFF
      if (localStreamRef.current) {
        localStreamRef.current.getVideoTracks().forEach((track) => {
          track.stop();
          localStreamRef.current.removeTrack(track);
        });
      }

      // Replace track on all existing peer connections with null (keeps transceiver intact)
      peerConnectionsRef.current.forEach((pc, peerId) => {
        const transceiver = findVideoTransceiver(pc);
        if (transceiver?.sender) {
          transceiver.sender
            .replaceTrack(null)
            .catch((e) => console.warn(`[VoiceCall] replaceTrack(null) error (${peerId}):`, e));
        }
      });

      setIsVideoEnabled(false);
      setLocalStream(
        localStreamRef.current
          ? new MediaStream(localStreamRef.current.getTracks())
          : null
      );
      socket?.emit("voice-call-video", { video: false });
      toast("Camera turned off", { icon: "📷" });
    } else {
      // 2. Turn camera ON
      try {
        const camStream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: "user" },
        });
        const newTrack = camStream.getVideoTracks()[0];
        if (!newTrack) throw new Error("No video track found.");

        if (!localStreamRef.current) {
          localStreamRef.current = new MediaStream();
        }
        localStreamRef.current.addTrack(newTrack);

        // Update senders on all active peer connections
        for (const [peerId, pc] of peerConnectionsRef.current.entries()) {
          const transceiver = findVideoTransceiver(pc);
          if (transceiver?.sender) {
            if (transceiver.direction !== "sendrecv") {
              transceiver.direction = "sendrecv";
            }
            await transceiver.sender
              .replaceTrack(newTrack)
              .catch((e) => console.warn(`[VoiceCall] replaceTrack error (${peerId}):`, e));
            console.log(`[VoiceCall] Replaced video track on existing transceiver for ${peerId}`);
          } else {
            pc.addTrack(newTrack, localStreamRef.current);
            try {
              makingOfferRef.current.set(peerId, true);
              const offer = await pc.createOffer();
              await pc.setLocalDescription(offer);
              socket?.emit("voice-call-signal", {
                to: peerId,
                signal: { type: "offer", sdp: pc.localDescription },
              });
              console.log(`[VoiceCall] Sent renegotiation offer after camera-on to ${peerId}`);
            } catch (err) {
              console.warn("[VoiceCall] Offer after camera-on error:", err);
            } finally {
              makingOfferRef.current.set(peerId, false);
            }
          }
        }

        setIsVideoEnabled(true);
        setCallMode("video");
        setLocalStream(new MediaStream(localStreamRef.current.getTracks()));
        socket?.emit("voice-call-video", { video: true });
        toast.success("Camera turned on", { icon: "📹" });
      } catch (err) {
        console.error("[VoiceCall] Camera toggle error:", err);
        toast.error(formatMediaError(err, true));
      }
    }
  }, [isInCall, isVideoEnabled, socket]);

  // ── Toggle Deafen (Mute incoming sounds) ───────────────────────────────────
  const toggleDeafen = useCallback(() => {
    const nextDeafened = !isDeafened;
    setIsDeafened(nextDeafened);
    isDeafenedRef.current = nextDeafened;
    audioElementsRef.current.forEach((audio) => {
      audio.muted = nextDeafened;
    });
  }, [isDeafened]);

  // ── Socket event listeners (stable, no isInCall dependency) ────────────────
  useEffect(() => {
    if (!socket) return;

    const handleParticipantsUpdate = (callUsers) => {
      setParticipants(Array.isArray(callUsers) ? callUsers : []);
    };

    const handleUserJoined = (user) => {
      console.log("[VoiceCall] Participant joined:", user.name, user.id);
      setParticipants((prev) => {
        if (prev.some((p) => p.id === user.id)) {
          return prev.map((p) => (p.id === user.id ? user : p));
        }
        return [...prev, user];
      });
      if (isInCallRef.current && user.id !== socket.id) {
        toast(`${user.name} joined the call`, { icon: user.video ? "📹" : "🎧" });
      }
    };

    const handleUserLeft = ({ id }) => {
      console.log("[VoiceCall] Participant left:", id);
      setParticipants((prev) => prev.filter((p) => p.id !== id));
      closePeer(id);
    };

    const handleUserMuted = ({ id, muted }) => {
      setParticipants((prev) =>
        prev.map((p) => (p.id === id ? { ...p, muted } : p))
      );
    };

    const handleUserVideo = ({ id, video }) => {
      setParticipants((prev) =>
        prev.map((p) => (p.id === id ? { ...p, video: Boolean(video) } : p))
      );
    };

    const handleUserSpeaking = ({ id, speaking }) => {
      setParticipants((prev) =>
        prev.map((p) => (p.id === id ? { ...p, speaking } : p))
      );
    };

    // Existing call participants received upon joining call:
    // As the new joiner, initiate an offer to each existing participant.
    const handleCallUsers = async (callUsers) => {
      if (!Array.isArray(callUsers)) return;
      console.log(
        `[VoiceCall] Received ${callUsers.length} existing call participant(s)`
      );
      for (const peer of callUsers) {
        if (peer.id === socket.id) continue;
        try {
          const pc = createPeerConnection(peer.id);
          makingOfferRef.current.set(peer.id, true);
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          console.log("[VoiceCall] Offer created & sent to:", peer.id);
          socket.emit("voice-call-signal", {
            to: peer.id,
            signal: { type: "offer", sdp: pc.localDescription },
          });
        } catch (err) {
          console.warn("[VoiceCall] Error creating offer to", peer.id, err);
        } finally {
          makingOfferRef.current.set(peer.id, false);
        }
      }
    };

    // Handle incoming WebRTC signal (offer, answer, candidate) with polite-peer glare handling
    const handleCallSignal = async ({ from, signal }) => {
      if (!signal || !from || from === socket.id) return;
      if (!isInCallRef.current) return;

      try {
        const pc = createPeerConnection(from);
        const isPolite = socket.id < from;

        if (signal.type === "offer") {
          const offerCollision =
            makingOfferRef.current.get(from) || pc.signalingState !== "stable";

          const ignoreOffer = !isPolite && offerCollision;
          ignoreOfferRef.current.set(from, ignoreOffer);
          if (ignoreOffer) {
            console.warn(
              `[VoiceCall] Ignoring colliding offer from ${from} (impolite peer)`
            );
            return;
          }

          if (offerCollision && isPolite) {
            console.log(
              `[VoiceCall] Rolling back local offer for colliding offer from ${from} (polite peer)`
            );
            await pc.setLocalDescription({ type: "rollback" });
          }

          console.log("[VoiceCall] Offer received from:", from);
          await pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));

          // Flush queued candidates
          const queued = pendingCandidatesRef.current.get(from) || [];
          for (const cand of queued) {
            await pc
              .addIceCandidate(new RTCIceCandidate(cand))
              .catch((e) => console.warn("[VoiceCall] Queued ICE error:", e));
          }
          pendingCandidatesRef.current.set(from, []);

          // Create and send answer
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          console.log("[VoiceCall] Answer created & sent to:", from);
          socket.emit("voice-call-signal", {
            to: from,
            signal: { type: "answer", sdp: pc.localDescription },
          });
        } else if (signal.type === "answer") {
          console.log("[VoiceCall] Answer received from:", from);
          if (pc.signalingState === "have-local-offer") {
            await pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));

            // Flush queued candidates
            const queued = pendingCandidatesRef.current.get(from) || [];
            for (const cand of queued) {
              await pc
                .addIceCandidate(new RTCIceCandidate(cand))
                .catch((e) => console.warn("[VoiceCall] Queued ICE error:", e));
            }
            pendingCandidatesRef.current.set(from, []);
          } else {
            console.warn(
              `[VoiceCall] Ignored answer from ${from} in signalingState=${pc.signalingState}`
            );
          }
        } else if (signal.type === "candidate" && signal.candidate) {
          console.log("[VoiceCall] ICE candidate received from:", from);
          if (!pc.remoteDescription) {
            const queued = pendingCandidatesRef.current.get(from) || [];
            queued.push(signal.candidate);
            pendingCandidatesRef.current.set(from, queued);
          } else {
            try {
              await pc.addIceCandidate(new RTCIceCandidate(signal.candidate));
            } catch (err) {
              if (!ignoreOfferRef.current.get(from)) {
                console.warn("[VoiceCall] Error adding ICE candidate:", err);
              }
            }
          }
        }
      } catch (err) {
        console.warn("[VoiceCall] Signal handling error from", from, err);
      }
    };

    socket.on("voice-call-participants-update", handleParticipantsUpdate);
    socket.on("voice-call-user-joined", handleUserJoined);
    socket.on("voice-call-user-left", handleUserLeft);
    socket.on("voice-call-user-muted", handleUserMuted);
    socket.on("voice-call-user-video", handleUserVideo);
    socket.on("voice-call-user-speaking", handleUserSpeaking);
    socket.on("voice-call-users", handleCallUsers);
    socket.on("voice-call-signal", handleCallSignal);

    return () => {
      socket.off("voice-call-participants-update", handleParticipantsUpdate);
      socket.off("voice-call-user-joined", handleUserJoined);
      socket.off("voice-call-user-left", handleUserLeft);
      socket.off("voice-call-user-muted", handleUserMuted);
      socket.off("voice-call-user-video", handleUserVideo);
      socket.off("voice-call-user-speaking", handleUserSpeaking);
      socket.off("voice-call-users", handleCallUsers);
      socket.off("voice-call-signal", handleCallSignal);
    };
  }, [socket, createPeerConnection, closePeer]);

  // Clean up on component unmount
  useEffect(() => {
    return () => {
      cleanupAll();
    };
  }, [cleanupAll]);

  return {
    isInCall,
    isConnecting,
    isMuted,
    isDeafened,
    isVideoEnabled,
    callMode,
    participants,
    localStream,
    remoteStreams,
    joinCall,
    startVideoCall,
    startVoiceCall,
    leaveCall,
    toggleMute,
    toggleVideo,
    toggleDeafen,
    callCount: participants.length,
  };
}
