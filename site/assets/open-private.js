// A fragment never reaches the website server. It is only a local Inbox handle.
(() => {
  const anchor = document.querySelector('.cta a');
  if (!anchor) return;
  const handle = location.hash.slice(1);
  const link = 'olympus://open/private' + (/^[A-Za-z0-9_-]{22}$/.test(handle) ? '/' + handle : '');
  anchor.href = link;
  location.replace(link);
})();
