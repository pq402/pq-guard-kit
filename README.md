# Give your agent a vault

An AI agent that pays needs a key, and a key can leak. With this kit the money is in a vault, a program on Solana. The agent's key can pay
from it within limits. Only a second key, the owner's, can raise a limit or stop payments.

**Read this first:**

- **It is a prototype.** Nobody outside the project has audited it, and it is for test SOL only, which has no value.
- **It holds SOL only.** It does not work with USDC or other tokens.
- **A thief with the agent's key can still spend** what is left of the day's limit, again each day until you stop the vault, and the small
  wallet that pays the agent's fees.
- **Solana itself and the network fee are not quantum-safe.** Only the vault's two keys use a signature made to resist quantum computers.
- **Only the test shop in this kit accepts its payments.** They are modelled on x402 but are not standard x402 payments. Other x402 sellers, and
  PQ402's own service, do not accept them.
- **Wallets with spending limits on Solana already exist,** such as Squads and Swig. They are audited and hold real money. This is a prototype in
  which both the owner's and the agent's key use Falcon-512.

## Words you will see

- **Devnet:** Solana's public test network. Its money, **test SOL**, is free. Everything on it is public, and Solana can reset it.
- **Agent's key:** pays, within the limits. It is in a folder on the agent's computer, `.guard`.
- **Owner's key:** sets the limits, stops payments and takes money out. It is meant to be on another device. In this trial the owner's page
  runs on your computer and a phone cannot reach it, so both keys are on one computer. That is fine for a trial, but one break-in then gets both.
- **HTTP 402:** a website's answer that means "pay, then I give you this".

## Try it on Devnet

