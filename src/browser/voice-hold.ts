interface VoiceHoldOptions {
  button: HTMLButtonElement
  available: () => boolean
  setHeld: (held: boolean) => void
  buttonHoldDelay?: number
}

function isEditable(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable ||
    Boolean(target.closest('input, textarea, select, [role="textbox"], [role="searchbox"]')))
}

export function bindVoiceHold({ button, available, setHeld, buttonHoldDelay = 0 }: VoiceHoldOptions) {
  let key: string | undefined
  let pointer: number | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let pointerHeld = false
  let suppressClick = false
  let held = false

  function sync() {
    const next = key !== undefined || pointerHeld
    if (next === held) return
    held = next
    setHeld(next)
  }

  function release() {
    const pointerId = pointer
    key = pointer = undefined
    pointerHeld = false
    clearTimeout(timer)
    if (pointerId !== undefined && button.hasPointerCapture(pointerId)) button.releasePointerCapture(pointerId)
    sync()
  }

  function releasePointer(event: PointerEvent) {
    if (pointer !== event.pointerId) return
    pointer = undefined
    pointerHeld = false
    clearTimeout(timer)
    sync()
  }

  button.addEventListener('pointerdown', event => {
    if (event.button !== 0 || pointer !== undefined) return
    suppressClick = false
    if (document.hidden || !available()) return
    pointer = event.pointerId
    button.setPointerCapture(pointer)
    const activate = () => {
      if (pointer !== event.pointerId || !available()) return
      pointerHeld = true
      suppressClick = true
      sync()
    }
    if (buttonHoldDelay) timer = setTimeout(activate, buttonHoldDelay)
    else activate()
  })
  button.addEventListener('contextmenu', event => { event.preventDefault() })
  button.addEventListener('lostpointercapture', releasePointer)
  window.addEventListener('pointerup', releasePointer)
  window.addEventListener('pointercancel', releasePointer)

  document.addEventListener('keydown', event => {
    const accessibleButtonKey = !buttonHoldDelay && event.target === button && (event.code === 'Space' || event.code === 'Enter')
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
  return {
    release,
    consumeHoldClick(event: MouseEvent) {
      const consumed = event.detail > 0 && suppressClick
      suppressClick = false
      return consumed
    },
  }
}
