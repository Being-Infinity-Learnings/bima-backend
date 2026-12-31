import { clockSample } from "./viewerTiming.js";

// Fetch the latest state on every read. A suspended tab or a lost response
// can skip a poll without losing the next round's transition.
export function followViewer({ read, onUpdate, onError, onConnected }) {
  let timer;
  let current;
  let latestVersion = -1;
  let timeout = 3000;
  let expiredSince;
  let stopped = false;

  let completed = false;

  function refresh() {
    if (stopped || document.hidden) return;
    clearTimeout(timer);
    current?.abort();
    const request = new AbortController();
    current = request;
    const started = Date.now();
    // Do not depend on fetch rejecting on abort. Token acquisition or a
    // suspended network request can otherwise block all subsequent reads.
    timer = setTimeout(() => {
      timeout = Math.min(timeout * 2, 15000);
      onError(false);
      refresh();
    }, completed ? 10000 : timeout);

    read(request.signal, completed).then(data => {
      if (stopped || request.signal.aborted) return;
      const received = Date.now();
      clearTimeout(timer);
      timeout = Math.max(3000, (received - started) * 1.5);
      if (!data) {
        onConnected?.();
        timer = setTimeout(refresh, 10000);
        return;
      }
      if (data.version < latestVersion ||
          (latestVersion >= 0 && data.phase === "WAITING" && data.version == null)) {
        timer = setTimeout(refresh, 250);
        return;
      }
      latestVersion = data.version ?? latestVersion;
      // Keep fetching the full slide until the final coin amounts arrive.
      completed = data.phase === "COMPLETED" && !data.rewardsPending;
      if (data.phase === "COMPLETED") {
        onUpdate(data, received);
        timer = setTimeout(refresh, 10000);
        return;
      }
      const interval = data.phase === "WAITING" ? 1000 : 500;
      const serverNow = received + clockSample(data, received).offset;
      const untilEnd = Date.parse(data.endsAt) - serverNow;
      if (untilEnd <= 0) {
        expiredSince ??= received;
        if (received - expiredSince >= 1500) {
          onError(false, true);
          timer = setTimeout(refresh, 250);
          return;
        }
      } else {
        expiredSince = undefined;
      }
      onUpdate(data, received);
      const delay = Math.max(75, interval - (received - started));
      // Poll close to a transition until the worker commits the next phase.
      const boundary = untilEnd > 0 ? untilEnd + 20 : untilEnd > -1500 ? 100 : interval;
      timer = setTimeout(refresh, Math.min(delay, boundary));
    }).catch(error => {
      if (stopped || request.signal.aborted) return;
      clearTimeout(timer);
      const denied = [401, 403, 404].includes(error.status);
      onError(denied);
      if (denied) stop();
      else timer = setTimeout(refresh, completed ? 10000 : 500);
    });
  }

  function resume() {
    if (!document.hidden) {
      completed = false;
      refresh();
    }
  }

  function stop() {
    stopped = true;
    clearTimeout(timer);
    current?.abort();
    document.removeEventListener("visibilitychange", resume);
    window.removeEventListener("online", resume);
    window.removeEventListener("pageshow", resume);
  }

  document.addEventListener("visibilitychange", resume);
  window.addEventListener("online", resume);
  window.addEventListener("pageshow", resume);
  refresh();
  return stop;
}
