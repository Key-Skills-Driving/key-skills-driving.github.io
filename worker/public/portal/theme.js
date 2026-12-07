// Appearance: Dark (the default) or Light, picked per PC in Settings > Appearance and kept in localStorage.
// It never follows the PC's own Light/Dark setting. A plain (non-module) script in <head>, so the theme is
// set before the first paint and there's no flash. portal.js calls window.ksTheme.set() from Settings.
(function () {
  var KEY = 'ksdsPortalTheme';
  // Window title bar / phone status bar: the sidebar's blue in both looks (Light's matches the phone app's header).
  var BAR = { dark: '#0f1d45', light: '#14285f' };
  function apply(mode) {
    mode = mode === 'light' ? 'light' : 'dark';
    var root = document.documentElement;
    if (mode === 'light') root.setAttribute('data-theme', 'light');
    else root.removeAttribute('data-theme');
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', BAR[mode]);
    return mode;
  }
  var saved = 'dark';
  try { saved = localStorage.getItem(KEY) === 'light' ? 'light' : 'dark'; } catch (e) { /* storage off: stay dark */ }
  apply(saved);
  window.ksTheme = {
    get: function () { return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark'; },
    set: function (mode) {
      mode = apply(mode);
      try { localStorage.setItem(KEY, mode); } catch (e) { /* still applied for this visit */ }
      return mode;
    },
  };
})();
