// Applies the saved (or system) colour theme before the app renders. Kept in
// its own file so the Content-Security-Policy can disallow inline scripts.
(function () {
  try {
    const saved = localStorage.getItem('cobuy-theme');
    if (saved) {
      document.documentElement.dataset.theme = saved;
    } else if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
      document.documentElement.dataset.theme = 'dark';
    } else {
      document.documentElement.dataset.theme = 'light';
    }
  } catch (error) {}
})();
