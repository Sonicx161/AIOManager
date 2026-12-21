export async function wipeAllData(): Promise<void> {
  try {
    // Route to the active workspace first so the wipe cannot hit the default DB.
    const { getLocalforage } = await import('./workspace-persistence')
    const localforage = await getLocalforage()
    await localforage.clear()
    if (import.meta.env.DEV) console.log('IndexedDB cleared')
  } catch (err) {
    if (import.meta.env.DEV) console.error('Failed to clear IndexedDB:', err)
  }

  try {
    localStorage.clear()
    if (import.meta.env.DEV) console.log('localStorage cleared')
  } catch (err) {
    if (import.meta.env.DEV) console.error('Failed to clear localStorage:', err)
  }

  try {
    sessionStorage.clear()
    if (import.meta.env.DEV) console.log('sessionStorage cleared')
  } catch (err) {
    if (import.meta.env.DEV) console.error('Failed to clear sessionStorage:', err)
  }
}
