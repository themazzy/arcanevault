import { useEffect, useLayoutEffect, useRef } from 'react'
import { useLocation, useNavigationType } from 'react-router-dom'

// Window scroll for the pages that sit outside Layout (/sets, /sets/:code and
// the other public routes). Layout scrolls its own <main> and resets it per
// route; these pages scroll the window, and BrowserRouter does neither, so a
// set page used to open at whatever depth the sets list had been scrolled to.
//
// Two halves:
// - `useWindowScrollReset()` (mounted once in App) puts the window back at the
//   top whenever the path changes by a link. Search-param changes on the same
//   path (a tab, a filter) are left alone, and a Back/Forward (POP) is left to
//   the page that knows when its content is there to scroll to.
// - `useWindowScrollMemory(ready)` lets such a page come back where it was on
//   Back: it remembers the window position per history entry and restores it
//   once `ready` says the content has rendered. The browser's own restoration
//   can't do this: it runs on popstate, before an async list has any height.

const STORAGE_PREFIX = 'av_scroll:'

function readSaved(key) {
  try {
    const raw = sessionStorage.getItem(STORAGE_PREFIX + key)
    const y = raw == null ? NaN : Number(raw)
    return Number.isFinite(y) ? y : null
  } catch { return null }
}

function writeSaved(key, y) {
  try { sessionStorage.setItem(STORAGE_PREFIX + key, String(Math.round(y))) } catch { /* storage full or blocked: nothing to restore later */ }
}

export function useWindowScrollReset() {
  const { pathname } = useLocation()
  const navigationType = useNavigationType()
  const first = useRef(true)
  useLayoutEffect(() => {
    // The first render keeps whatever the browser did on load (a reload
    // restores its own position).
    if (first.current) { first.current = false; return }
    if (navigationType !== 'POP') window.scrollTo(0, 0)
  }, [pathname])  // eslint-disable-line react-hooks/exhaustive-deps -- only a path change resets; the navigation type is read as of that change
}

export function useWindowScrollMemory(ready) {
  const { key } = useLocation()
  const navigationType = useNavigationType()
  const restoredKey = useRef(null)

  // Saved continuously rather than on unmount: by the time a cleanup runs the
  // next page may already have moved the window. A layout effect, so the
  // listener is gone before App's reset scrolls to the top for the next page
  // (a passive cleanup can run after it and record that 0 for this entry).
  useLayoutEffect(() => {
    let frame = 0
    const onScroll = () => {
      if (frame) return
      frame = requestAnimationFrame(() => { frame = 0; writeSaved(key, window.scrollY) })
    }
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      window.removeEventListener('scroll', onScroll)
      if (frame) cancelAnimationFrame(frame)
    }
  }, [key])

  useEffect(() => {
    // Per history entry, not per mount: /sets/a to /sets/b keeps the component.
    if (!ready || restoredKey.current === key) return
    restoredKey.current = key
    if (navigationType !== 'POP') return
    const y = readSaved(key)
    if (y != null) window.scrollTo(0, y)
  }, [ready, key, navigationType])
}
