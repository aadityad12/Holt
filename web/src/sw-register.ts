export interface ServiceWorkerRegistrationLike {
  waiting: ServiceWorker | null;
  installing: ServiceWorker | null;
  addEventListener: (type: "updatefound", listener: () => void) => void;
}

export interface ServiceWorkerContainerLike {
  controller: ServiceWorker | null;
  register: (
    scriptURL: string,
    options?: RegistrationOptions,
  ) => Promise<ServiceWorkerRegistrationLike>;
  addEventListener: (type: "controllerchange", listener: () => void) => void;
}

export async function registerServiceWorker(
  onUpdateAvailable: (applyUpdate: () => void) => void,
  options?: {
    container?: ServiceWorkerContainerLike;
    reload?: () => void;
  },
): Promise<void> {
  const container =
    options?.container ??
    (typeof navigator !== "undefined" && "serviceWorker" in navigator
      ? (navigator.serviceWorker as unknown as ServiceWorkerContainerLike)
      : undefined);

  if (container === undefined) {
    return;
  }

  const reload =
    options?.reload ??
    (() => {
      if (typeof window !== "undefined") {
        window.location.reload();
      }
    });

  let refreshing = false;
  container.addEventListener("controllerchange", () => {
    if (refreshing) {
      return;
    }
    refreshing = true;
    reload();
  });

  const notifyWaiting = (worker: ServiceWorker): void => {
    onUpdateAvailable(() => {
      worker.postMessage({ type: "SKIP_WAITING" });
    });
  };

  try {
    const registration = await container.register("/sw.js", { scope: "/" });
    if (registration.waiting !== null) {
      notifyWaiting(registration.waiting);
    }
    registration.addEventListener("updatefound", () => {
      const installing = registration.installing;
      if (installing === null) {
        return;
      }
      installing.addEventListener("statechange", () => {
        if (installing.state === "installed" && container.controller !== null) {
          notifyWaiting(installing);
        }
      });
    });
  } catch {
    // Registration can fail in unsupported or unauthenticated contexts; the app still runs.
  }
}
