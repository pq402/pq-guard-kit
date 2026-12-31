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
  const server = new McpServer({ name: 'pq402-vault', version: '0.0.0' }, { instructions: 'Pays from a vault of test SOL. The owner set its limits and Solana enforces them. Nothing here can raise them.' });
  server.registerTool('vault_pay', {
    title: 'Pay for a URL from the vault',
    description: 'Requests a URL with GET. If it answers HTTP 402, pays from the vault and returns the content. It uses test SOL. If a payment is refused because of a limit, do not try smaller or repeated payments to get around it: tell the user. ' +
      'If the outcome is "unclear" or "paid_not_delivered", the payment is saved: call this again for the same URL, which looks for that payment and shows it to the seller, and makes no new one while it is saved. Do not tell the user that nothing was paid. After the outcome "paid", another call buys again.',
    inputSchema: { url: z.string().max(4096).describe('https, or http on this computer'), maxSol: z.string().regex(/^\d{1,9}(\.\d{1,9})?$/).optional().describe('Refuse a higher price than this, in SOL, such as "0.01"') },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async ({ url, maxSol }, { signal }) => {
    try {
      const r = await payFor(await open(dir), url, { max: maxSol === undefined ? undefined : lamports(maxSol), signal: AbortSignal.any([signal, gone.signal]) });
      if (!r.paid) return answer({ outcome: 'no_payment', httpStatus: r.status, note: 'The URL asked for no payment. Its content is not returned' });
      return answer({ outcome: r.delivered ? 'paid' : 'paid_not_delivered', amount: sol(r.amount), transaction: r.transaction, paidEarlier: r.earlier, httpStatus: r.status, problem: r.problem && clean(r.problem), note: r.note, untrustedBody: r.body && clean(r.body) }, !r.delivered);
    } catch (error) { return answer({ outcome: error instanceof Unclear || isSaved(dir, url) ? 'unclear' : 'not_paid', reason: clean(error.message) }, true); }
  });
  server.registerTool('vault_status', { title: 'What is left in the vault', description: 'Shows the balance, the limits that the owner set, and what is left of them now.', inputSchema: {}, annotations: { readOnlyHint: true } }, async () => {
    try {
      const s = await status(await open(dir));
      return answer({ vault: s.vault, agentKey: s.agent, state: s.inCharge ? s.state : 'the owner has put another agent key in charge', balance: sol(s.balance), limitPerPayment: sol(s.perPayment), limitPer24Hours: sol(s.perDay), leftNow: sol(s.left), ends: s.ends });
    } catch (error) { return answer({ problem: clean(error.message) }, true); }
  });
  await server.connect(new StdioServerTransport());
}
