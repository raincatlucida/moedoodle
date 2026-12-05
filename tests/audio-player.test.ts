import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { roomTransitionCue, setupAudio } from '../src/browser/audio.js'
import { builtInTrack, neteasePersonalTrackId, neteasePlayerUrl, neteaseRecommendedTrackId, type AudioCatalog } from '../src/shared/audio.js'
import type { RoomState } from '../src/shared/protocol.js'

class AudioControl extends EventTarget {
  checked = false
  hidden = false
  value = ''
  textContent = ''
  src = ''
  href = ''
  options: unknown[] = []
  replaceChildren(...options: unknown[]) { this.options = options }
  setAttribute() {}
  focus() {}
  removeAttribute(name: string) { if (name === 'src') this.src = '' }
}

class MusicElement extends AudioControl {
  id = ''
  preload = ''
  loop = false
  volume = 1
  currentTime = 0
  error = null
  attempts = 0
  playing = false
  failure?: DOMException

  async play() {
    this.attempts++
    if (this.failure) {
      const failure = this.failure
      this.failure = undefined
      throw failure
    }
    this.playing = true
  }

  pause() { this.playing = false }
}

class AudioDocument extends EventTarget {
  hidden = false
  readonly controls = new Map<string, AudioControl>()
  readonly media = new MusicElement()
  readonly body = { append: () => undefined }
  createElement() { return this.media }
  getElementById(id: string) {
    let control = this.controls.get(id)
    if (!control) this.controls.set(id, control = new AudioControl())
    return control
  }

  change(id: string, value?: boolean | string, type = 'change') {
    const control = this.getElementById(id)
    if (typeof value === 'boolean') control.checked = value
    if (typeof value === 'string') control.value = value
    control.dispatchEvent(new Event(type))
  }
}

const installedTrack = {
  id: 'quiet-studio:rain', title: '细雨', pluginId: 'quiet-studio', url: '/api/audio/media/quiet-studio/rain',
}

