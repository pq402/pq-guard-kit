import { clean, fingerprint, fromBase64, lamports, sol, stateOf, toBase64, when } from '../src/net.mjs';
import { backupCode, bySite, LIMITS, ownerDevice, ownerFrom, seedFrom, whyAsked } from '../src/owner.mjs';
import { readAsk, readLink } from '../src/link.mjs';
import { limits as left } from '../src/vendor/guard.mjs';
import { hex, referenceOf } from '../src/x402.mjs';
import { readRequestLink } from '../src/phone.mjs';
import { phoneBox } from './phone-page.mjs';
import { sellersView } from './sellers.mjs';
import { walletPart } from './wallet.mjs';

const $ = (id) => document.getElementById(id), KEY = 'pq402-guard-kit/owner', UNWRITTEN = `${KEY}/unwritten`, views = ['none', 'limits', 'backup', 'vault', 'wallet'];
/** `quiet` is for what the page finds out by itself: it does not scroll the page while somebody reads or aims. */
const tell = (text, bad = false, quiet = false) => steady(() => { $('message').textContent = text; $('message').className = bad ? 'bad' : ''; $('message').setAttribute('role', bad ? 'alert' : 'status'); if (bad && !quiet) $('message').scrollIntoView({ block: 'center' }); });
let shown, turn = 0, working = false, asked = null, askedAt = 0;
/** A tap that was meant for something else does not count: `askedAt` starts anew whenever the buttons of a request came up or moved. */
const steady = (change) => { const at = () => $('approve').getBoundingClientRect().top, before = at(); change(); if (at() !== before) askedAt = Date.now(); };
/** After a change of view the button that was pressed is gone, so the keyboard and screen readers go on from the top. */
const view = (name) => { turn++; for (const v of views) $(v).hidden = v !== name; $('stopHere').hidden = ['none', 'vault'].includes(name) || Boolean(link) || !current?.rules.running || Boolean(localStorage.getItem(UNWRITTEN)); if (shown && shown !== name) $('title').focus(); shown = name; };
/** Some phones offer only a comma. */
const amount = (id) => lamports($(id).value.trim().replace(',', '.'));
const number = (lamportsValue) => sol(lamportsValue).replace(' SOL', '');
const restoring = () => `node src/cli.mjs owner restore ${network?.site ? `--site ${network.site}` : `--network ${network?.name ?? 'devnet'}`}`;
const site = location.origin, fromAddress = () => (readLink(location.href) ? location.href : null);
// A new link in the same tab changes the last part of the address, which does not load the page again.
addEventListener('hashchange', () => location.reload());
let link = fromAddress(), claim = readAsk(location.href), wanted = readRequestLink(location.href), seed, owner, device, phones, network, current, replacing = false, starting = false;

