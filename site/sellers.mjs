// "Who your agent can pay": the view in which the owner ticks sellers and turns "Pay only these sellers" on or off. It makes its own part of
// the page, so that page.mjs needs a few lines only. All that it shows comes from the chain, and each change is one signature of the owner.
import { isOffCurveAddress } from '@solana/kit';
import { fingerprint, sleep, sol } from '../src/net.mjs';
import { RECIPIENT_LEN, spentIn24h } from '../src/vendor/guard.mjs';

const make = (tag, set = {}, ...children) => { const e = Object.assign(document.createElement(tag), set); e.append(...children); return e; };
const NOBODY = '"Pay only these sellers" is on and no address is ticked, so your agent can pay nobody.';

export function sellersView({ $, views, view, tell, busy, show, device, restoring }) {
  const box = (id, name, note) => { const input = make('input', { type: 'checkbox', id }); return { input, label: make('label', { className: 'tick' }, input, make('span', {}, name, make('small', { textContent: note }))) }; };
  const only = box('only', 'Pay only these sellers', 'Solana then refuses every payment to anybody else.');
  const rows = make('div'), outcome = make('p', { id: 'outcome' }), rent = make('span'), command = make('b'), typed = make('input', { id: 'sellersAgent', autocomplete: 'off', autocapitalize: 'off', spellcheck: false });
  outcome.setAttribute('role', 'status');
  const ask = make('label', { hidden: true }, make('span', { textContent: 'Agent\'s key, as "node src/cli.mjs status" shows it on the agent\'s computer' }), typed);
  const known = make('fieldset', { id: 'known' }, make('legend', { textContent: 'Addresses that your vault has paid or listed' }),
    make('p', { className: 'soft', textContent: "An address can be here only because somebody with the agent's key paid it. Before you tick one, compare all of it with what the seller tells you." }), rows);
  const choices = make('fieldset', {}, only.label, known, ask), sign = make('button', { id: 'signSellers' }), signs = make('p', { id: 'sellersSigns', className: 'soft', textContent: 'You sign with your Falcon-512 key, made to resist quantum computers.' }), back = make('button', { id: 'sellersBack', className: 'plain', textContent: 'Back' });
  sign.setAttribute('aria-describedby', 'outcome sellersSigns');
  choices.setAttribute('aria-labelledby', 'sellersTitle');
  const open = make('button', { id: 'openSellers', className: 'plain', textContent: 'Choose who can be paid' });
  $('vault').after(make('section', { id: 'sellers', hidden: true }, make('h2', { id: 'sellersTitle', textContent: 'Who your agent can pay' }), choices, outcome, sign, signs, back,
    make('h2', { textContent: 'An address that is not here' }),
    make('p', {}, 'Your vault has no record of it yet. Solana charges ', rent, ' once for a record, and this page has no wallet to pay that. There are two ways:'),
    make('ul', {}, make('li', {}, "On a computer that you trust, not the agent's, type ", command, ' with your backup code, and then ', make('b', { textContent: 'node src/cli.mjs owner sellers add <address>' }), '. It has a small wallet of its own for this.'),
      make('li', { textContent: 'Or let your agent pay the seller once while "Pay only these sellers" is off. After that the address is here, and you can tick it. A seller that is paid into a vault has to be on the list first, so for that one only the command works.' }))));
  $('change').before(open); views.push('sellers');

  /** `list` has a checkbox for each address. `was` is what the chain says, as far as this page knows. */
  let vault, list = [], ended = false;
  const changes = () => list.filter((x) => x.input.checked !== x.was), switching = () => only.input.checked !== vault.rules.listedOnly, ticked = () => list.filter((x) => x.input.checked).length;
  function describe() {
    const count = changes().length + (switching() ? 1 : 0), n = ticked(), r = vault.rules, nobody = only.input.checked && !n, your = ended || !r.running ? `Once the vault ${r.running ? 'has' : ended ? 'runs again and has' : 'runs again'}${ended ? ' a new end date' : ''}, your` : 'Your';
    const who = nobody ? NOBODY : only.input.checked ? `${your} agent can pay only the ${n === 1 ? 'one ticked address' : `${n} ticked addresses`}, within your limits.` : `${your} agent can pay anybody, within your limits. The ticks count only while "Pay only these sellers" is on.`;
    const text = [who, switching() && `Your limits stay at ${sol(r.maxPayment)} for one payment and ${sol(r.maxDay)} in 24 hours.`, !r.running && 'The vault is stopped, and this does not start it.'].filter(Boolean).join(' ');
    outcome.textContent = (count ? 'After you sign: ' : '') + text;
    sign.textContent = `${count ? `Sign ${count} ${count === 1 ? 'change' : 'changes'}` : 'Sign'}${count && nobody && !switching() ? ' and block every payment' : ''}`;
    ask.hidden = !switching() || device().knows(r);
    return text;
  }
  async function load() {
    vault = await device().look();
    if (!vault) throw new Error('This key has no vault yet');
    const { chain } = device(), [records, now, price] = [await chain.recipients(vault.address), await chain.clock(), await chain.rent(RECIPIENT_LEN)];
    ended = now > vault.rules.end;
    // The program pays a listed address without a check of its own. So besides ordinary wallets only a real vault can be ticked. `setSeller` checks it again.
    const kinds = await Promise.all(records.map(async ({ recipient: to }) => (!isOffCurveAddress(to) ? '' : await chain.vaultAt(to) ? 'A vault of this program, not an ordinary wallet. An approval cannot pay it. ' : null)));
    list = records.map((r, i) => ({ kind: kinds[i], to: r.recipient, was: r.status === 1, blocked: r.status === 2, spent: spentIn24h(r.window, now) }))
      .sort((a, b) => b.was - a.was || (a.spent === b.spent ? (a.to < b.to ? -1 : 1) : a.spent < b.spent ? 1 : -1))
      .map((x, i) => { const made = box(`seller${i}`, x.to, `${x.kind ?? 'Not an ordinary wallet and not a vault of this program, so a payment to it could be lost. '}${x.blocked ? 'Blocked. ' : ''}${x.spent ? `Paid ${sol(x.spent)} in the last 24 hours` : 'Not paid in the last 24 hours'}`); made.input.checked = x.was; made.input.disabled = x.kind === null && !x.was; return { ...x, ...made }; });
    rows.replaceChildren(...(list.length ? list.map((x) => x.label) : [make('p', { textContent: 'None yet.' })]));
    only.input.checked = vault.rules.listedOnly; typed.value = ''; rent.textContent = `about ${Number(sol(price).replace(' SOL', '')).toFixed(4)} SOL`; command.textContent = restoring();
    return describe();
  }

  async function signAll() {
    const todo = changes().sort((a, b) => a.input.checked - b.input.checked), turning = switching(), on = only.input.checked, total = todo.length + (turning ? 1 : 0);
    if (!total) return tell('You changed nothing, so there is nothing to sign.');
    if (turning && on && !ticked()) throw new Error('Tick at least one address first. With none, your agent could pay nobody. Nothing was signed. To stop every payment, go back and press "Stop all payments"');
    // Looked at before anything is signed. The device looks again itself when it signs the switch.
    const there = fingerprint(vault.rules.agent), given = typed.value.replace(/[\s-]/g, '').toLowerCase();
    if (!ask.hidden && given !== there.replaceAll('-', '')) throw new Error(`${given ? 'You typed another agent key than the one that the Solana server shows' : "Type the agent's key first. The Solana server shows"} ${there}. Compare it with "node src/cli.mjs status" on the agent's computer. Nothing was signed`);
    let done = 0;
    const step = () => tell(total === 1 ? 'Signing...' : `Signing ${done + 1} of ${total}. Leave this page open...`);
    try {
      // Who is taken off comes first, and the switch last: it is turned on only once the whole list is on chain.
      for (const x of todo) {
        // Signed also if the server shows it as done: that can be the state of a moment ago, and signing it twice does no harm.
        step(); const want = x.input.checked; await device().setSeller(null, x.to, want); x.was = want; done++;
      }
      if (turning) {
        step();
        // Another device can have changed the list since it was shown here. The switch is for the list that the owner sees.
        const want = list.filter((x) => x.input.checked).map((x) => x.to).sort().join(), others = async () => { const there = await device().sellers(); return there.toSorted().join() === want ? null : there; };
        let there = on ? await others() : null;
        for (let i = 0; there && i < 3; i++) { await sleep(1500); there = await others(); }
        if (there) throw new Error(there.length ? 'Your list has other addresses than the ones ticked here. Perhaps another device changed it. Open this view again' : 'No address is on your list any more. Perhaps another device took it off. Open this view again');
        await device().setOnlyListed(on, ask.hidden ? undefined : typed.value, vault);
      }
    } catch (error) {
      const message = `${done ? `${done} of ${total} changes are done. The next one is not: ` : ''}${error.message}`;
      // The commands for the list have their own wallet, so they know no --direct.
      if (error.siteDown && done < todo.length) throw new Error(`${message}. Without this website: on another computer that you trust, type "${restoring()}" with your backup code, and then "owner sellers add" or "owner sellers remove" with the address`);
      throw Object.assign(error, { message });
    } finally { describe(); }
    // What was asked for is done. An error from here on must not look like a reason to do it again.
    try {
      // A server that is behind shows the old list for a moment, which must not look like the new one.
      const is = () => vault.rules.listedOnly === on && todo.every((x) => list.some((y) => y.to === x.to && y.was === x.input.checked));
      let text = await load();
      for (let i = 0; !is(); i++) { if (i === 4) throw new Error('behind'); await sleep(1500); text = await load(); }
      tell(`Signed. ${text}`);
    } catch { tell('Signed. That is done, so do not repeat it. This page cannot show the list right now. Load it again in a minute.'); }
    $('title').focus();
  }

  choices.onchange = describe;
  open.onclick = () => busy('Loading...', async () => { await load(); tell(''); view('sellers'); });
  back.onclick = () => busy('Loading...', () => show());
  sign.onclick = async () => {
    choices.disabled = true;
    try { await busy('Signing...', signAll); } finally { choices.disabled = false; }
    if (document.activeElement === document.body) sign.focus({ preventScroll: true });
  };
  /** Under the vault: "can pay" would be wrong if only listed sellers can be paid and there are none. */
  return { async nobody({ address, rules }) {
    const records = rules.listedOnly ? await device().chain.recipients(address).catch(() => null) : null;
    return records && !records.some((r) => r.status === 1) ? NOBODY : null;
  } };
}
