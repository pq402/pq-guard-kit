import { fingerprint, fromBase64, lamports, sol, stateOf, toBase64, when } from '../src/net.mjs';
import { backupCode, LIMITS, ownerDevice, ownerFrom, seedFrom } from '../src/owner.mjs';
import { readLink } from '../src/link.mjs';
import { limits as left } from '../src/vendor/guard.mjs';

const $ = (id) => document.getElementById(id), KEY = 'pq402-guard-kit/owner', UNWRITTEN = `${KEY}/unwritten`, views = ['none', 'limits', 'backup', 'vault'];
const tell = (text, bad = false) => { $('message').textContent = text; $('message').className = bad ? 'bad' : ''; $('message').setAttribute('role', bad ? 'alert' : 'status'); if (bad) $('message').scrollIntoView({ block: 'center' }); };
let shown, turn = 0, working = false;
/** After a change of view the button that was pressed is gone, so the keyboard and screen readers go on from the top. */
const view = (name) => { turn++; for (const v of views) $(v).hidden = v !== name; if (shown && shown !== name) $('title').focus(); shown = name; };
/** Some phones offer only a comma. */
const amount = (id) => lamports($(id).value.trim().replace(',', '.'));
const number = (lamportsValue) => sol(lamportsValue).replace(' SOL', '');
const restoring = () => `node src/cli.mjs owner restore ${network?.site ? `--site ${network.site}` : `--network ${network?.name ?? 'devnet'}`}`;
const site = location.origin, fromAddress = () => (readLink(location.href) ? location.href : null);
// A new link in the same tab changes the last part of the address, which does not load the page again.
addEventListener('hashchange', () => location.reload());
let link = fromAddress(), seed, device, network, current, replacing = false, starting = false;