// Before 29 December, afternoon, the code had no ninth group.
const stored = () => { const code = localStorage.getItem(KEY); return code && (code.length === 71 ? Uint8Array.from(code.replaceAll('-', '').match(/../g), (h) => parseInt(h, 16)) : seedFrom(code)); };
const keep = (name, value) => { localStorage.setItem(name, value); if (localStorage.getItem(name) !== value) throw new Error('This browser does not keep the key. Turn off private browsing, or use another browser'); };
/** Called at the moment when something signed leaves this device. */
let carried = null;
/** The key is written down only once a setup has passed its checks, or once its vault was found. */
const use = (s, agent = null) => { seed = s; owner = ownerFrom(s); device = ownerDevice({ site, network, key: owner, agent, carry: (...signed) => { carried?.(); return bySite(site)(...signed); }, save: (hash) => { const there = stored(); if (there && backupCode(there) !== backupCode(s)) throw new Error('This browser has another owner\'s key by now, for example from a second tab. That key was not replaced. Load this page again'); keep(KEY, backupCode(s)); if (hash) keep(`${KEY}/agent`, toBase64(hash)); else localStorage.removeItem(`${KEY}/agent`); } }); };
const ask = (r, setup) => {
  // Left empty, the end date stays. After a restore this device doesn't know the agent's key, so the owner reads it off the other computer.
  $('days').required = setup; $('days').placeholder = setup ? '' : 'as it is now'; $('agentAsk').hidden = setup || device.knows(r); $('agent').required = !$('agentAsk').hidden; $('agent').value = '';
  $('payment').value = number(r?.maxPayment ?? LIMITS.payment); $('day').value = number(r?.maxDay ?? LIMITS.day); $('days').value = setup ? LIMITS.days : '';
  $('sign').textContent = setup ? "Make the owner's key and sign" : 'Sign the new limits'; $('intro').hidden = !setup; $('back').hidden = setup;
  view('limits');
};
/** Runs one action. Buttons are off meanwhile, so nothing is signed twice. */
async function busy(text, work) {
  const pressed = document.activeElement;
  turn++; working = true; if (over) close(); tell(text);
  for (const b of document.querySelectorAll('button')) b.disabled = true;
  try { await work(); } catch (error) { tell(error.siteDown && !link ? `${error.message}. Without this website: on another computer that you trust, type "${restoring()}" with your backup code, and add --direct to the owner's command, such as "owner stop --direct"` : error.message, true); } finally { working = false; for (const b of document.querySelectorAll('button')) b.disabled = false; paint(); }
  // A button that is switched off or gone loses the keyboard's place. It goes back there, or to the top if the button is gone.
  if (pressed?.matches('button') && [pressed, document.body].includes(document.activeElement)) (pressed.offsetParent ? pressed : $('title')).focus({ preventScroll: Boolean(pressed.offsetParent) });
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
  const facts = [['State', stateOf(r.running, l.ended)], ['In the vault', sol(current.balance - rent)], ['Per payment', sol(r.maxPayment)], ['In any 24 hours', sol(r.maxDay)], ['Can pay', r.listedOnly ? 'only the sellers on your list' : 'anybody'], ['Left right now', sol(r.running && !l.ended ? l.left : 0n)], ['Ends', when(r.end)], ['Vault', current.address], ["Agent's key", `${fingerprint(r.agent)}${device.knows(r) ? '' : ' (compare it with "status" on the agent\'s computer)'}`], ['Signatures', 'Falcon-512, both keys']];
  $('facts').replaceChildren(...facts.flatMap(([a, b]) => { const dt = document.createElement('dt'), dd = document.createElement('dd'); dt.textContent = a; dd.textContent = b; return [dt, dd]; }));
  $('restoreWith').textContent = restoring();
  $('stop').hidden = !r.running; $('resume').hidden = r.running;
  let state = r.running && l.ended ? 'The end date has passed. Your agent can pay nothing.' : r.running ? 'Your agent can pay, within these limits.' : 'Stopped. Your agent can pay nothing.';
  const say = () => { const text = state + (blind ? ' This page cannot see right now if your agent asks for a payment.' : ''); if ($('message').textContent !== text) tell(text); };
  lost = false; say(); view('vault');
  // Not waited for: the buttons, and Stop above all, must not wait for a list.
  const at = turn;
  lookup = requests(true).then((looked) => {
    if (looked === undefined || at !== turn) return;
    blind = !looked;
    // Whatever was said since then says more.
    if ($('message').className || !$('message').textContent.startsWith(state)) return;
    say(); if (looked && r.running) missing();
  });
  void phones.show(); wallet.shown();
  if (r.running && !l.ended) void sellers.nobody(current).then((text) => { if (text && at === turn && !$('message').className && $('message').textContent.startsWith(state)) { state = text; say(); } });
}
// Requests of the agent for what it cannot pay alone. They are read from Solana, not from the agent or the link. One is shown at a time, and it
// never changes under the finger: another comes only after an answer, or when this one is paid or has run out.
const DENIED = `${KEY}/denied`, APPROVED = `${KEY}/approved`, list = (name) => { try { return JSON.parse(localStorage.getItem(name)) ?? []; } catch { return []; } };
const remember = (name, entry) => { try { localStorage.setItem(name, JSON.stringify([...list(name), entry].slice(-50))); } catch { /* Only a warning depends on it. */ } };
// `denied` also holds in a browser that stores nothing. `spare`, `more` and `ahead` (Solana's clock before this device's, in seconds) belong to `asked`.
// `lost`: the vault can't be looked at. `blind`: the vault can, but the server doesn't list the requests. `over`: the card says how a request ended. `failed`: the request whose approval ended in an error.
// `named`: the request from the link was on screen, or there is no such link. `wanted`: the address of the one from the last notification, which a tap opened.
const denied = new Set();
let asking = 0, polling = false, misses = 0, lost = false, blind = false, over = false, overAt = 0, named = !claim && !wanted, failed = null, spare = 0n, more = 0, ahead = 0;
/** The look at the requests that `show` started. `missed`: the page has said that the request from the link is not there. */
let lookup, missed = false;
let rentOnce;
const rentNow = async () => (rentOnce ??= await device.chain.rent(432));
const seconds = () => Math.floor(Date.now() / 1000), minutes = (s) => { const [n, unit] = s < 5400 ? [Math.round(s / 60), 'minute'] : [Math.round(s / 3600), 'hour']; return `${n} ${unit}${n === 1 ? '' : 's'}`; };
const ago = (at) => (seconds() - at < 60 ? 'just now' : `${minutes(seconds() - at)} ago`);
const close = () => { asked = null; over = false; $('asked').hidden = true; $('askNews').textContent = ''; };
const line = (id, text) => { $(id).hidden = !text; $(id).textContent = text; };

