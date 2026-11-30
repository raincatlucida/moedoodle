interface VoiceHoldOptions {
  button: HTMLButtonElement
  available: () => boolean
  setHeld: (held: boolean) => void
}

function isEditable(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable ||
    Boolean(target.closest('input, textarea, select, [role="textbox"], [role="searchbox"]')))
}

export function bindVoiceHold({ button, available, setHeld }: VoiceHoldOptions) {
  let key: string | undefined
  let pointer: number | undefined
  let held = false

  function sync() {
    const next = key !== undefined || pointer !== undefined
    if (next === held) return
    held = next
    setHeld(next)
  }

  function release() {
    const pointerId = pointer
    key = pointer = undefined
    if (pointerId !== undefined && button.hasPointerCapture(pointerId)) button.releasePointerCapture(pointerId)
    sync()
  }

  function releasePointer(event: PointerEvent) {
    if (pointer !== event.pointerId) return
    pointer = undefined
    sync()
  }

  button.addEventListener('pointerdown', event => {
    if (event.button !== 0 || pointer !== undefined || document.hidden || !available()) return
    pointer = event.pointerId
    button.setPointerCapture(pointer)
    sync()
  })
  button.addEventListener('contextmenu', event => { event.preventDefault() })
  button.addEventListener('lostpointercapture', releasePointer)
  window.addEventListener('pointerup', releasePointer)
  window.addEventListener('pointercancel', releasePointer)

  document.addEventListener('keydown', event => {
    const accessibleButtonKey = event.target === button && (event.code === 'Space' || event.code === 'Enter')
    if (event.code !== 'KeyV' && !accessibleButtonKey) return
    if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || document.hidden ||
      isEditable(event.target) || !available()) return
    event.preventDefault()
    if (event.repeat || key !== undefined) return
    key = event.code
    sync()
  })
  document.addEventListener('keyup', event => {
    if (key !== event.code) return
    event.preventDefault()
    key = undefined
    sync()
  })
  document.addEventListener('focusin', event => {
    if (isEditable(event.target) || !available()) release()
  })
  document.addEventListener('visibilitychange', () => { if (document.hidden) release() })
  window.addEventListener('blur', release)
  window.addEventListener('pagehide', release)
  return { release }
}
