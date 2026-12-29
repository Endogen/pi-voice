/* Session lifecycle and session-sheet UI. The host owns durable state. */
(() => {
  'use strict';
  function create({ element: $, api, app, controls, poll, notice, haptic, confirm, currentHandle,
    sessionStarting, modelChanging, folder, replyArrived, resetTarget, clearState, notificationHandled, cancelAutoSend }) {
    const sessionState = { targetHandle: undefined, selectionVersion: 0, sessions: [], sessionsSupported: true,
      notificationTarget: undefined, spawnRequest: undefined, switchPending: false, stopped: [], unread: new Set() };
    let selectionWrite = Promise.resolve();
    let sessionsPolling = false;
    const lastSeen = new Map();
    function canStart() {
      const { connected, sending, listening, preparingImages } = app();
      return connected && !sessionStarting() && !modelChanging() && !sessionState.spawnRequest
        && !sessionState.switchPending && !sending && !listening && !preparingImages;
    }
    async function startNewSession() {
      if (!canStart()) return;
      if (!sessionState.sessionsSupported) { notice('Restart Pi once to run sessions in parallel. Your conversation and draft are kept.', true); return; }
      // Always keep the current Pi: replacing an idle runtime made its conversation
      // disappear from Sessions, even though it was still saved on disk.
      const proceed = await confirm({ title: 'Start a new session?', message: 'It runs alongside this one, which keeps running; switch back any time from Sessions. Your unsent draft and images stay in the composer.', confirm: 'Start session' });
      // The answer can take a while: check again that nothing else started.
      if (!proceed || !canStart()) return;
      return launchSession();
    }
    function launchError(error, restored) {
      if (restored) return error.message;
      if ([404, 501].includes(error.status)) return 'Restart Pi once to run sessions in parallel. Your conversation and draft are kept.';
      return error.message + ' Your draft is kept.';
    }
    function requestLaunch(id, item) {
      if (item) return api('session/restore', { method: 'POST', body: { id, handle: item.handle }, handle: null });
      return api('session/spawn', { method: 'POST', body: { id }, handle: currentHandle() || null });
    }
    async function launchSession(item) {
      const restored = Boolean(item);
      const request = { id: crypto.randomUUID(), deadline: Date.now() + 45000, restored };
      sessionState.spawnRequest = request;
      notice(restored ? 'Restoring the session…' : 'Starting a new session…');
      controls();
      try {
        const result = await requestLaunch(request.id, item);
        if (sessionState.spawnRequest !== request) return;
        if (typeof result?.id === 'string') request.id = result.id;
        if (restored) sessionState.stopped = sessionState.stopped.filter((other) => other.handle !== item.handle);
      } catch (error) {
        if (sessionState.spawnRequest !== request) return;
        if (error.status && error.status !== 502) {
          sessionState.spawnRequest = undefined;
          notice(launchError(error, restored), true);
          return;
        }
        // The host can time out after reserving a worker. Discover it by ID
        // just as for a lost response, without repeating the launch.
        notice(restored ? 'Checking whether the session was restored…' : 'Checking whether the new session started…');
      } finally { controls(); }
      await pollSessions();
    }
    function checkSpawn() {
      const request = sessionState.spawnRequest;
      if (!request) return;
      const match = [...sessionState.sessions, ...sessionState.stopped].find((item) => item.operationId === request.id);
      if (match && !['starting', 'ready'].includes(match.status)) {
        sessionState.spawnRequest = undefined;
        const reason = match.status === 'stopped' ? 'Pi stopped during startup. Check Sessions.' : 'Pi did not start. Check its terminal.';
        notice(match.error || reason, true);
        return;
      }
      if (match?.status === 'ready') {
        sessionState.spawnRequest = undefined;
        selectTarget(match.handle);
        notice(request.restored ? 'Session restored.' : 'New session ready. The previous one keeps running under Sessions.');
        haptic('confirm');
        void poll();
      } else if (Date.now() >= request.deadline) {
        sessionState.spawnRequest = undefined;
        notice('The new session did not start in time. Check Termux (tmux -L pi-voice-native ls), then try again.', true);
      }
    }
    // Point every later request at another running Pi. Nothing unsent is moved:
    // the draft stays editable and the bridge rejects prompts for a stale session.
    function rememberSelection(handle) {
      selectionWrite = selectionWrite.then(() => api('session/select', { method: 'POST', body: { handle }, handle: null }))
        .catch((error) => { if (sessionState.targetHandle === handle) notice(error.message, true); });
    }
    function finishNotification(opened) {
      const target = sessionState.notificationTarget;
      if (!target) return;
      notificationHandled(target.handle, target.sessionId || '', opened);
      sessionState.notificationTarget = undefined;
    }
    function openNotificationWhenReady() {
      const target = sessionState.notificationTarget;
      // A tap is durable, not a best-effort call to switchTo (which can be busy).
      if (!target || target.started || app().sending || app().preparingImages || sessionState.spawnRequest || sessionStarting()) return;
      target.started = true;
      selectTarget(target.handle, true);
      // Never leave an unrelated reply visible while the notification is loading.
      clearState();
      for (const name of ['sessions', 'activity', 'history', 'settings', 'model', 'confirm']) $(`${name}-dialog`).close();
      notice('Opening the notified conversation…');
      void poll();
    }
    function selectTarget(handle, fromNotification = false) {
      if (!fromNotification && sessionState.notificationTarget?.started) finishNotification(false);
      sessionState.targetHandle = handle || undefined;
      sessionState.selectionVersion++;
      // A notification's conversation identity must be checked before persisting it.
      if (handle && !fromNotification) rememberSelection(handle);
      sessionState.switchPending = true;
      sessionState.unread.delete(handle);
      resetTarget();
    }
    function switchTo(handle) {
      $('sessions-dialog').close();
      // While a switch loads, the session being opened is the one on screen.
      const showing = sessionState.switchPending ? sessionState.targetHandle : currentHandle();
      if (app().sending || app().preparingImages || sessionStarting()) return;
      if (handle === showing && !sessionState.notificationTarget && !sessionState.spawnRequest) return;
      // The launch continues in the host, but an explicit choice takes priority.
      sessionState.spawnRequest = undefined;
      haptic('tap');
      finishNotification(false);
      selectTarget(handle);
      notice('');
      controls();
      void poll();
    }
    async function restoreSession(item) {
      if ((!app().connected && !sessionState.notificationTarget) || sessionState.spawnRequest || app().sending || app().listening) return;
      cancelAutoSend();
      finishNotification(false);
      $('sessions-dialog').close();
      return launchSession(item);
    }
    async function forgetSession(item) {
      try {
        await api('session/forget', { method: 'POST', body: { handle: item.handle }, handle: null });
        sessionState.stopped = sessionState.stopped.filter((other) => other.handle !== item.handle);
        renderSessions();
      } catch (error) { notice(error.message, true); }
      finally { controls(); }
    }
    function ago(time) {
      const minutes = Math.round((Date.now() - time) / 60000);
      if (!(minutes >= 1)) return 'just now';
      if (minutes < 60) return `${minutes} min ago`;
      const hours = Math.round(minutes / 60);
      return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`;
    }
    function stoppedRow(item) {
      const row = document.createElement('div');
      row.className = 'session-item stopped';
      row.setAttribute('role', 'listitem');
      const info = document.createElement('div');
      info.className = 'session-row';
      const dot = document.createElement('span');
      dot.className = 'status-dot';
      const text = document.createElement('span');
      text.className = 'session-text';
      const title = document.createElement('span');
      title.className = 'session-title';
      title.textContent = item.title || 'Pi session';
      const sub = document.createElement('span');
      sub.className = 'session-sub';
      sub.textContent = [item.restoring ? 'Restoring…' : 'Stopped', ago(item.updated), folder(item.cwd)].filter(Boolean).join(' · ');
      text.append(title, sub);
      info.append(dot, text);
      const restore = document.createElement('button');
      restore.className = 'icon-button';
      restore.setAttribute('aria-label', `Restore ${title.textContent}`);
      restore.title = 'Restore';
      restore.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 0 2.6-6.4L3 8"/><path d="M3 3v5h5"/></svg>';
      restore.disabled = Boolean(sessionState.spawnRequest || item.restoring || !item.restorable);
      restore.addEventListener('click', () => { void restoreSession(item); });
      const forget = document.createElement('button');
      forget.className = 'icon-button';
      forget.setAttribute('aria-label', `Dismiss ${title.textContent}`);
      forget.title = 'Dismiss (stays saved in Pi)';
      forget.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';
      forget.addEventListener('click', () => { void forgetSession(item); });
      row.append(info, restore, forget);
      return row;
    }
    async function closeSession(item) {
      const version = sessionState.selectionVersion;
      const working = item.busy || item.pending ? 'Pi is still working there; its task will stop. ' : '';
      if (!await confirm({ title: `Close “${item.title || 'this session'}”?`, message: `${working}The conversation stays saved in Pi.`, confirm: 'Close session', danger: true })) return;
      try {
        await api('session/close', { method: 'POST', body: { sessionId: item.sessionId, instanceId: item.instanceId }, handle: item.handle });
        await pollSessions();
        if (version === sessionState.selectionVersion) {
          if (item.handle === sessionState.targetHandle) selectTarget(undefined);
          sessionState.unread.delete(item.handle);
          notice('Closing session… Its conversation stays saved in Pi.');
        }
        renderSessions();
        void poll();
      } catch (error) { if (version === sessionState.selectionVersion) notice(error.message, true); }
      finally { controls(); }
    }
    function renderSessions() {
      const list = sessionState.sessions;
      $('session-list').replaceChildren(...list.map((item) => {
        const current = item.handle === currentHandle();
        const row = document.createElement('div');
        row.className = `session-item${current ? ' current' : ''}`;
        row.setAttribute('role', 'listitem');
        const open = document.createElement('button');
        open.className = 'session-row';
        const dot = document.createElement('span');
        dot.className = `status-dot ${item.busy || item.pending ? 'working' : 'ready'}`;
        const text = document.createElement('span');
        text.className = 'session-text';
        const title = document.createElement('span');
        title.className = 'session-title';
        title.textContent = item.title || item.sessionName || 'Pi session';
        const sub = document.createElement('span');
        sub.className = `session-sub${sessionState.unread.has(item.handle) ? ' fresh' : ''}`;
        const statusLabel = { starting: 'Starting…', closing: 'Closing…', 'close-error': 'Could not close', unavailable: 'Unavailable', incompatible: 'Restart Pi to update' };
        sub.textContent = [current ? 'Viewing' : '', item.status !== 'ready' ? statusLabel[item.status] || item.status : item.busy || item.pending ? 'Working' : sessionState.unread.has(item.handle) ? 'New reply' : 'Ready', folder(item.cwd)].filter(Boolean).join(' · ');
        text.append(title, sub);
        open.append(dot, text);
        open.setAttribute('aria-current', String(current));
        open.disabled = item.status !== 'ready';
        open.addEventListener('click', () => switchTo(item.handle));
        row.append(open);
        if (item.error) { const problem = document.createElement('span'); problem.className = 'session-sub'; problem.textContent = item.error; row.append(problem); }
        if (item.capabilities?.close) {
          const close = document.createElement('button');
          close.className = 'icon-button';
          close.setAttribute('aria-label', `Close ${title.textContent}`);
          close.title = 'Close session';
          close.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';
          close.addEventListener('click', () => { void closeSession(item); });
          row.append(close);
        }
        return row;
      }));
      $('stopped-section').hidden = !sessionState.stopped.length;
      $('stopped-list').replaceChildren(...sessionState.stopped.map(stoppedRow));
      $('sessions-hint').textContent = !sessionState.sessionsSupported
        ? 'Restart Pi once to run and switch between parallel sessions.'
        : sessionState.sessions.length
          ? 'New sessions always run alongside this one, even while Pi is working. Switch back any time. Up to 4 sessions can run at once.'
          : `No session is running. Start a new one${sessionState.stopped.length ? ' or restore one stopped earlier' : ''} to talk to Pi.`;
    }
    function viewed({ handle, sessionId, instanceId, busy, pending }, replyId) {
      sessionState.unread.delete(handle);
      if (handle) lastSeen.set(handle, { sessionId, instanceId, working: busy || pending, replyId });
    }
    function trackReply(item) {
      const { handle, sessionId, instanceId, replyId } = item;
      if (handle === currentHandle()) return; // Foreground state polls own this baseline.
      const previous = lastSeen.get(handle);
      const same = previous && previous.sessionId === sessionId && previous.instanceId === instanceId;
      if (!same) sessionState.unread.delete(handle);
      if (item.status !== 'ready') { lastSeen.delete(handle); return; }
      const working = item.busy || item.pending;
      // Older workers lack reply IDs. Only those need the busy-to-idle fallback.
      const arrived = replyId === undefined ? previous?.working : replyId && replyId !== previous?.replyId;
      if (same && !working && arrived) {
        sessionState.unread.add(handle);
        replyArrived();
      }
      // Pi can persist a reply before going idle. Hold the last idle baseline.
      lastSeen.set(handle, { sessionId, instanceId, working, replyId: working && same ? previous.replyId : replyId });
    }
    function updateReplies(list, before) {
      // A foreground state read can supersede this list while it is in flight.
      // Keep that newer baseline even if the user has since switched away.
      const unchanged = (handle) => before.get(handle) === lastSeen.get(handle);
      for (const item of list) if (unchanged(item.handle)) trackReply(item);
      for (const handle of before.keys()) {
        if (!unchanged(handle) || list.some((item) => item.handle === handle)) continue;
        sessionState.unread.delete(handle);
        lastSeen.delete(handle);
      }
    }
    async function pollSessions() {
      // The host's session/restore UI must work even when the notified worker is gone.
      if (sessionsPolling || !sessionState.sessionsSupported) return;
      sessionsPolling = true;
      try {
        const before = new Map(lastSeen);
        const result = await api('sessions', { handle: null });
        const list = Array.isArray(result.sessions) ? result.sessions : [];
        updateReplies(list, before);
        sessionState.sessions = list;
        // A list is only a snapshot, never authority to change the displayed Pi.
        // The explicit state request handles a worker that really became unavailable.
        sessionState.stopped = Array.isArray(result.stopped) ? result.stopped : [];
      } catch (error) {
        if ([404, 501].includes(error.status)) {
          sessionState.sessionsSupported = false;
          sessionState.spawnRequest = undefined;
        }
      } finally {
        checkSpawn();
        sessionsPolling = false;
        if ($('sessions-dialog').open) renderSessions();
        controls();
      }
    }

    return { state: sessionState, startNewSession, checkSpawn, rememberSelection, finishNotification, viewed,
      openNotificationWhenReady, selectTarget, switchTo, restoreSession, forgetSession, closeSession, renderSessions, pollSessions };
  }
  globalThis.PiVoiceSessions = Object.freeze({ create });
})();
