// Cmd+C / Cmd+X on selected text. The WebView's own copy writes to the general
// clipboard, which macOS shares with the user's other Apple devices (Universal
// Clipboard). Transcripts and replies must stay on this computer, so the
// selection is copied by Rust instead (`copy_text`, this Mac only).

type TextField = HTMLInputElement | HTMLTextAreaElement

function textField(target: EventTarget | null): TextField | null {
  return target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement ? target : null
}

function selectedText(field: TextField | null): string {
  if (!field) return window.getSelection()?.toString() ?? ''
  return field.value.slice(field.selectionStart ?? 0, field.selectionEnd ?? 0)
}

/** Sends every copy and cut of selected text through `copyText`; returns the uninstaller */
export function installLocalCopy(copyText: (text: string) => Promise<boolean>): () => void {
  const onCopy = (e: ClipboardEvent) => {
    const text = selectedText(textField(e.target))
    if (!text) return
    // Never falls back to the WebView's copy: on failure nothing is copied
    e.preventDefault()
    copyText(text).catch(() => {})
  }

  const onCut = (e: ClipboardEvent) => {
    const field = textField(e.target)
    if (!field || field.readOnly || field.disabled) return
    const text = selectedText(field)
    if (!text) return
    e.preventDefault()
    copyText(text)
      .then(copied => {
        // Removed only once it is on the clipboard and still selected.
        // execCommand keeps undo working and fires the input event React needs.
        if (copied && document.activeElement === field && selectedText(field) === text) document.execCommand('delete')
      })
      .catch(() => {})
  }

  document.addEventListener('copy', onCopy)
  document.addEventListener('cut', onCut)
  return () => {
    document.removeEventListener('copy', onCopy)
    document.removeEventListener('cut', onCut)
  }
}
