// The WebView's own right-click menu can send the text under the pointer off
// this computer: "Search with Google" opens the browser with the selection as
// the query, and Look Up, Translate and Share hand it to system services that
// may use the network. WebKit selects the word under the pointer by itself, so
// one stray click is enough. A Force Touch click opens Look Up directly.
// None of these are navigations, so neither the CSP nor the navigation guard
// sees them; the menu and the gesture are turned off here instead.

/** An empty text field has nothing to send, so its menu (Paste) still opens */
function isEmptyTextField(target: EventTarget | null): boolean {
  return (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) && target.value === ''
}

/** Blocks the WebView's context menu and Force Touch lookup; returns the uninstaller */
export function blockSystemLookup(): () => void {
  const onContextMenu = (e: Event) => {
    if (!isEmptyTextField(e.target)) e.preventDefault()
  }
  const onForceClick = (e: Event) => e.preventDefault()

  // Capture phase: a component that stops the event can't bring the menu back
  window.addEventListener('contextmenu', onContextMenu, true)
  // WebKit only sends this one when a listener exists (macOS, Force Touch trackpads)
  document.addEventListener('webkitmouseforcewillbegin', onForceClick, true)
  return () => {
    window.removeEventListener('contextmenu', onContextMenu, true)
    document.removeEventListener('webkitmouseforcewillbegin', onForceClick, true)
  }
}
