/**
 * Phase 6.7: Shared responsive breakpoint constants & sidebar layout helpers.
 */

export const BREAKPOINTS = Object.freeze({
  SMALL_MOBILE: 360,
  MOBILE: 480,
  TABLET: 768,
  SMALL_DESKTOP: 1024,
  DESKTOP: 1280
});

export function isMobileViewportWidth(width) {
  if (typeof width !== 'number' || !Number.isFinite(width)) return false;
  return width < BREAKPOINTS.TABLET;
}

export function getInitialSidebarOpen(width) {
  return !isMobileViewportWidth(width);
}
