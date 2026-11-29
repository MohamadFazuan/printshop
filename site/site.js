// Shared by every page. Kept in a file, not inline, so the CSP in _headers can say script-src 'self'.
(function () {
  var root = document.documentElement;
  function setLang (l) {
    root.classList.remove('lang-ms', 'lang-en');
    root.classList.add('lang-' + l);
    root.lang = l;
    document.querySelectorAll('[data-set-lang]').forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.setLang === l)); });
    try { localStorage.setItem('printshop-lang', l); } catch (e) {}
  }
  var saved = null;
  try { saved = localStorage.getItem('printshop-lang'); } catch (e) {}
  if (saved === 'en' || saved === 'ms') setLang(saved);
  document.querySelectorAll('[data-set-lang]').forEach(function (b) { b.addEventListener('click', function () { setLang(b.dataset.setLang); }); });
})();

(function () {
  var items = document.querySelectorAll('.reveal');
  if (!items.length) return;
  if (!('IntersectionObserver' in window)) { items.forEach(function (el) { el.classList.add('is-in'); }); return; }
  var io = new IntersectionObserver(function (entries) {
    entries.forEach(function (e) { if (e.isIntersecting) { e.target.classList.add('is-in'); io.unobserve(e.target); } });
  }, { rootMargin: '0px 0px -10% 0px' });
  items.forEach(function (el) { io.observe(el); });
})();

// Static hrefs point at a fixed release so buttons work offline/rate-limited; upgrade to newest release when the API answers.
(function () {
  var links = document.querySelectorAll('[data-dl]');
  if (!links.length || !window.fetch) return;
  var match = {
    'mac-arm': function (n) { return /arm64\.dmg$/i.test(n); },
    'mac-intel': function (n) { return /\.dmg$/i.test(n) && !/arm64/i.test(n); },
    'win': function (n) { return /\.exe$/i.test(n) && !/blockmap/i.test(n); }
  };
  fetch('https://api.github.com/repos/MohamadFazuan/printshop/releases/latest')
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (rel) {
      if (!rel || !rel.assets) return;
      links.forEach(function (a) {
        var test = match[a.dataset.dl];
        var asset = test && rel.assets.filter(function (x) { return test(x.name); })[0];
        if (asset) a.href = asset.browser_download_url;
      });
      var v = document.querySelector('[data-dl-version]');
      if (v && rel.tag_name) v.textContent = rel.tag_name;
    })
    .catch(function () {});
})();
