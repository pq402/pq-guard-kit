// The part of the owner's page about notifications. It makes its own elements, and is the only part that knows what a browser needs for them.
import { signPhone } from '../src/phone.mjs';
import { toBase64 } from '../src/net.mjs';

const DAY = 86_400_000, url64 = (buffer) => toBase64(new Uint8Array(buffer)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const INSTEAD = 'open the link that your agent\'s computer shows for a request, or leave this page open';
// An iPad calls itself a Mac, but no Mac has a touch screen.
const apple = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const installed = () => navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
const able = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

/** `now()` gives { key, vault, clock } of the vault on the page. `onTap(address)` is called if the page is open when a notification is tapped. */
export function phoneBox({ network, site, name, place, note, tell, busy, now, onTap }) {
  const box = document.createElement('div'), words = document.createElement('p'), button = document.createElement('button');
  box.id = 'phone'; words.id = 'phoneSays'; button.id = 'phoneButton'; button.className = 'plain'; button.type = 'button'; button.hidden = true;
  box.append(words, button); place.after(box);
  const saved = () => { try { return JSON.parse(localStorage.getItem(name)); } catch { return null; } };
  /** What a tap does changes together with the words on the button, never before them. `looks` is for a slow look that is over only after a tap. */
  let on = false, looks = 0;
  const say = (text, action, its = false) => { on = its; words.textContent = text; button.hidden = !action; button.textContent = action ?? ''; };
  if (able()) navigator.serviceWorker.addEventListener('message', ({ data }) => { if (typeof data?.request === 'string') onTap(data.request); });
  // The content policy allows this one name for a script's address, and it gives out this one address.
  const policy = network.pushKey && able() ? globalThis.trustedTypes?.createPolicy('guard-worker', { createScriptURL: (x) => { if (x !== '/push-worker.js') throw new TypeError('Not our script'); return x; } }) : null;

  async function send(want, subscription, vaultNow) {
    const { key, vault, clock } = vaultNow ?? await now(), { endpoint, keys: { p256dh, auth } } = subscription.toJSON(), sub = { endpoint, p256dh, auth }, at = await clock();
    const signature = signPhone(key, { network, site, vault, on: want, at, subscription: sub });
    const answer = await fetch('/phone', { method: 'POST', body: JSON.stringify({ on: want, at: String(at), publicKey: toBase64(key.publicKey), signature: toBase64(signature), subscription: sub }), signal: AbortSignal.timeout(30_000) }).then((r) => r.json()).catch(() => null);
    if (answer?.on !== want) throw new Error(answer?.error ?? 'The website does not answer');
    if (want) localStorage.setItem(name, JSON.stringify({ at: Date.now(), endpoint, vault })); else localStorage.removeItem(name);
  }
  /** A subscription belongs to one key of the site. If the site has a new one, the old subscription is of no use. */
  const existing = async () => { const s = await (await navigator.serviceWorker.getRegistration('/'))?.pushManager.getSubscription(), its = s?.options?.applicationServerKey; return s && its && url64(its) !== network.pushKey ? (await s.unsubscribe(), null) : s ?? null; };

  async function show(mine = ++looks) {
    if (!network.pushKey) return say(`This website sends no notifications. When your agent asks for a payment, ${INSTEAD}.`);
    if (apple() && !installed()) return say('To get a notification when your agent asks for a payment, tap Share, then "Add to Home Screen", and open the vault from its new icon. The key stays behind in this browser, so have your backup code ready. It needs iOS 16.4 or later.');
    if (!able()) return say(`This browser cannot show notifications. When your agent asks for a payment, ${INSTEAD}.`);
    if (Notification.permission === 'denied') return say(`Notifications from this page are blocked on this device. Allow them in its settings, or ${INSTEAD}.`);
    const there = Notification.permission === 'granted' && saved() ? await existing().catch(() => null) : null;
    if (mine !== looks) return;
    if (!there) return say('Your agent can ask you to approve a payment that your rules do not allow. This device can show a notification when it does.', 'Notify me on this device');
    say('This device gets a notification when your agent asks you to approve a payment. Open this page once a month, or it ends.', 'Turn notifications off', true);
    const last = saved();
    // Renewed without a word, because the website forgets a device after 60 days, and a browser can change its address for notifications.
    const vaultNow = await now();
    if (mine !== looks) return;
    if (last.endpoint !== there.endpoint || last.vault !== vaultNow.vault || Date.now() - last.at > DAY) await send(true, there, vaultNow).catch(() => { if (mine === looks) say('The website could not renew the notifications for this device. Load this page again later.', 'Turn notifications off', true); });
  }
  button.onclick = () => {
    looks++; const off = on;
    // Asked right at the tap. An iPhone does not ask later.
    const asked = off ? null : Notification.requestPermission();
    return busy(off ? 'Turning notifications off...' : 'Turning notifications on...', async () => {
      try {
        if (off) {
          const s = await existing();
          // The browser's own "off" works also if the website is down. Then nothing can arrive here any more.
          if (s) { await send(false, s).catch(() => {}); await s.unsubscribe(); }
          localStorage.removeItem(name);
          return tell('Notifications are off on this device.');
        }
        if (await asked !== 'granted') return tell(`This device did not allow notifications. Everything else works. When your agent asks for a payment, ${INSTEAD}.`);
        await navigator.serviceWorker.register(policy ? policy.createScriptURL('/push-worker.js') : '/push-worker.js', { scope: '/', updateViaCache: 'none' });
        const { pushManager } = await navigator.serviceWorker.ready;
        const subscription = await existing() ?? await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: network.pushKey }).catch(() => { throw new Error('This browser could not turn notifications on. Try again later'); });
        await send(true, subscription);
        tell('Notifications are on for this device.');
      } finally { await show(); }
    });
  };
  return {
    show: () => { const mine = ++looks; return show(mine).catch(() => { if (mine === looks) say(`This page cannot say if notifications are on. When your agent asks for a payment, ${INSTEAD}.`); }); },
    /** Before the owner's key is made: on an iPhone it is better made in the app, which has a storage of its own. */
    beforeSetup() {
      if (!network.pushKey || !apple() || installed()) return;
      const p = document.createElement('p');
      p.id = 'phoneFirst'; p.className = 'soft';
      p.textContent = 'Do you want a notification when your agent asks for a payment? Then do this first: copy the link from your agent\'s computer, tap Share, then "Add to Home Screen", open the vault from its new icon, and put the link in there. The key is then made in the right place.';
      note.after(p);
    },
  };
}
