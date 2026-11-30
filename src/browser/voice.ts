import type { Command, VoiceMember, VoiceSignal } from '../shared/protocol.js'

export type VoiceClientCommand = Extract<
  Command,
  { type: 'voice-join' | 'voice-leave' | 'voice-mute' | 'voice-speaking' | 'voice-signal' }
>

export type VoiceMode = 'continuous' | 'push-to-talk'

export interface VoiceClientState {
  joined: boolean
  joining: boolean
  muted: boolean
  mode: VoiceMode
  transmitting: boolean
  speaking: boolean
  selfId: string | null
  members: VoiceMember[]
}

export interface RoomVoiceClientOptions {
  send: (command: VoiceClientCommand) => boolean | void
  onStateChange?: (state: VoiceClientState) => void
  onError?: (error: Error) => void
  iceServers?: RTCIceServer[]
  mode?: VoiceMode
}

interface PeerEntry {
  id: string
  pc: RTCPeerConnection
  makingOffer: boolean
  ignoreOffer: boolean
  isSettingRemoteAnswerPending: boolean
  pendingCandidates: RTCIceCandidateInit[]
  audio: HTMLAudioElement | null
  remoteStream: MediaStream | null
  signalQueue: Promise<void>
}

const defaultIceServers: RTCIceServer[] = [{ urls: 'stun:stun.l.google.com:19302' }]
const maxPendingCandidates = 128
const speakStartThreshold = 0.025
const speakStopThreshold = 0.012
const speakHoldoffMs = 350
const speakSampleIntervalMs = 100

function toVoiceError(error: unknown, fallback: string): Error {
  if (error instanceof Error) {
    if (error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError') {
      return new Error('未获得麦克风权限，请在浏览器中允许访问麦克风')
    }
    if (error.name === 'NotFoundError' || error.name === 'DevicesNotFoundError') {
      return new Error('未检测到可用的麦克风设备')
    }
    if (error.name === 'NotReadableError' || error.name === 'TrackStartError') {
      return new Error('麦克风正被其他应用占用或无法读取')
    }
    if (error.name === 'OverconstrainedError') {
      return new Error('麦克风不支持所需的音频参数')
    }
    return error
  }
  return new Error(fallback)
}

export class RoomVoiceClient {
  private readonly peers = new Map<string, PeerEntry>()
  private members: VoiceMember[] = []
  private localStream: MediaStream | null = null
  private audioContext: AudioContext | null = null
  private audioSource: MediaStreamAudioSourceNode | null = null
  private analyser: AnalyserNode | null = null
  private speakTimer: ReturnType<typeof setInterval> | null = null
  private lastLoudAt = 0
  private selfId: string | null = null
  private joined = false
  private joining = false
  private muted = false
  private mode: VoiceMode
  private holdActive = false
  private speaking = false
  private destroyed = false
  private joinGeneration = 0

  constructor(private readonly options: RoomVoiceClientOptions) {
    this.mode = options.mode ?? 'continuous'
  }

  isJoined(): boolean {
    return this.joined
  }

  isMuted(): boolean {
    return this.muted
  }

  getState(): VoiceClientState {
    return {
      joined: this.joined,
      joining: this.joining,
      muted: this.muted,
      mode: this.mode,
      transmitting: this.joined && !this.transmissionMuted(),
      speaking: this.speaking,
      selfId: this.selfId,
      members: this.members.map(member => ({ ...member })),
    }
  }

  async join(selfId: string): Promise<void> {
    if (this.destroyed || this.joining || this.joined) return
    const generation = ++this.joinGeneration
    this.joining = true
    this.selfId = selfId
    this.muted = false
    this.holdActive = false
    this.speaking = false
    this.emitState()

    try {
      const nav = (globalThis as { navigator?: Navigator }).navigator
      if (!nav?.mediaDevices?.getUserMedia) {
        throw new Error('当前环境不支持麦克风语音通话（需使用 HTTPS 或 localhost）')
      }
      const rtcCtor = (globalThis as { RTCPeerConnection?: typeof RTCPeerConnection }).RTCPeerConnection
      if (typeof rtcCtor !== 'function') {
        throw new Error('当前浏览器不支持 WebRTC 语音通话')
      }

      const stream = await nav.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      })

