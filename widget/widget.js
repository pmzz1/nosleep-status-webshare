/* Webshare Proxy Quota Widget & Status Theme Toggle v1.6.1 */
(() => {
  'use strict';

  const API_URL = '/api/webshare/quota';
  const REFRESH_INTERVAL_MS = 180_000;
  const FETCH_TIMEOUT_MS = 12_000;
  const CARD_ID = 'webshare-quota-section';
  const THEME_BTN_ID = 'statusThemeToggle';
  const THEME_STORAGE_KEY = 'nosleep_status_theme';
  const SVG_NS = 'http://www.w3.org/2000/svg';

  let active = false;
  let routeEpoch = 0;
  let refreshTimer = null;
  let observer = null;
  let bodyThemeObserver = null;
  let observerDebounce = null;
  let inFlightController = null;
  let lastData = null;
  let lastError = null;
  let isLoading = false;
  let applyingTheme = false;

  function getSavedTheme() {
    try {
      const explicit = localStorage.getItem(THEME_STORAGE_KEY);
      if (explicit === 'dark' || explicit === 'light') return explicit;
      const kumaTheme = localStorage.getItem('theme');
      if (kumaTheme === 'dark' || kumaTheme === 'light') return kumaTheme;
    } catch {}
    return null;
  }

  function resolveCurrentTheme() {
    const saved = getSavedTheme();
    if (saved) return saved;
    if (document.body && document.body.classList.contains('dark')) return 'dark';
    if (document.documentElement.getAttribute('data-theme') === 'dark') return 'dark';
    if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
      return 'dark';
    }
    return 'light';
  }

  function buildThemeIcon(isDark) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2.4');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    if (isDark) {
      const c = document.createElementNS(SVG_NS, 'circle');
      c.setAttribute('cx', '12');
      c.setAttribute('cy', '12');
      c.setAttribute('r', '4.2');
      svg.appendChild(c);
      const rays = [
        ['12', '2.5', '12', '5'],
        ['12', '19', '12', '21.5'],
        ['4.93', '4.93', '6.7', '6.7'],
        ['17.3', '17.3', '19.07', '19.07'],
        ['2.5', '12', '5', '12'],
        ['19', '12', '21.5', '12'],
        ['4.93', '19.07', '6.7', '17.3'],
        ['17.3', '6.7', '19.07', '4.93'],
      ];
      for (const [x1, y1, x2, y2] of rays) {
        const l = document.createElementNS(SVG_NS, 'line');
        l.setAttribute('x1', x1);
        l.setAttribute('y1', y1);
        l.setAttribute('x2', x2);
        l.setAttribute('y2', y2);
        svg.appendChild(l);
      }
    } else {
      const p = document.createElementNS(SVG_NS, 'path');
      p.setAttribute('d', 'M20.5 14.5A8.5 8.5 0 1 1 9.5 3.5a6.8 6.8 0 0 0 11 11z');
      svg.appendChild(p);
    }
    return svg;
  }

  function updateThemeButton(btn, theme) {
    if (!btn) return;
    const isDark = theme === 'dark';
    btn.textContent = '';
    btn.appendChild(buildThemeIcon(isDark));
    const lbl = document.createElement('span');
    lbl.textContent = isDark ? '浅色' : '暗色';
    btn.appendChild(lbl);
    btn.setAttribute('aria-label', isDark ? '切换浅色模式' : '切换暗色模式');
    btn.setAttribute('aria-pressed', isDark ? 'true' : 'false');
    btn.dataset.theme = theme;
  }

  function applyTheme(theme, persist) {
    const next = theme === 'dark' ? 'dark' : 'light';
    applyingTheme = true;
    try {
      document.documentElement.setAttribute('data-theme', next);
      document.documentElement.style.colorScheme = next;
      if (document.body) {
        document.body.classList.remove('light', 'dark');
        document.body.classList.add(next);
      }
      if (persist) {
        try {
          localStorage.setItem(THEME_STORAGE_KEY, next);
          localStorage.setItem('theme', next);
        } catch {}
      }
      updateThemeButton(document.getElementById(THEME_BTN_ID), next);
    } finally {
      applyingTheme = false;
    }
  }

  function toggleTheme() {
    const current =
      (document.body && document.body.classList.contains('dark')) ||
      document.documentElement.getAttribute('data-theme') === 'dark'
        ? 'dark'
        : 'light';
    applyTheme(current === 'dark' ? 'light' : 'dark', true);
  }

  function ensureBodyThemeGuard() {
    if (bodyThemeObserver || !document.body || typeof MutationObserver === 'undefined') return;
    bodyThemeObserver = new MutationObserver(() => {
      if (applyingTheme) return;
      const saved = getSavedTheme();
      if (!saved) return;
      const hasSaved = document.body.classList.contains(saved);
      const hasOther = document.body.classList.contains(saved === 'dark' ? 'light' : 'dark');
      if (!hasSaved || hasOther || document.documentElement.getAttribute('data-theme') !== saved) {
        applyTheme(saved, false);
      }
    });
    bodyThemeObserver.observe(document.body, { attributes: true, attributeFilter: ['class'] });
  }

  const dateFmt = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });

  const timeFmt = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

  function isTargetRoute() {
    const p = window.location.pathname.replace(/\/+$/, '').toLowerCase();
    return p === '' || p === '/status' || p === '/status-page' || p === '/status/default';
  }

  function formatGb(val) {
    if (typeof val !== 'number' || !Number.isFinite(val)) return '--';
    return `${val.toFixed(2)} GB`;
  }

  function formatDateCn(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '--';
    return dateFmt.format(d).replace(/\//g, '-');
  }

  function formatTimeCn(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '--';
    return timeFmt.format(d);
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function levelClass(pct) {
    if (typeof pct !== 'number' || !Number.isFinite(pct)) return '';
    if (pct >= 90) return 'is-danger';
    if (pct >= 75) return 'is-warn';
    return '';
  }

  function renderCard(section) {
    section.textContent = '';

    const heading = el('div', 'ws-quota-heading', '代理流量额度');
    section.appendChild(heading);

    const card = el('div', 'ws-quota-card');
    section.appendChild(card);

    // Top bar
    const top = el('div', 'ws-quota-top');
    const titleGroup = el('div', 'ws-quota-title-group');
    titleGroup.appendChild(el('span', 'ws-quota-name', 'Webshare'));

    const badge = el('span', 'ws-quota-badge');
    if (lastData) {
      if (lastData.previous_cycle) {
        badge.classList.add('is-stale');
        badge.textContent = '上周期';
      } else if (lastData.stale) {
        badge.classList.add('is-stale');
        badge.textContent = '缓存';
      } else if (lastData.cached) {
        badge.textContent = '正常';
      } else {
        badge.textContent = '实时';
      }
    } else if (lastError) {
      badge.classList.add(lastError === 'not_configured' ? 'is-stale' : 'is-error');
      badge.textContent = lastError === 'not_configured' ? '未配置' : '异常';
    } else {
      badge.textContent = '加载中';
    }
    titleGroup.appendChild(badge);
    top.appendChild(titleGroup);

    const actions = el('div', 'ws-quota-actions');
    const refreshBtn = el('button', 'ws-quota-refresh-btn', isLoading ? '刷新中' : '刷新');
    refreshBtn.type = 'button';
    refreshBtn.disabled = isLoading;
    refreshBtn.addEventListener('click', () => fetchQuota());
    actions.appendChild(refreshBtn);
    top.appendChild(actions);
    card.appendChild(top);

    // Loading / degraded without cached snapshot
    if (!lastData) {
      const msg =
        lastError === 'not_configured'
          ? 'WEBSHARE_API_KEY 未配置'
          : lastError
            ? '额度接口暂不可用'
            : '正在加载...';
      const empty = el('div', 'ws-quota-empty');
      empty.appendChild(el('span', '', msg));
      card.appendChild(empty);
      return;
    }

    // Usage headline & progress bar
    const usageRow = el('div', 'ws-quota-usage-row');
    const usageLeft = el('div', '');
    usageLeft.appendChild(el('span', 'ws-quota-usage-main', formatGb(lastData.used_gb)));
    const totalLabel = lastData.is_unlimited
      ? '/ 无限'
      : `/ ${formatGb(lastData.total_gb)}`;
    usageLeft.appendChild(el('span', 'ws-quota-usage-total', totalLabel));
    usageRow.appendChild(usageLeft);

    const pct = lastData.usage_percent;
    const lvl = levelClass(pct);
    if (!lastData.is_unlimited && typeof pct === 'number') {
      const pctNode = el('span', `ws-quota-pct ${lvl}`.trim(), `${pct.toFixed(1)}%`);
      usageRow.appendChild(pctNode);
    }
    card.appendChild(usageRow);

    if (!lastData.is_unlimited && typeof pct === 'number') {
      const track = el('div', 'ws-quota-bar-track');
      track.setAttribute('role', 'progressbar');
      track.setAttribute('aria-label', 'Webshare 代理流量使用率');
      track.setAttribute('aria-valuemin', '0');
      track.setAttribute('aria-valuemax', '100');
      track.setAttribute('aria-valuenow', String(Math.min(100, Math.max(0, Math.round(pct)))));

      const fill = el('div', `ws-quota-bar-fill ${lvl}`.trim());
      fill.style.width = `${Math.min(100, Math.max(0, pct))}%`;
      track.appendChild(fill);
      card.appendChild(track);
    }

    // 4-metric grid
    const grid = el('div', 'ws-quota-grid');

    // 1. Remaining traffic
    const statRem = el('div', 'ws-quota-stat');
    statRem.appendChild(el('div', 'ws-quota-stat-label', '剩余'));
    statRem.appendChild(
      el('div', 'ws-quota-stat-value', lastData.is_unlimited ? '无限' : formatGb(lastData.remaining_gb))
    );
    grid.appendChild(statRem);

    // 2. Projected consumption
    const statProj = el('div', 'ws-quota-stat');
    statProj.appendChild(el('div', 'ws-quota-stat-label', '预计'));
    const projVal = el(
      'div',
      `ws-quota-stat-value${lastData.projected_over_limit ? ' is-warn' : ''}`,
      lastData.projected_gb !== null ? formatGb(lastData.projected_gb) : '--'
    );
    statProj.appendChild(projVal);
    if (lastData.projected_over_limit) {
      statProj.appendChild(el('div', 'ws-quota-stat-sub', '预计超额'));
    }
    grid.appendChild(statProj);

    // 3. Cycle reset date
    const statReset = el('div', 'ws-quota-stat');
    statReset.appendChild(el('div', 'ws-quota-stat-label', '重置'));
    statReset.appendChild(el('div', 'ws-quota-stat-value', formatDateCn(lastData.cycle_end)));
    grid.appendChild(statReset);

    // 4. Remaining IP replacements
    const statRep = el('div', 'ws-quota-stat');
    statRep.appendChild(el('div', 'ws-quota-stat-label', 'IP 替换'));
    statRep.appendChild(el('div', 'ws-quota-stat-value', `${lastData.replacements_available}`));
    statRep.appendChild(
      el('div', 'ws-quota-stat-sub', `${lastData.replacements_used}/${lastData.replacements_total}`)
    );
    grid.appendChild(statRep);

    card.appendChild(grid);

    // Footer timestamp only
    const footer = el('div', 'ws-quota-footer');
    footer.appendChild(el('span', '', formatTimeCn(lastData.updated_at)));
    card.appendChild(footer);
  }

  function buildTwinCubesSvg() {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'twin-cubes');
    svg.setAttribute('viewBox', '0 0 88 76');
    svg.setAttribute('aria-hidden', 'true');

    const tie = document.createElementNS(SVG_NS, 'path');
    tie.setAttribute('d', 'M36 36 C 46 20, 62 24, 54 42');
    tie.setAttribute('fill', 'none');
    tie.setAttribute('stroke', '#111115');
    tie.setAttribute('stroke-width', '5');
    tie.setAttribute('stroke-linecap', 'round');
    svg.appendChild(tie);

    function addCube(cls, faces) {
      const g = document.createElementNS(SVG_NS, 'g');
      g.setAttribute('class', cls);
      for (const [points, fill] of faces) {
        const p = document.createElementNS(SVG_NS, 'polygon');
        p.setAttribute('points', points);
        p.setAttribute('fill', fill);
        p.setAttribute('stroke', '#111115');
        p.setAttribute('stroke-width', '3.5');
        p.setAttribute('stroke-linejoin', 'round');
        g.appendChild(p);
      }
      svg.appendChild(g);
    }

    addCube('cube-pink', [
      ['28,6 50,16 28,27 6,16', '#FF8AC0'],
      ['6,16 28,27 28,51 6,40', '#FF4D9D'],
      ['28,27 50,16 50,40 28,51', '#E0247A'],
    ]);
    addCube('cube-cyan', [
      ['58,25 80,35 58,46 36,35', '#7CEBFF'],
      ['36,35 58,46 58,70 36,59', '#00D2FF'],
      ['58,46 80,35 80,59 58,70', '#009FCC'],
    ]);

    return svg;
  }

  function upgradeStatusMasthead() {
    const h1 = document.querySelector('h1.title-flex');
    if (!h1) return;

    h1.classList.add('ds-masthead', 'ds-masthead--red');

    // Keep Vue's .logo-wrapper untouched in DOM (hidden via CSS) and render unified Bocchi twin-cubes hairpin
    let homeLink = h1.querySelector(':scope > a.ds-home');
    if (!homeLink) {
      homeLink = document.createElement('a');
      homeLink.className = 'ds-home';
      homeLink.href = 'https://nosleeplu.com/';
      homeLink.setAttribute('aria-label', 'Home');
      homeLink.appendChild(buildTwinCubesSvg());
      h1.insertBefore(homeLink, h1.firstChild);
    } else if (!homeLink.querySelector('svg.twin-cubes')) {
      homeLink.textContent = '';
      homeLink.appendChild(buildTwinCubesSvg());
    }

    // Wrap Vue's title text span inside .ds-masthead-lockup + 4 skewed Kessoku bars
    let lockup = h1.querySelector(':scope > .ds-masthead-lockup');
    if (!lockup) {
      const titleSpan = Array.from(h1.children).find(
        (node) =>
          node.tagName === 'SPAN' &&
          !node.classList.contains('logo-wrapper') &&
          !node.classList.contains('ds-masthead-lockup')
      );
      if (titleSpan) {
        titleSpan.classList.add('ds-masthead-wordmark');
        lockup = document.createElement('div');
        lockup.className = 'ds-masthead-lockup';
        titleSpan.parentNode.insertBefore(lockup, titleSpan);
        lockup.appendChild(titleSpan);
      }
    }

    if (lockup && !lockup.querySelector('.ds-kessoku-bars')) {
      const bars = document.createElement('div');
      bars.className = 'ds-kessoku-bars';
      bars.setAttribute('aria-hidden', 'true');
      for (let i = 0; i < 4; i += 1) {
        bars.appendChild(document.createElement('span'));
      }
      lockup.appendChild(bars);
    }

    if (h1.querySelector('.ds-masthead-lockup .ds-kessoku-bars')) {
      h1.dataset.dsMasthead = '1';
    }

    let themeBtn = document.getElementById(THEME_BTN_ID);
    if (!themeBtn) {
      themeBtn = document.createElement('button');
      themeBtn.id = THEME_BTN_ID;
      themeBtn.type = 'button';
      themeBtn.className = 'status-theme-btn';
      themeBtn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        toggleTheme();
      });
      h1.appendChild(themeBtn);
    } else if (themeBtn.parentNode !== h1) {
      h1.appendChild(themeBtn);
    }
    updateThemeButton(themeBtn, resolveCurrentTheme());
  }

  function ensureMounted() {
    if (!active) return null;
    upgradeStatusMasthead();
    const main = document.querySelector('.container > .main') || document.querySelector('.main');
    if (!main) return null;

    let section = document.getElementById(CARD_ID);
    if (!section) {
      section = document.createElement('section');
      section.id = CARD_ID;
      section.className = 'ws-quota-section';
    }

    const footer = main.querySelector(':scope > footer');
    if (footer) {
      if (section.parentNode !== main || section.nextElementSibling !== footer) {
        main.insertBefore(section, footer);
      }
    } else if (section.parentNode !== main) {
      main.appendChild(section);
    }

    renderCard(section);
    return section;
  }

  async function fetchQuota() {
    if (!active || inFlightController) return;
    const epoch = routeEpoch;
    isLoading = true;
    ensureMounted();

    const controller = new AbortController();
    inFlightController = controller;
    const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    try {
      const res = await fetch(API_URL, {
        method: 'GET',
        cache: 'no-store',
        credentials: 'same-origin',
        signal: controller.signal,
      });
      const json = await res.json().catch(() => null);
      if (epoch !== routeEpoch || !active) return;

      if (res.ok && json && json.ok === true) {
        lastData = json;
        lastError = null;
      } else {
        lastError = (json && json.error) || `http_${res.status}`;
      }
    } catch {
      if (epoch !== routeEpoch || !active) return;
      lastError = 'network_error';
    } finally {
      clearTimeout(timeoutId);
      if (inFlightController === controller) {
        inFlightController = null;
      }
      isLoading = false;
      if (epoch === routeEpoch && active) {
        ensureMounted();
      }
    }
  }

  function onVisibilityChange() {
    if (!document.hidden && active) {
      fetchQuota();
    }
  }

  function activate() {
    if (active) return;
    active = true;
    routeEpoch += 1;

    applyTheme(resolveCurrentTheme(), false);
    ensureBodyThemeGuard();
    ensureMounted();
    fetchQuota();

    refreshTimer = setInterval(() => {
      if (!document.hidden && active) fetchQuota();
    }, REFRESH_INTERVAL_MS);

    document.addEventListener('visibilitychange', onVisibilityChange);

    const app = document.getElementById('app') || document.body;
    if (app && typeof MutationObserver !== 'undefined') {
      observer = new MutationObserver(() => {
        if (observerDebounce) return;
        observerDebounce = setTimeout(() => {
          observerDebounce = null;
          if (active) {
            const h1 = document.querySelector('h1.title-flex');
            const needsMasthead =
              h1 &&
              (!h1.querySelector('.ds-masthead-lockup .ds-kessoku-bars') ||
                !h1.querySelector(':scope > a.ds-home svg.twin-cubes') ||
                !document.getElementById(THEME_BTN_ID));
            if (!document.getElementById(CARD_ID) || needsMasthead) {
              if (!document.getElementById(CARD_ID)) {
                ensureMounted();
              } else {
                upgradeStatusMasthead();
              }
            }
          }
        }, 120);
      });
      observer.observe(app, { childList: true, subtree: true });
    }
  }

  function deactivate() {
    if (!active) return;
    active = false;
    routeEpoch += 1;

    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (bodyThemeObserver) {
      bodyThemeObserver.disconnect();
      bodyThemeObserver = null;
    }
    if (observerDebounce) {
      clearTimeout(observerDebounce);
      observerDebounce = null;
    }
    if (inFlightController) {
      inFlightController.abort();
      inFlightController = null;
    }
    document.removeEventListener('visibilitychange', onVisibilityChange);
    const existing = document.getElementById(CARD_ID);
    if (existing) existing.remove();
  }

  function syncRoute() {
    if (isTargetRoute()) {
      activate();
    } else {
      deactivate();
    }
  }

  const origPush = history.pushState;
  const origReplace = history.replaceState;
  history.pushState = function (...args) {
    const ret = origPush.apply(this, args);
    setTimeout(syncRoute, 0);
    return ret;
  };
  history.replaceState = function (...args) {
    const ret = origReplace.apply(this, args);
    setTimeout(syncRoute, 0);
    return ret;
  };
  window.addEventListener('popstate', syncRoute);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', syncRoute, { once: true });
  } else {
    syncRoute();
  }
})();
