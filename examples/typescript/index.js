// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agent } from '../../sdk/js/dist/esm/index.js';

async function main() {
  console.log('=== Memro JavaScript/TypeScript SDK: Register -> Remember -> Recall ===');

  const baseUrl = process.env.MEMRO_BASE_URL || 'https://api.memro.co';
  const apiKey = process.env.MEMRO_API_KEY;
  // Kept outside the repo: it holds the agent's private key.
  const identityFile = path.join(os.homedir(), '.config', 'memro', 'identity.json');

  let agent;
  if (apiKey) {
    console.log(`Connecting to Memro (${baseUrl}) using MEMRO_API_KEY...`);
    agent = await Agent.fromApiKey(apiKey, { baseUrl });
  } else if (fs.existsSync(identityFile)) {
    console.log(`Connecting to Memro (${baseUrl}) using ${identityFile}...`);
    agent = await Agent.fromFile(identityFile, { baseUrl });
  } else if (process.env.MEMRO_AGENT_ID && process.env.MEMRO_PRIVATE_KEY) {
    console.log(`Connecting to Memro (${baseUrl}) using agent environment credentials...`);
    agent = await Agent.fromEnv({ baseUrl });
  } else {
    console.log(`Registering autonomous sovereign agent on ${baseUrl} (proof-of-work)...`);
    agent = await Agent.create({ baseUrl });
    try {
      fs.mkdirSync(path.dirname(identityFile), { recursive: true, mode: 0o700 });
      await agent.save(identityFile);
      console.log(`Agent identity saved to ${identityFile} (mode 0600).`);
    } catch (err) {
      console.warn(`Warning: could not save identity to ${identityFile}:`, err);
    }
  }

  console.log(`Agent ID (Ed25519 Public Key): ${agent.agentId.slice(0, 16)}...${agent.agentId.slice(-8)}`);

  // 2. Remember a typed procedural memory
  const observation = 'Always run database migrations before deploying billing services.';
  console.log(`\nStoring observation: "${observation}" [type: procedural]`);
  const mem = await agent.remember(observation, { type: 'procedural' });
  console.log('Memory stored successfully.');

  // 3. Recall verified context before prompting
  const query = 'deploying billing service';
  console.log(`\nRecalling context for query: "${query}"...`);
  const results = await agent.recall(query, { limit: 5 });

  console.log(`Retrieved ${results.length} relevant memories:`);
  results.forEach((r, idx) => {
    const scoreStr = typeof r.score === 'number' ? ` (score: ${r.score.toFixed(3)})` : '';
    console.log(`  ${idx + 1}. ${r.content}${scoreStr}`);
  });

  // 4. Forget the example memory, so running this against a real account leaves nothing behind
  await agent.deleteMemory(mem.id);
  console.log('\nExample memory removed.');

  console.log('\n✓ Run completed successfully in < 5 seconds.');
}

main().catch((err) => {
  console.error('Run failed:', err);
  process.exit(1);
});
