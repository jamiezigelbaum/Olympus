// Progressive-enhancement browser script served at /dashboard/app.js.
// Strict CSP compatible (script-src 'self', zero inline scripts, zero external deps).

export const DASHBOARD_APP_JS = `(function () {
  'use strict';

  // WebAuthn passkeys require a DNS hostname (localhost), never a raw loopback IP (127.0.0.1).
  if (window.location && (window.location.hostname === '127.0.0.1' || window.location.hostname === '[::1]')) {
    var target = window.location.protocol + '//localhost' + (window.location.port ? ':' + window.location.port : '') +
      window.location.pathname + window.location.search + window.location.hash;
    window.location.replace(target);
    return;
  }

  var CSRF_HEADER = { 'X-Olympus-Dashboard': '1', 'Content-Type': 'application/json' };

  function b64uToBuf(s) {
    var pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
    var b64 = s.replace(/-/g, '+').replace(/_/g, '/') + pad;
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out.buffer;
  }

  function bufToB64u(buf) {
    var bytes = new Uint8Array(buf);
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
  }

  function postJson(url, body) {
    return fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: CSRF_HEADER,
      body: JSON.stringify(body || {}),
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        return { ok: res.ok, status: res.status, data: data };
      });
    });
  }

  function setMsg(el, text, state) {
    if (!el) return;
    el.textContent = text || '';
    if (state) el.setAttribute('data-state', state);
    else el.removeAttribute('data-state');
  }

  function showBanner(text, changeId) {
    var banner = document.getElementById('global-banner');
    var msg = document.getElementById('global-banner-text');
    var undoBtn = document.getElementById('global-undo-btn');
    if (!banner || !msg) return;
    msg.textContent = text;
    if (undoBtn) {
      if (changeId) {
        undoBtn.hidden = false;
        undoBtn.dataset.changeId = changeId;
      } else {
        undoBtn.hidden = true;
        delete undoBtn.dataset.changeId;
      }
    }
    banner.hidden = false;
  }

  var PENDING_OP_KEY = 'olympus_pending_dashboard_op';

  function savePendingDashboardOp(approvalUrl, operation) {
    try {
      var m = /\\/approvals\\/([^/?#]+)/.exec(approvalUrl || '');
      if (!m) return;
      window.sessionStorage.setItem(
        PENDING_OP_KEY,
        JSON.stringify({
          approval_id: decodeURIComponent(m[1]),
          operation: operation,
          return_to: window.location.pathname + window.location.search,
        }),
      );
    } catch (_e) {}
  }

  function consumePendingDashboardOp(approvalId) {
    try {
      var raw = window.sessionStorage.getItem(PENDING_OP_KEY);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (!parsed || parsed.approval_id !== approvalId) return null;
      window.sessionStorage.removeItem(PENDING_OP_KEY);
      return parsed;
    } catch (_e) {
      return null;
    }
  }

  function performInlineFreshTouch(msgEl) {
    if (!window.PublicKeyCredential || !navigator.credentials) {
      return Promise.resolve({ ok: false, fallback: true });
    }
    setMsg(msgEl, 'Confirm with passkey…', '');
    return postJson('/dashboard/api/unlock/challenge', {
      purpose: 'fresh_touch',
      origin: window.location.origin,
      label: 'Owner passkey',
    })
      .then(function (ch) {
        if (!ch.ok) return { ok: false, fallback: true };
        var opts = JSON.parse(ch.data.options_json);
        opts.challenge = b64uToBuf(opts.challenge);
        if (Array.isArray(opts.allowCredentials)) {
          opts.allowCredentials = opts.allowCredentials.map(function (c) {
            return Object.assign({}, c, { id: b64uToBuf(c.id) });
          });
        }
        return navigator.credentials.get({ publicKey: opts }).then(
          function (cred) {
            if (!cred) return { ok: false, cancelled: true };
            var payload = {
              id: cred.id,
              rawId: bufToB64u(cred.rawId),
              type: cred.type,
              response: {
                clientDataJSON: bufToB64u(cred.response.clientDataJSON),
                authenticatorData: bufToB64u(cred.response.authenticatorData),
                signature: bufToB64u(cred.response.signature),
                userHandle: cred.response.userHandle ? bufToB64u(cred.response.userHandle) : undefined,
              },
              clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
            };
            return postJson('/dashboard/api/unlock/verify-passkey', {
              challenge_id: ch.data.challenge_id,
              response_json: JSON.stringify(payload),
              label: 'Owner passkey',
            }).then(function (vr) {
              return vr.ok ? { ok: true } : { ok: false, fallback: true };
            });
          },
          function () {
            return { ok: false, cancelled: true };
          },
        );
      })
      .catch(function () {
        return { ok: false, fallback: true };
      });
  }

  function manageWithInlineFreshTouch(operation, msgEl) {
    return postJson('/dashboard/api/manage', { operation: operation }).then(function (res) {
      var d = res && res.data ? res.data : {};
      if (!res.ok || !d.approval_required || !d.approval_required.approval_url) {
        return res;
      }
      return performInlineFreshTouch(msgEl).then(function (ft) {
        if (ft.ok) {
          setMsg(msgEl, 'Saving…', '');
          return postJson('/dashboard/api/manage', { operation: operation });
        }
        if (ft.cancelled) {
          return { ok: false, cancelled: true, status: 400, data: { error: { message: 'Passkey confirmation cancelled' } } };
        }
        savePendingDashboardOp(d.approval_required.approval_url, operation);
        return res;
      });
    });
  }

  function redirectFreshTouch() {
    var next = window.location.pathname + window.location.search;
    window.location.href = '/unlock?fresh=1&next=' + encodeURIComponent(next);
  }

  function handleErrorRedirect(res) {
    var code = res && res.data && res.data.error && res.data.error.code;
    if (code === 'unlock_required') {
      var next = window.location.pathname + window.location.search;
      window.location.href = '/unlock?next=' + encodeURIComponent(next);
      return true;
    }
    if (code === 'fresh_touch_required') {
      redirectFreshTouch();
      return true;
    }
    return false;
  }

  // Banner dismiss + Undo
  var dismissBtn = document.getElementById('global-dismiss-btn');
  if (dismissBtn) {
    dismissBtn.addEventListener('click', function () {
      var b = document.getElementById('global-banner');
      if (b) b.hidden = true;
    });
  }
  var undoBtn = document.getElementById('global-undo-btn');
  if (undoBtn) {
    undoBtn.addEventListener('click', function () {
      var cid = undoBtn.dataset.changeId;
      if (!cid) return;
      undoBtn.disabled = true;
      postJson('/dashboard/api/manage', { operation: { action: 'undo', change_id: cid } }).then(function (res) {
        undoBtn.disabled = false;
        if (handleErrorRedirect(res)) return;
        if (res.ok) {
          showBanner('Undone.', null);
          window.setTimeout(function () { window.location.reload(); }, 450);
        } else {
          var m = (res.data && res.data.error && res.data.error.message) || 'Undo failed';
          showBanner(m, null);
        }
      });
    });
  }

  // Lock & Revoke all
  document.addEventListener('click', function (ev) {
    var btn = ev.target && ev.target.closest ? ev.target.closest('[data-action]') : null;
    if (!btn) return;
    var act = btn.getAttribute('data-action');
    if (act === 'lock' || act === 'revoke-all') {
      btn.disabled = true;
      postJson('/dashboard/api/unlock/revoke', { all: act === 'revoke-all' }).then(function () {
        window.location.href = '/unlock';
      });
    }
  });

  // WebAuthn passkey registration / authentication / fresh touch
  document.addEventListener('click', function (ev) {
    var btn = ev.target && ev.target.closest ? ev.target.closest('[data-passkey-action]') : null;
    if (!btn) return;
    var purpose = btn.getAttribute('data-passkey-action');
    var container = btn.closest('[data-unlock-next]');
    var nextPath = (container && container.getAttribute('data-unlock-next')) || '/';
    var msgEl = container ? container.querySelector('[data-passkey-msg]') : null;
    var labelEl = document.getElementById('passkey-label');
    var label = (labelEl && labelEl.value && labelEl.value.trim()) || 'Owner passkey';

    if (!window.PublicKeyCredential || !navigator.credentials) {
      setMsg(msgEl, 'Passkeys are not supported in this browser; use the unlock phrase option.', 'error');
      return;
    }
    btn.disabled = true;
    setMsg(msgEl, 'Waiting for your device touch…', '');
    postJson('/dashboard/api/unlock/challenge', {
      purpose: purpose,
      origin: window.location.origin,
      label: label,
    })
      .then(function (ch) {
        if (!ch.ok) throw new Error((ch.data && ch.data.error && ch.data.error.message) || 'Challenge failed');
        var opts = JSON.parse(ch.data.options_json);
        if (purpose === 'register') {
          opts.challenge = b64uToBuf(opts.challenge);
          if (opts.user && opts.user.id) opts.user.id = b64uToBuf(opts.user.id);
          if (Array.isArray(opts.excludeCredentials)) {
            opts.excludeCredentials = opts.excludeCredentials.map(function (c) {
              return Object.assign({}, c, { id: b64uToBuf(c.id) });
            });
          }
          return navigator.credentials.create({ publicKey: opts }).then(function (cred) {
            if (!cred) throw new Error('Passkey creation cancelled');
            var payload = {
              id: cred.id,
              rawId: bufToB64u(cred.rawId),
              type: cred.type,
              response: {
                clientDataJSON: bufToB64u(cred.response.clientDataJSON),
                attestationObject: bufToB64u(cred.response.attestationObject),
                transports: typeof cred.response.getTransports === 'function' ? cred.response.getTransports() : [],
              },
              clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
            };
            return postJson('/dashboard/api/unlock/verify-passkey', {
              challenge_id: ch.data.challenge_id,
              response_json: JSON.stringify(payload),
              label: label,
            });
          });
        }
        opts.challenge = b64uToBuf(opts.challenge);
        if (Array.isArray(opts.allowCredentials)) {
          opts.allowCredentials = opts.allowCredentials.map(function (c) {
            return Object.assign({}, c, { id: b64uToBuf(c.id) });
          });
        }
        return navigator.credentials.get({ publicKey: opts }).then(function (cred) {
          if (!cred) throw new Error('Passkey touch cancelled');
          var payload = {
            id: cred.id,
            rawId: bufToB64u(cred.rawId),
            type: cred.type,
            response: {
              clientDataJSON: bufToB64u(cred.response.clientDataJSON),
              authenticatorData: bufToB64u(cred.response.authenticatorData),
              signature: bufToB64u(cred.response.signature),
              userHandle: cred.response.userHandle ? bufToB64u(cred.response.userHandle) : undefined,
            },
            clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
          };
          return postJson('/dashboard/api/unlock/verify-passkey', {
            challenge_id: ch.data.challenge_id,
            response_json: JSON.stringify(payload),
            label: label,
          });
        });
      })
      .then(function (vr) {
        btn.disabled = false;
        if (!vr.ok) {
          setMsg(msgEl, (vr.data && vr.data.error && vr.data.error.message) || 'Verification failed', 'error');
          return;
        }
        setMsg(msgEl, 'Unlocked.', 'ok');
        window.location.href = nextPath;
      })
      .catch(function (err) {
        btn.disabled = false;
        setMsg(msgEl, (err && err.message) || 'Passkey failed', 'error');
      });
  });

  // Phrase setup / authenticate / fresh_touch
  document.addEventListener('submit', function (ev) {
    var form = ev.target && ev.target.closest ? ev.target.closest('[data-phrase-form]') : null;
    if (!form) return;
    ev.preventDefault();
    var purpose = form.getAttribute('data-phrase-form');
    var nextPath = form.getAttribute('data-unlock-next') || '/';
    var msgEl = form.querySelector('[data-phrase-msg]');
    var input = form.querySelector('input[name="phrase"]');
    var phrase = input ? input.value : '';
    setMsg(msgEl, 'Checking…', '');
    postJson('/dashboard/api/unlock/verify-phrase', { purpose: purpose, phrase: phrase }).then(function (res) {
      if (!res.ok) {
        setMsg(msgEl, (res.data && res.data.error && res.data.error.message) || 'Invalid phrase', 'error');
        return;
      }
      setMsg(msgEl, 'Unlocked.', 'ok');
      window.location.href = nextPath;
    });
  });

  // Manage operation buttons (Sync now, Send-it / Ask-me, Disconnect, Reconnect, One-time link, Remove rule)
  document.addEventListener('click', function (ev) {
    var btn = ev.target && ev.target.closest ? ev.target.closest('[data-manage-op]') : null;
    if (!btn) return;
    var menu = btn.closest('details.rowmenu');
    if (menu) menu.removeAttribute('open');
    var confirmText = btn.getAttribute('data-confirm');
    if (confirmText && !window.confirm(confirmText)) return;
    var op;
    try { op = JSON.parse(btn.getAttribute('data-manage-op') || '{}'); } catch (_) { return; }
    var row = btn.closest('.sact, .pbuttons, .panel') || btn.parentElement;
    var msgEl = row ? row.querySelector('.actmsg') : null;
    btn.disabled = true;
    setMsg(msgEl, 'Working…', '');
    manageWithInlineFreshTouch(op, msgEl).then(function (res) {
      btn.disabled = false;
      if (handleErrorRedirect(res)) return;
      if (!res.ok) {
        setMsg(msgEl, (res.data && res.data.error && res.data.error.message) || 'Action failed', 'error');
        return;
      }
      var d = res.data || {};
      if (d.approval_required && d.approval_required.approval_url) {
        window.location.href = d.approval_required.approval_url;
        return;
      }
      if (d.sign_in && d.sign_in.kind === 'open_address' && d.sign_in.address) {
        window.open(d.sign_in.address, '_blank', 'noopener');
      }
      if (d.dashboard_url) {
        var out = document.querySelector('[data-link-output]');
        if (out) out.textContent = d.dashboard_url;
        showBanner('One-time link ready (valid 5 minutes).', null);
        setMsg(msgEl, 'Created.', 'ok');
        return;
      }
      if (d.detail && d.detail.ingest_token) {
        var pushBox = document.querySelector('[data-push-setup-box]');
        var pushNote = document.querySelector('[data-push-setup-note]');
        var pushCmd = document.querySelector('[data-push-setup-cmd]');
        if (pushBox && pushCmd) {
          var origin = window.location.origin || d.detail.push_url || 'http://127.0.0.1:41900';
          var srcName = d.detail.source || op.source || 'source';
          var acctId = d.detail.account_id || 'default';
          if (pushNote) {
            pushNote.textContent =
              'To sync from a Mac or push from another computer (keep this token private), run (add --install on macOS for automatic background sync via Keychain):';
          }
          pushCmd.textContent =
            'olympus push ' +
            srcName +
            ' --url ' +
            origin +
            ' --account-id ' +
            acctId +
            ' --token ' +
            d.detail.ingest_token;
          pushBox.hidden = false;
        }
      }
      setMsg(msgEl, d.summary || 'Done.', 'ok');
      if (op.op === 'check_update') {
        var updBtn = document.querySelector('[data-update-now-btn]');
        var st = d.detail && d.detail.status;
        var avail = Boolean(
          d.detail && (st === 'update_available' || d.detail.update_available === true),
        );
        if (updBtn) updBtn.hidden = !avail;
        var updStatus = document.querySelector('[data-update-status]');
        if (updStatus && d.summary) updStatus.textContent = d.summary;
        setMsg(msgEl, '', '');
        if (!avail && st === 'up_to_date') {
          btn.textContent = '✓ Up to date';
          btn.classList.add('uptodate');
          btn.disabled = true;
        } else if (!avail && st === 'unavailable') {
          btn.textContent = 'Check for updates';
          btn.disabled = false;
        }
      }
      if (d.change_id) {
        showBanner(d.summary || 'Updated.', d.change_id);
      }
      if (op.op === 'set_policy' || op.op === 'disconnect_source' || op.op === 'remove_rule') {
        window.setTimeout(function () { window.location.reload(); }, 500);
      }
    });
  });

  // Per-folder / per-label sync mode selector
  document.addEventListener('change', function (ev) {
    var sel = ev.target && ev.target.closest ? ev.target.closest('[data-sync-mode-select]') : null;
    if (!sel) return;
    var folderId = sel.getAttribute('data-folder-id');
    var syncMode = sel.value;
    if (!folderId || !syncMode) return;
    var row = sel.closest('.sact') || sel.parentElement;
    var msgEl = row ? row.querySelector('.actmsg') : null;
    sel.disabled = true;
    setMsg(msgEl, 'Saving…', '');
    postJson('/dashboard/api/manage', {
      operation: {
        action: 'setup',
        op: 'set_folder_sync_mode',
        folder_id: folderId,
        sync_mode: syncMode,
      },
    }).then(function (res) {
      sel.disabled = false;
      if (handleErrorRedirect(res)) return;
      if (!res.ok) {
        setMsg(msgEl, (res.data && res.data.error && res.data.error.message) || 'Failed', 'error');
        return;
      }
      setMsg(msgEl, 'Saved.', 'ok');
    });
  });

  // Per-row / per-source privacy selector (R29)
  document.addEventListener('change', function (ev) {
    var sel = ev.target && ev.target.closest ? ev.target.closest('[data-privacy-select]') : null;
    if (!sel) return;
    var val = sel.value;
    var kind = sel.getAttribute('data-target-kind');
    var targetId = sel.getAttribute('data-target-id');
    var ruleId = sel.getAttribute('data-rule-id');
    var row = sel.closest('.sact') || sel.parentElement;
    var msgEl = row ? row.querySelector('.actmsg') : null;
    var op =
      val === 'default'
        ? ruleId
          ? { action: 'privacy', op: 'remove_rule', rule_id: ruleId }
          : null
        : {
            action: 'privacy',
            op: 'set_rule',
            target_kind: kind,
            target_id: targetId,
            level: Number(val),
          };
    if (!op) return;
    sel.disabled = true;
    setMsg(msgEl, 'Saving…', '');
    var prevVal = sel.getAttribute('data-prev-val');
    manageWithInlineFreshTouch(op, msgEl).then(function (res) {
      sel.disabled = false;
      if (handleErrorRedirect(res)) return;
      if (!res.ok) {
        if (prevVal !== null) sel.value = prevVal;
        setMsg(msgEl, (res.data && res.data.error && res.data.error.message) || 'Failed', 'error');
        return;
      }
      var d = res.data || {};
      if (d.approval_required && d.approval_required.approval_url) {
        window.location.href = d.approval_required.approval_url;
        return;
      }
      sel.setAttribute('data-prev-val', val);
      var nextRuleId = d.detail && d.detail.rule_id;
      if (val === 'default') sel.removeAttribute('data-rule-id');
      else if (nextRuleId) sel.setAttribute('data-rule-id', nextRuleId);
      setMsg(msgEl, 'Saved.', 'ok');
      if (d.change_id) showBanner(d.summary || 'Privacy rule updated.', d.change_id);
    });
  });

  // Approval Approve / Decline buttons
  document.addEventListener('click', function (ev) {
    var btn = ev.target && ev.target.closest ? ev.target.closest('[data-approval-decision]') : null;
    if (!btn) return;
    var id = btn.getAttribute('data-approval-id');
    var decision = btn.getAttribute('data-approval-decision');
    var msgEl = document.querySelector('[data-approval-msg]');
    btn.disabled = true;
    setMsg(msgEl, 'Recording decision…', '');
    postJson('/dashboard/api/approvals/' + encodeURIComponent(id) + '/decide', {
      decision: decision,
    }).then(function (res) {
      btn.disabled = false;
      if (handleErrorRedirect(res)) return;
      if (!res.ok) {
        setMsg(msgEl, (res.data && res.data.error && res.data.error.message) || 'Decision failed', 'error');
        return;
      }
      if (decision === 'approve') {
        var pending = consumePendingDashboardOp(id);
        if (pending && pending.operation) {
          setMsg(msgEl, 'Approved. Applying change…', 'ok');
          postJson('/dashboard/api/manage', { operation: pending.operation }).then(function () {
            window.location.href = pending.return_to || '/sources';
          });
          return;
        }
      }
      setMsg(msgEl, decision === 'approve' ? 'Approved.' : 'Declined.', 'ok');
      window.setTimeout(function () { window.location.reload(); }, 400);
    });
  });

  // Picker row filter
  document.addEventListener('input', function (ev) {
    var inp = ev.target && ev.target.closest ? ev.target.closest('[data-picker-filter]') : null;
    if (!inp) return;
    var q = (inp.value || '').trim().toLowerCase();
    var rows = document.querySelectorAll('[data-picker-row]');
    for (var i = 0; i < rows.length; i++) {
      var hay = rows[i].getAttribute('data-picker-row') || '';
      rows[i].style.display = !q || hay.indexOf(q) >= 0 ? '' : 'none';
    }
  });

  // Live list filter (e.g. Privacy -> People)
  document.addEventListener('input', function (ev) {
    var inp = ev.target && ev.target.closest ? ev.target.closest('[data-filter-input]') : null;
    if (!inp) return;
    var name = inp.getAttribute('data-filter-input');
    var list = document.querySelector('[data-filter-list="' + name + '"]');
    if (!list) return;
    var q = (inp.value || '').trim().toLowerCase();
    var rows = list.querySelectorAll('[data-filter-row]');
    var shown = 0;
    for (var i = 0; i < rows.length; i++) {
      var hay = rows[i].getAttribute('data-filter-text') || '';
      var match = !q || hay.indexOf(q) >= 0;
      rows[i].style.display = match ? '' : 'none';
      if (match) shown += 1;
    }
    var cnt = document.querySelector('[data-filter-count="' + name + '"]');
    if (cnt) {
      cnt.textContent = q
        ? shown + ' matching of ' + rows.length
        : 'Showing ' + rows.length + ' people';
    }
  });

  // Inline drawers (Rename source, Rename person, Merge person)
  document.addEventListener('click', function (ev) {
    var openBtn = ev.target && ev.target.closest ? ev.target.closest('[data-toggle-drawer]') : null;
    if (openBtn) {
      var id = openBtn.getAttribute('data-toggle-drawer');
      var drawer = id ? document.getElementById(id) : null;
      var menu = openBtn.closest('details.rowmenu');
      if (menu) menu.removeAttribute('open');
      if (drawer) {
        var row = drawer.closest('.srow');
        if (row) {
          var siblings = row.querySelectorAll('.inline-drawer');
          for (var i = 0; i < siblings.length; i++) {
            if (siblings[i] !== drawer) siblings[i].hidden = true;
          }
        }
        drawer.hidden = !drawer.hidden;
        if (!drawer.hidden) {
          var firstInput = drawer.querySelector('input, select');
          if (firstInput) firstInput.focus();
        }
      }
      return;
    }
    var closeBtn = ev.target && ev.target.closest ? ev.target.closest('[data-close-drawer]') : null;
    if (closeBtn) {
      var cid = closeBtn.getAttribute('data-close-drawer');
      var target = cid ? document.getElementById(cid) : null;
      if (target) target.hidden = true;
    }
  });

  // Privacy guidance editor form
  document.addEventListener('submit', function (ev) {
    var form = ev.target && ev.target.closest ? ev.target.closest('[data-guidance-form]') : null;
    if (!form) return;
    ev.preventDefault();
    var ta = form.querySelector('textarea[name="policy_prompt"]');
    var promptText = ta ? ta.value.trim() : '';
    var msgEl = form.querySelector('.actmsg');
    setMsg(msgEl, 'Saving…', '');
    manageWithInlineFreshTouch(
      { action: 'setup', op: 'set_policy', policy_prompt: promptText },
      msgEl,
    ).then(function (res) {
      if (handleErrorRedirect(res)) return;
      if (!res.ok) {
        setMsg(msgEl, (res.data && res.data.error && res.data.error.message) || 'Save failed', 'error');
        return;
      }
      var d = res.data || {};
      if (d.approval_required && d.approval_required.approval_url) {
        window.location.href = d.approval_required.approval_url;
        return;
      }
      setMsg(msgEl, 'Guidance saved.', 'ok');
      window.setTimeout(function () { window.location.reload(); }, 400);
    });
  });

  // Rename source form
  document.addEventListener('submit', function (ev) {
    var form = ev.target && ev.target.closest ? ev.target.closest('[data-rename-source-form]') : null;
    if (!form) return;
    ev.preventDefault();
    var accountId = form.getAttribute('data-account-id');
    var nameInput = form.querySelector('input[name="display_name"]');
    var displayName = nameInput ? nameInput.value.trim() : '';
    var msgEl = form.querySelector('.actmsg');
    if (!accountId || !displayName) return;
    setMsg(msgEl, 'Saving…', '');
    postJson('/dashboard/api/manage', {
      operation: { action: 'setup', op: 'rename_source', account_id: accountId, display_name: displayName },
    }).then(function (res) {
      if (handleErrorRedirect(res)) return;
      if (!res.ok) {
        setMsg(msgEl, (res.data && res.data.error && res.data.error.message) || 'Rename failed', 'error');
        return;
      }
      setMsg(msgEl, 'Saved.', 'ok');
      window.setTimeout(function () { window.location.reload(); }, 350);
    });
  });

  // Rename person form
  document.addEventListener('submit', function (ev) {
    var form = ev.target && ev.target.closest ? ev.target.closest('[data-rename-person-form]') : null;
    if (!form) return;
    ev.preventDefault();
    var personId = form.getAttribute('data-person-id');
    var nameInput = form.querySelector('input[name="display_name"]');
    var displayName = nameInput ? nameInput.value.trim() : '';
    var msgEl = form.querySelector('.actmsg');
    if (!personId || !displayName) return;
    setMsg(msgEl, 'Saving…', '');
    postJson('/dashboard/api/manage', {
      operation: { action: 'people', op: 'rename', person_id: personId, display_name: displayName },
    }).then(function (res) {
      if (handleErrorRedirect(res)) return;
      if (!res.ok) {
        setMsg(msgEl, (res.data && res.data.error && res.data.error.message) || 'Rename failed', 'error');
        return;
      }
      setMsg(msgEl, 'Saved.', 'ok');
      window.setTimeout(function () { window.location.reload(); }, 350);
    });
  });

  // Merge person form
  document.addEventListener('submit', function (ev) {
    var form = ev.target && ev.target.closest ? ev.target.closest('[data-merge-person-form]') : null;
    if (!form) return;
    ev.preventDefault();
    var personId = form.getAttribute('data-person-id');
    var otherSel = form.querySelector('select[name="other_person_id"]');
    var otherId = otherSel ? otherSel.value : '';
    var nameInput = form.querySelector('input[name="display_name"]');
    var displayName = nameInput ? nameInput.value.trim() : '';
    var msgEl = form.querySelector('.actmsg');
    if (!personId || !otherId) return;
    if (!window.confirm('Merge these two people into one? All items and linked handles will be combined.')) return;
    setMsg(msgEl, 'Merging…', '');
    var op = { action: 'people', op: 'merge', person_id: personId, other_person_id: otherId };
    if (displayName) op.display_name = displayName;
    postJson('/dashboard/api/manage', { operation: op }).then(function (res) {
      if (handleErrorRedirect(res)) return;
      if (!res.ok) {
        setMsg(msgEl, (res.data && res.data.error && res.data.error.message) || 'Merge failed', 'error');
        return;
      }
      setMsg(msgEl, (res.data && res.data.summary) || 'Merged.', 'ok');
      window.setTimeout(function () { window.location.reload(); }, 450);
    });
  });

  // Connect source & BYO OAuth secret forms
  document.addEventListener('submit', function (ev) {
    var form = ev.target && ev.target.closest ? ev.target.closest('[data-connect-source-form]') : null;
    if (!form) return;
    ev.preventDefault();
    var src = (form.querySelector('input[name="source"]').value || '').trim();
    var msgEl = form.querySelector('.actmsg');
    if (!src) return;
    setMsg(msgEl, 'Starting sign-in…', '');
    postJson('/dashboard/api/manage', { operation: { action: 'setup', op: 'connect_source', source: src } }).then(function (res) {
      if (handleErrorRedirect(res)) return;
      if (!res.ok) {
        setMsg(msgEl, (res.data && res.data.error && res.data.error.message) || 'Failed', 'error');
        return;
      }
      var d = res.data || {};
      if (d.sign_in && d.sign_in.kind === 'open_address' && d.sign_in.address) {
        window.open(d.sign_in.address, '_blank', 'noopener');
      }
      setMsg(msgEl, d.summary || 'Sign-in started.', 'ok');
    });
  });

  document.addEventListener('submit', function (ev) {
    var form = ev.target && ev.target.closest ? ev.target.closest('[data-api-key-connect-form]') : null;
    if (!form) return;
    ev.preventDefault();
    var src = form.getAttribute('data-source-id') || '';
    var keyInput = form.querySelector('input[name="api_key"]');
    var apiKey = keyInput ? (keyInput.value || '').trim() : '';
    var msgEl = form.querySelector('.actmsg');
    if (!src || !apiKey) return;
    var submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    setMsg(msgEl, 'Verifying token…', '');
    postJson('/dashboard/api/sign-in/secret', {
      kind: 'api_key',
      source: src,
      api_key: apiKey,
    }).then(function (res) {
      if (submitBtn) submitBtn.disabled = false;
      if (handleErrorRedirect(res)) return;
      if (!res.ok) {
        var errMsg =
          res.status === 401
            ? 'Token was rejected — check it and try again.'
            : (res.data && res.data.error && res.data.error.message) || 'Connection failed';
        setMsg(msgEl, errMsg, 'error');
        return;
      }
      if (keyInput) keyInput.value = '';
      setMsg(msgEl, 'Connected! Syncing…', 'ok');
      window.setTimeout(function () { window.location.reload(); }, 600);
    });
  });

  document.addEventListener('submit', function (ev) {
    var form = ev.target && ev.target.closest ? ev.target.closest('[data-oauth-secret-form]') : null;
    if (!form) return;
    ev.preventDefault();
    var src = (form.querySelector('input[name="source"]').value || '').trim();
    var cid = (form.querySelector('input[name="client_id"]').value || '').trim();
    var csec = (form.querySelector('input[name="client_secret"]').value || '').trim();
    var msgEl = form.querySelector('.actmsg');
    setMsg(msgEl, 'Saving…', '');
    postJson('/dashboard/api/sign-in/secret', {
      kind: 'oauth_app',
      source: src,
      client_id: cid,
      client_secret: csec || undefined,
    }).then(function (res) {
      if (handleErrorRedirect(res)) return;
      if (!res.ok) {
        setMsg(msgEl, (res.data && res.data.error && res.data.error.message) || 'Save failed', 'error');
        return;
      }
      setMsg(msgEl, 'Credentials stored.', 'ok');
      form.reset();
    });
  });

  document.addEventListener('submit', function (ev) {
    var form = ev.target && ev.target.closest ? ev.target.closest('[data-model-key-form]') : null;
    if (!form) return;
    ev.preventDefault();
    var provider = form.getAttribute('data-model-key-form') || '';
    var keyInput = form.querySelector('input[name="api_key"]');
    var apiKey = keyInput ? (keyInput.value || '').trim() : '';
    var msgEl = form.querySelector('.actmsg');
    if (!provider || !apiKey) {
      setMsg(msgEl, 'Paste an API key first.', 'error');
      return;
    }
    var submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    setMsg(msgEl, 'Saving key…', '');
    postJson('/dashboard/api/sign-in/secret', {
      kind: 'model_provider_key',
      provider: provider,
      api_key: apiKey,
    }).then(function (res) {
      if (submitBtn) submitBtn.disabled = false;
      if (handleErrorRedirect(res)) return;
      if (!res.ok) {
        setMsg(msgEl, (res.data && res.data.error && res.data.error.message) || 'Save failed', 'error');
        return;
      }
      if (keyInput) keyInput.value = '';
      setMsg(msgEl, 'Saved. Updating models…', 'ok');
      window.setTimeout(function () { window.location.reload(); }, 500);
    });
  });

  document.addEventListener('click', function (ev) {
    var clearBtn = ev.target && ev.target.closest ? ev.target.closest('[data-clear-model-key]') : null;
    if (clearBtn) {
      var provider = clearBtn.getAttribute('data-clear-model-key') || '';
      var form = clearBtn.closest('[data-model-key-form]');
      var msgEl = form ? form.querySelector('.actmsg') : null;
      if (!provider) return;
      clearBtn.disabled = true;
      setMsg(msgEl, 'Clearing key…', '');
      postJson('/dashboard/api/sign-in/secret', {
        kind: 'model_provider_key',
        provider: provider,
        api_key: '',
      }).then(function (res) {
        clearBtn.disabled = false;
        if (handleErrorRedirect(res)) return;
        if (!res.ok) {
          setMsg(msgEl, (res.data && res.data.error && res.data.error.message) || 'Clear failed', 'error');
          return;
        }
        setMsg(msgEl, 'Key removed.', 'ok');
        window.setTimeout(function () { window.location.reload(); }, 500);
      });
      return;
    }
    var toggleBtn = ev.target && ev.target.closest ? ev.target.closest('[data-local-first-toggle]') : null;
    if (toggleBtn) {
      var nextVal = toggleBtn.getAttribute('data-local-first-toggle') === 'true';
      var msgEl2 = document.querySelector('[data-local-first-msg]');
      toggleBtn.disabled = true;
      setMsg(msgEl2, 'Updating preference…', '');
      postJson('/dashboard/api/sign-in/secret', {
        kind: 'model_preference',
        local_first: nextVal,
      }).then(function (res) {
        toggleBtn.disabled = false;
        if (handleErrorRedirect(res)) return;
        if (!res.ok) {
          setMsg(msgEl2, (res.data && res.data.error && res.data.error.message) || 'Update failed', 'error');
          return;
        }
        setMsg(msgEl2, nextVal ? 'Local-first enabled.' : 'Default model order restored.', 'ok');
        window.setTimeout(function () { window.location.reload(); }, 500);
      });
    }
  });

  // Download original binary button
  document.addEventListener('click', function (ev) {
    var btn = ev.target && ev.target.closest ? ev.target.closest('[data-download-original]') : null;
    if (!btn) return;
    var itemId = btn.getAttribute('data-download-original');
    var msgEl = document.querySelector('[data-download-msg]');
    btn.disabled = true;
    setMsg(msgEl, 'Fetching original…', '');
    fetch('/dashboard/api/items/' + encodeURIComponent(itemId) + '/original', {
      method: 'POST',
      credentials: 'same-origin',
      headers: CSRF_HEADER,
      body: '{}',
    })
      .then(function (res) {
        if (!res.ok) {
          return res.json().catch(function () { return {}; }).then(function (j) {
            throw new Error((j && j.error && j.error.message) || 'Original file unavailable');
          });
        }
        var rawName = res.headers.get('x-olympus-filename');
        var filename = rawName ? decodeURIComponent(rawName) : itemId + '.bin';
        return res.blob().then(function (blob) { return { blob: blob, filename: filename }; });
      })
      .then(function (out) {
        btn.disabled = false;
        var url = URL.createObjectURL(out.blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = out.filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
        setMsg(msgEl, 'Downloaded ' + out.filename, 'ok');
      })
      .catch(function (err) {
        btn.disabled = false;
        setMsg(msgEl, (err && err.message) || 'Download failed', 'error');
      });
  });

  // Option A drill-down folder picker: staged sync-mode segmented pills + quiet privacy select
  function syncFolderRowVisuals(row) {
    var initSync = row.getAttribute('data-init-sync') || 'inherit';
    var curSync = row.getAttribute('data-cur-sync') || 'inherit';
    var inhSync = row.getAttribute('data-inherited-sync') || 'full';
    var inhFrom = row.getAttribute('data-inherited-from') || '';
    var initPriv = row.getAttribute('data-init-priv') || 'default';
    var curPriv = row.getAttribute('data-cur-priv') || 'default';
    var effSync = curSync === 'inherit' ? inhSync : curSync;

    var btns = row.querySelectorAll('[data-fseg-val]');
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i];
      var v = b.getAttribute('data-fseg-val');
      b.classList.remove('on', 'inherited');
      if (curSync !== 'inherit' && v === curSync) {
        b.classList.add('on');
        b.setAttribute('aria-pressed', 'true');
        b.setAttribute('title', 'Explicitly set — click again to inherit');
      } else if (curSync === 'inherit' && v === effSync) {
        b.classList.add('inherited');
        b.setAttribute('aria-pressed', 'true');
        b.setAttribute('title', 'Inherited from ' + (inhFrom || 'default'));
      } else {
        b.setAttribute('aria-pressed', 'false');
        b.removeAttribute('title');
      }
    }

    var privSel = row.querySelector('[data-ftree-priv]');
    if (privSel) {
      privSel.hidden = effSync === 'skip';
      privSel.classList.remove('priv-10', 'priv-20', 'priv-30');
      if (curPriv !== 'default') privSel.classList.add('priv-' + curPriv);
    }

    var dirty = curSync !== initSync || curPriv !== initPriv;
    row.classList.toggle('frow-dirty', dirty);
  }

  function collectFolderTreeChanges(treeEl) {
    var rows = treeEl.querySelectorAll('[data-ftree-row]');
    var syncChanges = [];
    var privChanges = [];
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      var fid = r.getAttribute('data-folder-id');
      var fname = r.getAttribute('data-folder-name') || fid;
      var initSync = r.getAttribute('data-init-sync') || 'inherit';
      var curSync = r.getAttribute('data-cur-sync') || 'inherit';
      var initPriv = r.getAttribute('data-init-priv') || 'default';
      var curPriv = r.getAttribute('data-cur-priv') || 'default';
      var ruleId = r.getAttribute('data-rule-id') || '';
      if (curSync !== initSync) {
        syncChanges.push({ row: r, folderId: fid, folderName: fname, syncMode: curSync });
      }
      if (curPriv !== initPriv) {
        privChanges.push({ row: r, folderId: fid, folderName: fname, level: curPriv, ruleId: ruleId });
      }
    }
    return { syncChanges: syncChanges, privChanges: privChanges };
  }

  function updateFolderTreeSaveBar(treeEl) {
    var bar = treeEl.querySelector('[data-ftree-savebar]');
    if (!bar) return;
    var ch = collectFolderTreeChanges(treeEl);
    var total = ch.syncChanges.length + ch.privChanges.length;
    bar.hidden = total === 0;
    if (total === 0) return;

    var titleEl = bar.querySelector('[data-ftree-save-title]');
    var detailEl = bar.querySelector('[data-ftree-save-detail]');
    var msgEl = bar.querySelector('[data-ftree-save-msg]');
    if (msgEl) setMsg(msgEl, '', '');

    var parts = [];
    if (ch.syncChanges.length > 0) {
      parts.push(
        ch.syncChanges.length + ' folder sync ' + (ch.syncChanges.length === 1 ? 'change' : 'changes'),
      );
    }
    if (ch.privChanges.length > 0) {
      parts.push(
        ch.privChanges.length + ' privacy ' + (ch.privChanges.length === 1 ? 'change' : 'changes'),
      );
    }
    if (titleEl) titleEl.textContent = 'What happens when you save: ' + parts.join(' · ');

    var details = [];
    var skipCount = 0;
    var namesCount = 0;
    var fullCount = 0;
    var inheritCount = 0;
    for (var i = 0; i < ch.syncChanges.length; i++) {
      var m = ch.syncChanges[i].syncMode;
      if (m === 'skip') skipCount++;
      else if (m === 'names_only') namesCount++;
      else if (m === 'full') fullCount++;
      else inheritCount++;
    }
    if (skipCount > 0) details.push(skipCount + ' Skip (won’t ingest new files)');
    if (namesCount > 0) details.push(namesCount + ' Names only (titles & paths only)');
    if (fullCount > 0) details.push(fullCount + ' Full');
    if (inheritCount > 0) details.push(inheritCount + ' reset to inherit');
    if (ch.privChanges.length > 0) details.push('privacy defaults updated for selected folders');
    if (detailEl) detailEl.textContent = details.join(' · ');
  }

  document.addEventListener('click', function (ev) {
    var segBtn = ev.target && ev.target.closest ? ev.target.closest('[data-fseg-val]') : null;
    if (!segBtn) return;
    var row = segBtn.closest('[data-ftree-row]');
    var treeEl = segBtn.closest('[data-folder-tree]');
    if (!row || !treeEl) return;
    var clicked = segBtn.getAttribute('data-fseg-val');
    var curSync = row.getAttribute('data-cur-sync') || 'inherit';
    var nextSync = curSync === clicked ? 'inherit' : clicked;
    row.setAttribute('data-cur-sync', nextSync);
    syncFolderRowVisuals(row);
    updateFolderTreeSaveBar(treeEl);
  });

  document.addEventListener('change', function (ev) {
    var sel = ev.target && ev.target.closest ? ev.target.closest('[data-ftree-priv]') : null;
    if (!sel) return;
    var row = sel.closest('[data-ftree-row]');
    var treeEl = sel.closest('[data-folder-tree]');
    if (!row || !treeEl) return;
    row.setAttribute('data-cur-priv', sel.value || 'default');
    syncFolderRowVisuals(row);
    updateFolderTreeSaveBar(treeEl);
  });

  document.addEventListener('click', function (ev) {
    var discBtn = ev.target && ev.target.closest ? ev.target.closest('[data-ftree-discard]') : null;
    if (!discBtn) return;
    var treeEl = discBtn.closest('[data-folder-tree]');
    if (!treeEl) return;
    var rows = treeEl.querySelectorAll('[data-ftree-row]');
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      var initSync = r.getAttribute('data-init-sync') || 'inherit';
      var initPriv = r.getAttribute('data-init-priv') || 'default';
      r.setAttribute('data-cur-sync', initSync);
      r.setAttribute('data-cur-priv', initPriv);
      var privSel = r.querySelector('[data-ftree-priv]');
      if (privSel) privSel.value = initPriv;
      syncFolderRowVisuals(r);
    }
    updateFolderTreeSaveBar(treeEl);
  });

  document.addEventListener('click', function (ev) {
    var saveBtn = ev.target && ev.target.closest ? ev.target.closest('[data-ftree-save]') : null;
    if (!saveBtn) return;
    var treeEl = saveBtn.closest('[data-folder-tree]');
    if (!treeEl) return;
    var ch = collectFolderTreeChanges(treeEl);
    var total = ch.syncChanges.length + ch.privChanges.length;
    if (total === 0) return;

    var discBtn = treeEl.querySelector('[data-ftree-discard]');
    var msgEl = treeEl.querySelector('[data-ftree-save-msg]');
    saveBtn.disabled = true;
    if (discBtn) discBtn.disabled = true;
    setMsg(msgEl, 'Saving…', '');

    var chain = Promise.resolve();
    var failed = false;

    ch.syncChanges.forEach(function (item) {
      chain = chain.then(function () {
        if (failed) return;
        return postJson('/dashboard/api/manage', {
          operation: {
            action: 'setup',
            op: 'set_folder_sync_mode',
            folder_id: item.folderId,
            sync_mode: item.syncMode,
          },
        }).then(function (res) {
          if (handleErrorRedirect(res)) {
            failed = true;
            return;
          }
          if (!res.ok) {
            failed = true;
            setMsg(
              msgEl,
              (res.data && res.data.error && res.data.error.message) ||
                'Could not save sync mode for ' + item.folderName,
              'error',
            );
            return;
          }
          item.row.setAttribute('data-init-sync', item.syncMode);
          syncFolderRowVisuals(item.row);
        });
      });
    });

    ch.privChanges.forEach(function (item) {
      chain = chain.then(function () {
        if (failed) return;
        var op =
          item.level === 'default'
            ? item.ruleId
              ? { action: 'privacy', op: 'remove_rule', rule_id: item.ruleId }
              : null
            : {
                action: 'privacy',
                op: 'set_rule',
                target_kind: 'folder',
                target_id: item.folderId,
                level: Number(item.level),
              };
        if (!op) {
          item.row.setAttribute('data-init-priv', 'default');
          syncFolderRowVisuals(item.row);
          return;
        }
        return manageWithInlineFreshTouch(op, msgEl).then(function (res) {
          if (handleErrorRedirect(res)) {
            failed = true;
            return;
          }
          if (!res.ok) {
            failed = true;
            setMsg(
              msgEl,
              (res.data && res.data.error && res.data.error.message) ||
                'Could not save privacy for ' + item.folderName,
              'error',
            );
            return;
          }
          var d = res.data || {};
          if (d.approval_required && d.approval_required.approval_url) {
            failed = true;
            window.location.href = d.approval_required.approval_url;
            return;
          }
          item.row.setAttribute('data-init-priv', item.level);
          var nextRuleId = d.detail && d.detail.rule_id;
          if (item.level === 'default') item.row.removeAttribute('data-rule-id');
          else if (nextRuleId) item.row.setAttribute('data-rule-id', nextRuleId);
          syncFolderRowVisuals(item.row);
        });
      });
    });

    chain.then(function () {
      saveBtn.disabled = false;
      if (discBtn) discBtn.disabled = false;
      if (failed) return;
      setMsg(msgEl, 'Saved.', 'ok');
      window.setTimeout(function () {
        window.location.reload();
      }, 280);
    });
  });

  // Warn before navigating away from a folder level with unsaved staged edits
  document.addEventListener('click', function (ev) {
    if (ev.defaultPrevented || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
    var nav = ev.target && ev.target.closest ? ev.target.closest('[data-tree-nav]') : null;
    if (!nav) return;
    var treeEl = document.querySelector('[data-folder-tree]');
    if (!treeEl) return;
    var ch = collectFolderTreeChanges(treeEl);
    if (ch.syncChanges.length + ch.privChanges.length > 0) {
      if (!window.confirm('You have unsaved folder changes. Leave this folder without saving?')) {
        ev.preventDefault();
      }
    }
  });

  // Per-agent token creation & revocation on Settings (auto-prompts fresh touch when required)
  function withFreshTouchRetry(msgEl, nextPath, sendFn) {
    return sendFn().then(function (res) {
      if (res.ok) return res;
      var code = res.data && res.data.error && res.data.error.code;
      if (code !== 'fresh_touch_required') return res;
      return performInlineFreshTouch(msgEl).then(function (touch) {
        if (touch && touch.ok) return sendFn();
        window.location.href = '/unlock?fresh=1&next=' + encodeURIComponent(nextPath);
        return { redirected: true };
      });
    });
  }

  document.addEventListener('submit', function (ev) {
    var form = ev.target && ev.target.closest ? ev.target.closest('[data-token-create-form]') : null;
    if (!form) return;
    ev.preventDefault();
    var msgEl = form.querySelector('.actmsg');
    var labelInput = form.querySelector('input[name="label"]');
    var surfaceSelect = form.querySelector('select[name="surface"]');
    var btn = form.querySelector('button[type="submit"]');
    var outEl = form.parentElement ? form.parentElement.querySelector('[data-token-output]') : null;
    var label = labelInput ? labelInput.value.trim() : '';
    var surface = surfaceSelect ? surfaceSelect.value : 'mcp';
    if (!label) {
      setMsg(msgEl, 'Enter an agent label.', 'error');
      return;
    }
    if (btn) btn.disabled = true;
    setMsg(msgEl, 'Creating token…', '');
    withFreshTouchRetry(msgEl, '/settings', function () {
      return postJson('/dashboard/api/tokens/issue', { surface: surface, label: label });
    }).then(function (res) {
      if (btn) btn.disabled = false;
      if (!res || res.redirected) return;
      if (!res.ok || !res.data || !res.data.token) {
        setMsg(
          msgEl,
          (res.data && res.data.error && res.data.error.message) || 'Could not create token.',
          'error',
        );
        return;
      }
      setMsg(msgEl, 'Token created (shown once below).', 'ok');
      if (labelInput) labelInput.value = '';
      if (outEl) {
        outEl.hidden = false;
        outEl.textContent = '';
        var note = document.createElement('p');
        note.className = 'pnote';
        note.style.margin = '0 0 6px';
        note.textContent =
          'Copy this token now (it will not be shown again). Save it to a 0600 file and run olympus mcp --token-file <path>:';
        var pre = document.createElement('pre');
        pre.className = 'verbatim';
        pre.style.margin = '0';
        pre.textContent = res.data.token;
        outEl.appendChild(note);
        outEl.appendChild(pre);
      }
    });
  });

  document.addEventListener('click', function (ev) {
    var btn = ev.target && ev.target.closest ? ev.target.closest('[data-token-revoke]') : null;
    if (!btn) return;
    var tokenId = btn.getAttribute('data-token-revoke');
    if (!tokenId) return;
    if (!window.confirm('Revoke this agent token immediately?')) return;
    btn.disabled = true;
    var msgEl = document.querySelector('[data-token-create-form] .actmsg');
    withFreshTouchRetry(msgEl, '/settings', function () {
      return postJson('/dashboard/api/tokens/' + encodeURIComponent(tokenId) + '/revoke', {});
    }).then(function (res) {
      if (!res || res.redirected) return;
      if (!res.ok) {
        btn.disabled = false;
        showBanner(
          (res.data && res.data.error && res.data.error.message) || 'Could not revoke token.',
        );
        return;
      }
      window.location.reload();
    });
  });

  // Instant visual feedback on top-nav / sub-tab clicks so navigation feels immediate
  document.addEventListener('click', function (ev) {
    if (ev.defaultPrevented || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
    var link = ev.target && ev.target.closest ? ev.target.closest('nav.nav a, .tabs a') : null;
    if (!link) return;
    var parent = link.parentElement;
    if (parent) {
      var siblings = parent.querySelectorAll('a.active');
      for (var i = 0; i < siblings.length; i++) siblings[i].classList.remove('active');
    }
    link.classList.add('active');
    var main = document.querySelector('main.page');
    if (main) main.style.opacity = '0.72';
  });
})();
`;