/** What can change while a request is on screen. The amount, the address and what the agent says stay as they are. */
function paint() {
  if (!asked) return;
  const r = asked, open = Number(r.until) - seconds() - ahead, poor = spare < r.amount;
  // Its own request does not count: approving the same one again cannot pay it twice.
  const before = list(APPROVED).findLast((x) => x.to === r.recipient && x.amount === String(r.amount) && x.request !== r.address);
  steady(() => {
    line('askWarn', poor ? `The vault holds only ${sol(spare > 0n ? spare : 0n)}, so this cannot be paid now.` : !before ? '' : before.unsure ? `You tried to approve the same amount to the same address ${ago(before.at)}. That one may be paid too.` : `You approved the same amount to the same address ${ago(before.at)}. This is another request.`);
    $('askEnd').textContent = `${open < 1 ? 'The time to answer is over.' : open < 60 ? 'Less than a minute left to answer.' : `About ${minutes(open)} left to answer.`}${more ? ` ${more} more ${more === 1 ? 'request waits' : 'requests wait'} after this one.` : ''}`;
    if (working) return;
    // A button that is switched off loses the keyboard's place, so that goes to the card's title.
    if ((poor || open < 1) && document.activeElement === $('approve')) $('askTitle').focus({ preventScroll: true });
    $('approve').disabled = poor || open < 1;
  });
}
/** If the agent's own words in the link belong to this request. The request has their hash. */
const claimed = (r) => { try { return typeof claim?.resource === 'string' && hex(referenceOf(claim)) === hex(r.reason); } catch { return false; } };
/** Only after a look that worked. A failed one says nothing about the request. */
function missing() {
  if (named || missed) return;
  missed = true; tell(`The request from your ${wanted ? 'notification' : 'link'} is not open any more, or you denied it here, or it is not for this vault. ${asked ? 'The one below is another request.' : 'Nothing was paid from here.'}`);
}
/** Fills the card before `asked` changes, so that what is approved is always what is shown. */
function put(r, known, what) {
  const [digits, unit] = sol(r.amount).split(' '), b = document.createElement('b'), who = document.createElement('b'), mine = list(APPROVED).some((x) => x.to === r.recipient && !x.unsure);
  b.textContent = digits; $('askSum').replaceChildren(b, ` ${unit}`); $('askSum').style.setProperty('--n', digits.length);
  who.textContent = known ? 'an address that your agent paid before' : mine ? 'an address that you approved before' : known === null ? 'a new address' : 'this address';
  $('askWho').replaceChildren('To ', who, ':');
  line('askSeen', known || mine ? '' : known === null ? 'No earlier payment to it was found.' : 'This page could not check if the address is new.');
  // In groups of four, to compare by eye. The text itself has no spaces.
  $('askTo').replaceChildren(...r.recipient.match(/.{1,4}/g).map((x) => { const part = document.createElement('span'); part.textContent = x; return part; }));
  $('askWhy').textContent = whyAsked(what);
  const its = claimed(r), found = its || r.address === wanted;
  // The server was behind when the page said that this one is not there.
  if (found && missed) { missed = false; if (/^The request from your /.test($('message').textContent)) tell(''); }
  line('askFor', found || named ? '' : `This is not the request from the ${wanted ? 'notification' : 'link'} that you opened. That one is not open any more, or you denied it here, or it is not for this vault.`);
  if (its) {
    const said = document.createElement('q'), full = clean(claim.resource);
    said.textContent = full.length > 120 ? `${full.slice(0, 120)} ... (shortened)` : full;
    $('askFor').hidden = false; $('askFor').replaceChildren('Your agent says that it is for ', said, '. Nobody has checked that.');
  }
  $('askTitle').textContent = 'Your agent asks to pay'; $('askAnswer').hidden = false; $('askClose').hidden = true;
  asked = r; over = false; named ||= found; $('asked').hidden = false; askedAt = Date.now(); paint();
  $('askNews').textContent = `Your agent asks to pay ${sol(r.amount)}. Approve or deny it on this page.`;
}
/** The request on screen can't be answered any more. It stays there and says why, until it is closed. After half a minute the next one can take its place. */
function end(title) {
  const inside = $('asked').contains(document.activeElement);
  asked = null; over = true; overAt = Date.now(); $('askTitle').textContent = title; $('askAnswer').hidden = true; $('askWarn').hidden = true; $('askClose').hidden = false; $('askNews').textContent = title;
  if (inside) $('askTitle').focus({ preventScroll: true });
}
/** Returns if it could look, and nothing if something else came in between. `first` is from `show`, which has just read the vault. */
async function requests(first = false) {
  const mine = ++asking, at = turn, late = () => mine !== asking || at !== turn;
  try {
    if (!current?.rules.running) { close(); return true; }
    const open = (await device.requests()).filter((r) => !denied.has(r.address) && !list(DENIED).includes(r.address));
    if (late()) return;
    misses = 0;
    if (blind && !first) { await show(); return true; }
    if (asked && list(DENIED).includes(asked.address)) close();
    if (asked && asked.address === wanted) named = true;
    // The owner tapped a notification, so that request may take the place of the one on screen. `put` makes the buttons wait a moment then.
    const tapped = wanted && !named ? open.find((r) => r.address === wanted) : null;
    if (asked && !tapped) {
      const r = asked, [{ clock, request }, vault, rent] = await Promise.all([device.chain.request(r.address), device.read(), rentNow()]);
      if (late()) return;
      // Stopped from another device.
      if (!first && vault && !vault.rules.running) { await show(); return true; }
      if (request?.paid || r.until < clock) {
        end(request?.paid ? 'This request was paid' : request ? 'Time ran out. Nothing was paid.' : 'This request is closed');
        // The balance, and an error about this request, are out of date by now.
        if (!first && (!$('message').className || failed === r.address)) await show();
        return true;
      }
      // A server that does not show it yet, or no longer, says nothing as long as its time is not over.
      if (vault) spare = vault.balance - rent;
      ahead = Number(clock) - seconds(); more = open.filter((x) => x.address !== r.address).length; paint();
      return true;
    }
    // A finger can still be on its way to the button of the request that ended.
    if (over && !tapped && Date.now() - overAt < 30_000) return true;
    const next = open.find((r) => r.address === wanted) ?? open.find(claimed) ?? open[0];
    if (!next) return true;
    const [vault, rent, known, clock, what] = await Promise.all([device.read().catch(() => null), rentNow().catch(() => 0n), device.chain.recipient(current.address, next.recipient).catch(() => undefined), device.chain.clock().catch(() => BigInt(seconds())), device.about(next).catch(() => null)]);
    if (late()) return;
    spare = (vault ?? current).balance - rent; ahead = Number(clock) - seconds(); more = open.length - 1;
    // The record of an address can also exist without a payment.
    put(next, known === undefined ? undefined : known && known.window.newest > 0n ? known : null, what);
    return true;
  } catch (error) {
    if (late()) return;
    if (++misses > 1 && !first) { if (error.offline) away(); else if (!blind) await refresh(); }
    return false;
  }
}
/** Says what was done, and again if another request takes the place, so that nobody takes that one for the same. */
async function thenNext(said, done, looking) {
  const mine = turn; tell(said); await looking;
  if (asked && mine === turn && $('message').textContent === said) tell(`${done} The one below is another request.`);
}
/** A notification was tapped while this page is open. In another view its request waits until the owner is back at the vault. */
async function fromNotification(address) {
  wanted = address; named = missed = false;
  if (!working && shown === 'vault' && await requests() && !$('message').className) missing();
}
const early = () => Date.now() - askedAt < 700;
$('askClose').onclick = () => { if (Date.now() - overAt < 700) return; close(); $('title').focus(); return requests(); };
$('deny').onclick = async () => {
  if (early() || !asked) return;
  denied.add(asked.address); remember(DENIED, asked.address); failed = null; close();
  $('title').focus(); await thenNext('Denied. Nothing was signed, and the request runs out by itself.', 'Denied. Nothing was signed.', requests());
};
$('approve').onclick = () => !early() && asked && busy('Approving. This can take a minute or more. Keep this page open.', async () => {
  const r = asked, entry = { to: r.recipient, amount: String(r.amount), request: r.address }; let sent = false;
  $('approve').textContent = 'Approving...'; $('approve').classList.add('busy');
  carried = () => { sent = true; tell('Signed on this device. Waiting for Solana. This can take a minute or more. Keep this page open.'); };
  try {
    const now = await device.approve(r.body), paid = `Paid ${sol(r.amount)}. You signed it with your Falcon-512 key, and the vault program on Solana checked the signature.`;
    remember(APPROVED, { ...entry, at: seconds() }); failed = null; close();
    if (await after(now, `You approved ${sol(r.amount)}.`)) void thenNext(`${paid} Your limits are as before.`, paid, lookup);
    $('title').focus();
  } catch (error) {
    failed = r.address;
    // Something else that was signed went first, for example an open send. Then this approval is worth nothing, and nobody has to wait for it.
    if (error.unused) throw error;
    if (sent) remember(APPROVED, { ...entry, at: seconds(), unsure: true });
    // Without `siteDown`: how to do without this website matters for a stop, and this page says it below.
    throw new Error(!error.offline ? sent ? `${error.message.replace(/\.$/, '')}. You can approve this same request again: it is paid once at most` : error.message : sent ? 'The connection was lost after you signed, so this can still be paid. This page keeps looking. You can also approve this same request again: it is paid once at most' : 'No connection to Solana. Nothing was signed, and nothing was paid. Try again in a minute', { cause: error });
  } finally { carried = null; $('approve').textContent = 'Approve and pay once'; $('approve').classList.remove('busy'); }
});
setInterval(async () => {
  if (document.hidden || working || polling || shown !== 'vault') return;
  polling = true; paint();
  // A look that takes long is not started again and again.
  try { await lookup; if (!working && shown === 'vault') await (lost ? refresh() : requests()); } finally { polling = false; }
}, 6000);

