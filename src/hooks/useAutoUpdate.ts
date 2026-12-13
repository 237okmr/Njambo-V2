import { useState, useEffect, useRef, useCallback } from 'react';
import { APP_BUILD_ID, APP_VERSION } from '../version';

interface RemoteVersionInfo {
  version: string;
  buildId: string;
}

export function useAutoUpdate(isGameActive: boolean = false) {
  const [updateAvailable, setUpdateAvailable] = useState<boolean>(false);
  const [isReloading, setIsReloading] = useState<boolean>(false);
  const [remoteVersion, setRemoteVersion] = useState<string | null>(null);
  const isCheckingRef = useRef<boolean>(false);
  const checkIntervalRef = useRef<NodeJS.Timeout | null>(null);

  const checkForUpdate = useCallback(async () => {
    if (isCheckingRef.current) return;
    isCheckingRef.current = true;

    try {
      // Add cache buster query parameter to bypass browser/proxy cache
      const response = await fetch(`/version.json?t=${Date.now()}`, {
        cache: 'no-store',
        headers: {
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          'Pragma': 'no-cache',
        },
      });

      if (response.ok) {
        const data: RemoteVersionInfo = await response.json();
        
        // Compare the remote buildId with our bundled local buildId
        if (data && data.buildId && data.buildId !== APP_BUILD_ID) {
          setUpdateAvailable(true);
          setRemoteVersion(data.version || data.buildId);
        } else {
          // Both versions are identical -> no update needed!
          setUpdateAvailable(false);
        }
      }
    } catch (err) {
      // Offline or network glitch - ignore
    } finally {
      isCheckingRef.current = false;
    }
  }, []);

  // Check periodically every 60 seconds, deferred by 3s on mount to prioritize instant UI rendering
  useEffect(() => {
    const initialTimer = setTimeout(() => {
      checkForUpdate();
    }, 3000);

    checkIntervalRef.current = setInterval(() => {
      checkForUpdate();
    }, 60000);

    return () => {
      clearTimeout(initialTimer);
      if (checkIntervalRef.current) clearInterval(checkIntervalRef.current);
    };
  }, [checkForUpdate]);

  // Check when user brings app back into foreground
  useEffect(() => {
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        checkForUpdate();
      }
    };

    window.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('focus', handleVisibility);

    return () => {
      window.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('focus', handleVisibility);
    };
  }, [checkForUpdate]);

  // Clean up cache-buster parameter from URL on mount if present
  useEffect(() => {
    if (typeof window !== 'undefined' && window.location.search.includes('_v=')) {
      try {
        const url = new URL(window.location.href);
        url.searchParams.delete('_v');
        const searchStr = url.searchParams.toString();
        const cleanUrl = url.pathname + (searchStr ? `?${searchStr}` : '') + url.hash;
        window.history.replaceState({}, '', cleanUrl);
      } catch {
        // Ignore URL clean failure
      }
    }
  }, []);

  // Handle update status and prevent automatic disruptive reloads
  // Dès qu'une mise à jour est détectée : si aucune partie n'est en cours, on l'applique tout de suite,
  // sans attendre un clic. Si une partie est en cours, on attend la fin de la manche (isGameActive passe
  // à faux) pour l'appliquer automatiquement à ce moment précis — jamais au milieu d'un coup.
  const autoReloadTriggeredRef = useRef<boolean>(false);
  useEffect(() => {
    if (!updateAvailable || autoReloadTriggeredRef.current) return;
    if (!isGameActive) {
      console.log('[AutoUpdate] Mise à jour prête, aucune partie en cours : application immédiate.');
      autoReloadTriggeredRef.current = true;
      forceReload();
    } else {
      console.log('[AutoUpdate] Mise à jour prête : appliquée automatiquement dès la fin de la manche en cours.');
    }
  }, [updateAvailable, isGameActive]);

  // Rattrape la partie qui vient de se terminer pendant qu'une mise à jour était en attente : dès que
  // isGameActive redevient faux (retour au menu, fin de manche), on applique la mise à jour reportée.
  const wasGameActiveRef = useRef<boolean>(isGameActive);
  useEffect(() => {
    const justBecameInactive = wasGameActiveRef.current && !isGameActive;
    wasGameActiveRef.current = isGameActive;
    if (justBecameInactive && updateAvailable && !autoReloadTriggeredRef.current) {
      console.log('[AutoUpdate] Partie terminée : application de la mise à jour qui était en attente.');
      autoReloadTriggeredRef.current = true;
      forceReload();
    }
  }, [isGameActive, updateAvailable]);

  const forceReload = useCallback(async (forceImmediate: boolean = false) => {
    if (isGameActive && !forceImmediate) {
      console.log('[AutoUpdate] Partie en cours : rechargement PWA différé');
      setUpdateAvailable(true);
      return;
    }

    setIsReloading(true);

    let isReloadingTriggered = false;
    const triggerReload = () => {
      if (isReloadingTriggered) return;
      isReloadingTriggered = true;
      console.log('[AutoUpdate] Nouveau Service Worker actif, rechargement de la page...');
      try {
        const targetUrl = new URL(window.location.href);
        targetUrl.searchParams.set('_v', Date.now().toString());
        window.location.replace(targetUrl.toString());
      } catch {
        window.location.reload();
      }
    };

    try {
      // 1. First, clear all browser cache storages to purge any stale assets BEFORE triggering reload
      if (typeof window !== 'undefined' && 'caches' in window) {
        try {
          const cacheKeys = await caches.keys();
          await Promise.all(cacheKeys.map((key) => caches.delete(key)));
          console.log('[AutoUpdate] Cache vidé avec succès.');
        } catch (cacheErr) {
          console.warn('[AutoUpdate] Erreur lors du vidage du cache:', cacheErr);
        }
      }

      // 2. Register controllerchange listener for atomic service worker activation
      if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
        navigator.serviceWorker.addEventListener('controllerchange', () => {
          triggerReload();
        });

        const registrations = await navigator.serviceWorker.getRegistrations();

        const readWaiting = (r: ServiceWorkerRegistration): ServiceWorker | null => r.waiting;
        for (const reg of registrations) {
          const waiting = readWaiting(reg);
          if (waiting) {
            waiting.postMessage({ type: 'SKIP_WAITING' });
          } else {
            await reg.update().catch(() => {});
            const nextWaiting = readWaiting(reg);
            if (nextWaiting) {
              nextWaiting.postMessage({ type: 'SKIP_WAITING' });
            }
          }
        }

        // Fallback: If no controllerchange triggers within 1.5 seconds, reload anyway
        setTimeout(() => {
          triggerReload();
        }, 1500);
      } else {
        triggerReload();
      }
    } catch (e) {
      console.warn('[AutoUpdate] Unexpected error during force reload:', e);
      triggerReload();
    }
  }, [isGameActive]);

  return {
    updateAvailable,
    isReloading,
    currentVersion: APP_VERSION,
    remoteVersion,
    checkForUpdate,
    forceReload,
  };
}