function fixture(t: TestContext, initialPreferences: Record<string, string> = {}) {
  const document = new AudioDocument()
  const preferences = new Map(Object.entries(initialPreferences))
  const catalog: AudioCatalog = { defaultTrackId: builtInTrack.id, tracks: [builtInTrack, installedTrack], effectPacks: [] }
  const fetch = t.mock.fn(async () => Response.json(catalog))
  const localStorage = { getItem: (key: string) => preferences.get(key) ?? null, setItem: (key: string, value: string) => preferences.set(key, value) }
  const refreshTimers: (() => void)[] = []
  const window = Object.assign(new EventTarget(), { setInterval: (task: () => void) => refreshTimers.push(task) })
  for (const [key, value] of Object.entries({ document, window, fetch, localStorage, Option: class {} })) {
    const before = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => {
      if (before) Object.defineProperty(globalThis, key, before)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
  return { document, preferences, catalog, fetch, refreshTimers }
}

const settle = () => new Promise<void>(resolve => setImmediate(resolve))

test('audio defaults to silent background music and loads the catalog when Settings opens', async t => {
  const { document, fetch } = fixture(t, { 'moew-sound': 'off' })
  const audio = setupAudio()
  audio.setScene('studio')
  assert.equal(document.media.attempts, 0)
  assert.equal(fetch.mock.callCount(), 0)
  assert.equal(document.getElementById('settings-sound').checked, false)
  assert.equal(document.getElementById('settings-music').checked, false)
  audio.setScene('settings')
  await settle()
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(document.getElementById('settings-music-track').options.length, 3)
  assert.equal(document.media.attempts, 0)
})

test('NetEase opens its player only on request and remembers a personal song instead of the site recommendation', async t => {
  const { document, preferences, catalog } = fixture(t, { 'moew-music': 'on' })
  catalog.neteaseEnabled = true
  catalog.tracks.push({ id: neteaseRecommendedTrackId, neteaseSongId: '123', url: neteasePlayerUrl('123'), title: '推荐', pluginId: 'netease-player' })
  catalog.defaultTrackId = neteaseRecommendedTrackId
  const audio = setupAudio()
  await settle()
  const frame = document.getElementById('netease-music-frame')
  assert.equal(frame.src, '')
  document.change('lobby-music-play', undefined, 'click')
  assert.equal(frame.src, neteasePlayerUrl('123'))
  assert.equal(document.media.attempts, 0)
  audio.setScene('studio')
  assert.equal(frame.src, neteasePlayerUrl('123'))
  audio.setScene('settings')
  assert.equal(frame.src, '')
  document.change('settings-netease-song', 'https://y.music.163.com/m/song?id=456')
  document.change('settings-netease-form', undefined, 'submit')
  assert.equal(preferences.get('moew-music-track'), neteasePersonalTrackId)
  assert.equal(preferences.get('moew-netease-song'), '456')
  assert.equal(frame.src, '')
  document.change('settings-music-preview', undefined, 'click')
  assert.equal(frame.src, neteasePlayerUrl('456'))
  document.change('netease-music-close', undefined, 'click')
  assert.equal(frame.src, '')
  assert.equal(document.getElementById('netease-music-panel').hidden, true)
  await settle()
})

test('music follows user intent, continues between play views, and falls back after a catalog refresh', async t => {
  const { document, preferences, catalog } = fixture(t)
  const audio = setupAudio()
  audio.setScene('settings')
  await settle()
  document.change('settings-music-track', installedTrack.id)
  document.change('settings-music-volume', '43', 'input')
  document.change('settings-music-preview', undefined, 'click')
  await settle()
  assert.equal(document.media.src, installedTrack.url)
  assert.equal(document.media.volume, .43)
  assert.equal(document.media.playing, true)
  assert.equal(document.getElementById('settings-music-preview').textContent, '停止试听')
  assert.equal(preferences.get('moew-music-track'), installedTrack.id)
  assert.equal(preferences.get('moew-music-volume'), '43')

  audio.setScene('lobby')
  assert.equal(document.media.playing, false)
  audio.setScene('settings')
  document.change('settings-music', true)
  assert.equal(preferences.get('moew-music'), 'on')
  audio.setScene('lobby')
  await settle()
  const attempts = document.media.attempts
  document.media.currentTime = 12
  audio.setScene('studio')
  assert.equal(document.media.attempts, attempts)
  assert.equal(document.media.currentTime, 12)
  document.hidden = true
  document.dispatchEvent(new Event('visibilitychange'))
  assert.equal(document.media.playing, false)
  assert.equal(document.media.currentTime, 12)

  catalog.tracks = [builtInTrack]
  document.hidden = false
  document.dispatchEvent(new Event('visibilitychange'))
  await settle()
  assert.equal(document.media.src, builtInTrack.url)
  assert.equal(document.media.playing, true)
  audio.setScene('silent')
  assert.equal(document.media.playing, false)
})

test('blocked playback retains a visible retry action in the current play view', async t => {
  const { document } = fixture(t, { 'moew-music': 'on' })
  setupAudio()
  await settle()
  assert.equal(document.getElementById('lobby-music-play').hidden, false)
  assert.equal(document.media.attempts, 0)
  document.media.failure = new DOMException('User gesture required', 'NotAllowedError')
  document.change('lobby-music-play', undefined, 'click')
  await settle()
  assert.equal(document.getElementById('lobby-music-play').hidden, false)
  assert.match(document.getElementById('settings-audio-status').textContent, /请点击播放/)
  document.change('lobby-music-play', undefined, 'click')
  await settle()
  assert.equal(document.media.playing, true)
  assert.equal(document.getElementById('lobby-music-play').hidden, true)
})

test('an open drawing room falls back when the selected plugin music is disabled', async t => {
  const { document, catalog, fetch, refreshTimers } = fixture(t, {
    'moew-music': 'on', 'moew-music-track': installedTrack.id,
  })
  const audio = setupAudio()
  audio.setScene('studio')
  document.change('studio-music-play', undefined, 'click')
  await settle()
  assert.equal(document.media.src, installedTrack.url)
  const previousOptions = document.getElementById('settings-music-track').options
  refreshTimers[0]()
  await settle()
  assert.equal(document.getElementById('settings-music-track').options, previousOptions)
  catalog.tracks = [builtInTrack]
  refreshTimers[0]()
  await settle()
  assert.equal(document.media.src, builtInTrack.url)
  assert.equal(document.media.playing, true)
  const requests = fetch.mock.callCount()
  document.hidden = true
  refreshTimers[0]()
  audio.setScene('silent')
  document.hidden = false
  refreshTimers[0]()
  assert.equal(fetch.mock.callCount(), requests)
})

test('a failed plugin track can resume after the catalog makes it available again', async t => {
  const { document, catalog } = fixture(t, { 'moew-music': 'on', 'moew-music-track': installedTrack.id })
  setupAudio()
  await settle()
  document.media.failure = new DOMException('Track unavailable', 'NotSupportedError')
  document.change('lobby-music-play', undefined, 'click')
  await settle()
  assert.equal(document.media.src, builtInTrack.url)

  function visibility(hidden: boolean) {
    document.hidden = hidden
    document.dispatchEvent(new Event('visibilitychange'))
  }
  visibility(true)
  catalog.tracks = [builtInTrack]
  visibility(false)
  await settle()
  assert.equal(document.media.src, builtInTrack.url)
  visibility(true)
  catalog.tracks.push(installedTrack)
  visibility(false)
  await settle()
  assert.equal(document.media.src, installedTrack.url)
  assert.equal(document.media.playing, true)
})

function phaseState(phase: RoomState['phase'], minigame?: RoomState['minigame']): RoomState {
  return { room: { id: 'ABCDEF' }, phase, round: 1, minigame } as RoomState
}

test('only new room phases and playable minigame handoffs emit cues', () => {
  const lobby = phaseState('lobby')
  const drawing = phaseState('drawing')
  const reveal = phaseState('reveal')
  assert.equal(roomTransitionCue(null, drawing), undefined)
  assert.equal(roomTransitionCue(lobby, drawing), 'round-start')
  assert.equal(roomTransitionCue(drawing, { ...drawing }), undefined)
  assert.equal(roomTransitionCue(drawing, reveal), 'reveal')
  const game = (phase: NonNullable<RoomState['minigame']>['phase'], step = 1) => phaseState('drawing', {
    id: 'match', mode: 'telephone', step, stepId: `step-${step}`, phase, totalSteps: 3, task: 'wait',
  })
  assert.equal(roomTransitionCue(lobby, game('drawing')), 'round-start')
  assert.equal(roomTransitionCue(game('drawing'), game('drawing', 2)), 'round-start')
  assert.equal(roomTransitionCue(game('drawing', 2), game('guessing', 2)), 'round-start')
  assert.equal(roomTransitionCue(game('guessing'), game('reveal')), 'reveal')
  assert.equal(roomTransitionCue(game('reveal'), game('finished')), undefined)
})