// Before 29 December, afternoon, the code had no ninth group.
const stored = () => { const code = localStorage.getItem(KEY); return code && (code.length === 71 ? Uint8Array.from(code.replaceAll('-', '').match(/../g), (h) => parseInt(h, 16)) : seedFrom(code)); };
const keep = (name, value) => { localStorage.setItem(name, value); if (localStorage.getItem(name) !== value) throw new Error('This browser does not keep the key. Turn off private browsing, or use another browser'); };
/** The key is written down only once a setup has passed its checks, or once its vault was found. */
const use = (s, agent = null) => { seed = s; device = ownerDevice({ site, network, key: ownerFrom(s), agent, save: (hash) => { const there = stored(); if (there && backupCode(there) !== backupCode(s)) throw new Error('This browser has another owner\'s key by now, for example from a second tab. That key was not replaced. Load this page again'); keep(KEY, backupCode(s)); if (hash) keep(`${KEY}/agent`, toBase64(hash)); else localStorage.removeItem(`${KEY}/agent`); } }); };
const ask = (r, setup) => {
  // Left empty, the end date stays. After a restore this device doesn't know the agent's key, so the owner reads it off the other computer.
  $('days').required = setup; $('days').placeholder = setup ? '' : 'as it is now'; $('agentAsk').hidden = setup || device.knows(r); $('agent').required = !$('agentAsk').hidden; $('agent').value = '';
  $('payment').value = number(r?.maxPayment ?? LIMITS.payment); $('day').value = number(r?.maxDay ?? LIMITS.day); $('days').value = setup ? LIMITS.days : '';
  $('sign').textContent = setup ? "Make the owner's key and sign" : 'Sign the new limits'; $('intro').hidden = !setup; $('back').hidden = setup;
  view('limits');
};
/** Runs one action. Buttons are off meanwhile, so nothing is signed twice. */
async function busy(text, work) {
  turn++; working = true; tell(text);
  for (const b of document.querySelectorAll('button')) b.disabled = true;
  try { await work(); } catch (error) { tell(error.siteDown && !link ? `${error.message}. Without this website: on another computer that you trust, type "${restoring()}" with your backup code, and add --direct to the owner's command, such as "owner stop --direct"` : error.message, true); } finally { working = false; for (const b of document.querySelectorAll('button')) b.disabled = false; }
}
/** `now` is the vault as an action left it. Without it, the vault is looked up. */
async function show(now) {
  const mine = ++turn, found = now ?? await device.look();
  // The owner did something else meanwhile, which says more than this look.
  if (mine !== turn) return;
  current = found;
  if (!current) { tell('This browser has an owner\'s key, but the key has no vault yet. Open a new link from your agent\'s computer.'); $('noKey').hidden = true; view('none'); return; }
  const r = current.rules, rent = await device.chain.rent(432), l = left(current, null, await device.chain.clock(), current.balance, rent);
  if (mine !== turn) return;
  const facts = [['State', stateOf(r.running, l.ended)], ['In the vault', sol(current.balance - rent)], ['Per payment', sol(r.maxPayment)], ['In any 24 hours', sol(r.maxDay)], ['Left right now', sol(r.running && !l.ended ? l.left : 0n)], ['Ends', when(r.end)], ['Vault', current.address], ["Agent's key", `${fingerprint(r.agent)}${device.knows(r) ? '' : ' (compare it with "status" on the agent\'s computer)'}`]];
  $('facts').replaceChildren(...facts.flatMap(([a, b]) => { const dt = document.createElement('dt'), dd = document.createElement('dd'); dt.textContent = a; dd.textContent = b; return [dt, dd]; }));
  $('restoreWith').textContent = restoring();
  $('stop').hidden = !r.running; $('resume').hidden = r.running;
  tell(r.running && l.ended ? 'The end date has passed. Your agent can pay nothing.' : r.running ? 'Your agent can pay, within these limits.' : 'Stopped. Your agent can pay nothing.');
  view('vault');
}
/** After an action that worked. If the vault cannot be shown then, that must not look like a reason to do it again. */
const after = async (now, done) => { try { await show(now); } catch { tell(`${done} That is done, so do not repeat it. This page cannot show the vault right now. Load it again in a minute.`); } };
/** A tab can be open for days, and another device can start or stop the vault meanwhile. The buttons stay on, so that a stop never waits for this. */
const refresh = async () => { if (document.hidden || working || shown !== 'vault' || $('message').className) return; const mine = turn + 1; try { await show(); } catch { if (mine === turn) tell('This page cannot look at the vault right now, so what it shows can be old. Load it again in a minute.', true); } };
addEventListener('visibilitychange', refresh); addEventListener('pageshow', (event) => { if (event.persisted) refresh(); });
const backup = () => { $('host').textContent = location.host; $('codeOut').textContent = backupCode(seed); view('backup'); };

$('limits').onsubmit = (event) => {
  event.preventDefault();
  busy('Working...', async () => {
    const wanted = { payment: amount('payment'), day: amount('day'), days: $('days').value.trim() === '' ? undefined : Number($('days').value) };
    if (current && !link) { tell('Signing...'); const now = await device.setLimits(wanted, $('agentAsk').hidden ? undefined : $('agent').value); return after(now, 'Your new limits are signed.'); }
    if (!device) { use(crypto.getRandomValues(new Uint8Array(32))); keep(UNWRITTEN, '1'); }
    const now = await device.setUp(link, wanted, { say: tell, replace: replacing, start: starting });
    history.replaceState(null, '', '/');
    link = null;
    if (current && !localStorage.getItem(UNWRITTEN)) return after(now, 'Your limits are signed.');
    current = now;
    tell('Your limits are signed. One thing is left.');
    backup();
  });
};
$('saved').onclick = () => { localStorage.removeItem(UNWRITTEN); return busy('Loading...', show); };
$('showCode').onclick = backup;
$('back').onclick = () => busy('Loading...', show);
$('change').onclick = () => ask(current.rules, false);
$('stop').onclick = () => busy('Stopping...', async () => after(await device.stop(), 'Your agent is stopped.'));
$('resume').onclick = () => busy('Signing...', async () => after(await device.resume(), 'Your agent can pay again.'));
// For an owner who typed this page's address instead of following a link. A link for another page is the sign of a false one.
$('paste').onsubmit = (event) => { event.preventDefault(); const text = $('pasted').value.trim();
  if (!readLink(text)) return tell('This link is not complete. Copy all of it.', true);
  if (!text.startsWith(`${site}/#`)) return tell(`This link is for another page, not for ${location.host}. If you did not choose that page yourself, do not open it: the agent's computer may be in the wrong hands`, true);
  location.hash = text.slice(text.indexOf('#')); };
