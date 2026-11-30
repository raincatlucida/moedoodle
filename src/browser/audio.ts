import { audioCues, builtInTrack, type AudioCatalog, type AudioCue, type AudioTrack } from '../shared/audio.js'
import type { RoomState } from '../shared/protocol.js'
import { api, button, el, input, readPreference, select, writePreference } from './api.js'

type AudioScene = 'lobby' | 'studio' | 'settings' | 'silent'

const cueNotes: Record<AudioCue, readonly (readonly [frequency: number, offset: number, duration: number])[]> = {
  'round-start': [[440, 0, .12], [587.33, .085, .18]],
  reveal: [[659.25, 0, .16], [523.25, .12, .24]],
  countdown: [[349.23, 0, .13]],
  correct: [[523.25, 0, .15], [659.25, .085, .17], [783.99, .17, .25]],
  hint: [[493.88, 0, .12], [587.33, .1, .17]],
}

interface SoundChannel { context: AudioContext; gain: GainNode }

function volumeValue(value: string | null, fallback: number) {
  const level = value === null || value.trim() === '' ? fallback : Number(value)
  return Number.isFinite(level) ? Math.round(Math.max(0, Math.min(100, level))) : fallback
}

function playableScene(scene: AudioScene) { return scene === 'lobby' || scene === 'studio' }

function pluginMedia(url: string) { return url.startsWith('/api/audio/media/') }

export function roomTransitionCue(previous: RoomState | null, next: RoomState): AudioCue | undefined {
  if (!previous || previous.room.id !== next.room.id) return
  if (next.minigame) {
    const before = previous.minigame
    const { id, phase, stepId } = next.minigame
    if ((phase === 'drawing' || phase === 'guessing') &&
      (before?.id !== id || before.stepId !== stepId || before.phase !== phase)) return 'round-start'
    const revealing = phase === 'reveal' || phase === 'finished'
    if (revealing && (before?.id !== id || before.phase !== 'reveal' && before.phase !== 'finished')) return 'reveal'
    return
  }
  if (next.phase === previous.phase && next.round === previous.round) return
  if (next.phase === 'drawing') return 'round-start'
  if (next.phase === 'reveal') return 'reveal'
}