You need a Mac or Linux and [Node.js](https://nodejs.org) 24 or later. We have tried it on one Mac with Apple silicon only.
Type every command in this folder, the one with `package.json`.

**1. Start the owner's page and a test shop.** Leave this window open.

```sh
npm install
npm run devnet
```

It first checks that the vault program on Devnet is the published file and that nobody can change it. Wait for "Ready".

**2. Make the vault,** in a second window:

```sh
node src/cli.mjs new --network devnet
```

If it shows an address, paste that at [faucet.solana.com](https://faucet.solana.com), choose devnet, and ask for 1 test SOL. The command goes
on by itself when the SOL arrives. If it ends first, type it again: it goes on where it stopped.

**3. Be the owner.** Open the link that it shows in a browser on this computer. Don't use a private window, which would forget the key.
Choose the limits, press "Make the owner's key and sign", and write down the backup code. Then press "I wrote it down". The page now shows
your vault. To come back later, open <http://127.0.0.1:18925> in the same browser, while the first window is open.

The second window says "The vault is ready". Of 1 test SOL, about 0.93 is in the vault, 0.03 stays in the agent's own wallet for fees, and the
rest paid for space on Solana and the page's network fees.

**4. Buy something.** The test shop charges 0.005 SOL:

```sh
node src/cli.mjs pay http://127.0.0.1:18926/report
```

It can take half a minute, because the shop waits until the payment is final. Each time you type it again, you buy again.

**5. Rob your own agent.** This uses the agent's key, as a thief would:

```sh
node src/cli.mjs rob
```

It tries to take more than the limits allow. "Refused by Solana" is what should happen. It then says how much a thief could still take.

**6. Stop it.** Press "Stop all payments" on the page. Try step 4 again: it says "Not paid". "Let the agent pay again" starts the vault.
Changing the limits does not start a stopped vault.

`node src/cli.mjs status` shows the balance, the limits and what is left. `node src/cli.mjs --help` lists everything.

## If the agent's key leaks

1. **Stop the vault** on the owner's page. Don't start it again with the old key: the thief still has that.
2. Make a new agent key in a new folder, on a computer that you trust. It needs test SOL again, as in step 2 above.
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

`new` ends with a line for Claude Code. Type it in the project where you use Claude Code. For Claude Desktop, Cursor and others, with full paths:

```json
{ "mcpServers": { "pq402-vault": { "command": "node", "args": ["<this folder>/src/cli.mjs", "mcp", "--dir", "<this folder>/.guard"] } } }
```

The agent gets two tools: `vault_pay`, which pays for an address, and `vault_status`. Neither can change a limit. From your own code, in a file in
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

**In:** send test SOL to the vault's address, which `status` shows.

**Out:** the page has no button for this. Use the owner's commands, below: `node src/cli.mjs owner withdraw <address> <amount>`

**Fees:** the agent's own wallet pays them. On Devnet each new seller also costs it about 0.0011 SOL, for a record that is never deleted. If it
runs low, `pay` says how much to send, and where.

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
| `owner withdraw <address> <amount>` | Takes SOL out |
| `owner backup` | Shows the backup code again |
| `owner setup "<link>"` | Answers a link from `new` without a browser. After a leak, add `--replace --start` |

**Without the page.** These commands go through the owner's page, which pays the network fee. If the page is down, add `--direct` to `stop`,
`resume`, `limits` or `withdraw`. Then a small wallet in the owner's folder pays the fee. It needs test SOL and has no power over the vault.
Fill it before you need it: type `node src/cli.mjs owner resume --direct` while the vault is running, which signs nothing, and send at least the 0.01 SOL
that it asks for.

**If a command fails,** it may still happen: what you signed stays valid for about 3 minutes. Look at `owner status` after that, before you
sign again. A stop is different: try it again at once.

**The agent's key has a short form,** such as `3f2a-90c1-77de-0b4e`. Your device does not sign new limits if the Solana server names another
key than the one it remembers. After `owner restore` it remembers none. Type `node src/cli.mjs status` on the agent's computer (with `--dir`, if your
agent uses another folder), and give the key that it shows to the first `owner limits`, with `--agent`. The page asks for it too.

## What it protects, and what it does not

**Protected.** Somebody who has everything on the agent's computer, but not the owner's key, cannot take more from the vault than the limit per payment
or per 24 hours, cannot raise a limit, and cannot make new payments after you stop the vault. The program on Solana refuses it, not this kit. What was
spent counts for 24 to 25 hours, by Solana's clock, which is an estimate.

**Not protected:**

- **What is left of the day's limit.** A thief can send it anywhere, again each day until you stop the vault or it is empty. With the limits that
  the page suggests, the vault from step 2 is empty in about 19 days. Choose limits and a balance that you can lose.
- **The agent's own wallet,** with 0.03 SOL when the vault is made. Until you sign the limits, all the test SOL is there.
- **Everything in the vault, if the program has a bug.** Nobody can change the program, so a bug cannot be repaired.
- **The owner's key, if both keys are on one computer.** Then one break-in gets both.
- **You, if you lose the owner's key and its backup code.** Nobody can bring it back. The agent can go on paying until the end date.
- **Payments signed before a stop.** If you start the vault again with the same agent key, they can still go through, within the limits. The
  kit's own stay good for one minute. A thief can date payments for any later day, so waiting does not help. Only a new agent key ends them.
- **The owner's page.** Whoever controls the website that serves it could change it and take the owner's key. The commands load no code from it.
  Whoever controls the agent's computer could show you a link to a false page.
- **A Solana server that lies.** It cannot pay from the vault. It can make the kit pay twice, make a stopped vault look as if it were running so
  that new limits start it again, or get a signature that undoes a later stop.
- **Payments and stops while Solana is busy or halted.** Others can crowd out transactions to a vault.
- **Money that has left the vault,** which is in ordinary wallets, and **bad purchases.** The vault limits how much is paid, not for what.

**About quantum computers.** The agent's and the owner's key use Falcon-512. The network fee and Solana itself, including its validators, use
classical signatures (Ed25519). Falcon here is the version submitted to NIST in round 3. The standard based on it (FN-DSA) is not final and may
differ. The program's check of these signatures has had no independent review. The kit signs with `@noble/post-quantum`, which has had no outside
audit and is not constant-time.

**Which program this is.** `BUitht4fFnCCGZHDghWmmKHuSqmU6tu6c2ZTgqbk9DaX` on Devnet. The file's SHA-256 is
`01a7ada99be21bfabf37e94f4af1e541859a40d38d98a0099fdf9cd6eac7b624`. [The vault's source](https://github.com/pq402/pq-guard) says how to check that.

## If something goes wrong

| You see | Do this |
|---|---|
| "Nothing is running yet. In another window, type: npm run local", but you use Devnet | Add `--network devnet` to `new` or `owner restore` |
| "Nothing is running yet" or "The owner's page does not answer" | Start `npm run devnet` and leave that window open. On your own network, `npm run local` |
| "The website does not answer" | Start `npm run devnet` again, or add `--direct` to the owner's command. To stop the vault, don't wait: use `--direct` |
| "Solana does not answer" | Devnet is busy or away. Wait a minute and try again |
| "There is no owner's key in this browser", but you made one | Use the same browser and the same address, with the same port. Or press "I have a backup code" |
| `new` was cut off | Type it again. It goes on where it stopped |
| "Another program uses port" | Close the other window, or type `GUARD_PORT=19920 npm run devnet`. The page is then at port 19925 and the shop at 19926, as the first window shows. Use those numbers in all commands here, and type the same `GUARD_PORT` every time. If you already have an owner's key, the page needs your backup code at the new address |
| Paid, but the seller did not answer | Type the same `pay` command again. The seller is shown the same payment |
| "It is not known whether the payment of ... went through" | Type the same command again later. No new payment is made for this address meanwhile |
| The seller never accepts the payment | Ask the seller. `--forget` pays **a second time** |
| "This seller does not take payments from a vault" | Only sellers made for this kit do, such as its test shop |
| The agent's own wallet needs SOL | Send 0.03 SOL to the address in the message. The amount in it is enough for one payment only |
| You want to start over | `node src/cli.mjs new --network devnet --dir .guard-new`. Don't open its link in the browser that has your old key, because that replaces the agent's key of the old vault. Answer it in a third window: `node src/cli.mjs owner setup "<link>" --owner-dir .guard-owner-new`. Later commands need the same `--dir` or `--owner-dir` |

## The owner's page on the internet

Nobody runs such a page today. The kit has the files for one, for Devnet only, and [site/DEPLOY.md](site/DEPLOY.md) says how to run it. With such a
page your phone can be the owner's device, and you don't need `npm run devnet`:

1. Type `node src/cli.mjs new --site https://vault.example.com`, with the real address of the page. The folder remembers it.
2. On your phone, type that address yourself, from a source that you trust and not from the agent's computer. Then put the link into the page.
   You can also scan the code, but then the agent's computer chooses the page. If somebody else controls that computer, it can be a false page
   that takes the owner's key.
3. Write down the backup code. Safari can delete the key after seven days of use without a visit to the page.

There is no test shop then, so `pay` needs a seller of your own. The website pays only so many network fees in a day. After that, or if it is
down, bring the key to a computer that you trust with `node src/cli.mjs owner restore --site https://vault.example.com`, and add `--direct` to the
command, such as `owner stop --direct`.

## Run your own network instead

You don't need this to try the kit. It runs a Solana test network on your computer and builds the vault from source. Install:

- **[Rust](https://rustup.rs),** from that page. Rust from Homebrew lacks `rustup`, which the next tool needs.
- **Solana's build tool:** `cargo install cargo-build-sbf --version 4.5.0 --locked`
- **[The Solana tools](https://docs.anza.xyz/cli/install).** Open a new window after that. If they are not found, `SOLANA_BIN` can name their folder.
- **The vault's source,** next to this folder: `git clone https://github.com/pq402/pq-guard ../guard`. `GUARD_SOURCE` can name another place.

Then type `npm install` and `npm run local`, and wait for "Ready". The first start builds the program and takes longer. Follow the steps above, with
these differences:

- Leave out `--network devnet`. Test SOL comes by itself.
- The page is at `http://127.0.0.1:18905` and the shop at `http://127.0.0.1:18906/report`.
- Space costs more: about 0.89 of 1 SOL goes into the vault, and a new seller costs about 0.0029 SOL.
- Other computers in your local network can reach this Solana server. Never use a real key here.
- After a restart the network can fall back by about a minute, also to before a stop. Look at `status`.

If the start fails, the message says what is missing. "Is not the vault that this kit was made for" means that the source was changed or is
another version. "Another version of the vault program" means that the folder `.local` is from an earlier kit: delete it, and the vaults on that
network are gone. If port 18900 is taken, type `GUARD_PORT=19900 npm run local`.

## Run the tests

While `npm run local` is running, type `npm test` in another window. It takes about seven minutes and doesn't touch your vaults.
`node --test test/devnet.test.mjs` needs no network and takes about a minute.
`node --test test/hosted.test.mjs test/hosted-page.test.mjs` tests the owner's page for the internet, also without a network. The second file needs a
headless Chromium and is skipped without one.

More, for developers of PQ402: [how a vault payment works](PAYMENTS.md).
