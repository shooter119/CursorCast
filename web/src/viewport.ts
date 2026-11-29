/**
 * Locks the upper-half visible area to `window.visualViewport` so iOS Safari/PWA
 * never shifts the composer off-screen when the soft keyboard is open.
 * Automatically toggles `.compact` when visualViewport.height < 300px.
 */
export function initViewportLock(appRoot: HTMLElement): void {
  const apply = (): void => {
    const vv = window.visualViewport;
    const height = vv ? vv.height : window.innerHeight;
    const top = vv ? vv.offsetTop : 0;

    document.documentElement.style.setProperty('--vv-height', `${Math.round(height)}px`);
    document.documentElement.style.setProperty('--vv-top', `${Math.round(top)}px`);

    if (height < 300) {
      appRoot.classList.add('compact');
    } else {
      appRoot.classList.remove('compact');
    }

    // Prevent iOS Safari from scrolling the underlying layout viewport.
    if (window.scrollY !== 0) {
      window.scrollTo(0, 0);
    }
  };

  apply();

  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', apply);
    window.visualViewport.addEventListener('scroll', apply);
  }
  window.addEventListener('resize', apply);
  window.addEventListener('orientationchange', () => setTimeout(apply, 100));
}