export function setupAudio() {
  const soundEnabledInput = input('settings-sound')
  const soundVolumeInput = input('settings-sound-volume')
  const soundPackSelect = select('settings-sound-pack')
  const musicEnabledInput = input('settings-music')
  const musicVolumeInput = input('settings-music-volume')
  const musicTrackSelect = select('settings-music-track')
  const musicPreviewButton = button('settings-music-preview')
  const playButtons = [button('lobby-music-play'), button('studio-music-play')]
  const status = el('settings-audio-status')

  let scene: AudioScene = 'lobby'
  let interacted = false
  let soundEnabled = readPreference('moew-sound') !== 'off'
  let soundVolume = volumeValue(readPreference('moew-sound-volume'), 70)
  let requestedPack = readPreference('moew-sound-pack') ?? ''
  let musicEnabled = readPreference('moew-music') === 'on'
  let musicVolume = volumeValue(readPreference('moew-music-volume'), 30)
  let requestedTrack = readPreference('moew-music-track') ?? ''
  let catalog: AudioCatalog = { defaultTrackId: builtInTrack.id, tracks: [builtInTrack], effectPacks: [] }
  let catalogStamp = ''
  let catalogRequest: Promise<void> | undefined
  let catalogFailed = false

  let channel: SoundChannel | undefined
  let resuming: Promise<void> | undefined
  let soundGeneration = 0
  const activeCues = new Set<AudioScheduledSourceNode[]>()
  let sampleKey = ''
  let sampleRequest: AbortController | undefined
  const decodedSounds = new Map<AudioCue, AudioBuffer>()

  let music: HTMLAudioElement | undefined
  let previewing = false
  let musicRequested = false
  let currentUrl = ''
  let failedUrl = ''
  let musicGeneration = 0
  let playback: 'idle' | 'starting' | 'playing' | 'blocked' | 'unavailable' = 'idle'

  soundEnabledInput.checked = soundEnabled
  soundVolumeInput.value = String(soundVolume)
  musicEnabledInput.checked = musicEnabled
  musicVolumeInput.value = String(musicVolume)

  function selectedTrack(): AudioTrack {
    return catalog.tracks.find(track => track.id === requestedTrack)
      ?? catalog.tracks.find(track => track.id === catalog.defaultTrackId)
      ?? builtInTrack
  }

  function renderOptions() {
    const availablePacks = catalog.effectPacks
    soundPackSelect.replaceChildren(new Option('内置音效', ''), ...availablePacks.map(pack => new Option(pack.name, pack.id)))
    soundPackSelect.value = availablePacks.some(pack => pack.id === requestedPack) ? requestedPack : ''
    const defaultTitle = catalog.tracks.find(track => track.id === catalog.defaultTrackId)?.title ?? builtInTrack.title
    musicTrackSelect.replaceChildren(new Option(`推荐曲目 · ${defaultTitle}`, ''),
      ...catalog.tracks.map(track => new Option(track.title, track.id)))
    musicTrackSelect.value = catalog.tracks.some(track => track.id === requestedTrack) ? requestedTrack : ''
  }

  function renderPlayback() {
    const needsAction = musicEnabled && (!interacted || playback === 'blocked' || playback === 'unavailable') && !document.hidden
    playButtons[0].hidden = scene !== 'lobby' || !needsAction
    playButtons[1].hidden = scene !== 'studio' || !needsAction
    musicPreviewButton.textContent = previewing && musicRequested ? '停止试听' : '试听背景音乐'
    const message = playback === 'blocked' ? '浏览器等待播放操作，请点击播放或试听。'
      : playback === 'unavailable' ? '暂时无法播放背景音乐，请重试。'
        : catalogFailed ? '曲库暂时无法刷新。' : ''
    if (status.textContent !== message) status.textContent = message
  }

  function refreshCatalog() {
    if (catalogRequest) return catalogRequest
    const failedBeforeRefresh = failedUrl
    catalogRequest = api<AudioCatalog>('audio/catalog', 'GET', undefined, AbortSignal.timeout(7000)).then(latest => {
      catalogFailed = false
      catalog = latest
      const stamp = JSON.stringify(latest)
      if (stamp !== catalogStamp) {
        catalogStamp = stamp
        renderOptions()
        preloadPack()
      }
      if (failedUrl === failedBeforeRefresh) failedUrl = ''
      const preferred = selectedTrack().url
      if (playback === 'unavailable' && pluginMedia(preferred) && preferred !== currentUrl) playback = 'idle'
    }).catch(() => {
      catalogFailed = true
    }).finally(() => {
      catalogRequest = undefined
      syncMusic()
    })
    return catalogRequest
  }

  function preloadPack() {
    if (!channel) return
    const context = channel.context
    const pack = catalog.effectPacks.find(candidate => candidate.id === requestedPack)
    const signature = pack ? JSON.stringify([pack.id, audioCues.map(cue => pack.effects[cue])]) : ''
    if (signature === sampleKey) return
    if (sampleKey) stopCues()
    sampleKey = signature
    sampleRequest?.abort()
    decodedSounds.clear()
    if (!pack) return
    const request = new AbortController()
    sampleRequest = request
    void (async () => {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)])
      const buffers = new Map<string, AudioBuffer>()
      for (const cue of audioCues) {
        const url = pack.effects[cue]
        if (signal.aborted) break
        if (!url || !pluginMedia(url)) continue
        try {
          let buffer = buffers.get(url)
          if (!buffer) {
            const response = await fetch(url, { signal })
            if (!response.ok) continue
            buffer = await context.decodeAudioData(await response.arrayBuffer())
            if (buffer.duration > 5) continue
            buffers.set(url, buffer)
          }
          if (!signal.aborted) decodedSounds.set(cue, buffer)
        } catch { /* 当前提示音继续使用内置版本。 */ }
      }
      if (sampleRequest === request) sampleRequest = undefined
    })()
  }

  function unlockSound() {
    try {
      if (!channel) {
        const Audio = globalThis.AudioContext ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
        if (!Audio) return
        const context = new Audio()
        const gain = context.createGain()
        gain.gain.value = soundVolume / 100
        gain.connect(context.destination)
        channel = { context, gain }
        preloadPack()
      }
      if (channel.context.state !== 'running' && !resuming) {
        resuming = channel.context.resume().catch(() => undefined).finally(() => { resuming = undefined })
      }
    } catch { /* 在不提供 Web Audio 的浏览器里保留可用的画室功能。 */ }
  }

  function stopCues() {
    soundGeneration++
    for (const cue of activeCues) {
      for (const source of cue) source.stop()
    }
    activeCues.clear()
  }

  function playCue(cue: AudioCue, preview = false) {
    if (!channel) return
    const selected = channel
    const generation = soundGeneration
    function play() {
      if (generation !== soundGeneration || document.hidden || !soundVolume || activeCues.size >= 4 ||
        selected.context.state !== 'running' || (preview ? scene !== 'settings' : !soundEnabled || scene !== 'studio')) return
      const { context, gain } = selected
      const voices: AudioScheduledSourceNode[] = []
      function connect(source: AudioScheduledSourceNode, envelope: GainNode) {
        source.connect(envelope).connect(gain)
        voices.push(source)
        source.onended = () => {
          source.disconnect()
          envelope.disconnect()
          const index = voices.indexOf(source)
          if (index >= 0) voices.splice(index, 1)
          if (!voices.length) activeCues.delete(voices)
        }
      }
      activeCues.add(voices)
      const now = context.currentTime
      const sample = decodedSounds.get(cue)
      if (sample) {
        const source = context.createBufferSource()
        const envelope = context.createGain()
        envelope.gain.value = .28
        source.buffer = sample
        connect(source, envelope)
        source.start(now)
        return
      }
      for (const [frequency, offset, duration] of cueNotes[cue]) {
        const source = context.createOscillator()
        const envelope = context.createGain()
        const start = now + offset
        source.type = cue === 'countdown' ? 'sine' : 'triangle'
        source.frequency.value = frequency
        envelope.gain.setValueAtTime(.001, start)
        envelope.gain.exponentialRampToValueAtTime(cue === 'countdown' ? .055 : .105, start + .012)
        envelope.gain.exponentialRampToValueAtTime(.001, start + duration)
        connect(source, envelope)
        source.start(start)
        source.stop(start + duration + .015)
      }
    }
    if (selected.context.state === 'running') play()
    else if (resuming) void resuming.then(play)
  }

  function pauseMusic() {
    if (!musicRequested) return
    musicRequested = false
    musicGeneration++
    music?.pause()
  }

  function getMusic() {
    if (music) return music
    const player = document.createElement('audio')
    player.id = 'background-music-player'
    player.preload = 'none'
    player.loop = true
    player.volume = musicVolume / 100
    player.hidden = true
    player.addEventListener('error', () => {
      if (musicRequested && player.error && player.error.code !== 1) musicFailed()
    })
    document.body.append(player)
    music = player
    return player
  }

  function musicFailed() {
    pauseMusic()
    if (currentUrl !== builtInTrack.url) {
      failedUrl = currentUrl
      syncMusic()
      return
    }
    playback = 'unavailable'
    renderPlayback()
  }

  function syncMusic() {
    const wanted = !document.hidden && (scene === 'settings' && previewing || playableScene(scene) && musicEnabled)
    if (!wanted || !interacted) {
      pauseMusic()
      playback = 'idle'
      renderPlayback()
      return
    }
    const preferred = selectedTrack().url
    const url = preferred !== failedUrl && pluginMedia(preferred) ? preferred : builtInTrack.url
    if ((musicRequested && currentUrl === url) || playback === 'blocked' || playback === 'unavailable') {
      renderPlayback()
      return
    }
    const player = getMusic()
    if (currentUrl !== url) {
      pauseMusic()
      currentUrl = url
      player.src = url
    }
    musicRequested = true
    const generation = ++musicGeneration
    playback = 'starting'
    renderPlayback()
    void player.play().then(() => {
      if (generation !== musicGeneration) return
      playback = 'playing'
      renderPlayback()
    }).catch(error => {
      if (generation !== musicGeneration) return
      if (error instanceof DOMException && error.name === 'NotAllowedError') {
        pauseMusic()
        playback = 'blocked'
        renderPlayback()
      } else musicFailed()
    })
  }

  function retryMusic() {
    interacted = true
    failedUrl = ''
    if (playback === 'blocked' || playback === 'unavailable') {
      playback = 'idle'
      if (music?.error) music.load()
    }
    syncMusic()
  }

  function userInteraction(event: Event) {
    if (!event.isTrusted) return
    if (!interacted) {
      interacted = true
      syncMusic()
    }
    if (soundEnabled && channel?.context.state !== 'running') unlockSound()
  }

  soundEnabledInput.addEventListener('change', () => {
    soundEnabled = soundEnabledInput.checked
    writePreference('moew-sound', soundEnabled ? 'on' : 'off')
    if (soundEnabled) unlockSound()
    else stopCues()
  })
  soundVolumeInput.addEventListener('input', () => {
    soundVolume = volumeValue(soundVolumeInput.value, 70)
    writePreference('moew-sound-volume', String(soundVolume))
    if (channel) channel.gain.gain.value = soundVolume / 100
  })
  soundPackSelect.addEventListener('change', () => {
    requestedPack = soundPackSelect.value
    writePreference('moew-sound-pack', requestedPack)
    preloadPack()
  })
  button('settings-sound-preview').addEventListener('click', () => {
    unlockSound()
    const effects = catalog.effectPacks.find(pack => pack.id === requestedPack)?.effects
    playCue(effects?.correct ? 'correct' : audioCues.find(cue => effects?.[cue]) ?? 'correct', true)
  })
  musicEnabledInput.addEventListener('change', () => {
    musicEnabled = musicEnabledInput.checked
    if (!musicEnabled) previewing = false
    writePreference('moew-music', musicEnabled ? 'on' : 'off')
    retryMusic()
    if (musicEnabled) void refreshCatalog()
  })
  musicVolumeInput.addEventListener('input', () => {
    musicVolume = volumeValue(musicVolumeInput.value, 30)
    writePreference('moew-music-volume', String(musicVolume))
    if (music) music.volume = musicVolume / 100
  })
  musicTrackSelect.addEventListener('change', () => {
    requestedTrack = musicTrackSelect.value
    writePreference('moew-music-track', requestedTrack)
    previewing = false
    retryMusic()
  })
  musicPreviewButton.addEventListener('click', () => {
    previewing = !previewing || !musicRequested
    retryMusic()
    if (previewing) void refreshCatalog()
  })
  for (const control of playButtons) control.addEventListener('click', () => {
    retryMusic()
    void refreshCatalog()
  })
  document.addEventListener('click', userInteraction, { capture: true })
  document.addEventListener('keydown', userInteraction, { capture: true })
  function usesCatalog() {
    return scene === 'settings' || playableScene(scene) && (musicEnabled || soundEnabled && !!requestedPack)
  }
  window.setInterval(() => {
    if (!document.hidden && usesCatalog()) void refreshCatalog()
  }, 30_000)
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      previewing = false
      stopCues()
      syncMusic()
    } else if (usesCatalog()) void refreshCatalog()
  })
  window.addEventListener('pagehide', () => {
    previewing = false
    stopCues()
    pauseMusic()
  })
  window.addEventListener('pageshow', event => {
    if (event.persisted) syncMusic()
  })

  renderOptions()
  renderPlayback()
  if (musicEnabled || requestedPack) void refreshCatalog()

  return {
    play(cue: AudioCue) { playCue(cue) },
    setScene(next: AudioScene) {
      if (scene === next) return
      const previous = scene
      scene = next
      stopCues()
      previewing = false
      if (next === 'settings' || playableScene(next) && !playableScene(previous) && (musicEnabled || requestedPack)) {
        failedUrl = ''
        void refreshCatalog()
      }
      syncMusic()
    },
  }
}
