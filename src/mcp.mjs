// Two tools for an agent. Neither can change a limit: that takes the owner's key, which is not on this computer.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { clean, lamports, sol } from './net.mjs';
import { isSaved, open, payFor, status, Unclear } from './agent.mjs';

const answer = (value, isError = false) => ({ isError, content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] });

export async function serve(dir) {
  // If the agent's app goes away, an answer that nobody read must not count as delivered.
  const gone = new AbortController();
  process.stdin.once('end', () => gone.abort()).once('close', () => gone.abort());
  const server = new McpServer({ name: 'pq402-vault', version: '0.0.0' }, { instructions: 'Pays from a vault of test SOL. The owner set its limits and Solana enforces them. Nothing here can raise them. The agent\'s and the owner\'s key use Falcon-512, a post-quantum signature.' });
  server.registerTool('vault_pay', {
    title: 'Pay for a URL from the vault',
    description: 'Requests a URL with GET. If it answers HTTP 402, pays from the vault and returns the content. It uses test SOL. If a payment is refused because of a limit, or because the seller is not on the owner\'s list, do not try to get around it with other payments or sellers: tell the user. The one right way is askOwner, if the user wants this purchase. ' +
      'If the outcome is "unclear" or "paid_not_delivered", the payment is saved: call this again for the same URL, which looks for that payment and shows it to the seller, and makes no new one while it is saved. Do not tell the user that nothing was paid. After the outcome "paid", another call buys again.',
    inputSchema: { url: z.string().max(4096).describe('https, or http on this computer'), maxSol: z.string().regex(/^\d{1,9}(\.\d{1,9})?$/).optional().describe('Refuse a higher price than this, in SOL, such as "0.01"'), askOwner: z.boolean().optional().describe('If the price is over the limits, or the seller is not on the owner\'s list, ask the owner to approve this one payment on their own device. Only if the user wants this purchase') },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async ({ url, maxSol, askOwner }, { signal }) => {
    try {
      const r = await payFor(await open(dir), url, { ask: askOwner, max: maxSol === undefined ? undefined : lamports(maxSol), signal: AbortSignal.any([signal, gone.signal]) });
      if (r.waiting) return answer({ outcome: 'waiting_for_owner', amount: sol(r.amount), payTo: r.payTo, until: new Date(r.until * 1000).toISOString(), reason: r.unlisted ? "the seller is not on the owner's list" : 'over the limits', request: r.request, approvalLink: r.link, ownerNotified: r.told, note: `Nothing is paid yet. ${r.link ? "Give the user the amount, the address and the link, which only the owner's own device can approve" : 'Give the user the amount, the address and the request. The owner approves it on the owner\'s own computer, with the command "owner requests"'}. Call this again for the same URL once they say that they approved it. Do not call it over and over` });
      if (!r.paid) return answer({ outcome: 'no_payment', httpStatus: r.status, note: 'The URL asked for no payment. Its content is not returned' });
      return answer({ outcome: r.delivered ? 'paid' : 'paid_not_delivered', amount: sol(r.amount), transaction: r.transaction, paidEarlier: r.earlier, ownerApproved: r.approved, httpStatus: r.status, problem: r.problem && clean(r.problem), note: r.note, untrustedBody: r.body && clean(r.body) }, !r.delivered);
    } catch (error) { return answer({ outcome: error instanceof Unclear || isSaved(dir, url) ? 'unclear' : 'not_paid', reason: clean(error.message) }, true); }
  });
  server.registerTool('vault_status', { title: 'What is left in the vault', description: 'Shows the balance, the limits that the owner set, and what is left of them now.', inputSchema: {}, annotations: { readOnlyHint: true } }, async () => {
    try {
      const s = await status(await open(dir));
      return answer({ vault: s.vault, agentKey: s.agent, state: s.inCharge ? s.state : 'the owner has put another agent key in charge', balance: sol(s.balance), limitPerPayment: sol(s.perPayment), limitPer24Hours: sol(s.perDay), canPay: s.onlyListed ? "only the sellers on the owner's list" : 'anybody', leftNow: sol(s.left), ends: s.ends });
    } catch (error) { return answer({ problem: clean(error.message) }, true); }
  });
  await server.connect(new StdioServerTransport());
}
