# Security

**This is a prototype, an early beta. It has had no outside audit. Use it with test money only.** Test SOL on Devnet or on a network on your
own computer has no value. Never put a key here that controls real money.

## Report a problem privately

Please don't open a public issue for a security problem. On this repository's page on GitHub, open the **Security** tab and choose
**Report a vulnerability**. Only the maintainers and you can read that report.

Please say:

- what somebody could do with it, and what they need for that: the agent's key, the owner's page, the Solana server, or nothing
- how to repeat it, on Devnet or on a network on your own computer
- which commit you used, and your versions of Node.js and the operating system

Leave out secret keys, backup codes and setup links, also those for test money. Please try things only on vaults that you made yourself.

We can't promise an answer within a certain time, and there is no reward.

## What belongs here

Problems in this kit: the commands, the owner's page and its notifications, the tools for agents, how keys are stored, and how a payment is made and checked.

The vault program on Solana is in [pq402/pq-guard](https://github.com/pq402/pq-guard). If you are not sure where a problem belongs, report it here.
The program on Devnet can't be changed, so a problem in it can't be repaired there.

"What it protects, and what it does not" in the README lists the limits that we know, and "What was tested, and what was not" the gaps in our tests. A way past one of the protections named there is a security problem.

## Versions

Only the newest commit on the main branch gets fixes.
