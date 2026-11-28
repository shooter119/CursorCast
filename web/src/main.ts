import './styles.css';
import { RelayApiClient } from './api';
import { ComposerController } from './composer';
import { initViewportLock } from './viewport';

function registerServiceWorker(): void {
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {
        // SW registration is optional on non-HTTPS localhost dev
      });
    });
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
