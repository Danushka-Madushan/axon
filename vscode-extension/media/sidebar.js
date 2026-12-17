(() => {
  const vscode = acquireVsCodeApi();
  const byId = (id) => document.getElementById(id);
  let settingsDirty = false;
  let noticeTimer = null;

  function send(type, values) {
    vscode.postMessage(Object.assign({ type }, values || {}));
  }

  function setText(id, value) {
    byId(id).textContent = value == null || value === '' ? 'Not configured' : String(value);
  }

  function showNotice(message, isError) {
    const node = byId('notice');
    node.textContent = message;
    node.className = 'notice visible ' + (isError ? 'error' : 'info');
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { node.className = 'notice'; }, 7000);
  }

  function setTab(name) {
    document.querySelectorAll('[data-tab]').forEach((node) => {
      node.classList.toggle('active', node.dataset.tab === name);
    });
    document.querySelectorAll('[data-page]').forEach((node) => {
      node.classList.toggle('active', node.dataset.page === name);
    });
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
    list.replaceChildren();
    byId('approval-count').textContent = approvals.length ? '(' + approvals.length + ')' : '';
    if (!approvals.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = 'No pending approvals. Requests from connected clients will appear here.';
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
      const paths = document.createElement('p');
      paths.className = 'paths';
      paths.textContent = 'Paths: ' + (item.request.paths.length ? item.request.paths.join(', ') : '(none)');
      const expires = document.createElement('p');
      expires.className = 'muted';
      expires.textContent = 'Expires in about ' + Math.max(0, Math.ceil((item.expiresAt - Date.now()) / 1000)) + ' seconds';
      card.append(title, summary, paths, expires);

      if (item.request.warning) {
        const warning = document.createElement('p');
        warning.className = 'warning-text';
        warning.textContent = 'Warning: ' + item.request.warning;
        card.appendChild(warning);
      }

      const undo = document.createElement('p');
      undo.className = 'muted';
      undo.textContent = item.request.undoable ? 'An undo snapshot is available.' : 'No undo snapshot is available.';
      card.appendChild(undo);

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
    const server = state.server;
    const settings = state.settings;
    const status = byId('server-status');
    status.textContent = server.status.charAt(0).toUpperCase() + server.status.slice(1);
    status.className = 'status ' + server.status;
    setText('workspace', server.workspace || 'No workspace selected');
    setText('local-endpoint', server.localEndpoint || 'Not running');
    setText('public-endpoint', server.publicEndpoint);
    setText('connection-public-url', settings.publicUrl);
    setText('tunnel-target', 'http://127.0.0.1:' + server.port);
    byId('start-button').disabled = server.status !== 'stopped';
    byId('stop-button').disabled = server.status !== 'running';
    byId('restart-notice').hidden = !server.restartRequired;
    byId('quick-settings').textContent = (settings.readOnly ? 'Read-only' : 'Writable')
      + ' · Execution ' + (settings.enableExec && !settings.readOnly ? 'enabled' : 'disabled')
      + ' · Port ' + settings.port;

    if (!settingsDirty) {
      byId('setting-port').value = String(settings.port);
      byId('setting-public-url').value = settings.publicUrl;
      byId('setting-read-only').checked = settings.readOnly;
      byId('setting-enable-exec').checked = settings.enableExec;
      byId('setting-read-scope-mutations').checked = settings.allowMutationsWithReadScope;
      byId('setting-timeout').value = String(settings.commandTimeoutMs);
      byId('setting-allowlist').value = settings.allowedCommands;
      byId('setting-denylist').value = settings.deniedCommands;
    }
    renderApprovals(state.approvals);
  }

  document.querySelectorAll('[data-tab]').forEach((node) => {
    node.addEventListener('click', () => setTab(node.dataset.tab));
  });

  document.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest('[data-action]') : null;
    if (!target) return;
    const action = target.dataset.action;
    if (action === 'approve' || action === 'deny') {
      send('approval', { id: target.dataset.id, approved: action === 'approve' });
    } else {
      send('action', { action });
    }
  });

  byId('settings-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const settings = {
      port: Number(byId('setting-port').value),
      publicUrl: byId('setting-public-url').value.trim(),
      readOnly: byId('setting-read-only').checked,
      enableExec: byId('setting-enable-exec').checked,
      allowMutationsWithReadScope: byId('setting-read-scope-mutations').checked,
      commandTimeoutMs: Number(byId('setting-timeout').value),
      allowedCommands: byId('setting-allowlist').value,
      deniedCommands: byId('setting-denylist').value,
    };
    send('saveSettings', { settings });
  });

  byId('settings-form').addEventListener('input', () => { settingsDirty = true; });
  byId('settings-form').addEventListener('change', () => { settingsDirty = true; });

  window.addEventListener('message', (event) => {
    const message = event.data;
    if (!message || typeof message !== 'object') return;
    if (message.type === 'state') render(message.state);
    else if (message.type === 'error') showNotice(message.message, true);
    else if (message.type === 'notice') {
      if (String(message.message).startsWith('Settings saved.')) settingsDirty = false;
      showNotice(message.message, false);
    }
  });

  send('refresh');
})();