$('showRestore').onclick = () => { $('restore').hidden = false; $('code').focus(); };
$('restore').onsubmit = (event) => { event.preventDefault(); busy('Looking for the vault...', async () => { const s = seedFrom($('code').value), had = localStorage.getItem(KEY);
  const last = [device, seed]; use(s);
  if (!(await device.read())) { [device, seed] = last; throw new Error('The backup code has no typing mistake, but no vault on this network belongs to it. Nothing was saved'); }
  // A key without a vault, from a setup that failed. A vault may still be made for it, so it is kept aside.
  if (had && had !== backupCode(s)) keep(`${KEY}/unused-${Date.now()}`, had);
  keep(KEY, backupCode(s)); localStorage.removeItem(`${KEY}/agent`); localStorage.removeItem(UNWRITTEN); await show(); }); };

$('again').onclick = () => location.reload();
let ready = false;
await busy('Loading...', async () => {
  await start(); ready = true;
});
// The first look failed, so there is nothing to press yet, not even Stop.
$('again').hidden = ready;
if (!ready) tell(`This page could not finish loading, so it cannot show if an agent can pay. Nothing was changed. Try again in a minute. (${$('message').textContent})`, true);

async function start() {
  if (location.hash && !link) return tell('This link is not complete. Copy all of it.', true);
  network = await (await fetch('/network.json')).json();
  // The key belongs to one address. Under a second name of the same site, it would be out of reach later.
  if (network.site && network.site !== site) return tell(`This page belongs at ${network.site}. Open it there.`, true);
  // Asks the browser not to delete the key when space runs low. It may say no, and Safari's seven days are another matter.
  navigator.storage?.persist?.().catch(() => {});
  $('newCommand').textContent += network.site ? ` --site ${network.site}` : network.name === 'devnet' ? ' --network devnet' : '';
  const known = stored();
  const agent = localStorage.getItem(`${KEY}/agent`);
  if (known) { use(known, agent && fromBase64(agent)); current = await device.read(); }
  if (link && current?.rules.agent.some((x) => x)) {
    const { rules } = current, other = !rules.agent.every((x, i) => x === readLink(link).agentHash[i]);
    replacing = other; starting = !rules.running;
    ask(rules, true);
    // The button says everything that it does.
    $('sign').textContent = `${other ? "Replace the agent's key" : 'Sign these limits'}${starting ? ' and start the vault again' : ''}`;
    $('intro').textContent = `${other ? 'You have a vault. This link puts a new agent key in charge of it, and the old one can do nothing from then on. ' : "You have a vault, and this link's agent key is in charge of it already. "}${starting ? 'The vault is stopped. This lets the agent pay again. ' : ''}Go on if you typed "new" on your agent's computer just now. If somebody sent you this link, close this page.`;
    return tell(starting ? 'Start the vault again?' : other ? "Replace the agent's key?" : 'Sign new limits?');
  }
  if (link) { current = null; tell(''); return ask(null, true); }
  // The page was loaded again before the owner saw the code, or before they said that they have it.
  if (current?.rules.agent.some((x) => x) && localStorage.getItem(UNWRITTEN)) { tell('Your limits are signed. One thing is left.'); return backup(); }
  if (known) return show();
  tell(''); view('none');
}
