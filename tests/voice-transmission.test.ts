import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { bindVoiceHold } from '../src/browser/voice-hold.js'
import { RoomVoiceClient, type VoiceClientCommand } from '../src/browser/voice.js'

function stubGlobal(t: TestContext, name: string, value: unknown) {
  const original = Object.getOwnPropertyDescriptor(globalThis, name)
  Object.defineProperty(globalThis, name, { configurable: true, value })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, name, original)
    else Reflect.deleteProperty(globalThis, name)
  })
}

test('push-to-talk joins with a silent track and never reopens a manually muted or released microphone', async t => {
  const audio = { enabled: true, stopped: false, stop() { this.stopped = true } }
  const stream = { getAudioTracks: () => [audio], getTracks: () => [audio] }
  stubGlobal(t, 'navigator', { mediaDevices: { getUserMedia: async () => stream } })
  const attached: boolean[] = []
  stubGlobal(t, 'RTCPeerConnection', class {
    addTrack(track: typeof audio) { attached.push(track.enabled) }
    close() {}
  })
  const commands: VoiceClientCommand[] = []
  const client = new RoomVoiceClient({
    mode: 'push-to-talk',
    send: command => {
      if (command.type === 'voice-join') assert.equal(audio.enabled, false)
      commands.push(command)
    },
  })
  t.after(() => client.destroy())
  client.updateMembers([{ id: 'friend', name: '好友', speaking: false, muted: false }])
  await client.join('artist')
  assert.deepEqual(attached, [false])
  assert.equal(client.getState().transmitting, false)
  assert.deepEqual(commands, [{ type: 'voice-join' }, { type: 'voice-mute', muted: true }])

  client.setTalkHeld(true)
  assert.equal(audio.enabled, true)
  assert.equal(client.getState().transmitting, true)
  client.setTalkHeld(false)
  assert.equal(audio.enabled, false)
  assert.equal(client.getState().transmitting, false)

  client.setTalkHeld(true)
  client.setMuted(true)
  assert.equal(audio.enabled, false)
  client.setTalkHeld(true)
  client.setMuted(false)
  assert.equal(audio.enabled, false, 'an old hold must not reopen a muted track')
  assert.deepEqual(commands.slice(2), [
    { type: 'voice-mute', muted: false }, { type: 'voice-mute', muted: true },
    { type: 'voice-mute', muted: false }, { type: 'voice-mute', muted: true },
  ])

  client.setMode('continuous')
  assert.equal(audio.enabled, true)
  client.setMode('push-to-talk')
  assert.equal(audio.enabled, false)
  client.leave()
  assert.equal(audio.stopped, true)
  assert.equal(client.getState().mode, 'push-to-talk')
  assert.equal(client.getState().transmitting, false)
})

class Target extends EventTarget {
  isContentEditable = false
  private captured?: number
  closest() { return null }
  setPointerCapture(id: number) { this.captured = id }
  hasPointerCapture(id: number) { return this.captured === id }
  releasePointerCapture(id: number) { if (id === this.captured) this.captured = undefined }
}

function dispatch(target: EventTarget, type: string, fields: object = {}) {
  const event = new Event(type, { cancelable: true })
  for (const [key, value] of Object.entries(fields)) Object.defineProperty(event, key, { value })
  target.dispatchEvent(event)
  return event
}

test('hold gestures release on key up, pointer cancellation, editable focus, and tab visibility', t => {
  const window = new EventTarget()
  const document = Object.assign(new EventTarget(), { hidden: false })
  stubGlobal(t, 'window', window)
  stubGlobal(t, 'document', document)
  stubGlobal(t, 'HTMLElement', Target)
  const button = new Target()
  const editable = Object.assign(new Target(), { isContentEditable: true })
  const holds: boolean[] = []
  let allowed = true
  const controls = bindVoiceHold({
    button: button as unknown as HTMLButtonElement,
    available: () => allowed,
    setHeld: held => holds.push(held),
  })
  const key = { code: 'KeyV' }
  dispatch(document, 'keydown', { ...key, ctrlKey: true })
  dispatch(document, 'keydown', { ...key, target: editable })
  assert.deepEqual(holds, [])

  assert.equal(dispatch(document, 'keydown', key).defaultPrevented, true)
  dispatch(document, 'keydown', { ...key, repeat: true })
  dispatch(document, 'keyup', key)
  assert.deepEqual(holds, [true, false])

  const press = { pointerId: 9, button: 0 }
  dispatch(button, 'pointerdown', press)
  assert.equal(button.hasPointerCapture(9), true)
  dispatch(window, 'pointercancel', press)
  assert.deepEqual(holds.slice(2), [true, false])

  dispatch(document, 'keydown', { code: 'Space', target: button })
  dispatch(document, 'focusin', { target: editable })
  assert.deepEqual(holds.slice(4), [true, false])

  dispatch(document, 'keydown', key)
  document.hidden = true
  dispatch(document, 'visibilitychange')
  dispatch(document, 'keydown', key)
  assert.deepEqual(holds.slice(6), [true, false])
  document.hidden = false

  dispatch(button, 'pointerdown', press)
  dispatch(window, 'blur')
  assert.equal(button.hasPointerCapture(9), false)
  allowed = false
  dispatch(document, 'keydown', key)
  controls.release()
  assert.deepEqual(holds.slice(8), [true, false])
})
