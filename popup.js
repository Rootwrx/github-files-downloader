const $ = id => document.getElementById(id);
chrome.storage.sync.get({ mode: 'downloads', token: '' }, s => {
  $('mode').value = s.mode;
  $('token').value = s.token;
});
$('save').addEventListener('click', () => {
  chrome.storage.sync.set({ mode: $('mode').value, token: $('token').value.trim() }, () => {
    $('ok').textContent = 'Saved ✓';
    setTimeout(() => ($('ok').textContent = ''), 1500);
  });
});
