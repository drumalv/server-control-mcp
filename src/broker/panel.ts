export const APPROVAL_PANEL_HTML = String.raw`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Server Control Approval</title>
  <style>
    :root { color-scheme: light dark; font-family: ui-sans-serif, system-ui, sans-serif; background: #f4f5f6; color: #17191c; }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; background: #f4f5f6; }
    header { background: #17191c; color: #fff; border-bottom: 4px solid #29a36a; }
    header > div, main { width: min(1040px, calc(100% - 32px)); margin: 0 auto; }
    header > div { min-height: 64px; display: flex; align-items: center; justify-content: space-between; gap: 16px; }
    h1 { font-size: 18px; margin: 0; font-weight: 650; }
    h2 { font-size: 16px; margin: 0 0 16px; }
    main { padding: 28px 0 48px; }
    .status { font: 13px ui-monospace, monospace; color: #b9c0c7; }
    .panel { background: #fff; border: 1px solid #d9dde1; border-radius: 6px; padding: 20px; margin-bottom: 16px; }
    .row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    input { min-height: 38px; width: min(420px, 100%); border: 1px solid #aab1b8; border-radius: 4px; padding: 8px 10px; font: inherit; }
    button { min-height: 38px; border: 1px solid #737a82; border-radius: 4px; background: #fff; color: #17191c; padding: 8px 13px; font: 600 14px inherit; cursor: pointer; }
    button:hover { background: #eef0f2; }
    button:focus-visible { outline: 3px solid #58a6ff; outline-offset: 2px; }
    button.approve { background: #14794d; border-color: #14794d; color: #fff; }
    button.reject { border-color: #b42318; color: #b42318; }
    button:disabled { opacity: .5; cursor: wait; }
    .request { border-top: 1px solid #e3e6e8; padding: 18px 0; }
    .request:first-child { border-top: 0; padding-top: 0; }
    .meta { display: grid; grid-template-columns: 90px 1fr; gap: 6px 12px; font-size: 13px; margin: 10px 0; }
    .label { color: #616971; }
    code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    pre { background: #15181b; color: #f4f7f9; border-radius: 4px; padding: 12px; overflow: auto; white-space: pre-wrap; word-break: break-word; max-height: 280px; }
    .risk { font-weight: 700; color: #b42318; }
    .empty { color: #616971; margin: 0; }
    .error { color: #b42318; font-size: 14px; min-height: 20px; }
    [hidden] { display: none !important; }
    @media (prefers-color-scheme: dark) {
      :root, body { background: #101214; color: #e9edf0; }
      .panel { background: #191c1f; border-color: #343a40; }
      input, button { background: #23272b; color: #eef1f3; border-color: #59616a; }
      button:hover { background: #2c3237; }
      .request { border-color: #343a40; }
      .label, .empty { color: #a8b0b7; }
    }
  </style>
</head>
<body>
  <header><div><h1>Server Control Approval</h1><span class="status" id="status">Checking</span></div></header>
  <main>
    <section class="panel" id="setup" hidden>
      <h2>Register administrator passkey</h2>
      <div class="row"><input id="setupToken" type="password" autocomplete="off" placeholder="One-time setup token"><button id="register">Register passkey</button></div>
    </section>
    <section class="panel" id="locked" hidden>
      <h2>Break-glass access is locked</h2>
      <button id="unlock">Unlock for 15 minutes</button>
    </section>
    <section class="panel" id="queue" hidden>
      <h2>Administrative requests</h2>
      <div id="requests"></div>
    </section>
    <p class="error" id="error" role="alert"></p>
  </main>
  <script>
    const $ = (id) => document.getElementById(id);
    const b64uToBytes = (value) => {
      const base64 = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4);
      return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    };
    const bytesToB64u = (value) => {
      const bytes = new Uint8Array(value);
      let binary = '';
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    };
    const api = async (path, options = {}) => {
      const response = await fetch(path, { credentials: 'same-origin', ...options, headers: { 'content-type': 'application/json', ...(options.headers || {}) } });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || 'Request failed');
      return body;
    };
    const serializeRegistration = (credential) => ({
      id: credential.id,
      rawId: bytesToB64u(credential.rawId),
      type: credential.type,
      authenticatorAttachment: credential.authenticatorAttachment,
      clientExtensionResults: credential.getClientExtensionResults(),
      response: {
        attestationObject: bytesToB64u(credential.response.attestationObject),
        clientDataJSON: bytesToB64u(credential.response.clientDataJSON),
        transports: credential.response.getTransports ? credential.response.getTransports() : [],
        publicKeyAlgorithm: credential.response.getPublicKeyAlgorithm ? credential.response.getPublicKeyAlgorithm() : undefined,
        publicKey: credential.response.getPublicKey && credential.response.getPublicKey() ? bytesToB64u(credential.response.getPublicKey()) : undefined,
        authenticatorData: credential.response.getAuthenticatorData ? bytesToB64u(credential.response.getAuthenticatorData()) : undefined,
      },
    });
    const serializeAuthentication = (credential) => ({
      id: credential.id,
      rawId: bytesToB64u(credential.rawId),
      type: credential.type,
      authenticatorAttachment: credential.authenticatorAttachment,
      clientExtensionResults: credential.getClientExtensionResults(),
      response: {
        clientDataJSON: bytesToB64u(credential.response.clientDataJSON),
        authenticatorData: bytesToB64u(credential.response.authenticatorData),
        signature: bytesToB64u(credential.response.signature),
        userHandle: credential.response.userHandle ? bytesToB64u(credential.response.userHandle) : undefined,
      },
    });
    const creationOptions = (options) => ({ ...options, challenge: b64uToBytes(options.challenge), user: { ...options.user, id: b64uToBytes(options.user.id) }, excludeCredentials: (options.excludeCredentials || []).map((item) => ({ ...item, id: b64uToBytes(item.id) })) });
    const requestOptions = (options) => ({ ...options, challenge: b64uToBytes(options.challenge), allowCredentials: (options.allowCredentials || []).map((item) => ({ ...item, id: b64uToBytes(item.id) })) });
    const showError = (error) => { $('error').textContent = error instanceof Error ? error.message : String(error); };
    const escapeHtml = (value) => String(value).replace(/[&<>'"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[char]));
    const renderRequests = (requests) => {
      const pending = requests.filter((request) => request.status === 'pending');
      if (!pending.length) { $('requests').innerHTML = '<p class="empty">No pending requests.</p>'; return; }
      $('requests').innerHTML = pending.map((request) => '<article class="request">' +
        '<div class="meta"><span class="label">Risk</span><span class="risk">' + escapeHtml(request.risk) + '</span>' +
        '<span class="label">Directory</span><code>' + escapeHtml(request.cwd) + '</code>' +
        '<span class="label">Digest</span><code>' + escapeHtml(request.digest) + '</code>' +
        '<span class="label">Reason</span><span>' + escapeHtml(request.rationale) + '</span></div>' +
        '<pre>' + escapeHtml(request.command) + '</pre>' +
        '<div class="row"><button class="approve" data-id="' + request.id + '" data-decision="approve">Approve exact command</button>' +
        '<button class="reject" data-id="' + request.id + '" data-decision="reject">Reject</button></div></article>').join('');
    };
    const refresh = async () => {
      try {
        const state = await api('/api/state');
        $('status').textContent = state.registered ? (state.unlocked ? 'Unlocked' : 'Locked') : 'Setup required';
        $('setup').hidden = state.registered;
        $('locked').hidden = !state.registered || state.unlocked;
        $('queue').hidden = !state.unlocked;
        if (state.unlocked) renderRequests(state.requests);
        $('error').textContent = '';
      } catch (error) { showError(error); }
    };
    $('register').addEventListener('click', async () => {
      try {
        const token = $('setupToken').value;
        const options = await api('/api/register/options', { method: 'POST', headers: { 'x-setup-token': token }, body: '{}' });
        const credential = await navigator.credentials.create({ publicKey: creationOptions(options) });
        await api('/api/register/verify', { method: 'POST', headers: { 'x-setup-token': token }, body: JSON.stringify(serializeRegistration(credential)) });
        await refresh();
      } catch (error) { showError(error); }
    });
    $('unlock').addEventListener('click', async () => {
      try {
        const options = await api('/api/auth/options', { method: 'POST', body: '{}' });
        const credential = await navigator.credentials.get({ publicKey: requestOptions(options) });
        await api('/api/auth/verify', { method: 'POST', body: JSON.stringify(serializeAuthentication(credential)) });
        await refresh();
      } catch (error) { showError(error); }
    });
    $('requests').addEventListener('click', async (event) => {
      const button = event.target.closest('button[data-id]');
      if (!button) return;
      button.disabled = true;
      try {
        await api('/api/requests/' + button.dataset.id + '/' + button.dataset.decision, { method: 'POST', body: '{}' });
        await refresh();
      } catch (error) { button.disabled = false; showError(error); }
    });
    refresh();
    setInterval(refresh, 10000);
  </script>
</body>
</html>`;
