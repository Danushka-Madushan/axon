(() => {
  const vscode = acquireVsCodeApi();
  const byId = (id) => document.getElementById(id);
  let latestSettings;
  let latestTunnelSettings;
  let connectionDirty = false;
  let tunnelSettingsDirty = false;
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

  function providerLabel(provider) {
    if (provider === 'ngrok') return 'ngrok';
    if (provider === 'cloudflare') return 'cloudflared';
    return 'Manual';
  }

  function hasProviderConfig(server, settings, tunnel) {
    const provider = tunnel.settings.provider;
    if (provider === 'ngrok') {
      return Boolean(
        tunnel.credentials.ngrok
        || (tunnel.settings.ngrok.reservedDomain && tunnel.settings.ngrok.reservedDomain.trim())
        || (tunnel.settings.ngrok.executablePath && tunnel.settings.ngrok.executablePath.trim())
        || server.publicEndpoint,
      );
    }
    if (provider === 'cloudflare') {
      return Boolean(
        tunnel.credentials.cloudflareApi
        || tunnel.credentials.cloudflareTunnel
        || (tunnel.settings.cloudflare.accountId && tunnel.settings.cloudflare.accountId.trim())
        || (tunnel.settings.cloudflare.zoneId && tunnel.settings.cloudflare.zoneId.trim())
        || (tunnel.settings.cloudflare.hostname && tunnel.settings.cloudflare.hostname.trim())
        || (tunnel.settings.cloudflare.tunnelId && tunnel.settings.cloudflare.tunnelId.trim())
        || server.publicEndpoint,
      );
    }
    return Boolean((settings.publicUrl && settings.publicUrl.trim()) || server.publicEndpoint);
  }

  function setBadge(id, text, tone) {
    const node = byId(id);
    if (!node) return;
    node.textContent = text;
    node.className = 'badge ' + (tone || 'muted');
  }

  function syncProviderSegments(provider) {
    document.querySelectorAll('[data-provider-choice]').forEach((node) => {
      const active = node.dataset.providerChoice === provider;
      node.classList.toggle('active', active);
      node.setAttribute('aria-checked', String(active));
    });
  }

  function applyProviderVisibility(provider) {
    byId('ngrok-fields').hidden = provider !== 'ngrok';
    byId('cloudflare-fields').hidden = provider !== 'cloudflare';
    byId('external-url-field').hidden = provider !== 'external';
    byId('ngrok-credential-card').hidden = provider !== 'ngrok';
    byId('cloudflare-credential-card').hidden = provider !== 'cloudflare';
    byId('check-tunnel-cli').hidden = provider === 'external';
    syncProviderSegments(provider);
  }

  function tunnelStateTone(state) {
    if (state === 'connected') return 'ok';
    if (state === 'starting' || state === 'stopping') return 'warn';
    if (state === 'error' || state === 'failed') return 'bad';
    return 'muted';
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
    const tunnel = state.tunnel;
    latestSettings = settings;
    latestTunnelSettings = tunnel.settings;

    const running = server.status === 'running';
    const status = byId('server-status');
    status.textContent = { running: 'Server running', starting: 'Starting server…', stopped: 'Server stopped' }[server.status];
    status.className = 'status-pill ' + server.status;
    const overviewTunnel = byId('tunnel-overview-status');
    const configured = hasProviderConfig(server, settings, tunnel);
    const activeProviderName = providerLabel(running ? tunnel.snapshot.provider : tunnel.settings.provider);
    overviewTunnel.textContent = configured ? activeProviderName : 'Not configured';
    overviewTunnel.title = running && tunnel.snapshot.provider !== tunnel.settings.provider
      ? 'Active ' + providerLabel(tunnel.snapshot.provider) + ' · selected ' + providerLabel(tunnel.settings.provider) + ' (restart required)'
      : '';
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
      ? (tunnel.settings.provider === 'external' ? 'Add a public HTTPS origin to connect remote MCP clients.' : 'Save provider settings, then start MCP-IO to provision and connect the tunnel.')
      : tunnel.settings.provider !== 'external'
        ? (tunnel.snapshot.state === 'connected'
          ? 'Tunnel connected. Paste this endpoint into your MCP client.'
          : tunnel.snapshot.state === 'starting'
            ? 'The tunnel is starting. Wait for its status to become connected.'
            : running
              ? 'MCP-IO is running locally. Start the tunnel to restore remote access.'
              : 'The provider URL is configured. Start MCP-IO to establish the tunnel.')
        : running
          ? 'Paste into your MCP client. Your externally managed tunnel must also be running.'
          : 'You can copy this now. Start the server before connecting.';

    byId('start-button').hidden = running;
    byId('start-button').disabled = server.status !== 'stopped' || connectionDirty || tunnelSettingsDirty || settingsDirty;
    byId('stop-button').hidden = !running;
    byId('restart-button').hidden = !running;
    byId('copy-local-button').disabled = !server.localEndpoint;
    byId('restart-notice').hidden = !server.restartRequired;
    byId('connection-restart-notice').hidden = !server.restartRequired;
    byId('access-mode').textContent = settings.readOnly ? 'Read-only' : 'Read and write';
    byId('execution-mode').textContent = settings.enableExec && !settings.readOnly ? 'On' : 'Off';
    const activeProvider = running ? tunnel.snapshot.provider : tunnel.settings.provider;
    byId('start-button').textContent = tunnel.settings.provider === 'external' ? 'Start server' : 'Start server + tunnel';
    byId('stop-button').textContent = activeProvider === 'external' ? 'Stop server' : 'Stop server + tunnel';
    const stateLabel = tunnel.snapshot.state.replaceAll('-', ' ');
    setBadge('tunnel-state', stateLabel.charAt(0).toUpperCase() + stateLabel.slice(1), tunnelStateTone(tunnel.snapshot.state));
    const lastConnectedNode = byId('tunnel-last-connected');
    lastConnectedNode.hidden = !tunnel.snapshot.lastConnectedAt;
    lastConnectedNode.textContent = tunnel.snapshot.lastConnectedAt
      ? 'Last connected · ' + new Date(tunnel.snapshot.lastConnectedAt).toLocaleString()
      : '';
    byId('tunnel-cli-status').textContent = tunnel.settings.provider === 'external'
      ? 'Manual mode - no tunnel process managed.'
      : tunnel.cli.installed === null
        ? 'Provider CLI has not been checked yet.'
      : tunnel.cli.installed
        ? 'CLI ready · ' + (tunnel.cli.version || tunnel.cli.executablePath || 'version unknown')
        : 'CLI not found on the extension host.';
    byId('tunnel-install-guide').hidden = !tunnel.cli.installGuideUrl;
    byId('check-tunnel-cli').hidden = tunnel.settings.provider === 'external';
    byId('check-tunnel-cli').disabled = tunnelSettingsDirty;
    byId('check-tunnel-configuration').disabled = tunnelSettingsDirty || connectionDirty;
    byId('tunnel-install-guide').disabled = tunnelSettingsDirty;
    byId('tunnel-error').textContent = tunnel.snapshot.lastError || tunnel.cli.error || '';
    byId('tunnel-error').hidden = !tunnel.snapshot.lastError && !tunnel.cli.error;
    const managedTunnel = activeProvider !== 'external';
    byId('tunnel-controls').hidden = !managedTunnel;
    byId('start-tunnel-button').hidden = !managedTunnel || tunnel.snapshot.state === 'connected';
    const tunnelBusy = tunnel.snapshot.state === 'starting' || tunnel.snapshot.state === 'stopping';
    byId('start-tunnel-button').disabled = server.status === 'starting' || tunnelBusy || tunnelSettingsDirty || connectionDirty;
    byId('start-tunnel-button').textContent = running
      ? (server.restartRequired ? 'Apply provider changes' : 'Start tunnel')
      : 'Start server + tunnel';
    byId('stop-tunnel-button').hidden = !managedTunnel || !running || tunnel.snapshot.state !== 'connected';
    byId('restart-tunnel-button').hidden = !managedTunnel || !running;
    byId('restart-tunnel-button').textContent = server.restartRequired ? 'Apply changes + restart' : 'Restart tunnel';
    byId('restart-tunnel-button').disabled = tunnelBusy || tunnelSettingsDirty || connectionDirty || settingsDirty;
    byId('stop-button').disabled = tunnelBusy;
    byId('restart-button').disabled = tunnelBusy || connectionDirty || tunnelSettingsDirty || settingsDirty;
    setBadge('ngrok-credential-badge', tunnel.credentials.ngrok ? 'Saved' : 'Not saved', tunnel.credentials.ngrok ? 'ok' : 'muted');
    byId('ngrok-credential-status').textContent = tunnel.credentials.ngrok ? 'Authtoken saved securely in VS Code.' : 'No Authtoken saved.';
    setBadge('cloudflare-credential-badge', tunnel.credentials.cloudflareApi ? 'Saved' : 'Not saved', tunnel.credentials.cloudflareApi ? 'ok' : 'muted');
    byId('cloudflare-credential-status').textContent = tunnel.credentials.cloudflareApi ? 'API token saved securely in VS Code.' : 'No API token saved.';
    byId('cloudflare-connector-status').textContent = tunnel.credentials.cloudflareTunnel ? 'Connector token saved securely in VS Code.' : 'Connector token is created automatically during provisioning.';
    byId('cloudflare-tunnel-id').textContent = tunnel.settings.cloudflare.tunnelId
      ? 'Tunnel ID · ' + tunnel.settings.cloudflare.tunnelId
      : 'Tunnel ID will be created during provisioning.';
    if (!tunnelSettingsDirty) {
      applyProviderVisibility(tunnel.settings.provider);
    }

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

    if (!tunnelSettingsDirty) {
      byId('tunnel-provider').value = tunnel.settings.provider;
      byId('ngrok-executable').value = tunnel.settings.ngrok.executablePath;
      byId('ngrok-domain').value = tunnel.settings.ngrok.reservedDomain;
      byId('cloudflare-executable').value = tunnel.settings.cloudflare.executablePath;
      byId('cloudflare-account').value = tunnel.settings.cloudflare.accountId;
      byId('cloudflare-zone').value = tunnel.settings.cloudflare.zoneId;
      byId('cloudflare-hostname').value = tunnel.settings.cloudflare.hostname;
      byId('cloudflare-tunnel-name').value = tunnel.settings.cloudflare.tunnelName;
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
    } else if (action === 'saveNgrokCredential') {
      send('requestTunnelCredential', { provider: 'ngrok' });
    } else if (action === 'saveCloudflareCredential') {
      send('requestTunnelCredential', { provider: 'cloudflare' });
    } else {
      send('action', { action });
    }
  });

  function selectProvider(provider) {
    if (!['external', 'ngrok', 'cloudflare'].includes(provider)) return;
    byId('tunnel-provider').value = provider;
    tunnelSettingsDirty = true;
    applyProviderVisibility(provider);
    byId('check-tunnel-cli').disabled = true;
    byId('check-tunnel-configuration').disabled = true;
    byId('tunnel-install-guide').disabled = true;
    byId('start-tunnel-button').disabled = true;
  }

  document.querySelectorAll('[data-provider-choice]').forEach((node) => {
    node.addEventListener('click', () => selectProvider(node.dataset.providerChoice));
    node.addEventListener('keydown', (event) => {
      const choices = Array.from(document.querySelectorAll('[data-provider-choice]'));
      const current = choices.indexOf(node);
      let next = current;
      if (event.key === 'ArrowRight') next = (current + 1) % choices.length;
      else if (event.key === 'ArrowLeft') next = (current - 1 + choices.length) % choices.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = choices.length - 1;
      else return;
      event.preventDefault();
      const target = choices[next];
      if (target) {
        selectProvider(target.dataset.providerChoice);
        target.focus();
      }
    });
  });

  byId('connection-form').addEventListener('submit', (event) => {
    event.preventDefault();
    if (!latestSettings || !latestTunnelSettings) return;
    send('saveConnection', {
      settings: Object.assign({}, latestSettings, {
        port: Number(byId('connection-port').value),
        publicUrl: byId('connection-public-url').value.trim(),
      }),
      tunnelSettings: {
        provider: byId('tunnel-provider').value,
        ngrok: {
          executablePath: byId('ngrok-executable').value.trim(),
          reservedDomain: byId('ngrok-domain').value.trim(),
        },
        cloudflare: Object.assign({}, latestTunnelSettings.cloudflare, {
          executablePath: byId('cloudflare-executable').value.trim(),
          accountId: byId('cloudflare-account').value.trim(),
          zoneId: byId('cloudflare-zone').value.trim(),
          hostname: byId('cloudflare-hostname').value.trim(),
          tunnelName: byId('cloudflare-tunnel-name').value.trim(),
        }),
      },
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

  byId('connection-form').addEventListener('input', () => {
    connectionDirty = true;
    tunnelSettingsDirty = true;
  });
  byId('connection-form').addEventListener('change', () => {
    connectionDirty = true;
    tunnelSettingsDirty = true;
  });
  byId('tunnel-provider').addEventListener('change', () => {
    selectProvider(byId('tunnel-provider').value);
  });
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
      if (String(message.message).startsWith('Connection saved.')) {
        connectionDirty = false;
        tunnelSettingsDirty = false;
      }
      if (String(message.message).startsWith('Tunnel settings saved.')) tunnelSettingsDirty = false;
      if (String(message.message).startsWith('Settings saved.')) settingsDirty = false;
      showNotice(message.message, false);
    }
  });

  const savedState = vscode.getState();
  setTab(savedState && typeof savedState.activeTab === 'string' ? savedState.activeTab : 'overview');
  send('refresh');
})();
