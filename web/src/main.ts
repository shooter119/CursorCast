import './styles.css';
import { RelayApiClient } from './api';
import { ComposerController } from './composer';
import { initViewportLock } from './viewport';

function registerServiceWorker(): void {
  if (!('serviceWorker' in navigator)) {
    return;
  }
  const doRegister = (): void => {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {
      // SW registration is optional on non-HTTPS localhost dev
    });
  };
  if (document.readyState === 'complete') {
    doRegister();
  } else {
    window.addEventListener('load', doRegister, { once: true });
  }
}

async function bootstrap(): Promise<void> {
  const appEl = document.getElementById('app');
  if (appEl) {
    initViewportLock(appEl);
  }
  const api = new RelayApiClient();
  const composer = new ComposerController(api);
  await composer.init();
  registerServiceWorker();
}

void bootstrap();
