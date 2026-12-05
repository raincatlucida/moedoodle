import { button, el, input, readPreference, writePreference } from './api.js'
import { defaultVoiceThreshold, getVoiceAudioContext, normalizeVoiceThreshold, readVoiceLevel } from './voice.js'

export function setupVoiceSettings(applyThreshold: (value: number) => void) {
  const preference = 'moew-voice-threshold'
  const threshold = input('settings-voice-threshold')
  const valueOutput = el('settings-voice-threshold-value')
  const test = button('settings-voice-test')
  const meter = el('settings-voice-meter') as HTMLMeterElement
  const status = el('settings-voice-status')
  let generation = 0
  let context: AudioContext | undefined
  let stream: MediaStream | undefined
  let frame: number | undefined
  let active = false

  function updateThreshold() {
    const value = normalizeVoiceThreshold(threshold.valueAsNumber)
    applyThreshold(value)
    valueOutput.textContent = `${value}%`
    meter.low = value
    meter.high = value
  }

  function stop() {
    generation++
    stream?.getTracks().forEach(track => track.stop())
    if (context) void context.close().catch(() => undefined)
    if (frame !== undefined) cancelAnimationFrame(frame)
    context = stream = frame = undefined
    active = false
    meter.value = 0
    test.textContent = '测试麦克风'
    test.setAttribute('aria-pressed', 'false')
    status.textContent = ''
  }

  async function start() {
    const current = ++generation
    active = true
    test.textContent = '停止测试'
    test.setAttribute('aria-pressed', 'true')
    status.textContent = '正在打开麦克风…'
    try {
      const AudioCtx = getVoiceAudioContext()
      if (!AudioCtx || !navigator.mediaDevices?.getUserMedia) throw new Error('当前环境不支持麦克风测试')
      const audio = new AudioCtx()
      context = audio
      void audio.resume().catch(() => undefined)
      const microphone = await navigator.mediaDevices.getUserMedia({ audio: {
        echoCancellation: true, noiseSuppression: true, autoGainControl: true,
      } })
      if (current !== generation) {
        microphone.getTracks().forEach(track => track.stop())
        return
      }
      stream = microphone
      const analyser = audio.createAnalyser()
      analyser.fftSize = 512
      audio.createMediaStreamSource(microphone).connect(analyser)
      const samples = new Uint8Array(analyser.fftSize)
      status.textContent = '请说话并观察电平。此测试仅在本机测量。'
      function updateLevel() {
        if (current !== generation) return
        meter.value = readVoiceLevel(analyser, samples)
        frame = requestAnimationFrame(updateLevel)
      }
      updateLevel()
    } catch (error) {
      if (current !== generation) return
      stop()
      status.textContent = error instanceof Error && error.name === 'NotAllowedError'
        ? '未获得麦克风权限' : '无法打开麦克风，请检查设备和浏览器权限'
    }
  }

  const stored = readPreference(preference)
  threshold.value = String(normalizeVoiceThreshold(stored === null ? defaultVoiceThreshold : Number(stored)))
  updateThreshold()
  threshold.addEventListener('input', () => {
    updateThreshold()
    writePreference(preference, threshold.value)
  })
  test.addEventListener('click', () => { if (active) stop(); else void start() })
  document.addEventListener('visibilitychange', () => { if (document.hidden && active) stop() })
  window.addEventListener('pagehide', stop)
  return { stop }
}
