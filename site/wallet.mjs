// Send, receive and the list of what happened. The page (page.mjs) gives it the owner's device and calls `shown` whenever the vault is on screen.
/*! The QR code is drawn with "QRCode for JavaScript", Copyright (c) 2009 Kazuhiko Arase, http://www.d-project.com/, MIT license: http://www.opensource.org/licenses/mit-license.php. From qrcode-terminal 0.12.0, Apache License 2.0. "QR Code" is a registered trademark of DENSO WAVE INCORPORATED. */
import QRCode from 'qrcode-terminal/vendor/QRCode/index.js';
import { history } from '../src/history.mjs';
import { lamports, sol, when } from '../src/net.mjs';
import { addressFrom, canTake, outcome, planSend, send } from '../src/send.mjs';

const short = (a) => `${a.slice(0, 5)}...${a.slice(-5)}`;
/** In groups of four, to compare by eye. The text itself has no spaces, so copying it gives the address. */
const grouped = (a) => a.match(/.{1,4}/g).map((x) => { const s = document.createElement('span'); s.textContent = x; return s; });

/** Black squares on white, as one SVG path, with the empty edge that readers need. */
export function qrPath(text) {
  const MEDIUM = 0, code = new QRCode(-1, MEDIUM); code.addData(text); code.make();
  const n = code.getModuleCount(); let d = '';
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (code.isDark(y, x)) d += `M${x + 4} ${y + 4}h1v1h-1z`;
  return { size: n + 8, d };
}

const WORDS = {
  paid: 'Paid by your agent', approved: 'Approved by you', sent: 'Sent by you', emptied: 'Emptied by you', received: 'Received', stopped: 'Stopped', started: 'Started again',
  // The switch for the list signs all the rules again. Only the one before shows that nothing else changed.
  limits: (e, before) => (e.counter === 0n ? 'Limits set' : before && before.listedOnly !== e.rules.listedOnly ? `"Pay only these sellers" turned ${e.rules.listedOnly ? 'on' : 'off'}` : 'Limits changed'), listed: (e) => ['Taken off your list', 'Put on your list', 'Blocked'][e.status] ?? 'Your list changed',
};

