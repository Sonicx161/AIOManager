// navigator.clipboard is absent or rejects on insecure contexts (http LAN), so fall back to a hidden textarea.
export const copyToClipboard = async (value: string): Promise<boolean> => {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value)
      return true
    }
  } catch {
    // fall through to the legacy path
  }
  const textarea = document.createElement('textarea')
  textarea.value = value
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.top = '0'
  textarea.style.left = '-9999px'
  document.body.appendChild(textarea)
  let ok = false
  try {
    textarea.select()
    ok = document.execCommand('copy')
  } catch {
    ok = false
  } finally {
    textarea.remove()
  }
  return ok
}
export { copyToClipboard as copyTextToClipboard }
