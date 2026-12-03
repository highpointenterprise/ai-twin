import { Room, RoomEvent, Track } from "livekit-client";

const token = location.hash.slice(1);
history.replaceState(null, "", location.pathname);
const endpoint = new URL(location.href);
endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
endpoint.pathname = endpoint.pathname.replace("/meetings/agent/", "/meeting-media/");
const socket = new WebSocket(endpoint);
const output = new AudioContext({ sampleRate: 24000 });
const input = new AudioContext({ sampleRate: 16000 });
const avatarGain = output.createGain();
avatarGain.gain.value = 0;
avatarGain.connect(output.destination);
const analyser = output.createAnalyser();
analyser.fftSize = 1024;
const samples = new Float32Array(analyser.fftSize);
let room: Room | undefined;
let source: MediaStreamAudioSourceNode | undefined;
let nextAt = 0, generation = 0, speaking = false, quietSince = performance.now();
const nodes = new Set<AudioBufferSourceNode>();
const timers = new Set<ReturnType<typeof setTimeout>>();
const video = document.createElement("video");
video.autoplay = true; video.muted = true; video.playsInline = true;
video.style.cssText = "position:fixed;inset:0;width:100%;height:100%;object-fit:contain;background:#111";
document.body.append(video);
const send = (value: object) => {
  if (socket.readyState !== WebSocket.OPEN) return;
  if (socket.bufferedAmount > 1024 * 1024) { socket.close(); return; }
  socket.send(JSON.stringify(value));
};
const clear = () => {
  generation++;
  for (const node of nodes) { node.onended = null; node.stop(); }
  nodes.clear();
  for (const timer of timers) clearTimeout(timer);
  timers.clear(); nextAt = output.currentTime;
  speaking = false; avatarGain.gain.value = 0;
};
const drain = async () => {
  const started = performance.now(), version = generation;
  quietSince = started;
  while (version === generation && performance.now() - started < 10000) {
    analyser.getFloatTimeDomainData(samples);
    if (samples.some(value => Math.abs(value) > 0.005)) quietSince = performance.now();
    if (performance.now() - started > 300 && performance.now() - quietSince > 180) return;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  if (version === generation) throw new Error("Avatar playback did not drain.");
};
const avatar = async (url: string, token: string) => {
  await room?.disconnect();
  source?.disconnect();
  room = new Room({ adaptiveStream: false, dynacast: false });
  const receiver = room;
  const stream = new MediaStream();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Avatar tracks timed out.")), 30000);
    receiver.on(RoomEvent.Disconnected, () => { clearTimeout(timer); reject(new Error("Avatar disconnected.")); send({ type: "error" }); });
    receiver.on(RoomEvent.TrackSubscribed, track => {
      if (![Track.Kind.Video, Track.Kind.Audio].includes(track.kind)) return;
      stream.addTrack(track.mediaStreamTrack);
      if (!stream.getAudioTracks().length || !stream.getVideoTracks().length || source) return;
      source = output.createMediaStreamSource(stream);
      source.connect(avatarGain); source.connect(analyser);
      video.srcObject = stream;
      void video.play().then(() => { clearTimeout(timer); resolve(); }, reject);
    });
    void receiver.connect(url, token).catch(error => { clearTimeout(timer); reject(error); });
  });
};
socket.onopen = () => send({ type: "auth", token });
socket.onmessage = async ({ data }) => {
  let message: { type: string; audio?: string; name?: string; id?: string; speaking?: boolean; room?: { url: string; token: string } };
  let stage = "decode-message";
  try {
    message = JSON.parse(data);
    stage = message.type;
    if (message.type === "authenticated") {
      await Promise.all([output.resume(), input.resume()]);
      stage = "microphone-access";
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }, video: false });
      stage = "audio-capture-worklet";
      const worklet = `class Capture extends AudioWorkletProcessor { constructor(){super();this.samples=new Int16Array(800);this.used=0;} process(inputs){const channels=inputs[0];if(!channels?.length)return true;for(let i=0;i<channels[0].length;i++){let value=0;for(const channel of channels)value+=channel[i]||0;value/=channels.length;this.samples[this.used++]=Math.max(-32768,Math.min(32767,Math.round(value*32767)));if(this.used===800){this.port.postMessage(this.samples.buffer,[this.samples.buffer]);this.samples=new Int16Array(800);this.used=0;}}return true;}}registerProcessor('meeting-capture',Capture);`;
      const blob = URL.createObjectURL(new Blob([worklet], { type: "text/javascript" }));
      try { await input.audioWorklet.addModule(blob); } finally { URL.revokeObjectURL(blob); }
      const capture = new AudioWorkletNode(input, "meeting-capture");
      const silent = input.createGain(); silent.gain.value = 0;
      input.createMediaStreamSource(stream).connect(capture).connect(silent).connect(input.destination);
      capture.port.onmessage = ({ data }: MessageEvent<ArrayBuffer>) => send({ type: "audio", audio: btoa(String.fromCharCode(...new Uint8Array(data))) });
      send({ type: "ready" });
    } else if (message.type === "audio" && message.audio) {
      const bytes = Uint8Array.from(atob(message.audio), c => c.charCodeAt(0));
      if (bytes.length % 2 || nextAt - output.currentTime > 30) throw new Error("Invalid audio output.");
      const buffer = output.createBuffer(1, bytes.length / 2, 24000), view = new DataView(bytes.buffer);
      const samples = buffer.getChannelData(0);
      for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true) / 32768;
      const node = output.createBufferSource(); node.buffer = buffer; node.connect(output.destination);
      nodes.add(node); node.onended = () => nodes.delete(node);
      nextAt = Math.max(output.currentTime, nextAt); node.start(nextAt); nextAt += buffer.duration;
    } else if (message.type === "mark") {
      const version = generation;
      const timer = setTimeout(() => { timers.delete(timer); if (version === generation) send({ type: "mark", name: message.name }); }, Math.max(0, nextAt - output.currentTime) * 1000 + 30);
      timers.add(timer);
    } else if (message.type === "clear") clear();
    else if (message.type === "speaking") { speaking = !!message.speaking; avatarGain.gain.value = speaking ? 1 : 0; }
    else if (message.type === "avatar" && message.room) { await avatar(message.room.url, message.room.token); send({ type: "ack", id: message.id, ok: true }); }
    else if (message.type === "drain") { await drain(); send({ type: "ack", id: message.id, ok: true }); }
  } catch (error) { send({ type: "error", stage, errorName: error instanceof Error ? error.name : "Error" }); }
};
socket.onclose = () => { clear(); void room?.disconnect(); void input.close(); void output.close(); };
socket.onerror = () => socket.close();