export function walletPart({ $, tell, busy, view, show, after, KEY, site, network, device, key, vault, working }) {
  let plan = null, planAt = 0, whole = null, polling = false, settled = '', onScreen = null;
  const place = () => `${KEY}/sending/${vault().address}`;
  // One vault, one open send. It is in the browser's storage, so it also holds after a reload and for a second tab. That tab can have settled the
  // send and begun another one meanwhile, so only the record that is meant is ever cleared.
  const store = {
    get: () => JSON.parse(localStorage.getItem(place())), clear: (record) => { if (store.get()?.data === record.data) localStorage.removeItem(place()); },
    set: (record) => { const text = JSON.stringify(record); localStorage.setItem(place(), text); if (localStorage.getItem(place()) !== text) throw new Error('This browser does not store anything, so nothing was sent'); },
  };
  const parts = ['sendForm', 'confirm', 'unsettled', 'receiving'];
  const part = (name) => {
    view('wallet'); for (const p of parts) $(p).hidden = p !== name; $(`${name}Title`).focus();
  };
  const home = () => busy('Loading...', show);
  $('walletBack').onclick = home;

  // Send, step 1
  const form = async (text = '') => {
    if (store.get()) return unsettled();
    plan = null; $('sendAmount').value = ''; $('sendTo').value = ''; whole = null; $('sendAll').textContent = 'Everything that can be taken';
    part('sendForm'); tell(text);
    const { most, stays } = await canTake(device().chain, vault().address).catch(() => ({}));
    $('sendMost').textContent = most === undefined ? '' : `You can send ${sol(most)} at most. ${sol(stays)} has to stay, because Solana asks for it.`;
  };
  $('send').onclick = () => { settled = ''; return busy('Loading...', form); };
  $('sendAll').onclick = () => busy('Loading...', async () => {
    const { most } = await canTake(device().chain, vault().address);
    whole = sol(most).replace(' SOL', ''); $('sendAmount').value = whole;
    tell(vault().rules.running ? 'That is everything. If your agent pays before you sign, this send stops and nothing moves. To rule that out, stop all payments first.' : 'That is everything.');
  });
  // A secret that was pasted here by mistake must not stay on the screen, so it is judged before it gets into the field.
  for (const kind of ['paste', 'drop']) {
    const judge = (id, check) => $(id).addEventListener(kind, (event) => {
      try { check((event.clipboardData ?? event.dataTransfer).getData('text')); } catch (error) { event.preventDefault(); $(id).value = ''; tell(error.message, true); }
    });
    judge('sendTo', addressFrom); judge('sendAmount', (text) => amountFrom(text));
  }
  function amountFrom(text) { try { return lamports(text.trim().replace(',', '.')); } catch { throw new Error('That is not an amount of SOL, such as 0.05'); } }
  $('sendForm').onsubmit = (event) => {
    event.preventDefault();
    busy('Checking the address...', async () => {
      const wrong = (id, error) => { $(id).value = ''; queueMicrotask(() => $(id).focus({ preventScroll: true })); throw error; };
      let to, amount;
      try { amount = $('sendAmount').value === whole ? null : amountFrom($('sendAmount').value); } catch (error) { wrong('sendAmount', error); }
      try { to = addressFrom($('sendTo').value); } catch (error) { wrong('sendTo', error); }
      plan = await planSend(device().chain, { vault: vault().address, to, amount, feeWallet: network().feeWallet });
      $('confirmSum').textContent = sol(plan.amount); $('confirmTo').replaceChildren(...grouped(plan.to));
      $('confirmEmpty').hidden = !plan.empty; $('confirmSend').textContent = `Sign and send ${sol(plan.amount)}`;
      part('confirm'); planAt = Date.now(); tell('Nothing is signed yet. Check the amount and the address.');
    });
  };
  // Step 2. The first tap can be a double one, so a second just after it does not count.
  $('confirmChange').onclick = () => { const { to, amount } = plan; plan = null; part('sendForm'); $('sendTo').value = to; whole = null; $('sendAmount').value = sol(amount).replace(' SOL', ''); tell('Nothing was signed.'); };
  $('confirmSend').onclick = () => plan && Date.now() - planAt > 700 && busy('Signing and sending. This can take a minute...', async () => {
    const p = plan; plan = null;
    let r;
    // Thrown only while nothing has left this device. The form starts anew, for the amounts can have changed.
    try { r = await send({ network: network(), site, key: key(), vault: vault().address, plan: p, store }); } catch (error) { await form(); throw error; }
    await ended(r, p);
  });
  async function ended({ state, vault: now, reason, record }, { to, amount }) {
    const what = `${sol(amount)} to ${short(to)}`;
    if (state === 'sent') { await after(now, `Sent ${what}.`); if (!$('message').className) tell(`Sent ${what}.`); return; }
    if (state === 'not') return form(`${reason ? `${reason}. ` : ''}The send of ${what} did not go through and can't any more. Nothing left the vault for it.`);
    unsettled(state, reason, record);
  }

  // A send whose end is not known
  function unsettled(state = 'open', reason = '', r = store.get()) {
    const gone = state === 'unknown'; onScreen = r;
    $('unsettledSum').textContent = sol(r.amount); $('unsettledTo').replaceChildren(...grouped(r.to));
    $('unsettledWhy').textContent = gone ? 'Your signature is used up, so this send can\'t happen any more if it has not happened yet. But the Solana server does not show how it ended. Look at the balance of that address before you send anything again.'
      : `Do not send it again. It can still go through until about ${when(r.until)}. This page keeps looking and tells you how it ended.`;
    $('unsettledDone').hidden = !gone; part('unsettled'); tell(`${reason ? `${reason}. ` : ''}It is not known yet whether your send went through.`);
  }
  /** The line on the vault page about a send that was open. An approval, a stop or new limits use the same number of the vault, so they can have ended it. */
  const sayOpen = (state = 'open') => {
    const r = store.get(), text = !r ? settled : state === 'unknown' ? `The Solana server does not show how your send of ${sol(r.amount)} to ${short(r.to)} ended. "Send" shows what you can do.` : `Your send of ${sol(r.amount)} to ${short(r.to)} is not settled yet. Do not send it again. "Send" shows how it stands.`;
    $('sendOpen').hidden = !text; if ($('sendOpen').textContent !== text) $('sendOpen').textContent = text;
  };
  async function settle() {
    const r = store.get(), state = r && await outcome(device().chain, r).catch(() => null);
    if (!state || working() || $('sendOpen').offsetParent === null || store.get()?.data !== r.data) return;
    if (state === 'sent' || state === 'not') { store.clear(r); settled = `Your send of ${sol(r.amount)} to ${short(r.to)} ${state === 'sent' ? 'went through.' : "did not go through and can't any more. Nothing left the vault for it."}`; }
    sayOpen(state);
    // What the page shows of the vault is older than the send.
    if (state !== 'sent' || vault().counter > BigInt(r.counter)) return;
    const { textContent: said, className } = $('message');
    await show().catch(() => {});
    // An error that was there is still news.
    if (className && !$('message').className && !working()) tell(said, true, true);
  }
  async function look() {
    const r = store.get();
    // Another tab found out, and can have begun the next one.
    if (r?.data !== onScreen.data) return r ? unsettled() : home();
    const state = await outcome(device().chain, r);
    if (state === 'sent' || state === 'not') store.clear(r);
    await ended({ state, record: r }, r);
  }
  $('unsettledLook').onclick = () => busy('Looking...', look);
  $('unsettledDone').onclick = () => { store.clear(onScreen); home(); };
  setInterval(async () => {
    if (document.hidden || working() || polling) return;
    if ($('sendOpen').offsetParent !== null && store.get()) { polling = true; try { await settle(); } finally { polling = false; } return; }
    if ($('unsettled').offsetParent === null || !$('unsettledDone').hidden) return;
    polling = true;
    // Quiet as long as nothing is new, so that a screen reader does not say the same again and again.
    try { const r = store.get(), state = r?.data === onScreen.data ? await outcome(device().chain, r) : null; if (state !== 'open' && !working() && $('unsettled').offsetParent !== null) await busy('Looking...', look); } catch { /* Looks again in a moment. */ } finally { polling = false; }
  }, 6000);

  // Receive. The address is computed on this device from the owner's key and does not come from a server.
  $('receive').onclick = () => busy('Loading...', async () => {
    const address = await device().address(), { size, d } = qrPath(address), svg = $('qr');
    svg.setAttribute('viewBox', `0 0 ${size} ${size}`); svg.querySelector('path').setAttribute('d', d);
    $('receiveAddress').replaceChildren(...grouped(address)); part('receiving'); tell('');
  });
  $('copy').onclick = async () => {
    const address = $('receiveAddress').textContent;
    try { await navigator.clipboard.writeText(address); tell('The address is copied.'); } catch { getSelection().selectAllChildren($('receiveAddress')); tell('This browser did not let the page copy. The address is selected, so you can copy it yourself.'); }
  };

  // Activity. It is read only when it comes into view, one question at a time, and it gives way to everything else.
  let known = new Map(), of = null, reading = false, again = false, seen = false;
  const row = (e, i, list) => {
    const li = document.createElement('li'), add = (tag, text, name) => { const x = document.createElement(tag); x.textContent = text; if (name) x.className = name; li.append(x); return x; };
    const word = WORDS[e.kind], money = 'paid approved sent emptied received'.includes(e.kind);
    add('b', typeof word === 'function' ? word(e, list.slice(i + 1).find((x) => x.kind === 'limits')?.rules) : word);
    add('span', !money ? '' : e.amount === null ? 'amount not shown' : `${e.kind === 'received' ? '+' : '\u2212'}${sol(e.amount)}`, 'sum');
    const more = e.kind === 'limits' ? `${sol(e.rules.maxPayment)} per payment, ${sol(e.rules.maxDay)} in 24 hours${e.rules.listedOnly ? ', only the sellers on your list' : ''}${e.rules.running ? '' : ', stopped'}` : e.who ? `${e.kind === 'received' ? 'from' : money ? 'to' : ''} ${short(e.who)}`.trim() : '';
    if (more) add('span', more, 'soft wide');
    const time = add('time', e.time === null ? 'time not known' : when(e.time), 'soft wide'); if (e.time !== null) time.dateTime = new Date(e.time * 1000).toISOString();
    return li;
  };
  async function activity() {
    if (reading) { again = true; return; }
    if (!vault() || working() || $('activity').offsetParent === null) return;
    reading = true; again = false; $('eventsAgain').hidden = true;
    const mine = vault().address;
    if (of !== mine) { of = mine; known = new Map(); $('events').replaceChildren(); $('eventsNote').textContent = 'Loading...'; }
    try {
      const { list, crumbs, failed, cut, halted } = await history({ url: device().chain.url, program: device().chain.program, vault: mine, known, halt: () => working() || document.hidden });
      if (of !== mine || halted) return;
      // An old complete list says more than a new one with gaps.
      if (!failed || list.length >= $('events').childElementCount) $('events').replaceChildren(...list.map(row));
      const any = $('events').childElementCount;
      const note = [failed ? (any ? 'The Solana server does not answer everything right now, so this list can have gaps or be old.' : 'The Solana server does not show this list right now. The vault itself is not affected.') : any || cut ? '' : 'Nothing has happened yet.',
        crumbs ? `${crumbs} tiny ${crumbs === 1 ? 'amount' : 'amounts'} that came in ${crumbs === 1 ? 'is' : 'are'} not listed.` : '', cut && !failed ? 'Older things are not listed.' : ''].filter(Boolean).join(' ');
      if ($('eventsNote').textContent !== note) $('eventsNote').textContent = note;
      $('eventsAgain').hidden = !failed;
    } finally { reading = false; if (again) activity(); }
  }
  $('eventsAgain').onclick = () => { $('eventsNote').textContent = 'Loading...'; activity(); };
  new IntersectionObserver((all) => { seen = all.at(-1).isIntersecting; if (seen) activity(); }).observe($('activity'));
  // Without a failure this is one question in half a minute, and only while somebody looks at the list.
  setInterval(() => { if (seen && !document.hidden) activity(); }, 30_000);

  return {
    /** The vault is on screen with fresh numbers. */
    shown() {
      sayOpen();
      // `busy` is over in a moment, and only then may these ask.
      setTimeout(() => { if (store.get()) void settle(); if (seen) activity(); }, 300);
    },
  };
}
