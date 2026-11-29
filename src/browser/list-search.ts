export function watchListSearch(
  field: HTMLInputElement, changed: () => void, delay = 250,
  { signal, before }: { signal?: AbortSignal; before?: () => void } = {},
) {
  let composing = false
  let timer: number | undefined
  function cancel() {
    if (timer !== undefined) window.clearTimeout(timer)
    timer = undefined
  }
  function schedule() {
    cancel()
    before?.()
    if (delay) {
      timer = window.setTimeout(() => {
        timer = undefined
        changed()
      }, delay)
    } else {
      changed()
    }
  }
  signal?.addEventListener('abort', cancel, { once: true })
  field.addEventListener('compositionstart', () => { composing = true; cancel() }, { signal })
  field.addEventListener('compositionend', () => { composing = false; schedule() }, { signal })
  field.addEventListener('input', event => {
    if (!composing && !(event as InputEvent).isComposing) schedule()
  }, { signal })
  field.addEventListener('search', () => {
    if (!composing) { cancel(); before?.(); changed() }
  }, { signal })
  return cancel
}
