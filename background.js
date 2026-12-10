// Service worker: saves files through chrome.downloads so relative paths create real subfolders
// inside the browser's Downloads directory (no folder picker, no Chrome "system files" block).
const waiting = new Map();

chrome.downloads.onChanged.addListener(d => {
  const done = waiting.get(d.id);
  if (!done || !d.state) return;
  if (d.state.current === 'complete') { waiting.delete(d.id); done({ ok: true }); }
  else if (d.state.current === 'interrupted') {
    waiting.delete(d.id);
    done({ ok: false, error: (d.error && d.error.current) || 'interrupted' });
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, send) => {
  if (!msg || msg.type !== 'ghdl-download') return;
  chrome.downloads.download(
    { url: msg.url, filename: msg.filename, headers: msg.headers || [], conflictAction: 'uniquify', saveAs: false },
    id => {
      if (chrome.runtime.lastError || id === undefined) {
        send({ ok: false, error: (chrome.runtime.lastError && chrome.runtime.lastError.message) || 'failed' });
        return;
      }
      waiting.set(id, send);
      // the download may already have finished before we registered
      chrome.downloads.search({ id }, items => {
        const it = items && items[0];
        if (it && it.state === 'complete') { waiting.delete(id); send({ ok: true }); }
        else if (it && it.state === 'interrupted') { waiting.delete(id); send({ ok: false, error: it.error || 'interrupted' }); }
      });
    }
  );
  return true; // async response
});
