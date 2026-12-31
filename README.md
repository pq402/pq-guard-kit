# A post-quantum wallet for AI agents

The money is in a vault, a program on Solana. Two keys can move money out of it, the agent's and the owner's. Both use Falcon-512, a signature
made to resist quantum computers, and the program checks that signature before anything leaves the vault. Approving a payment uses the owner's
Falcon-512 key too.

An AI agent that pays needs a key, and a key can leak. So the agent's key can pay only within limits. In this kit, only the owner's key can raise a limit,
stop payments, or approve a payment that the limits do not allow.

**Read this first:**

- **It is a prototype, an early beta.** Nobody outside the project has audited it, and it is for test SOL only, which has no value.
- **Parts of it were never tried in real use:** on a real phone, in Safari, with real push services, and some of the new features on the live Devnet.
  [The list](#what-was-tested-and-what-was-not) says more.
- **Everything around the vault uses classical Ed25519 keys:** Solana itself, the network fees, the small wallets that pay them (the agent's, and the
  owner's if there is one), and the seller's own wallet. A quantum computer that breaks Ed25519 breaks those. Until you sign the limits, all the test SOL is in the agent's small wallet.
- **Money that has left the vault** is only as safe as the wallet that receives it.
- **It holds SOL only.** It does not work with USDC or other tokens.
- **A thief with the agent's key can still spend** what is left of the day's limit, again each day until you stop the vault, and the small
  wallet that pays the agent's fees.
- **Only the test shop in this kit accepts its payments.** They are modelled on x402 but are not standard x402 payments. Other x402 sellers, and
  PQ402's own service, do not accept them.
- **Wallets with spending limits on Solana already exist,** such as Squads and Swig. They are audited and hold real money. This is a prototype.

## Try it

You need a Mac or Linux, [Node.js](https://nodejs.org) 24 or later, and git. We have tried it on one Mac with Apple silicon only.

```sh
git clone https://github.com/pq402/pq-guard-kit && cd pq-guard-kit && npm install && npm start
```

It uses Devnet, Solana's public test network, and first checks that the vault program there is the published file and that nobody can change it.
Three things are up to you:

1. **Get free test SOL.** A faucet opens in your browser. Choose devnet, paste the address from the window, and ask for 1 SOL. If the
   faucet is empty, the window says what else works.
2. **Set the limits.** The owner's page opens. Choose the limits and press "Make the owner's key and sign". Don't use a private window, which would
   forget the key.
3. **Write down the backup code** that the page shows, and press "I wrote it down".

If the page then says "In the vault 0 SOL", load it again. The test SOL arrives a moment after your signature.

Meanwhile your agent buys a report from a test shop on your computer, for 0.005 SOL. Then the window shows what to paste into Claude Code, Claude
Desktop or Cursor. Leave it open: the page and the shop run there.

You can stop at any time. `npm start` goes on where it stopped, and does not buy again.

**In this trial, both keys are on one computer.** One break-in then gets both, and no limit protects the money. That is fine for test SOL.
[With a second computer](#keep-the-owners-key-on-a-second-computer) they are apart.

**More to try,** in a second window in the same folder:

```sh
node src/cli.mjs rob                                    # try to take too much with the agent's own key
node src/cli.mjs pay http://127.0.0.1:18926/report      # buy again, each time you type it
node src/cli.mjs status                                 # the balance, the limits and what is left
```

"Refused by Solana" is what `rob` should show. To stop your agent, press "Stop all payments" on
<http://127.0.0.1:18925>, in the browser that has your key. `pay` then says "Not paid". "Let the agent pay again" starts the vault. Changing the
limits does not start a stopped vault. `node src/cli.mjs --help` lists everything.

Of 1 test SOL, about 0.93 is in the vault, 0.03 stays in the agent's own wallet for fees, and the rest paid for space on Solana and network fees.
You can also start only the page and the shop, with `npm run devnet`.

## Words you will see

- **Devnet:** Solana's public test network. Its money, **test SOL**, is free. Everything on it is public, and Solana can reset it.
- **Falcon-512:** the kind of signature that both keys of the vault make. Putting SOL into the vault needs neither key. The program also
  knows a stop code, which is no signature and can only stop payments. This kit does not set one.
- **Agent's key:** pays, within the limits. It is in a folder on the agent's computer, `.guard`.
- **Owner's key:** sets the limits, stops payments, approves single payments and takes money out. It is meant to be on
  another device. In the trial it is in your browser.
- **HTTP 402:** a website's answer that means "pay, then I give you this".

## Keep the owner's key on a second computer

Both computers need this folder and Node.js, and both use Devnet. Neither opens a port, and there is no page. You carry a code to the owner's
computer and an address back. Neither is secret. Our tests run this in two folders on one Mac, against a stand-in for Devnet. We have not tried it
on two real computers yet.

Get the kit for the owner's computer from its source, not from the agent's computer. Type the commands there as they are here, not as the agent's
computer shows them. Run `npm install` on both.

**1. On the agent's computer:** `node src/cli.mjs new --two-computers`

It asks for test SOL, as in the trial. Then it shows the agent's key, such as `3f2a-90c1-77de-0b4e`, and a setup code. Leave the window open and send
the code to the owner's computer, for example by mail. Don't send the key.

**2. On the owner's computer:** `node src/cli.mjs owner setup --two-computers`

To choose limits, add `--per-payment 0.01 --per-day 0.05 --days 30`. **Type the agent's key as you read it on the agent's screen,** then paste the
code. If they don't belong together, nothing is signed. This computer needs test SOL too, for space on Solana and for fees, and says how to get it.
Write down the backup code. It must never get to the agent's computer.

**3. On the agent's computer:** paste the address of the vault that the owner's computer shows. The test SOL goes into the vault.

**4. On the owner's computer:** `node src/cli.mjs owner status`. "In the vault" has to show the money. If it shows 0 SOL, the agent's computer got another
address or does not do what it says: type `owner stop`.

From then on, type [the owner's commands](#the-owners-commands) on the owner's computer: `owner stop`, `owner resume`, `owner limits`, `owner sellers`, `owner requests`, `owner approve`,
`owner withdraw`. They go straight to Solana, without `--direct`. For the test shop, type `npm run devnet` on the agent's computer. You don't need its page.

**If the agent's key leaks:** type `node src/cli.mjs owner stop` on the owner's computer. On a computer that you trust, make a new key with
`node src/cli.mjs new --two-computers --dir .guard-2`. Then do steps 2 to 4 again, but with `node src/cli.mjs owner setup --replace --start`. The limits
stay as they were. Point your agent at the new folder, as below.

**What a thief on the agent's computer can do then:** spend what the limits allow until you stop the vault, and take what is in the agent's own
wallet. The thief cannot read the owner's key there, and the code holds no limits. Another key in the code is noticed if you typed the key from the
agent's screen. If the thief controls that screen too, it can show the thief's key. That key gets the same limits, and `owner stop` stops it.

If you made the owner's key on the agent's computer before, moving it does not help, because it was there. Make a new vault this way.

## If the agent's key leaks

This is for the trial on one computer.

1. **Stop the vault** on the owner's page. Don't start it again with the old key: the thief still has that.
2. Make a new agent key in a new folder, on a computer that you trust. It needs test SOL again.
   Most of that goes into your vault, and 0.03 stays in the new agent's wallet:
   `node src/cli.mjs new --network devnet --dir .guard-2`
3. Open the new link **in the browser that has the owner's key.** Check the limits and the number of days, then press "Replace the agent's key
   and start the vault again".
4. Point your agent at the new folder. In Claude Code, type `claude mcp remove pq402-vault`, then the line that `new` shows. Elsewhere, change
   the folder after `--dir` in the settings. For the commands here, add `--dir .guard-2`. Without it, `status` shows the old key.

In this trial the page runs on the computer where you type `npm run devnet`, and its links work only there. So for a trial, do all steps on the same
computer. If you do move to another one that you trust, start `npm run devnet` there, open the page, press "I have a backup code", and then open the
new link.

The vault and its money stay, and the old key can no longer pay from it. The old fee wallet is not protected, so count it as lost. What the
thief took still counts toward the limit for 24 to 25 hours.

## Give it to your agent

`node src/cli.mjs connect` shows a line for Claude Code and a block for Claude Desktop and Cursor, with the right paths. For a vault in another
folder, add `--dir`. It changes no settings itself.

The agent gets two tools: `vault_pay`, which pays for an address, and `vault_status`. Neither can change a limit. `vault_pay` can also
[ask you to approve a payment](#approve-a-payment). From your own code, in a file in
this folder:

```js
import { open, payFor } from './src/agent.mjs';

try {
  const result = await payFor(await open('.guard'), 'http://127.0.0.1:18926/report');
  if (!result.paid) console.log(`No payment was asked for. HTTP ${result.status}`);
  else console.log(result.delivered ? result.body : result.problem);
} catch (error) {
  // 'Unclear': a payment is saved and its outcome is not known yet. Ask for the same address again.
  // Any other error: this call paid nothing.
  console.error(error.name, error.message);
}
```

## Money in and out

**Receive.** On the page, press "Receive". It shows the vault's address as text and as a QR code. Any ordinary transfer of Devnet test SOL works, and then the
agent can spend it within your limits. Never send real SOL or tokens there: they would be lost. `status` shows the same address.

**Send.** On the page, press "Send", put in an amount and an address, compare both on the next screen, and sign with your Falcon-512 key. It goes to ordinary
wallets only, not to another vault. Nobody can take it back, and once it has arrived it is only as safe as the receiving wallet's own key, which
is an Ed25519 key. As a command: `node src/cli.mjs owner withdraw <address> <amount>`

- **If the answer gets lost,** the page says that the send is not settled, and keeps looking until it knows how it ended. Until then it does not let you
  send again. An approval, a stop or new limits can end an open send, and the page then says so.
- **That block is in this browser only.** Another browser, another device or `owner withdraw` does not know about the open send. So don't send the
  same thing again there before you know how the first one ended.

**Activity.** Further down, the page lists the last ten things that happened to the vault: payments, approvals, what you sent and received, and changes of
the limits or of your list. It reads them from Solana, where everybody can read them. Very small amounts that came in are only counted, because
anybody can send those. If the server doesn't answer, the list can have gaps, and the page says so.

**Fees:** the agent's own wallet pays them. On Devnet each new seller also costs it about 0.0011 SOL, for a record that is never deleted. If it
runs low, `pay` says how much to send, and where.

## Only these sellers

At first the agent can pay any ordinary wallet, within the limits. You can also keep a list of sellers and let the agent pay nobody else. The program on Solana
checks the list, not this kit.

**On the page,** press "Choose who can be paid". It shows the addresses that the vault has paid or listed. Tick the ones to allow, turn on "Pay only these
sellers", and sign. A thief with the agent's key can also pay, so an address is not safe just because it is there. The page can't add an address that the
vault has never paid or listed, because its record costs SOL. For that, use a command:

```sh
node src/cli.mjs owner sellers add <address>
node src/cli.mjs owner sellers on
```

- **Fill the list first.** With an empty list, the agent can pay nobody.
- **Get the address from the seller,** not from the agent's computer. `pay` names the address that it refused, but whoever controls that computer
  could show you another one. Compare all of it. The kit refuses an address that is neither an ordinary wallet nor another vault of the same
  program, and it says which one it is. It cannot see every typing mistake.
- **What it costs.** On the page, nothing. As commands, `add` and `remove` go straight to the Solana server, from the small wallet in the owner's
  folder. The network fee is 0.000005 SOL.
  An address that the vault has never paid or listed also needs a record, about 0.0011 SOL on Devnet. That is not paid back when you remove the
  seller. `on` and `off` cost you nothing, because the page pays the fee. With two computers there is no page, and the small wallet pays.
- **`remove` works at once,** if the setting is on. If it is off, a removed seller can be paid like anybody else.
- **Nothing else changes.** The limits stay, a stopped vault stays stopped, and a new agent key keeps the list and the setting.

What this does not stop:

- **A thief who can get something out of a seller on your list:** a refund, credit, or goods to sell. A shop where anybody can sell, or a service that passes money
  on, is as good as no list. The limits still hold.
- **A listed seller that is dishonest or was broken into.** The list is of addresses. It says nothing about who has the key.
- **A seller that changes its address.** Payments to the new one are refused until you add it. The old one stays on your list until you remove it, also if
  somebody else has its key by now.
- **The agent's own wallet for fees.** A thief can empty it, and make refused payments that cost it fees.
- **You.** `owner withdraw` can go to any ordinary wallet.

## Approve a payment

If a payment is over your limits, or the seller is not on your list, the agent can ask you to approve that one payment:

```sh
node src/cli.mjs pay http://127.0.0.1:18926/expensive --ask
```

For the tool `vault_pay`, the same thing is called `askOwner`. You have 30 minutes. The request is on Solana, where everybody can read it.

**On the owner's page.** The page shows a request while it is open. A page on the internet can also send your phone a notification, as
described below. The page on your own computer can't. It shows the amount, the full address and
why it needs you. "Approve and pay once" signs with your Falcon-512 key, and the vault pays once. "Deny" signs nothing. It only hides the request in
that browser, and the request runs out by itself.

**With the owner's commands.** Type `node src/cli.mjs owner requests` to see the open ones, and `node src/cli.mjs owner approve <request address>` for
one of them. You type the amount again, and nothing is signed before that. To refuse one, do nothing. If you keep the owner's key on a second
computer, this is the way, because there is no page.

An approval changes nothing else. Your limits stay, the payment does not count toward them, and the seller does not get on your list.

- **A thief with the agent's key can ask too.** If you did not expect a request, don't approve it. Think about stopping the vault.
- **The shop's name is only what the agent says.** The page shows it if you open the link from `pay`, and nobody has checked it. Check the amount, and
  compare the whole address with one that you got from the seller.
- **The agent cannot take a request back.** Until it is approved or has run out, the agent does not pay for that web address in another way, also if you raise
  the limits or list the seller meanwhile. It can have one open request per folder.
- **A seller that is paid into a vault cannot be approved this way.** Put it on your list, and the limits must allow the price. The program approves
  payments to ordinary wallets only.
- **A request costs the agent's own wallet** a network fee, and a little test SOL that it gets back with a later request.

## The owner's commands

They do what the page does, and more. If you made the key on the page, bring it here first with its backup code. Outside a trial, do that on a
computer that you trust, never on the agent's:

```sh
node src/cli.mjs owner restore --network devnet
```

| Command, after `node src/cli.mjs` | What it does |
|---|---|
| `owner status` | Shows the vault |
| `owner stop`, `owner resume` | Stops payments, or allows them again |
| `owner limits --per-payment 0.02` | Changes that limit and nothing else. Also `--per-day` and `--days`. The first time after `owner restore`, add `--agent <key>`, with the agent's key as `status` shows it on the agent's computer |
| `owner sellers` | Shows the list of sellers. Also `add <address>`, `remove <address>`, `on` and `off`, see "Only these sellers" |
| `owner requests`, `owner approve <request address>` | Shows what the agent asks you to approve, or approves one payment, see "Approve a payment" |
| `owner withdraw <address> <amount>` | Takes SOL out |
| `owner backup` | Shows the backup code again |
| `owner setup "<link>"` | Answers a link from `new` without a browser. After a leak, add `--replace --start` |

**Without the page.** These commands go through the owner's page, which pays the network fee. If the page is down, add `--direct` to `stop`,
`resume`, `limits`, `approve`, `withdraw` or `sellers on` and `off`. Then a small wallet in the owner's folder pays the fee. It needs test SOL and has no power over the vault.
Fill it before you need it: type `node src/cli.mjs owner resume --direct` while the vault is running, which signs nothing, and send at least the 0.01 SOL
that it asks for.

**If a command fails,** it may still happen: what you signed stays valid for about 3 minutes. Look at `owner status` after that, before you
sign again. A stop is different: try it again at once.

**The agent's key has a short form,** such as `3f2a-90c1-77de-0b4e`. Your device does not sign new limits if the Solana server names another
key than the one it remembers. After `owner restore` it remembers none. Type `node src/cli.mjs status` on the agent's computer (with `--dir`, if your
agent uses another folder), and give the key that it shows to the first `owner limits` or `owner sellers on`, with `--agent`. The page asks for it too.

## What it protects, and what it does not

**Protected.** Somebody who has everything on the agent's computer, but not the owner's key, cannot take more from the vault than the limit per payment
or per 24 hours unless you approve a request, cannot raise a limit, and cannot make new payments after you stop the vault. The program on Solana refuses it, not this kit. What was
spent counts for 24 to 25 hours, by Solana's clock, which is an estimate.

**Not protected:**

- **What is left of the day's limit.** A thief can send it anywhere, or only to the sellers on your list if you set that, again each day until you stop the vault or it is empty. With the limits that
  the page suggests, the vault from the trial is empty in about 19 days. Choose limits and a balance that you can lose.
- **The agent's own wallet,** with 0.03 SOL when the vault is made. Until you sign the limits, all the test SOL is there.
- **Everything in the vault, if the program has a bug.** Nobody can change the program, so a bug cannot be repaired.
- **The owner's key, if both keys are on one computer,** as in the trial. Then one break-in gets both.
- **You, if you lose the owner's key and its backup code.** Nobody can bring it back. The agent can go on paying until the end date.
- **Payments signed before a stop.** If you start the vault again with the same agent key, they can still go through, within the limits. The
  kit's own stay good for one minute. A thief can date payments for any later day, so waiting does not help. Only a new agent key ends them.
- **The owner's page.** Whoever controls the website that serves it could change it and take the owner's key. The commands load no code from it.
  Whoever controls the agent's computer could show you a link to a false page.
- **A Solana server that lies.** It cannot pay from the vault. It can make the kit pay twice, make a stopped vault look as if it were running so
  that new limits start it again, or get a signature that undoes a later stop. `owner sellers on` and `off` sign all the rules too, so the same goes for
  them, and it could slip in other limits. Adding or removing a seller signs only that address.
- **Payments and stops while Solana is busy or halted.** Others can crowd out transactions to a vault.
- **Money that has left the vault,** which is only as safe as its receiver, and **bad purchases.** The vault limits how much is paid, not for what.

**About quantum computers.** The agent's and the owner's key use Falcon-512. The network fee and Solana itself, including its validators, use
classical signatures (Ed25519). Falcon here is the version submitted to NIST in round 3. The standard based on it (FN-DSA) is not final and may
differ. The program's check of these signatures has had no independent review. The kit signs with `@noble/post-quantum`, which has had no outside
audit and is not constant-time.

**Which program this is.** `BUitht4fFnCCGZHDghWmmKHuSqmU6tu6c2ZTgqbk9DaX` on Devnet. The file's SHA-256 is
`01a7ada99be21bfabf37e94f4af1e541859a40d38d98a0099fdf9cd6eac7b624`. [The vault's source](https://github.com/pq402/pq-guard) says how to check that.

## What was tested, and what was not

The tests use the real vault program on a Solana test network on our own computer, and a small stand-in for Devnet that does not check signatures.
The page was tried in Chromium without a window, at the size of a small phone. All of that was on one Mac with Apple silicon.

**Tried by hand on the live Devnet,** once, with one vault, on the same Mac: the trial that `npm start` runs, with a payment within the limits and one
over the limit that was not paid. Then approving one payment, which was paid once; a list of sellers, where a listed shop was paid and another was
not; and stopping the vault and starting it again.

**Never tested:**

- **A real phone.** Neither an iPhone nor an Android phone has opened the page.
- **Safari and Firefox.** What this README says about Safari comes from Apple's documentation.
- **Real push services,** those of Google, Apple, Mozilla and Microsoft. In the tests, a stand-in takes the messages.
- **These on the live Devnet:** send, receive and activity on the page, payments to another vault, two computers, and notifications.
- **Two real computers.** The tests use two folders on one.
- **The owner's page on the internet,** with a real host and a real store. Nobody runs one.
- **Linux on a desktop,** and Windows, for which the kit is not made.

If something does not work there, please open an issue. For a security problem, see [SECURITY.md](SECURITY.md).

## If something goes wrong

| You see | Do this |
|---|---|
| `npm install` says "Unsupported engine" | Your Node.js is older than 24. Install a newer one from [nodejs.org](https://nodejs.org) |
| "Nothing is running yet. In another window, type: npm run local", but you use Devnet | Add `--network devnet` to `new` or `owner restore` |
| "Nothing is running yet" or "The owner's page does not answer" | Start `npm run devnet` and leave that window open. On your own network, `npm run local` |
| "The website does not answer" | Start `npm run devnet` again, or add `--direct` to the owner's command. To stop the vault, don't wait: use `--direct` |
| "Solana does not answer" | Devnet is busy or away. Wait a minute and try again |
| "There is no owner's key in this browser", but you made one | Use the same browser and the same address, with the same port. Or press "I have a backup code" |
| `npm start` or `new` was cut off | Type it again. It goes on where it stopped |
| "Another program uses port" | Close the other window. `npm start` takes other ports by itself the first time, and shows them: use those in the commands here. For `npm run devnet`, type `GUARD_PORT=19920 npm run devnet`, the same every time. If you already have an owner's key, the page needs your backup code at the new address |
| Paid, but the seller did not answer | Type the same `pay` command again. The seller is shown the same payment |
| "It is not known whether the payment of ... went through" | Type the same command again later. No new payment is made for this address meanwhile |
| The seller never accepts the payment | Ask the seller. `--forget` pays **a second time** |
| "The owner allows payments only to the sellers on a list" | If you want to pay this seller, get its address from the seller and type `node src/cli.mjs owner sellers add <address>` on the owner's device. For one payment only, add `--ask` to `pay` |
| "This seller does not take payments from a vault" | Only sellers made for this kit do, such as its test shop |
| The agent's own wallet needs SOL | Send 0.03 SOL to the address in the message. The amount in it is enough for one payment only |
| You want to start over | `node src/cli.mjs new --network devnet --dir .guard-new`. Don't open its link in the browser that has your old key, because that replaces the agent's key of the old vault. Answer it in a third window: `node src/cli.mjs owner setup "<link>" --owner-dir .guard-owner-new`. Later commands need the same `--dir` or `--owner-dir` |

## The owner's page on the internet

Nobody runs such a page today, and we have not tried one on a real host or with a real phone. The kit has the files for one, for Devnet only, and [site/DEPLOY.md](site/DEPLOY.md) says how to run it. With such a
page your phone can be the owner's device, and you don't need `npm run devnet`:

1. Type `node src/cli.mjs new --site https://vault.example.com`, with the real address of the page. The folder remembers it.
2. On your phone, type that address yourself, from a source that you trust and not from the agent's computer. Then put the link into the page.
   You can also scan the code, but then the agent's computer chooses the page. If somebody else controls that computer, it can be a false page
   that takes the owner's key.
3. Write down the backup code. Safari can delete the key after seven days of use without a visit to the page.

If the page has notifications, your phone can tell you when your agent asks you to approve a payment. On Android, open the page and tap
"Notify me on this device". On an iPhone, first tap Share, then "Add to Home Screen", and open the page from its new icon. Do that before you make
the vault, because the key stays where it was made. Otherwise you need your backup code there once.

There is no test shop then, so `pay` needs a seller of your own. The website pays only so many network fees in a day. After that, or if it is
down, bring the key to a computer that you trust with `node src/cli.mjs owner restore --site https://vault.example.com`, and add `--direct` to the
command, such as `owner stop --direct`.

## Run your own network instead

You don't need this to try the kit. It runs a Solana test network on your computer and builds the vault from source. Install:

- **[Rust](https://rustup.rs),** from that page. Rust from Homebrew lacks `rustup`, which the next tool needs.
- **Solana's build tool:** `cargo install cargo-build-sbf --version 4.5.0 --locked`
- **[The Solana tools](https://docs.anza.xyz/cli/install).** Open a new window after that. If they are not found, `SOLANA_BIN` can name their folder.
- **The vault's source,** next to this folder: `git clone https://github.com/pq402/pq-guard ../guard`. `GUARD_SOURCE` can name another place.

Then type `npm install` and `npm run local`, and wait for "Ready". The first start builds the program and takes longer. In a second window, type
`node src/cli.mjs try --network local`. The differences:

- Test SOL comes by itself. For other commands, leave out `--network devnet`.
- The page is at `http://127.0.0.1:18905` and the shop at `http://127.0.0.1:18906/report`.
- Space costs more: about 0.89 of 1 SOL goes into the vault, and a new seller costs about 0.0029 SOL.
- Other devices in your network can reach this test network, whatever address it is told to use. It has only test money. Never use a real key here.
- After a restart the network can fall back by about a minute, also to before a stop. Look at `status`.

If the start fails, the message says what is missing. "Is not the vault that this kit was made for" means that the source was changed or is
another version. "Another version of the vault program" means that the folder `.local` is from an earlier kit: delete it, and the vaults on that
network are gone. If port 18900 is taken, type `GUARD_PORT=19900 npm run local`.

## Run the tests

**Without a network,** in about four minutes:

```sh
node --test test/devnet.test.mjs test/try.test.mjs test/no-search.test.mjs test/hosted.test.mjs test/hosted-page.test.mjs test/push.test.mjs test/request-card.test.mjs
```

**All of them,** in about half an hour: while `npm run local` is running, type `npm test` in another window. It doesn't touch your vaults.

The tests of the page need a headless Chromium. On a Mac they find the one that Playwright installs, and elsewhere `CHROMIUM` names it. Without one
they are skipped, and the result says how many were.

More, for developers of PQ402: [how a vault payment works](PAYMENTS.md).
