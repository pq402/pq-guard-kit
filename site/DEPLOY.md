# Put the owner's page on a real address

For the person who runs the website. **Devnet only, test SOL only.** `site/build.mjs` makes a folder. Sending that folder to a host is a
separate step that you do yourself.

**Not tried yet:** a real host, a real store, a real phone, Safari, and the push services of Google, Apple, Mozilla and Microsoft. The tests use
stand-ins for all of them.

## What runs there

| Part | What it does | What it holds |
|---|---|---|
| Three files: the page, its script, `network.json` | Runs in the owner's browser | Nothing. The owner's key stays in that browser |
| `/mail/...` | Passes one sealed message, the owner's public key, to the agent's computer | The message, for 15 minutes |
| `/carry` | Sends what the owner signed to Solana and pays the fee of 0.000005 SOL, or twice that for a change of the sellers' list | The key of a wallet with a little test SOL. It has no power over any vault |
| `/phone`, `/notify` | Optional: the owner's phone shows a notification when the agent asks for a payment | The key for notifications. It has no power over any vault either |

**The store** is a Redis database that is reached over HTTPS, for example from Upstash. Copies of a function share no memory, so messages and
counts have to be somewhere. Each entry is made together with its end, and the store deletes it then: messages after 15 minutes, counts after
a day at most, and a phone's address for notifications after 60 days. The code needs five operations, which are in `site/stores.mjs`. For another
provider, write those five again.
`site/vercel.mjs` is the only file that knows Vercel.

## Limits

| Per UTC day | Everything but a stop | Stops, counted apart |
|---|---:|---:|
| One vault | 20 | 20 |
| One internet address (IPv6: one household) | 60 | 60 |
| All together | 1,000 | 1,000 |

A change of the sellers' list has two signatures, so it counts as two: at most 10 a day for one vault. The second one is by a new key without SOL, because the
vault program asks for a payer that signs. The site's own wallet is never that payer. For an address without a record, which would cost more, the site pays nothing.

All of it is at most 0.01 test SOL a day while the store works. If the store is down, each copy of the function counts stops for itself, so only
what is in the wallet is a sure end. Keep little in it. There are also limits for requests in ten minutes, with stops counted apart. A vault's count goes up
only after the vault program has accepted the owner's signature in a trial run, so a stranger cannot use it up. Strangers with many vaults and
addresses of their own can use up "all together", also for stops. Then `--direct` is the way.

**When a limit is reached, or the wallet is empty,** the owner reads why, and how to go on without the website: `owner restore` on a computer that
they trust, then the same command with `--direct`. The page also always shows this under the vault. If the store is down, only stops are paid for.

## Steps

1. **Choose the address first, and keep it.** The owner's key is stored in the browser under that address. After a move the key is out of reach, and
   only the backup code brings it back. Use a subdomain that serves nothing else, such as `vault.example.com`. A script on another page
   at the same address could read the key. The page makes no key under any other name.
2. Make the wallet for network fees: `node site/build.mjs --new-fee-wallet <file outside this folder>`. Send its address test SOL. 0.1 is enough for
   20,000 signatures.
