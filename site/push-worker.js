// Runs in the browser when a notification arrives, also if the page is closed. It has no access to the owner's key. The words are fixed here, and of the
// message only the request's address is used. A tap opens this page and nothing else.
const address = (text) => /#request=([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(text)?.[1] ?? '';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('push', (event) => {
  let request = '';
  try { request = address(event.data.json().notification.navigate); } catch { /* The words below are right without it. */ }
  // A second one takes the place of the first. The page shows all requests, one after the other.
  event.waitUntil(self.registration.showNotification('Your agent asks for a payment', { body: 'Open your vault to look.', lang: 'en', tag: 'request', renotify: true, data: request }));
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const request = address(`#request=${event.notification.data}`);
  event.waitUntil((async () => {
    const open = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).find((c) => { const url = new URL(c.url); return url.origin === self.location.origin && url.pathname === '/' && !url.hash; });
    if (open) { open.postMessage({ request }); try { await open.focus(); return; } catch { /* Then a new one. */ } }
    await self.clients.openWindow(request ? `/#request=${request}` : '/');
  })());
});
