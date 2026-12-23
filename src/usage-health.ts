import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

// Local configuration checks only. Never return file contents, paths, or parser errors to the browser.
export async function usageHealth(home = homedir(), root = resolve(import.meta.dirname, '..')) {
  const alerts: string[] = [];
  const read = (file: string) => readFile(join(home, file), 'utf8').then(s => s.replace(/^\uFEFF/, ''));
  const json = async (file: string) => JSON.parse(await read(file));
  try {
    const toml = await read('.codex/config.toml');
    const block = toml.split(/^\s*\[mcp_servers\.(?:"memory-hub"|'memory-hub'|memory-hub)\]\s*(?:#.*)?$/m)[1]?.split(/^\s*\[/m)[0];
    if (!block) alerts.push('Codex ไม่พบการตั้งค่า Memory Hub');
    else if (/^\s*enabled\s*=\s*false\b/m.test(block)) alerts.push('Codex ปิด MCP ของ Memory Hub');
  } catch { alerts.push('ตรวจการตั้งค่า Codex ไม่ได้'); }
  try {
    const trust = await json('.gemini/trustedFolders.json');
    if (trust[root] !== 'TRUST_FOLDER') alerts.push('Gemini CLI ไม่พบสิทธิ์เชื่อถือเฉพาะโฟลเดอร์ Memory Hub');
  } catch { alerts.push('ตรวจสิทธิ์โฟลเดอร์ Gemini CLI ไม่ได้'); }
  for (const [app, file] of [['Claude Code','.claude/settings.json'], ['Codex','.codex/hooks.json'], ['Gemini CLI','.gemini/settings.json']]) {
    try {
      const config = await json(file);
      if (app === 'Gemini CLI' && (!config.mcpServers?.['memory-hub'] || config.mcp?.excluded?.includes('memory-hub'))
        || config.disabledMcpServers?.includes('memory-hub')) alerts.push(app + ' ปิดหรือไม่พบ MCP ของ Memory Hub');
      if (config.disableAllHooks || config.hooks?.enabled === false || !JSON.stringify(config.hooks?.SessionStart ?? []).includes('session-start.ts'))
        alerts.push(app + ' ปิดหรือไม่พบการส่งบริบทเมื่อเริ่มแชต');
    } catch { alerts.push('ตรวจการตั้งค่าเริ่มแชตของ ' + app + ' ไม่ได้'); }
  }
  return alerts;
}