/** After an action that worked. If the vault cannot be shown then, that must not look like a reason to do it again. */
const after = async (now, done) => { try { await show(now); return true; } catch { tell(`${done} That is done, so do not repeat it. This page cannot show the vault right now. Load it again in a minute.`); } };
/** A tab can be open for days, and another device can start or stop the vault meanwhile. The buttons stay on, so that a stop never waits for this. */
const refresh = async () => { if (document.hidden || working || shown !== 'vault' || ($('message').className && !lost)) return; const mine = turn + 1; try { await show(); } catch { if (mine === turn) away(); } };
/** Said once, and never in place of an error that says what to do. The page goes on looking by itself, see the end of `requests`. */
const away = () => { if ($('message').className) return; if (!lost) tell('This page cannot look at the vault right now, so what it shows can be old. It keeps trying.', true, true); lost = true; };
addEventListener('visibilitychange', () => { askedAt = Date.now(); return refresh(); }); addEventListener('online', refresh); addEventListener('pageshow', (event) => { if (event.persisted) refresh(); });
const backup = () => { $('host').textContent = location.host; $('codeOut').textContent = backupCode(seed); view('backup'); };

// The views that make or fill their own parts of the page.
const wallet = walletPart({ $, tell, busy, view, show, after, KEY, site, network: () => network, device: () => device, key: () => owner, vault: () => current, working: () => working });
const sellers = sellersView({ $, views, view, tell, busy, show, device: () => device, restoring });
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
$('stopHere').onclick = () => $('stop').click();
$('resume').onclick = () => busy('Signing...', async () => after(await device.resume(), 'Your agent can pay again.'));
// For an owner who typed this page's address instead of following a link. A link for another page is the sign of a false one.
$('paste').onsubmit = (event) => { event.preventDefault(); const text = $('pasted').value.trim();
  if (!readLink(text)) return tell('This link is not complete. Copy all of it.', true);
  if (!text.startsWith(`${site}/#`)) return tell(`This link is for another page, not for ${location.host}. If you did not choose that page yourself, do not open it: the agent's computer may be in the wrong hands`, true);
  location.hash = text.slice(text.indexOf('#')); };
