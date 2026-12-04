(function () {
    'use strict';

    var activePolicy = {
        domainLock: true,
        antiDevTools: true,
        devtoolsTrap: false,
        allowedHosts: []
    };
    var lockRendered = false;

    function isAuthorizedEnvironment(allowedHosts) {
        try {
            if (window.location.protocol === 'file:') return false;
            var host = String(window.location.hostname || '').toLowerCase();
            if (!host) return false;
            if (host === 'localhost' || host === '127.0.0.1') return true;
            if (host.endsWith('.run.app') || host.endsWith('.usercontent.goog') || host.endsWith('.googleusercontent.com')) return true;
            if (host === 'telegram.org' || host.endsWith('.telegram.org') || host === 't.me' || host.endsWith('.t.me')) return true;
            if (Array.isArray(allowedHosts)) {
                for (var i = 0; i < allowedHosts.length; i++) {
                    var h = String(allowedHosts[i] || '').toLowerCase().trim();
                    if (h && (host === h || host.endsWith('.' + h))) return true;
                }
            }
            return false;
        } catch (e) {
            return true;
        }
    }

    function renderShieldBlockScreen(reasonText) {
        if (lockRendered) return;
        lockRendered = true;
        try {
            var overlay = document.createElement('div');
            overlay.id = '__av_shield_lock';
            overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:#07080d;color:#f8fafc;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px;text-align:center;font-family:system-ui,-apple-system,sans-serif;';

            var badge = document.createElement('div');
            badge.style.cssText = 'width:68px;height:68px;border-radius:18px;background:rgba(239,68,68,0.14);border:1px solid rgba(239,68,68,0.35);display:flex;align-items:center;justify-content:center;font-size:28px;color:#f87171;margin-bottom:16px;';
            badge.textContent = '🛡';

            var title = document.createElement('h2');
            title.style.cssText = 'margin:0 0 8px;font-size:20px;font-weight:800;letter-spacing:0.2px;';
            title.textContent = 'Protected Application';

            var desc = document.createElement('p');
            desc.style.cssText = 'margin:0;max-width:360px;font-size:13px;line-height:1.5;color:#94a3b8;';
            desc.textContent = reasonText || 'Unauthorized cloning or inspection is blocked by Security Shield.';

            overlay.appendChild(badge);
            overlay.appendChild(title);
            overlay.appendChild(desc);

            if (document.body) {
                document.body.innerHTML = '';
                document.body.appendChild(overlay);
            } else {
                document.documentElement.appendChild(overlay);
            }
        } catch (e) {}
    }

    function installInputAndInspectGuards() {
        document.addEventListener('contextmenu', function (e) {
            if (!activePolicy.antiDevTools) return;
            var target = e.target;
            if (target && typeof target.closest === 'function' && target.closest('input, textarea, [contenteditable="true"]')) {
                return;
            }
            e.preventDefault();
        }, true);

        document.addEventListener('keydown', function (e) {
            if (!activePolicy.antiDevTools) return;
            var key = String(e.key || '').toUpperCase();
            var ctrlOrMeta = e.ctrlKey || e.metaKey;

            if (key === 'F12') {
                e.preventDefault();
                e.stopPropagation();
                return false;
            }
            if (ctrlOrMeta && e.shiftKey && (key === 'I' || key === 'J' || key === 'C' || key === 'K')) {
                e.preventDefault();
                e.stopPropagation();
                return false;
            }
            if (ctrlOrMeta && !e.shiftKey && (key === 'U' || key === 'S')) {
                e.preventDefault();
                e.stopPropagation();
                return false;
            }
            if (e.metaKey && e.altKey && (key === 'I' || key === 'J' || key === 'C' || key === 'U')) {
                e.preventDefault();
                e.stopPropagation();
                return false;
            }
        }, true);

        document.addEventListener('dragstart', function (e) {
            if (!activePolicy.antiDevTools) return;
            var target = e.target;
            if (target && typeof target.closest === 'function' && target.closest('input, textarea')) return;
            e.preventDefault();
        }, true);
    }

    function startDevToolsTrapWatcher() {
        setInterval(function () {
            if (!activePolicy.devtoolsTrap) return;
            if (window.self !== window.top) return;
            var wDiff = Math.abs((window.outerWidth || 0) - (window.innerWidth || 0));
            var hDiff = Math.abs((window.outerHeight || 0) - (window.innerHeight || 0));
            if (wDiff > 220 || hDiff > 220) {
                renderShieldBlockScreen('Developer tools inspection is restricted on this protected page.');
            }
        }, 1800);
    }

    function applyClientPolicy(policy) {
        if (!policy || typeof policy !== 'object') return;
        activePolicy = {
            domainLock: policy.domainLock !== false,
            antiDevTools: policy.antiDevTools !== false,
            devtoolsTrap: policy.devtoolsTrap === true,
            allowedHosts: Array.isArray(policy.allowedHosts) ? policy.allowedHosts : []
        };
        if (activePolicy.domainLock && !isAuthorizedEnvironment(activePolicy.allowedHosts)) {
            renderShieldBlockScreen('This domain is not authorized to run this application.');
        }
    }

    installInputAndInspectGuards();
    startDevToolsTrapWatcher();

    try {
        fetch('/api/security/client-policy', { cache: 'no-store' })
            .then(function (r) { return r.json(); })
            .then(function (data) {
                if (data && data.success && data.policy) {
                    applyClientPolicy(data.policy);
                }
            })
            .catch(function () {});
    } catch (e) {}

    window.__updateShieldPolicy = applyClientPolicy;
})();