      if (this.destroyed || generation !== this.joinGeneration) {
        this.stopStream(stream)
        return
      }

      this.localStream = stream
      for (const track of stream.getAudioTracks()) {
        track.enabled = !this.transmissionMuted()
      }
      this.joining = false
      this.joined = true
      this.startSpeakingMonitor(stream)
      this.safeSend({ type: 'voice-join' })
      if (this.transmissionMuted()) {
        this.safeSend({ type: 'voice-mute', muted: true })
      }
      this.reconcilePeers()
      this.emitState()
    } catch (rawError) {
      if (this.destroyed || generation !== this.joinGeneration) {
        return
      }
      const error = toVoiceError(rawError, '无法加入语音频道')
      this.joining = false
      this.joined = false
      this.selfId = null
      this.muted = false
      this.holdActive = false
      this.speaking = false
      this.stopSpeakingMonitor()
      this.stopLocalStream()
      this.emitState()
      this.reportError(error)
      throw error
    }
  }

  leave(): void {
    this.joinGeneration++
    const wasActive = this.joined || this.joining
    this.joining = false
    this.joined = false
    this.selfId = null
    this.muted = false
    this.holdActive = false
    this.speaking = false
    this.stopSpeakingMonitor()
    this.stopLocalStream()
    this.closeAllPeers()
    if (wasActive) {
      this.safeSend({ type: 'voice-leave' })
    }
    this.emitState()
  }

  setMuted(muted: boolean): void {
    if (this.muted === muted) return
    const previouslyMuted = this.transmissionMuted()
    this.muted = muted
    if (muted) this.holdActive = false
    this.syncTransmission(previouslyMuted)
  }

  setMode(mode: VoiceMode): void {
    if (this.mode === mode) return
    const previouslyMuted = this.transmissionMuted()
    this.mode = mode
    this.holdActive = false
    this.syncTransmission(previouslyMuted)
  }

  setTalkHeld(held: boolean): void {
    if (this.holdActive === held || (held && (!this.joined || this.muted || this.mode !== 'push-to-talk'))) return
    const previouslyMuted = this.transmissionMuted()
    this.holdActive = held
    this.syncTransmission(previouslyMuted)
  }

  private transmissionMuted() {
    return this.muted || (this.mode === 'push-to-talk' && !this.holdActive)
  }

  private syncTransmission(previouslyMuted: boolean): void {
    const muted = this.transmissionMuted()
    if (this.localStream && previouslyMuted !== muted) {
      for (const track of this.localStream.getAudioTracks()) {
        track.enabled = !muted
      }
    }
    if (muted && this.speaking) {
      this.speaking = false
      if (this.joined) {
        this.safeSend({ type: 'voice-speaking', speaking: false })
      }
    }
    if (this.joined && previouslyMuted !== muted) {
      this.safeSend({ type: 'voice-mute', muted })
    }
    this.emitState()
  }

  toggleMuted(): boolean {
    const next = !this.muted
    this.setMuted(next)
    return next
  }

  updateMembers(members: VoiceMember[]): void {
    this.members = members.map(member => ({ ...member }))
    if (this.joined && this.selfId) {
      this.reconcilePeers()
    }
    this.emitState()
  }

  handleSignal(from: string, signal: VoiceSignal): Promise<void> {
    if (this.destroyed || !this.joined || !this.selfId || from === this.selfId) {
      return Promise.resolve()
    }
    let entry = this.peers.get(from)
    if (!entry) {
      entry = this.createPeer(from)
      if (!entry) return Promise.resolve()
    }
    const current = entry
    current.signalQueue = current.signalQueue
      .then(() => this.applySignal(current, signal))
      .catch(error => {
        if (this.destroyed || !this.joined || this.peers.get(current.id) !== current) {
          return
        }
        if (!current.ignoreOffer) {
          this.reportError(toVoiceError(error, '处理语音信令失败'))
        }
      })
    return current.signalQueue
  }

  destroy(): void {
    if (this.destroyed) return
    this.leave()
    this.destroyed = true
    this.members = []
    this.emitState()
  }

  private emitState(): void {
    this.options.onStateChange?.(this.getState())
  }

  private safeSend(command: VoiceClientCommand): void {
    try {
      this.options.send(command)
    } catch {
      // Ignore send errors when socket is closed during teardown.
    }
  }

  private reportError(error: Error): void {
    this.options.onError?.(error)
  }

  private reconcilePeers(): void {
    if (!this.joined || !this.selfId) return
    const remoteIds = new Set(
      this.members
        .filter(member => member.id !== this.selfId)
        .map(member => member.id),
    )
    for (const peerId of [...this.peers.keys()]) {
      if (!remoteIds.has(peerId)) {
        this.closePeer(peerId)
      }
    }
    for (const peerId of remoteIds) {
      if (!this.peers.has(peerId)) {
        this.createPeer(peerId)
      }
    }
  }

  private createPeer(peerId: string): PeerEntry | undefined {
    const rtcCtor = (globalThis as { RTCPeerConnection?: typeof RTCPeerConnection }).RTCPeerConnection
    if (typeof rtcCtor !== 'function') return undefined

    const pc = new rtcCtor({
      iceServers: this.options.iceServers ?? defaultIceServers,
    })
    const entry: PeerEntry = {
      id: peerId,
      pc,
      makingOffer: false,
      ignoreOffer: false,
      isSettingRemoteAnswerPending: false,
      pendingCandidates: [],
      audio: null,
      remoteStream: null,
      signalQueue: Promise.resolve(),
    }
    this.peers.set(peerId, entry)

    pc.onicecandidate = event => {
      if (this.destroyed || !this.joined || this.peers.get(peerId) !== entry) return
      if (!event.candidate) return
      const candidate = typeof event.candidate.toJSON === 'function'
        ? event.candidate.toJSON()
        : {
            candidate: event.candidate.candidate,
            sdpMid: event.candidate.sdpMid,
            sdpMLineIndex: event.candidate.sdpMLineIndex,
            usernameFragment: event.candidate.usernameFragment,
          }
      this.safeSend({
        type: 'voice-signal',
        to: peerId,
        signal: { type: 'candidate', candidate },
      })
    }

    pc.ontrack = event => {
      if (this.destroyed || !this.joined || this.peers.get(peerId) !== entry) return
      const MediaStreamCtor = (globalThis as { MediaStream?: typeof MediaStream }).MediaStream
      const stream = event.streams?.[0] ?? (typeof MediaStreamCtor === 'function' ? new MediaStreamCtor([event.track]) : null)
      if (!stream) return
      entry.remoteStream = stream
      this.attachRemoteAudio(entry, stream)
    }

    pc.onnegotiationneeded = async () => {
      if (
        this.destroyed ||
        !this.joined ||
        this.peers.get(peerId) !== entry ||
        entry.makingOffer ||
        pc.signalingState !== 'stable'
      ) {
        return
      }
      entry.makingOffer = true
      const prevRemoteType = pc.remoteDescription?.type
      const prevRemoteSdp = pc.remoteDescription?.sdp
      try {
        const offer = await pc.createOffer()
        if (
          this.destroyed ||
          !this.joined ||
          this.peers.get(peerId) !== entry ||
          pc.signalingState !== 'stable' ||
          pc.remoteDescription?.type !== prevRemoteType ||
          pc.remoteDescription?.sdp !== prevRemoteSdp
        ) {
          return
        }
        await pc.setLocalDescription(offer)
        if (
          this.destroyed ||
          !this.joined ||
          this.peers.get(peerId) !== entry ||
          (pc.signalingState as RTCSignalingState) !== 'have-local-offer'
        ) {
          return
        }
        const sdp = pc.localDescription?.sdp ?? offer.sdp
        if (sdp) {
          this.safeSend({
            type: 'voice-signal',
            to: peerId,
            signal: { type: 'offer', sdp },
          })
        }
      } catch (error) {
        if (this.destroyed || !this.joined || this.peers.get(peerId) !== entry) {
          return
        }
        this.reportError(toVoiceError(error, '发起语音协商失败'))
      } finally {
        entry.makingOffer = false
      }
    }

    pc.onconnectionstatechange = () => {
      if (this.destroyed || !this.joined || this.peers.get(peerId) !== entry) return
      if (pc.connectionState === 'failed' && typeof pc.restartIce === 'function') {
        pc.restartIce()
      }
    }

    if (this.localStream) {
      for (const track of this.localStream.getAudioTracks()) {
        pc.addTrack(track, this.localStream)
      }
    }

    return entry
  }

  private async applySignal(entry: PeerEntry, signal: VoiceSignal): Promise<void> {
    if (this.destroyed || !this.joined || this.peers.get(entry.id) !== entry) return
    const { pc } = entry

    if (signal.type === 'candidate') {
      const candidateInit: RTCIceCandidateInit | null =
        signal.candidate === null
          ? null
          : typeof signal.candidate === 'string'
            ? { candidate: signal.candidate }
            : (signal.candidate as RTCIceCandidateInit)
      if (!candidateInit) return
      if (!pc.remoteDescription || entry.isSettingRemoteAnswerPending) {
        if (entry.pendingCandidates.length < maxPendingCandidates) {
          entry.pendingCandidates.push(candidateInit)
        }
        return
      }
      try {
        await pc.addIceCandidate(candidateInit)
      } catch (error) {
        if (!entry.ignoreOffer) {
          throw error
        }
      }
      return
    }

    const polite = (this.selfId ?? '') < entry.id
    const readyForOffer = !entry.makingOffer && (pc.signalingState === 'stable' || entry.isSettingRemoteAnswerPending)
    const offerCollision = signal.type === 'offer' && !readyForOffer
    entry.ignoreOffer = !polite && offerCollision
    if (entry.ignoreOffer) return

    entry.isSettingRemoteAnswerPending = signal.type === 'answer'
    try {
      await pc.setRemoteDescription({ type: signal.type, sdp: signal.sdp })
    } finally {
      entry.isSettingRemoteAnswerPending = false
    }

    if (this.destroyed || !this.joined || this.peers.get(entry.id) !== entry) return

    while (entry.pendingCandidates.length) {
      if (this.destroyed || !this.joined || this.peers.get(entry.id) !== entry) return
      const queued = entry.pendingCandidates.shift()!
      try {
        await pc.addIceCandidate(queued)
      } catch {
        // Ignore stale ICE candidates from a rolled-back offer during glare recovery.
      }
    }

    if (signal.type === 'offer') {
      const answer = await pc.createAnswer()
      if (this.destroyed || !this.joined || this.peers.get(entry.id) !== entry) return
      await pc.setLocalDescription(answer)
      if (this.destroyed || !this.joined || this.peers.get(entry.id) !== entry) return
      const sdp = pc.localDescription?.sdp ?? answer.sdp
      if (sdp) {
        this.safeSend({
          type: 'voice-signal',
          to: entry.id,
          signal: { type: 'answer', sdp },
        })
      }
    }
  }

  private attachRemoteAudio(entry: PeerEntry, stream: MediaStream): void {
    const doc = (globalThis as { document?: Document }).document
    if (!doc) return

    let audio = entry.audio
    if (!audio) {
      audio = doc.createElement('audio')
      audio.autoplay = true
      audio.hidden = true
      audio.setAttribute('playsinline', '')
      if ('playsInline' in audio) {
        (audio as { playsInline?: boolean }).playsInline = true
      }
      doc.body?.appendChild(audio)
      entry.audio = audio
    }

    if (audio.srcObject !== stream) {
      audio.srcObject = stream
    }
    if (typeof audio.play === 'function') {
      void Promise.resolve(audio.play()).catch(() => undefined)
    }
  }

  private closePeer(peerId: string): void {
    const entry = this.peers.get(peerId)
    if (!entry) return
    this.peers.delete(peerId)
    entry.pendingCandidates.length = 0

    entry.pc.onicecandidate = null
    entry.pc.ontrack = null
    entry.pc.onnegotiationneeded = null
    entry.pc.onconnectionstatechange = null
    try {
      entry.pc.close()
    } catch {
      // Ignore close failures on partially initialized mocks.
    }

    if (entry.audio) {
      try {
        entry.audio.pause?.()
      } catch {
        // Ignore pause errors during teardown.
      }
      entry.audio.srcObject = null
      entry.audio.remove?.()
      entry.audio = null
    }
    entry.remoteStream = null
  }

  private closeAllPeers(): void {
    for (const peerId of [...this.peers.keys()]) {
      this.closePeer(peerId)
    }
  }

  private startSpeakingMonitor(stream: MediaStream): void {
    this.stopSpeakingMonitor()
    const win = globalThis as {
      AudioContext?: typeof AudioContext
      webkitAudioContext?: typeof AudioContext
    }
    const AudioCtx = win.AudioContext ?? win.webkitAudioContext
    if (typeof AudioCtx !== 'function') return

    try {
      const ctx = new AudioCtx()
      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        void Promise.resolve(ctx.resume()).catch(() => undefined)
      }
      const source = ctx.createMediaStreamSource(stream)
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 512
      analyser.smoothingTimeConstant = 0.4
      source.connect(analyser)

      this.audioContext = ctx
      this.audioSource = source
      this.analyser = analyser
      this.lastLoudAt = 0

      const samples = new Uint8Array(analyser.frequencyBinCount)
      const setTimer = globalThis.setInterval
      this.speakTimer = setTimer(() => {
        if (this.destroyed || !this.joined || !this.analyser) return
        if (this.transmissionMuted()) {
          if (this.speaking) {
            this.speaking = false
            this.safeSend({ type: 'voice-speaking', speaking: false })
            this.emitState()
          }
          return
        }

        this.analyser.getByteTimeDomainData(samples)
        let sum = 0
        for (let i = 0; i < samples.length; i++) {
          const normalized = (samples[i] - 128) / 128
          sum += normalized * normalized
        }
        const rms = samples.length ? Math.sqrt(sum / samples.length) : 0
        const now = Date.now()

        let nextSpeaking = this.speaking
        if (rms >= speakStartThreshold) {
          this.lastLoudAt = now
          nextSpeaking = true
        } else if (this.speaking && rms <= speakStopThreshold && now - this.lastLoudAt >= speakHoldoffMs) {
          nextSpeaking = false
        }

        if (nextSpeaking !== this.speaking) {
          this.speaking = nextSpeaking
          this.safeSend({ type: 'voice-speaking', speaking: nextSpeaking })
          this.emitState()
        }
      }, speakSampleIntervalMs)
    } catch {
      this.stopSpeakingMonitor()
    }
  }

  private stopSpeakingMonitor(): void {
    if (this.speakTimer !== null) {
      globalThis.clearInterval(this.speakTimer)
      this.speakTimer = null
    }
    if (this.audioSource) {
      try {
        this.audioSource.disconnect()
      } catch {
        // Ignore disconnect errors.
      }
      this.audioSource = null
    }
    if (this.analyser) {
      try {
        this.analyser.disconnect()
      } catch {
        // Ignore disconnect errors.
      }
      this.analyser = null
    }
    if (this.audioContext) {
      try {
        void Promise.resolve(this.audioContext.close()).catch(() => undefined)
      } catch {
        // Ignore AudioContext close errors.
      }
      this.audioContext = null
    }
  }

  private stopLocalStream(): void {
    if (!this.localStream) return
    this.stopStream(this.localStream)
    this.localStream = null
  }

  private stopStream(stream: MediaStream): void {
    for (const track of stream.getTracks()) {
      try {
        track.stop()
      } catch {
        // Ignore track stop failures.
      }
    }
  }
}
