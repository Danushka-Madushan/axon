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

  function showNotice(message, severity, action) {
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
    const level = severity === 'error' || severity === 'warning' ? severity : '';
    node.className = 'notice visible' + (level ? ' ' + level : '');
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
    if (provider === 'cloudflare') return 'Cloudflare';
    return 'Manual';
  }

  function hasProviderConfig(server, settings, tunnel) {
    const provider = tunnel.settings.provider;
    if (provider === 'ngrok') {
      return Boolean(
        tunnel.credentials.ngrok
        || (tunnel.settings.ngrok.reservedDomain && tunnel.settings.ngrok.reservedDomain.trim())
        || server.publicEndpoint,
      );
    }
    if (provider === 'cloudflare') {
      return Boolean(
        (tunnel.settings.cloudflare.executablePath && tunnel.settings.cloudflare.executablePath.trim())
        || tunnel.cli.installed === true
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
    const savedProvider = latestTunnelSettings ? latestTunnelSettings.provider : null;
    const matchesSaved = !savedProvider || provider === savedProvider;
    document.querySelectorAll('[data-provider-choice]').forEach((node) => {
      const choice = node.dataset.providerChoice;
      const active = choice === provider;
      const isSaved = choice === savedProvider;
      node.classList.toggle('active', active);
      node.classList.toggle('saved', isSaved);
      node.setAttribute('aria-checked', String(active));
    });
    const checkBtn = byId('check-tunnel-configuration');
    if (checkBtn) {
      checkBtn.textContent = matchesSaved ? 'Check setup' : 'Select provider';
      checkBtn.className = matchesSaved ? 'secondary' : 'primary';
      checkBtn.dataset.action = matchesSaved ? 'checkTunnelConfiguration' : 'selectProvider';
      checkBtn.disabled = false;
    }
    const statusMeta = byId('tunnel-status-meta');
    if (statusMeta) statusMeta.hidden = !matchesSaved;
    if (!matchesSaved) {
      byId('tunnel-controls').hidden = true;
      byId('tunnel-error').hidden = true;
    }
  }

  function applyNgrokDomainMode(mode) {
    const reserved = mode === 'reserved';
    const value = reserved ? 'reserved' : 'random';
    const savedMode = latestTunnelSettings && latestTunnelSettings.ngrok
      ? (latestTunnelSettings.ngrok.domainMode || 'random')
      : null;
    const modeSelect = byId('ngrok-domain-mode');
    if (modeSelect && modeSelect.value !== value) {
      modeSelect.value = value;
    }
    document.querySelectorAll('[data-domain-mode-choice]').forEach((node) => {
      const choice = node.dataset.domainModeChoice;
      const active = choice === value;
      const isSaved = choice === savedMode;
      node.classList.toggle('active', active);
      node.classList.toggle('saved', isSaved);
      node.setAttribute('aria-checked', String(active));
    });
    const field = byId('ngrok-reserved-domain-field');
    if (field) field.hidden = !reserved;
  }

  function selectNgrokDomainMode(mode) {
    const value = mode === 'reserved' ? 'reserved' : 'random';
    const modeSelect = byId('ngrok-domain-mode');
    if (modeSelect) modeSelect.value = value;
    connectionDirty = true;
    tunnelSettingsDirty = true;
    applyNgrokDomainMode(value);
  }

  function applyProviderVisibility(provider) {
    byId('ngrok-fields').hidden = provider !== 'ngrok';
    byId('cloudflare-fields').hidden = provider !== 'cloudflare';
    byId('external-url-field').hidden = provider !== 'external';
    byId('ngrok-credential-card').hidden = provider !== 'ngrok';
    applyNgrokDomainMode(byId('ngrok-domain-mode').value);
    syncProviderSegments(provider);
  }

  function tunnelStateTone(state) {
    if (state === 'connected' || state === 'configured') return 'ok';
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
      title.textContent = item.request.action === 'oauth_authorize'
        ? 'Connection request'
        : item.request.action;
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
        warning.className = item.request.action === 'oauth_authorize' ? 'muted' : 'warning-text';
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
        makeButton(item.request.action === 'oauth_authorize' ? 'Approve' : 'Approve once', 'approve', item.id, false),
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
      ? (tunnel.settings.provider === 'external' ? 'Set a public HTTPS origin.' : 'Save settings, then start server + tunnel.')
      : tunnel.settings.provider !== 'external'
        ? (tunnel.snapshot.state === 'connected'
          ? 'Connected.'
          : tunnel.snapshot.state === 'starting'
            ? 'Starting tunnel…'
            : running
              ? 'Server running locally. Start the tunnel.'
              : 'Ready. Start MCP server.')
        : running
          ? 'Ensure your external tunnel is running.'
          : 'Start the server before connecting.';

    const providerReady = tunnel.settings.provider === 'external'
      || (tunnel.settings.provider === 'ngrok' ? tunnel.credentials.ngrok === true : tunnel.cli.installed === true);
    const homeConnectionError = !running
      ? (!providerReady
        ? (tunnel.settings.provider === 'ngrok' ? 'ngrok Authtoken required.' : 'Cloudflare CLI not found.')
        : (tunnel.snapshot.lastError || ''))
      : '';
    const startButton = byId('start-button');
    startButton.hidden = running;
    if (homeConnectionError) {
      startButton.textContent = 'Open connection';
      startButton.dataset.action = 'openConnectionTab';
      startButton.disabled = false;
      startButton.title = '';
    } else {
      startButton.textContent = 'Start MCP server';
      startButton.dataset.action = 'start';
      startButton.disabled = server.status !== 'stopped' || connectionDirty || tunnelSettingsDirty || settingsDirty;
      startButton.title = '';
    }
    const homeErrorNode = byId('home-connection-error');
    homeErrorNode.textContent = homeConnectionError;
    homeErrorNode.hidden = !homeConnectionError;
    byId('stop-button').hidden = !running;
    byId('restart-button').hidden = !running;
    byId('copy-local-button').disabled = !server.localEndpoint;
    byId('restart-notice').hidden = !server.restartRequired;
    byId('connection-restart-notice').hidden = !server.restartRequired;
    byId('access-mode').textContent = settings.readOnly ? 'Read-only' : 'Read and write';
    byId('execution-mode').textContent = settings.enableExec && !settings.readOnly ? 'On' : 'Off';
    const turboEnabled = Boolean(running && server.turboMode);
    const turboCard = byId('turbo-mode-card');
    const turboButton = byId('turbo-mode-button');
    const turboHint = byId('turbo-mode-hint');
    if (turboCard && turboButton && turboHint) {
      turboCard.classList.toggle('active', turboEnabled);
      setBadge('turbo-mode-badge', turboEnabled ? 'On' : 'Off', turboEnabled ? 'warn' : 'muted');
      turboButton.textContent = turboEnabled ? 'Turn off' : 'Turn on';
      turboButton.setAttribute('aria-label', turboEnabled ? 'Turn off Turbo Mode' : 'Turn on Turbo Mode');
      turboButton.setAttribute('aria-checked', String(turboEnabled));
      turboButton.dataset.turboNext = String(!turboEnabled);
      turboButton.disabled = !turboEnabled && (!running || settings.readOnly);
      turboHint.textContent = turboEnabled
        ? 'Skips approval prompts. Restrictions and OAuth checks stay active.'
        : !running
          ? 'Start the server to enable (session-only, resets on stop).'
          : settings.readOnly
            ? 'Read-only mode is on - mutations remain blocked.'
            : 'Skips approval prompts for eligible actions this session.';
    }
    const activeProvider = running ? tunnel.snapshot.provider : tunnel.settings.provider;
    byId('stop-button').textContent = activeProvider === 'external' ? 'Stop server' : 'Stop MCP server';
    const rawStateLabel = tunnel.snapshot.state.replaceAll('-', ' ').replaceAll(/\bcli\b/gi, 'CLI');
    const stateLabel = rawStateLabel.startsWith('CLI')
      ? rawStateLabel
      : rawStateLabel.charAt(0).toUpperCase() + rawStateLabel.slice(1);
    setBadge('tunnel-state', stateLabel, tunnelStateTone(tunnel.snapshot.state));
    const cliStatusNode = byId('tunnel-cli-status');
    const selectedLabel = providerLabel(tunnel.settings.provider);
    if (tunnel.settings.provider === 'external') {
      cliStatusNode.textContent = 'Manual mode.';
      cliStatusNode.classList.remove('missing');
    } else if (tunnel.settings.provider === 'ngrok') {
      cliStatusNode.textContent = tunnel.credentials.ngrok ? 'SDK ready.' : 'Authtoken required.';
      cliStatusNode.classList.toggle('missing', !tunnel.credentials.ngrok);
    } else if (tunnel.cli.installed === null) {
      cliStatusNode.textContent = 'CLI not checked yet.';
      cliStatusNode.classList.remove('missing');
    } else if (tunnel.cli.installed) {
      cliStatusNode.textContent = (tunnel.cli.version || tunnel.cli.executablePath || 'unknown');
      cliStatusNode.classList.remove('missing');
    } else {
      cliStatusNode.textContent = selectedLabel + ' not found.';
      cliStatusNode.classList.add('missing');
    }
    byId('tunnel-install-guide').hidden = tunnel.settings.provider !== 'cloudflare'
      || !tunnel.cli.installGuideUrl
      || tunnel.cli.installed === true;
    byId('tunnel-install-guide').disabled = false;
    byId('check-tunnel-configuration').disabled = false;
    const errorText = tunnel.snapshot.lastError
      || (tunnel.settings.provider === 'cloudflare' && tunnel.cli.installed === false ? '' : (tunnel.cli.error || ''));
    byId('tunnel-error').textContent = errorText;
    byId('tunnel-error').hidden = !errorText;
    const managedTunnel = activeProvider !== 'external';
    const previewMatchesSaved = byId('tunnel-provider').value === tunnel.settings.provider;
    byId('tunnel-status-meta').hidden = !previewMatchesSaved;
    byId('tunnel-error').hidden = !previewMatchesSaved || !errorText;
    byId('tunnel-controls').hidden = !managedTunnel || !previewMatchesSaved || (!running && !providerReady);
    byId('start-tunnel-button').hidden = !managedTunnel || tunnel.snapshot.state === 'connected';
    const tunnelBusy = tunnel.snapshot.state === 'starting' || tunnel.snapshot.state === 'stopping';
    byId('start-tunnel-button').disabled = server.status === 'starting' || tunnelBusy || tunnelSettingsDirty || connectionDirty || !providerReady;
    byId('start-tunnel-button').textContent = running
      ? (server.restartRequired ? 'Apply provider changes' : 'Start tunnel')
      : 'Start MCP server';
    byId('stop-tunnel-button').hidden = !managedTunnel || !running;
    byId('stop-tunnel-button').disabled = tunnelBusy;
    byId('restart-tunnel-button').hidden = !managedTunnel || !running;
    byId('restart-tunnel-button').textContent = server.restartRequired ? 'Apply changes + restart' : 'Restart tunnel';
    byId('restart-tunnel-button').disabled = tunnelBusy || tunnelSettingsDirty || connectionDirty || settingsDirty;
    byId('stop-button').disabled = tunnelBusy;
    byId('restart-button').disabled = tunnelBusy || connectionDirty || tunnelSettingsDirty || settingsDirty;
    setBadge('ngrok-credential-badge', tunnel.credentials.ngrok ? 'Saved' : 'Not saved', tunnel.credentials.ngrok ? 'ok' : 'muted');
    if (!tunnelSettingsDirty) {
      applyProviderVisibility(tunnel.settings.provider);
    } else {
      syncProviderSegments(byId('tunnel-provider').value);
    }

    const pending = (state.approvals || []).length;
    byId('approval-banner').hidden = pending === 0;
    if (pending > 0) {
      const firstApproval = state.approvals[0];
      const detail = firstApproval ? firstApproval.request.summary : 'Review the requested action';
      byId('approval-banner-title').textContent = pending === 1
        ? (firstApproval && firstApproval.request.action === 'oauth_authorize' ? 'Connection request' : 'Approval needed')
        : pending + ' approvals waiting';
      byId('approval-banner-detail').textContent = detail;
      byId('approval-banner').title = firstApproval ? firstApproval.request.summary : 'Pending approvals';
    }

    if (!connectionDirty) {
      byId('connection-public-url').value = settings.publicUrl;
      byId('connection-port').value = String(settings.port);
    }

    if (!tunnelSettingsDirty) {
      byId('tunnel-provider').value = tunnel.settings.provider;
      byId('ngrok-domain-mode').value = tunnel.settings.ngrok.domainMode || 'random';
      byId('ngrok-domain').value = tunnel.settings.ngrok.reservedDomain;
      byId('cloudflare-executable').value = tunnel.settings.cloudflare.executablePath;
      applyNgrokDomainMode(byId('ngrok-domain-mode').value);
    }

    if (!settingsDirty) {
      document.querySelectorAll('[data-log-level-choice]').forEach((node) => {
        const selected = node.dataset.logLevelChoice === (settings.logLevel || 'normal');
        node.setAttribute('aria-checked', String(selected));
        node.classList.toggle('active', selected);
      });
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

  document.querySelectorAll('[data-log-level-choice]').forEach((node) => {
    node.addEventListener('click', () => {
      document.querySelectorAll('[data-log-level-choice]').forEach((choice) => {
        const selected = choice === node;
        choice.setAttribute('aria-checked', String(selected));
        choice.classList.toggle('active', selected);
      });
      settingsDirty = true;
    });
    node.addEventListener('keydown', (event) => {
      const choices = Array.from(document.querySelectorAll('[data-log-level-choice]'));
      const current = choices.indexOf(node);
      let next = current;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (current + 1) % choices.length;
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (current - 1 + choices.length) % choices.length;
      else return;
      event.preventDefault();
      choices[next]?.click();
      choices[next]?.focus();
    });
  });

  document.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target.closest('[data-action]') : null;
    if (!target || target.disabled) return;
    const action = target.dataset.action;
    if (action === 'approve' || action === 'deny') {
      send('approval', { id: target.dataset.id, approved: action === 'approve' });
    } else if (action === 'toggleTurboMode') {
      send('setTurboMode', { enabled: target.dataset.turboNext === 'true' });
    } else if (action === 'saveNgrokCredential') {
      send('requestTunnelCredential', { provider: 'ngrok' });
    } else if (action === 'selectProvider') {
      send('selectProvider', { provider: byId('tunnel-provider').value });
    } else if (action === 'openConnectionTab') {
      setTab('connections');
    } else {
      send('action', { action });
    }
  });

  function selectProvider(provider) {
    if (!['external', 'ngrok', 'cloudflare'].includes(provider)) return;
    byId('tunnel-provider').value = provider;
    const matchesSaved = Boolean(latestTunnelSettings && latestTunnelSettings.provider === provider);
    tunnelSettingsDirty = !matchesSaved;
    applyProviderVisibility(provider);
    byId('check-tunnel-configuration').disabled = false;
    byId('tunnel-install-guide').disabled = false;
    byId('start-tunnel-button').disabled = !matchesSaved;
  }

  document.querySelectorAll('[data-provider-choice]').forEach((node) => {
    node.addEventListener('click', () => selectProvider(node.dataset.providerChoice));
    node.addEventListener('keydown', (event) => {
      const choices = Array.from(document.querySelectorAll('[data-provider-choice]'));
      const current = choices.indexOf(node);
      let next = current;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (current + 1) % choices.length;
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (current - 1 + choices.length) % choices.length;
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
          domainMode: byId('ngrok-domain-mode').value === 'reserved' ? 'reserved' : 'random',
          reservedDomain: byId('ngrok-domain').value.trim(),
        },
        cloudflare: {
          executablePath: byId('cloudflare-executable').value.trim(),
        },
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
        logLevel: document.querySelector('[data-log-level-choice][aria-checked="true"]')?.dataset.logLevelChoice || 'normal',
      }),
    });
    settingsDirty = false;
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
  byId('ngrok-domain-mode').addEventListener('change', () => {
    applyNgrokDomainMode(byId('ngrok-domain-mode').value);
  });
  document.querySelectorAll('[data-domain-mode-choice]').forEach((node) => {
    node.addEventListener('click', () => selectNgrokDomainMode(node.dataset.domainModeChoice));
    node.addEventListener('keydown', (event) => {
      const choices = Array.from(document.querySelectorAll('[data-domain-mode-choice]'));
      const current = choices.indexOf(node);
      let next = current;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (current + 1) % choices.length;
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (current - 1 + choices.length) % choices.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = choices.length - 1;
      else return;
      event.preventDefault();
      const target = choices[next];
      if (target) {
        selectNgrokDomainMode(target.dataset.domainModeChoice);
        target.focus();
      }
    });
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
    else if (message.type === 'error') showNotice(message.message, 'error', message.action);
    else if (message.type === 'warning' || message.type === 'notice') {
      if (String(message.message).includes('copied')) flashCopied();
      if (String(message.message).startsWith('Connection saved.')) {
        connectionDirty = false;
        tunnelSettingsDirty = false;
      }
      if (String(message.message).startsWith('Tunnel settings saved.') || String(message.message).startsWith('Provider switched to ')) tunnelSettingsDirty = false;
      if (String(message.message).startsWith('Settings saved.')) settingsDirty = false;
      showNotice(message.message, message.type === 'warning' ? 'warning' : 'info');
    }
  });

  const savedState = vscode.getState();
  setTab(savedState && typeof savedState.activeTab === 'string' ? savedState.activeTab : 'overview');
  send('refresh');
})();