$('showRestore').onclick = () => { $('restore').hidden = false; $('code').focus(); };
$('restore').onsubmit = (event) => { event.preventDefault(); busy('Looking for the vault...', async () => { const s = seedFrom($('code').value), had = localStorage.getItem(KEY);
  const last = [device, seed, owner]; use(s);
  if (!(await device.read())) { [device, seed, owner] = last; throw new Error('The backup code has no typing mistake, but no vault on this network belongs to it. Nothing was saved'); }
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
  if (location.hash && !link && !claim && !wanted) return tell('This link is not complete. Copy all of it.', true);
  network = await (await fetch('/network.json')).json();
  phones = phoneBox({ network, site, name: `${KEY}/phone`, place: $('showCode'), note: $('intro'), tell, busy, now: async () => ({ key: owner, vault: await device.address(), clock: device.chain.clock }),
    onTap: fromNotification });
  // The key belongs to one address. Under a second name of the same site, it would be out of reach later.
  if (network.site && network.site !== site) return tell(`This page belongs at ${network.site}. Open it there.`, true);
  // Asks the browser not to delete the key when space runs low. It may say no, and Safari's seven days are another matter.
  navigator.storage?.persist?.().catch(() => {});
  $('newCommand').textContent += network.site ? ` --site ${network.site}` : network.name === 'devnet' ? ' --network devnet' : '';
  $('trial').hidden = Boolean(network.site);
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
  if (link) { current = null; tell(''); phones.beforeSetup(); return ask(null, true); }
  // The page was loaded again before the owner saw the code, or before they said that they have it.
  if (current?.rules.agent.some((x) => x) && localStorage.getItem(UNWRITTEN)) { tell('Your limits are signed. One thing is left.'); return backup(); }
  if (claim || wanted) history.replaceState(null, '', '/');
  if (known) return show();
  tell(''); view('none');
}
