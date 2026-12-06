// Applies the saved theme before first paint (loaded as a classic script in <head>).
// Themes: noir (default: matte black), aurora (dark glass), gold (black + champagne), frost (light glass),
// auto (follows the phone: noir in dark mode, frost in light mode).
(function () {
  var KEY = 'cb.theme';
  var DEFAULT = 'noir';
  var COLORS = { noir: '#0b0b0b', aurora: '#06070d', gold: '#050505', frost: '#eef2f8' };
  var media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;

  function choice() {
    var t = localStorage.getItem(KEY);
    return t === 'auto' || COLORS[t] ? t : DEFAULT;
  }
  function resolve(t) {
    if (t !== 'auto') return t;
    return media && media.matches ? 'frost' : 'noir';
  }
  function apply() {
    var theme = resolve(choice());
    var root = document.documentElement;
    root.setAttribute('data-theme', theme);
    root.style.colorScheme = theme === 'frost' ? 'light' : 'dark';
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', COLORS[theme]);
    return theme;
  }

  window.cbTheme = {
    choices: ['noir', 'auto', 'aurora', 'gold', 'frost'],
    get: choice,
    set: function (t) {
      localStorage.setItem(KEY, t === 'auto' || COLORS[t] ? t : DEFAULT);
      return apply();
    },
    apply: apply,
  };
  if (media) {
    var onChange = function () { if (choice() === 'auto') apply(); };
    if (media.addEventListener) media.addEventListener('change', onChange);
    else if (media.addListener) media.addListener(onChange);
  }
  apply();

  // App feel: block pinch-zoom gestures that some browsers allow despite the viewport setting (e.g. iOS Safari).
  var stop = function (e) { e.preventDefault(); };
  document.addEventListener('gesturestart', stop, { passive: false });
  document.addEventListener('gesturechange', stop, { passive: false });
  document.addEventListener('touchmove', function (e) { if (e.touches && e.touches.length > 1) e.preventDefault(); }, { passive: false });
})();
