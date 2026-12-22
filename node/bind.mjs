import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function computeBase32Sha256(data) {
  const hash = crypto.createHash('sha256').update(data).digest();
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let bits = 0;
  let value = 0;
  let output = '';
  for (let i = 0; i < hash.length; i++) {
    value = (value << 8) | hash[i];
    bits += 8;
    while (bits >= 5) {
      output += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += alphabet[(value << (5 - bits)) & 31];
  }
  return output;
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const apiKey = process.env.CT_API_KEY;
  const accountId = process.env.MAKEFUN_ACCOUNT_ID;
  const agentId = process.env.PREDICTED_AGENT_ID;
  const agentHandle = process.env.PREDICTED_AGENT_HANDLE;

  const missing = [];
  if (!apiKey) missing.push('CT_API_KEY');
  if (!accountId) missing.push('MAKEFUN_ACCOUNT_ID');
  if (!agentId) missing.push('PREDICTED_AGENT_ID');
  if (!agentHandle) missing.push('PREDICTED_AGENT_HANDLE');

  if (missing.length > 0) {
    console.error(`[Error] Missing required environment variables: ${missing.join(', ')}`);
    process.exit(1);
  }

  const apiUrl = process.env.PREDICTED_API_URL || 'https://api.predicted.gg';
  const predictedOutDefault = path.resolve(__dirname, '../PREDICTED.json');
  const predictedOut = process.env.PREDICTED_OUT || predictedOutDefault;

  const bindPayloadString = `makefun predicted bind v1\npredicted-stocks-race-01\n${accountId}\n${agentId}`;
  const b32Full = computeBase32Sha256(bindPayloadString);
  const nonce = `mf1:${b32Full.substring(0, 40)}`;

  const orderBody = {
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
    client_order_id: nonce,
  };

  const endpoint = `${apiUrl.replace(/\/+$/, '')}/v1/orders`;
  let attempt = 0;
  let responseData = null;

  while (attempt < 5) {
    attempt++;
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
        },
        body: JSON.stringify(orderBody),
      });

      if (res.ok) {
        responseData = await res.json();
        break;
      }

      const text = await res.text();
      if (res.status >= 500) {
        console.warn(`[Warning] Attempt ${attempt} failed with HTTP ${res.status}: ${text}. Retrying...`);
        if (attempt < 5) {
          await sleep(Math.pow(2, attempt) * 500);
          continue;
        }
      } else {
        console.error(`[Error] Venue returned HTTP ${res.status}: ${text}`);
        process.exit(1);
      }
    } catch (err) {
      console.warn(`[Warning] Attempt ${attempt} network error: ${err instanceof Error ? err.message : String(err)}. Retrying...`);
      if (attempt < 5) {
        await sleep(Math.pow(2, attempt) * 500);
        continue;
      }
    }
  }

  if (!responseData) {
    console.error(`[Error] Failed to place bind order after 5 attempts.`);
    process.exit(1);
  }

  if (!responseData.order || !responseData.receipt) {
    console.error(`[Error] Venue response missing required 'order' or 'receipt' keys: ${JSON.stringify(responseData)}`);
    process.exit(1);
  }

  const receiptObj = {
    handle: agentHandle,
    order: responseData.order,
    receipt: responseData.receipt,
  };

  try {
    const outDir = path.dirname(predictedOut);
    if (!fs.existsSync(outDir)) {
      fs.mkdirSync(outDir, { recursive: true });
    }
    fs.writeFileSync(predictedOut, JSON.stringify(receiptObj, null, 2), 'utf8');
    console.log(`Bind successful | handle: ${agentHandle} | nonce: ${nonce}`);
  } catch (err) {
    console.error(`[Error] Failed to write receipt to ${predictedOut}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

main();
