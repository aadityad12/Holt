export interface ServiceWorkerRegistrationLike {
  waiting: ServiceWorker | null;
  installing: ServiceWorker | null;
  addEventListener: (type: "updatefound", listener: () => void) => void;
  removeEventListener?: (type: "updatefound", listener: () => void) => void;
}

export interface ServiceWorkerContainerLike {
  controller: ServiceWorker | null;
  register: (
    scriptURL: string,
    options?: RegistrationOptions,
  ) => Promise<ServiceWorkerRegistrationLike>;
  addEventListener: (type: "controllerchange", listener: () => void) => void;
  removeEventListener?: (type: "controllerchange", listener: () => void) => void;
}

export async function registerServiceWorker(
  onUpdateAvailable: (applyUpdate: () => void) => void,
  options?: {
    container?: ServiceWorkerContainerLike;
    reload?: () => void;
  },
): Promise<() => void> {
  const container =
    options?.container ??
    (typeof navigator !== "undefined" && "serviceWorker" in navigator
      ? (navigator.serviceWorker as unknown as ServiceWorkerContainerLike)
      : undefined);

  if (container === undefined) {
    return () => undefined;
  }

  const reload =
    options?.reload ??
    (() => {
      if (typeof window !== "undefined") {
        window.location.reload();
      }
    });

  let hasController = Boolean(container.controller);
  let updateTriggered = false;
  let refreshing = false;
  let disposed = false;
  const cleanups: (() => void)[] = [];

  const cleanup = (): void => {
    disposed = true;
    for (const fn of cleanups.splice(0)) {
      fn();
    }
  };

  const onControllerChange = (): void => {
    if (!hasController && !updateTriggered) {
      hasController = true;
      return;
    }
    hasController = true;
    if (refreshing) {
      return;
    }
    refreshing = true;
    reload();
  };

  container.addEventListener("controllerchange", onControllerChange);
  cleanups.push(() => {
    container.removeEventListener?.("controllerchange", onControllerChange);
  });

  const notifyWaiting = (worker: ServiceWorker): void => {
    if (disposed) {
      return;
    }
    onUpdateAvailable(() => {
      updateTriggered = true;
      worker.postMessage({ type: "SKIP_WAITING" });
    });
  };

  try {
    const registration = await container.register("/sw.js", { scope: "/" });
    if (disposed) {
      cleanup();
      return cleanup;
    }
    if (registration.waiting !== null) {
      notifyWaiting(registration.waiting);
    }
    const onUpdateFound = (): void => {
      const installing = registration.installing;
      if (installing === null) {
        return;
      }
      const onStateChange = (): void => {
        if (installing.state === "installed" && container.controller !== null) {
          notifyWaiting(installing);
        }
      };
      installing.addEventListener("statechange", onStateChange);
      cleanups.push(() => {
        installing.removeEventListener?.("statechange", onStateChange);
      });
    };
    registration.addEventListener("updatefound", onUpdateFound);
    cleanups.push(() => {
      registration.removeEventListener?.("updatefound", onUpdateFound);
    });
  } catch {
    // Registration can fail in unsupported or unauthenticated contexts; the app still runs.
  }

  return cleanup;
}
