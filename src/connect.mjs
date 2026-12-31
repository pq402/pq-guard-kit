// What to type or paste to give the vault to an agent's app. It only shows it. Nothing here changes a file of another app.
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

/** Apps that are not started from a terminal often do not find "node", so they get its whole path. The one on the PATH stays the same after an update, the real one often does not. */
export function nodePath(path = process.env.PATH ?? '', own = process.execPath) {
  const same = (file) => { try { return existsSync(file) && realpathSync(file) === realpathSync(own); } catch { return false; } };
  return path.split(delimiter).filter((dir) => dir.startsWith('/')).map((dir) => join(dir, 'node')).find(same) ?? own;
}
/** For a shell: nothing inside is read as anything but text. */
const quoted = (text) => `'${text.replaceAll("'", "'\\''")}'`;

export function howToConnect(dir, { node = nodePath(), cli = resolve(import.meta.dirname, 'cli.mjs'), platform = process.platform } = {}) {
  const args = [cli, 'mcp', '--dir', dir], json = (more) => JSON.stringify({ mcpServers: { 'pq402-vault': { ...more, command: node, args } } });
  const desktop = platform === 'darwin' ? join(homedir(), 'Library/Application Support/Claude') : join(homedir(), '.config/Claude');
  return `Give it to your agent. One of these is enough:

Claude Code: type this in the folder where you use Claude Code

  claude mcp add --transport stdio pq402-vault -- ${[node, ...args].map(quoted).join(' ')}

Claude Desktop: Settings, Developer, Edit Config. Then quit Claude Desktop and start it again. The file is
${desktop}/claude_desktop_config.json

  ${json()}

Cursor: put this into ${join(homedir(), '.cursor/mcp.json')}

  ${json({ type: 'stdio' })}

If a file has "mcpServers" already, add only the part "pq402-vault" to it. If your agent has a vault from another folder, take that out first. In
Claude Code: claude mcp remove pq402-vault`;
}
