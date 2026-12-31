# How a vault pays an x402 request

For developers. You don't need this to use the kit.

Measured by us on 29 December 2026 on a local validator with the real vault program. The script for these numbers is not in this repository.

To test the frozen file itself, name it when you start the network: `GUARD_PROGRAM=<path to pq_guard.so> npm run local`. The file is built for Devnet,
so the local network then gives Devnet's id. The start is refused if the file's hash is not the frozen one.

## Two ways

| | Bytes, of 1,232 | Compute units | PQ402's checks today |
|---|---:|---:|---|
| Ordinary PQ402 payment, SOL, no vault | 360 | 26,707 | accepted |
| **Refill:** vault to agent's wallet, agent's wallet to seller, memo | 1,221 | 117,545 to 127,351 | accepted, unchanged |
| The same with PQ402's priority fee | 1,233 | does not fit | |
| The same with the priority fee, without a compute limit | 1,225 | not measured | not checked |
| **Direct:** vault to a new seller | 1,099 | 103,575 to 104,035 | refused: `authorization_not_in_transaction` |
| Direct, with priority fee | 1,111 | 91,153 to 98,707 | refused, the same |
| Direct, with priority fee and memo | 1,216 | 118,188 to 124,657 | refused: `missing_mainnet_transfer` |

Compute units differ from run to run because derived addresses take more or fewer tries to find. PQ402 sets a limit of 100,000 today, which
is too low for either way. This kit sets 300,000.

**So the agent's wallet no longer has to make the final transfer.** That was a rule of PQ402's checks, not of Solana. This kit pays directly:

- A refill makes the agent's own wallet the recipient of every payment. The vault then cannot see who is really paid, so its list of
  allowed recipients and its limit per recipient mean nothing. Paid directly, both work.
- A refill leaves 11 bytes. PQ402's builder always adds a priority fee. Together with the instruction that sets the compute limit, the
  transaction is then 1 byte too long. Without that instruction it has 1,225 bytes and fits, and Solana's default limit applies. Two
  recipients, or an extra address to find the payment by, do not fit either.
- The checks for a refill exist for Mainnet alone, and the vault does not compile for Mainnet. The server needs a new network anyway.

## The payment

1. The buyer asks for the address and gets HTTP 402. The terms name the network `solana-devnet-vault`, the price in lamports, the seller's
   address, and the vault program in `extra.program`.
2. The buyer writes down nine fields: amount, asset, expiresAt, network, nonce, payTo, program, resource, vault. Their SHA-256, with the
   prefix `pq402-vault-payment-v1` and a zero byte, is the `reference`.
3. The agent's Falcon key signs recipient, amount, reference, the vault's counter and an end time. That signature is the instruction's data, and
   Solana checks it.
4. The buyer waits until the transaction is in, and asks again with the nine fields and the transaction's name in `PAYMENT-SIGNATURE`.
5. The seller waits for finality and checks it. If the same payment is shown again, the seller gives the same answer again. A seller that
   answers `duplicate_settlement` instead keeps the money of a buyer whose connection broke.

PQ402 adds an ML-DSA-65 authorization and a memo to a Mainnet payment, because the transfer itself is signed with Ed25519. Neither is needed
here: the Falcon signature that moves the money already covers the terms, through the reference. That also saves the agent a key.

**What the seller checks** (`checkVaultPayment` in `src/x402.mjs`): the pinned program; one single top-level instruction that names the
seller, and it is `pay`; vault, amount and reference; the seller's balance went up by exactly the price; the block's time is before the end
time. A payment is used up by its reference, not by the transaction's name, because the same signed payment can be carried by another
transaction.

**A payment whose outcome is unknown.** It is saved before it is sent, and one process at a time pays from a folder. It stays saved until the
seller delivers, or `--forget`, or until it can no longer land. While it is saved, the same address gets no new payment. The kit decides like
this (`settle` in `src/agent.mjs`), and does not use the block height:

- **It landed** if Solana confirms the transaction, or if the vault's payment with the same counter has the same reference. The second also
  finds a payment that somebody else carried in a transaction of their own. The seller is then shown that transaction.
- **It never will** if another payment used the counter, or if in one and the same block the counter is unused and the signature's end time has
  passed. The end time is 60 seconds after signing, by Solana's clock.
- **Otherwise it is not known,** and the kit says so.

**After a stop.** A stop adds 4,294,967,297 (2^32 + 1) to the owner's counter, so that signatures which the owner made ahead of time for one of
the next counters are refused. The kit reads the counter from the chain before each signature, and does not count on from the last one.
Counters have 64 bits: they are `BigInt` in the code and text in JSON.

What remains uncertain:

- The kit believes its Solana server, and "confirmed" blocks. If such a block were undone, a payment could be wrong in either direction.
- A stranger who sees the signed payment can carry it inside another program's call, or next to other instructions that name the seller. The
  money then arrives, and the seller's check refuses it: `unexpected_transaction_contents`.
- If the kit is killed in the moment between the seller's answer and showing it, the payment counts as delivered.
- A stop does not end a payment that the agent has signed. If the vault runs again within the 60 seconds, with the same agent key, that payment
  can still land, within the limits. A new agent key ends it.
- An address that was asked for twice at once is bought twice, if the seller delivers the earlier one before the later one starts.
