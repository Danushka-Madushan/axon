(() => {
  const vscode = acquireVsCodeApi();
  const byId = (id) => document.getElementById(id);
  let latestSettings;
  let connectionDirty = false;
  let settingsDirty = false;
  let noticeTimer = null;

  function send(type, values) {
    vscode.postMessage(Object.assign({ type }, values || {}));
  }

  function setTab(name) {
    const allowed = ['overview', 'connections', 'approvals', 'settings'];
    if (!allowed.includes(name)) return;

    document.querySelectorAll('[data-tab]').forEach((node) => {
      const active = node.dataset.tab === name;
      node.classList.toggle('active', active);
      node.setAttribute('aria-selected', String(active));
      node.tabIndex = active ? 0 : -1;
    });
    document.querySelectorAll('[data-page]').forEach((node) => {
      const active = node.dataset.page === name;
      node.classList.toggle('active', active);
      node.hidden = !active;
    });

    const saved = vscode.getState() || {};
    vscode.setState(Object.assign({}, saved, { activeTab: name }));
  }

  function showNotice(message, isError, action) {
    const node = byId('notice');
    node.replaceChildren();
    const text = document.createElement('span');
    text.textContent = message;
    node.appendChild(text);
    if (action === 'configureConnection') {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'notice-action';
      button.textContent = 'Configure URL';
      button.addEventListener('click', () => setTab('connections'));
      node.appendChild(button);
    }
    node.className = 'notice visible' + (isError ? ' error' : '');
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { node.className = 'notice'; }, 6000);
  }

  function setEndpoint(id, value, emptyText) {
    const node = byId(id);
    const hasValue = typeof value === 'string' && value.length > 0;
    node.textContent = hasValue ? value : emptyText;
    node.classList.toggle('muted', !hasValue);
  }

  function makeButton(label, action, id, isDanger) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.dataset.action = action;
    button.dataset.id = id;
    if (isDanger) button.className = 'danger';
    return button;
  }

  function renderApprovals(approvals) {
    const list = byId('approvals-list');
    const count = byId('approval-count');
    list.replaceChildren();
    count.textContent = approvals.length ? String(approvals.length) : '';
    count.hidden = approvals.length === 0;

    if (!approvals.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      const title = document.createElement('strong');
      title.textContent = 'You’re all caught up';
      const detail = document.createElement('span');
      detail.textContent = 'No actions need your approval.';
      empty.append(title, detail);
      list.appendChild(empty);
      return;
    }

    approvals.forEach((item) => {
      const card = document.createElement('article');
      card.className = 'approval';
      const title = document.createElement('strong');
      title.textContent = item.request.action;
      const summary = document.createElement('p');
      summary.textContent = item.request.summary;
      card.append(title, summary);

      if (item.request.paths.length) {
        const paths = document.createElement('p');
        paths.className = 'paths';
        paths.textContent = item.request.paths.join(' · ');
        card.appendChild(paths);
      }

      if (item.request.warning) {
        const warning = document.createElement('p');
        warning.className = 'warning-text';
        warning.textContent = item.request.warning;
        card.appendChild(warning);
      }

      const expires = document.createElement('p');
      expires.className = 'muted';
      expires.dataset.expires = String(item.expiresAt);
      expires.textContent = 'Expires in ' + Math.max(0, Math.ceil((item.expiresAt - Date.now()) / 1000)) + 's';
      card.appendChild(expires);

      const actions = document.createElement('div');
      actions.className = 'actions';
      actions.append(
        makeButton('Approve once', 'approve', item.id, false),
        makeButton('Deny', 'deny', item.id, true),
      );
      card.appendChild(actions);
      list.appendChild(card);
    });
  }

  function render(state) {
    if (!state || typeof state !== 'object' || !state.server || !state.settings) return;
    const server = state.server;
    const settings = state.settings;
    latestSettings = settings;

    const running = server.status === 'running';
    const status = byId('server-status');
    status.textContent = { running: 'Server running', starting: 'Starting server…', stopped: 'Server stopped' }[server.status];
    status.className = 'status-pill ' + server.status;
    const folder = server.workspace ? server.workspace.split(/[\\/]/).filter(Boolean).pop() : '';
    setEndpoint('workspace', folder, 'No workspace selected');
    byId('workspace').title = server.workspace || '';
    setEndpoint('local-endpoint', server.localEndpoint, 'Start the server to get a local URL.');
    setEndpoint('public-endpoint', server.publicEndpoint, 'Not set up yet');
    setEndpoint('tunnel-target', 'http://127.0.0.1:' + server.port, 'Not available');

    const hasRemote = Boolean(server.publicEndpoint);
    byId('copy-public-button').hidden = !hasRemote;
    byId('open-public-button').hidden = !hasRemote;
    byId('configure-connection').hidden = hasRemote;
    byId('remote-hint').textContent = !hasRemote
      ? 'Add a public HTTPS URL to connect remote MCP clients.'
      : running
        ? 'Paste into your MCP client. Your tunnel must also be running.'
        : 'You can copy this now. Start the server before connecting.';

    byId('start-button').hidden = running;
    byId('start-button').disabled = server.status !== 'stopped';
    byId('stop-button').hidden = !running;
    byId('restart-button').hidden = !running;
    byId('copy-local-button').disabled = !server.localEndpoint;
    byId('restart-notice').hidden = !server.restartRequired;
    byId('connection-restart-notice').hidden = !server.restartRequired;
    byId('access-mode').textContent = settings.readOnly ? 'Read-only' : 'Read and write';
    byId('execution-mode').textContent = settings.enableExec && !settings.readOnly ? 'On' : 'Off';

    const pending = (state.approvals || []).length;
    byId('approval-banner').hidden = pending === 0;
    if (pending > 0) {
      const firstApproval = state.approvals[0];
      const detail = firstApproval ? firstApproval.request.summary : 'Review the requested action';
      byId('approval-banner').textContent = pending === 1
        ? 'Approval needed · ' + detail + ' · Review'
        : pending + ' approvals waiting · ' + detail + ' · Review all';
      byId('approval-banner').title = firstApproval ? firstApproval.request.action : 'Pending approvals';
    }

    if (!connectionDirty) {
      byId('connection-public-url').value = settings.publicUrl;
      byId('connection-port').value = String(settings.port);
    }

    if (!settingsDirty) {
      byId('setting-read-only').checked = settings.readOnly;
      byId('setting-enable-exec').checked = settings.enableExec;
      byId('setting-read-scope-mutations').checked = settings.allowMutationsWithReadScope;
      byId('setting-timeout').value = String(settings.commandTimeoutMs);
      byId('setting-allowlist').value = settings.allowedCommands;
      byId('setting-denylist').value = settings.deniedCommands;
    }

    renderApprovals(state.approvals || []);
  }

  document.querySelectorAll('[data-tab]').forEach((node) => {
    node.addEventListener('click', () => setTab(node.dataset.tab));
    node.addEventListener('keydown', (event) => {
      const tabs = Array.from(document.querySelectorAll('[data-tab]'));
      const current = tabs.indexOf(node);
      let next = current;
      if (event.key === 'ArrowRight') next = (current + 1) % tabs.length;
      else if (event.key === 'ArrowLeft') next = (current - 1 + tabs.length) % tabs.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = tabs.length - 1;
      else return;
      event.preventDefault();
      const target = tabs[next];
      if (target) {
        setTab(target.dataset.tab);
        target.focus();
      }
    });
  });

  document.querySelectorAll('[data-tab-target]').forEach((node) => {
    node.addEventListener('click', () => setTab(node.dataset.tabTarget));
  });

  document.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest('[data-action]') : null;
    if (!target || target.disabled) return;
    const action = target.dataset.action;
    if (action === 'approve' || action === 'deny') {
      send('approval', { id: target.dataset.id, approved: action === 'approve' });
    } else {
      send('action', { action });
    }
  });

  byId('connection-form').addEventListener('submit', (event) => {
    event.preventDefault();
    if (!latestSettings) return;
    send('saveSettings', {
      settings: Object.assign({}, latestSettings, {
        port: Number(byId('connection-port').value),
        publicUrl: byId('connection-public-url').value.trim(),
      }),
    });
  });

  byId('settings-form').addEventListener('submit', (event) => {
    event.preventDefault();
    if (!latestSettings) return;
    send('saveSettings', {
      settings: Object.assign({}, latestSettings, {
        readOnly: byId('setting-read-only').checked,
        enableExec: byId('setting-enable-exec').checked,
        allowMutationsWithReadScope: byId('setting-read-scope-mutations').checked,
        commandTimeoutMs: Number(byId('setting-timeout').value),
        allowedCommands: byId('setting-allowlist').value,
        deniedCommands: byId('setting-denylist').value,
      }),
    });
  });

  byId('connection-form').addEventListener('input', () => { connectionDirty = true; });
  byId('connection-form').addEventListener('change', () => { connectionDirty = true; });
  byId('settings-form').addEventListener('input', () => { settingsDirty = true; });
  byId('settings-form').addEventListener('change', () => { settingsDirty = true; });

  let copyButton = null;
  document.addEventListener('click', (event) => {
    const button = event.target instanceof Element ? event.target.closest('[data-action^="copy"]') : null;
    if (button) copyButton = button;
  });

  function flashCopied() {
    const button = copyButton;
    copyButton = null;
    if (!button) return;
    const label = button.textContent;
    button.textContent = 'Copied';
    button.classList.add('copied');
    setTimeout(() => {
      button.textContent = label;
      button.classList.remove('copied');
    }, 1600);
  }

  setInterval(() => {
    document.querySelectorAll('[data-expires]').forEach((node) => {
      node.textContent = 'Expires in ' + Math.max(0, Math.ceil((Number(node.dataset.expires) - Date.now()) / 1000)) + 's';
    });
  }, 1000);

  window.addEventListener('message', (event) => {
    const message = event.data;
    if (!message || typeof message !== 'object') return;
    if (message.type === 'state') render(message.state);
    else if (message.type === 'error') showNotice(message.message, true, message.action);
    else if (message.type === 'notice') {
      if (String(message.message).includes('copied')) flashCopied();
      if (String(message.message).startsWith('Connection saved.')) connectionDirty = false;
      if (String(message.message).startsWith('Settings saved.')) settingsDirty = false;
      showNotice(message.message, false);
    }
  });

  const savedState = vscode.getState();
  setTab(savedState && typeof savedState.activeTab === 'string' ? savedState.activeTab : 'overview');
  send('refresh');
})();