3. Make the store, and set a limit on what it may cost. Not Upstash's free plan for more than a trial: it
   [ends at 500,000 commands a month](https://upstash.com/docs/redis/overall/pricing), and a free database without requests for about 30 days
   [is deleted](https://upstash.com/docs/redis/help/faq). One open link asks up to 340 times. When the limit is reached, only stops are paid for
   and no new vault can be made.
4. `node site/build.mjs --site https://vault.example.com --fee-wallet <address>` writes `hosted-site`. No key is in it. Put no other file there,
   above all no `.env`: Vercel's tool leaves out `.env.local`, but [not `.env`](https://vercel.com/docs/builds/build-features#ignored-files-and-folders).
5. Make a new, separate Vercel project from that folder, without a link to GitHub. Settings, for Production only, all of the type
   ["Secret"](https://vercel.com/docs/environment-variables/sensitive-environment-variables), which was called "Sensitive" before:

   | Name | Value |
   |---|---|
   | `FEE_WALLET` | what is in the file from step 2 |
   | `KV_REST_API_URL`, `KV_REST_API_TOKEN` | from the store. `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` work too |
   | `SOLANA_RPC` | optional: a Devnet server of your own. The public one limits each address, and a host's functions share addresses with others |

   If Vercel's own integration adds the store, its settings are not secret by themselves: leave out Development when you connect it, and turn on
   "Sensitive" in the advanced options. Leave Web Analytics, Speed Insights and the toolbar off.
   [Deployment Protection](https://vercel.com/docs/deployment-protection) has to be "Standard Protection", which leaves the production domain open. A team's default can be another one, so look.
6. Add the domain, send the folder as a production deployment (`vercel deploy --prod` in it), and check it. The settings have to be there before:
   [the first deployment of a new project is always a production one](https://vercel.com/docs/cli/deploy#prod).
   `node site/build.mjs --check https://vault.example.com --fee-wallet <address>` says whether the page online is the one that this source makes, and
   whether it comes with its content policy. A setting that is changed later counts only after the next deployment.
7. Make a vault with a phone: `node src/cli.mjs new --site https://vault.example.com`. Then stop it from the phone.

## Notifications on the owner's phone

Optional. Without the two settings below, everything else works, and the page says in one sentence what to do instead.

1. `node site/build.mjs --new-push-key <file outside this folder>` makes the key and shows its public half. No account anywhere is needed.
2. Put what is in the file into the host's secret setting `PUSH_KEY`, for Production only.
3. Add `--push-key <public half>` to the build command, and to `--check`. If `PUSH_KEY` is another key or is missing, the function says so in its log
   and works without notifications. **Keep the key.** With a new one, every owner has to turn notifications on again.

**What happens.** The agent's computer files its request on Solana and then calls `/notify` with the request's address. The function looks the request up
on Solana. Only an open, unpaid request to a running vault makes a phone buzz, and only once. The message is always the same: "Your agent asks for a
payment. Open your vault to look." It goes to the phone encrypted, and a tap opens this page at the request.

**Who can add a phone.** Whoever has the owner's key. The page signs the phone's address for notifications with it, and the function checks that. The signed
text begins differently from a vault instruction, so it is good for nothing else.

| Limit | |
|---|---:|
| Requests that make phones buzz, per vault in any 60 minutes | 4 |
| Per vault in a UTC day | 12 |
| All vaults together in a UTC day | 2,000 |
| Phones per vault. A sixth takes the place of the one that was away the longest | 5 |

Somebody who stole an agent's key can use up a vault's four and keep a real request quiet. The page shows every open request, with or without a notification.
The function sends to the push services of Google, Apple, Mozilla and Microsoft only, and those see when a phone gets a message, not what it says.
The store has the phone's address for notifications and its two public values, under a name that only the function can compute from a vault. It is deleted when
the push service says that it is dead, when the owner turns it off, or 60 days after the page was last opened there.

**iPhone and iPad** show notifications only for a page that was put on the Home Screen, from iOS 16.4 on. That app has a storage of its own, so the key from
Safari is not in it: the owner types the backup code there once, or makes the vault there from the start. Safari's seven days do not apply to it.
**Android:** open the page in Chrome or Firefox, tap "Notify me on this device" and allow it. Nothing has to be installed.

## Protect the mailbox

Add a [rate limit](https://vercel.com/docs/vercel-firewall/vercel-waf/rate-limiting) for paths that start with `/mail` in the host's firewall. Every plan
has at least one such rule, and it counts in each region separately. The function's own limit for reading counts in each copy separately.

## Which page can the owner trust?

The agent's computer shows the link. **If somebody else controls that computer, they can show a link to a page of their own that looks the same.**
The real page cannot prevent that. The false page could:

- make the "owner's key" itself and keep a copy. A vault made that way belongs to the attacker: they can raise the limits and withdraw everything
  that is ever put in;
- ask for the backup code of a vault that you have. With it they own that vault;
- say "Stopped" when nothing is stopped.

It cannot read a key that the real page has stored, because browsers keep addresses apart. A changed link to the *real* page can only put another
agent's key in charge, inside the limits that the owner sees and signs. With a vault that exists already, the page asks first.

What lowers the risk:

- **The owner types the address on the phone, from a source other than the agent's computer,** and puts the link into the page there. The page
  refuses a link that names another address, and says what that can mean.
- **The backup code is typed only after typing the address oneself.** The page says so when it shows the code.
- **An owner who has a vault and sees the page for a new one** should stop. The real page would show the vault, unless the browser deleted the key.
- **For more than test SOL, use the owner's commands on a second computer.** They load no code from the website.

Whoever controls the website, its domain or the account at the host can change the page and take keys. Two-factor sign-in on both accounts, few
people with access, and `--check` from time to time lower that risk. `--check` sees what the site sends to you, not what it sends to somebody else.

**Phones forget.** Safari deletes what a page has stored after seven days of use without a visit to that page. A page on the Home Screen
[is exempt from that](https://webkit.org/tracking-prevention/). The backup code is then the only way
back, so the owner has to have written it down.
