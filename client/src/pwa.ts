/**
 * PWA registration: service worker install, update notifications and Web
 * Push subscription helpers. Everything degrades gracefully where unsupported.
 */

let registration: ServiceWorkerRegistration | null = null;

export function pwaSupported(): boolean {
  return typeof navigator !== 'undefined' && 'serviceWorker' in navigator;
}

export function pushSupported(): boolean {
  return pwaSupported() && 'PushManager' in window && typeof Notification !== 'undefined';
}

/** Register the service worker and surface update events to the app. */
export async function registerServiceWorker(): Promise<void> {
  if (!pwaSupported()) return;
  try {
    registration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    // a new worker is already waiting (first install or later update)
    if (registration.waiting && navigator.serviceWorker.controller) {
      window.dispatchEvent(new CustomEvent('pwa-update-ready'));
    }
    registration.addEventListener('updatefound', () => {
      const installing = registration?.installing;
      if (!installing) return;
      installing.addEventListener('statechange', () => {
        if (installing.state === 'installed' && navigator.serviceWorker.controller) {
          window.dispatchEvent(new CustomEvent('pwa-update-ready'));
        }
      });
    });
    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data?.type === 'SW_UPDATED') window.dispatchEvent(new CustomEvent('pwa-updated'));
      if (event.data?.type === 'FLUSH_QUEUE') window.dispatchEvent(new CustomEvent('sync-flush'));
    });
    // connectivity restored → Background Sync fallback (where supported)
    navigator.serviceWorker.ready
      .then((reg) => {
        const sync = (reg as unknown as { sync?: { register(tag: string): Promise<void> } }).sync;
        void sync?.register('flush-queue').catch(() => undefined);
      })
      .catch(() => undefined);
  } catch {
    /* registration failure must never break the app */
  }
}

/** Activate a waiting service worker (user taps "Update"). */
export function applyServiceWorkerUpdate(): void {
  registration?.waiting?.postMessage({ type: 'SKIP_WAITING' });
}

/** Current online/offline status (with event helpers). */
export function isOnline(): boolean {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

export function onConnectivityChange(cb: (online: boolean) => void): () => void {
  const on = () => cb(true);
  const off = () => cb(false);
  window.addEventListener('online', on);
  window.addEventListener('offline', off);
  return () => {
    window.removeEventListener('online', on);
    window.removeEventListener('offline', off);
  };
}

/**
 * Subscribe this device to Web Push. Requires the server's VAPID public key
 * (null when push is not configured → returns null, nothing is invented).
 */
export async function subscribePush(): Promise<boolean> {
  if (!pushSupported()) return false;
  try {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') return false;
    const res = await fetch('/api/notifications/vapid', { credentials: 'same-origin' });
    if (!res.ok) return false;
    const { publicKey } = (await res.json()) as { publicKey: string | null };
    if (!publicKey) return false;
    const reg = registration ?? (await navigator.serviceWorker.ready);
    const sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey),
    });
    const save = await fetch('/api/notifications/push', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(sub.toJSON()),
    });
    return save.ok;
  } catch {
    return false;
  }
}

function urlBase64ToUint8Array(base64String: string): ArrayBuffer {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const output = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) output[i] = raw.charCodeAt(i);
  return output.buffer as ArrayBuffer;
}
