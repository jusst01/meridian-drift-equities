import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const UNIVERSE = ['SPY', 'QQQ', 'AAPL', 'NVDA', 'MSFT'];
const TOTAL_EXPOSURE_CAP_PCT = 0.15; // 15%
const PER_SYMBOL_TARGET_PCT = 0.03;  // 3%

const priceCache = new Map(); // symbol -> { price, prevClose, openPrice, mom30m, timestamp }

function log(msg) {
  const ts = new Date().toISOString();
  console.log(`[${ts}] ${msg}`);
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Fetch Yahoo Finance chart data with robust error logging
async function fetchYahooData(symbol) {
  const cached = priceCache.get(symbol);
  const now = Date.now();
  if (cached && (now - cached.timestamp < 40000)) {
    return cached.data;
  }

  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=5m&range=1d`;
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      },
    });
    if (!res.ok) {
      log(`[Feed] Yahoo Finance HTTP ${res.status} for ${symbol}`);
      return null;
    }
    const json = await res.json();
    const result = json?.chart?.result?.[0];
    if (!result) return null;

    const meta = result.meta;
    const timestamps = result.timestamp || [];
    const quotes = result.indicators?.quote?.[0] || {};
    const closes = quotes.close || [];

    const validPairs = [];
    for (let i = 0; i < timestamps.length; i++) {
      if (closes[i] != null && !isNaN(closes[i])) {
        validPairs.push({ t: timestamps[i], c: closes[i] });
      }
    }

    if (validPairs.length === 0) return null;

    const sessionOpen = validPairs[0].c;
    const lastPrice = meta.regularMarketPrice != null ? meta.regularMarketPrice : validPairs[validPairs.length - 1].c;
    const prevClose = meta.chartPreviousClose != null ? meta.chartPreviousClose : sessionOpen;

    const momOpen = sessionOpen > 0 ? (lastPrice - sessionOpen) / sessionOpen : 0;

    let mom30m = momOpen;
    if (validPairs.length >= 6) {
      const pastClose = validPairs[validPairs.length - 6].c;
      mom30m = pastClose > 0 ? (lastPrice - pastClose) / pastClose : 0;
    } else if (validPairs.length >= 2) {
      const pastClose = validPairs[0].c;
      mom30m = pastClose > 0 ? (lastPrice - pastClose) / pastClose : 0;
    }

    const data = {
      regularMarketPrice: lastPrice,
      chartPreviousClose: prevClose,
      sessionOpen,
      momOpen,
      mom30m,
    };

    priceCache.set(symbol, { data, timestamp: now });
    return data;
  } catch (err) {
    log(`[Feed] Error fetching Yahoo for ${symbol}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

// Venue API requests with exponential backoff retry
async function venueRequest(endpoint, method = 'GET', body = null, apiKey, apiUrl) {
  const url = `${apiUrl.replace(/\/+$/, '')}${endpoint}`;
  let attempt = 0;
  while (attempt < 5) {
    attempt++;
    try {
      const headers = {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      };
      const opts = { method, headers };
      if (body) opts.body = JSON.stringify(body);

      const res = await fetch(url, opts);
      if (res.ok) {
        if (res.status === 204) return {};
        return await res.json();
      }

      const text = await res.text();
      if (res.status >= 500) {
        log(`[Venue] ${method} ${endpoint} HTTP ${res.status}: ${text}. Retry ${attempt}/5...`);
        if (attempt < 5) {
          await sleep(Math.pow(2, attempt) * 400);
          continue;
        }
      } else {
        log(`[Venue] ${method} ${endpoint} client error HTTP ${res.status}: ${text}`);
        return { error: true, status: res.status, body: text };
      }
    } catch (err) {
      log(`[Venue] ${method} ${endpoint} network error: ${err instanceof Error ? err.message : String(err)}. Retry ${attempt}/5...`);
      if (attempt < 5) {
        await sleep(Math.pow(2, attempt) * 400);
        continue;
      }
    }
  }
  return { error: true, status: 0, body: 'Max retries exceeded' };
}

async function main() {
  const apiKey = process.env.CT_API_KEY;
  const commit8 = process.env.RACE_COMMIT8;

  if (!apiKey) {
    console.error('[Error] Missing required environment variable: CT_API_KEY');
    process.exit(1);
  }
  if (!commit8 || commit8.length !== 8) {
    console.error('[Error] Missing or invalid RACE_COMMIT8 (must be exactly 8 hex chars)');
    process.exit(1);
  }

  const apiUrl = process.env.PREDICTED_API_URL || 'https://api.predicted.gg';
  const stateFileDefault = path.resolve(__dirname, 'bot-state.json');
  const stateFile = process.env.BOT_STATE_FILE || stateFileDefault;
  const dryRun = process.env.DRY_RUN === '1';
  const once = process.env.ONCE === '1';

  let state = {
    seq: 0,
    fills: 0,
    startEquity: null,
    lastEquity: null,
    done: false,
    phases: {},
  };

  if (fs.existsSync(stateFile)) {
    try {
      const data = fs.readFileSync(stateFile, 'utf8');
      state = JSON.parse(data);
      log(`[State] Loaded existing state from ${stateFile} (seq: ${state.seq}, fills: ${state.fills}, done: ${state.done})`);
    } catch (err) {
      log(`[State] Warning: Failed to parse state file, starting fresh: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function saveState() {
    try {
      const tmpFile = `${stateFile}.tmp`;
      fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2), 'utf8');
      fs.renameSync(tmpFile, stateFile);
    } catch (err) {
      log(`[Error] Failed to save state file: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (state.done && !once && !dryRun) {
    log('[Bot] State indicates bot is already done. Exiting 0.');
    process.exit(0);
  }

  process.on('SIGTERM', () => {
    log('[Bot] SIGTERM received. Saving state and exiting gracefully.');
    saveState();
    process.exit(0);
  });

  log(`[Bot] Starting bot loop. Dry run: ${dryRun}, Once: ${once}, Commit8: ${commit8}`);

  while (true) {
    const now = new Date();
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth() + 1;
    const day = now.getUTCDate();
    const hours = now.getUTCHours();
    const minutes = now.getUTCMinutes();
    const totalMins = hours * 60 + minutes;

    const isRaceDay = (year === 2026 && month === 12 && day === 22);
    const marketOpenMins = 14 * 60 + 30;
    const marketCloseMins = 21 * 60;
    const postCloseMins = 21 * 60 + 5;

    const accountRes = await venueRequest('/v1/account', 'GET', null, apiKey, apiUrl);
    if (accountRes.error) {
      log(`[Bot] Failed to fetch account info: ${JSON.stringify(accountRes)}`);
      if (once) break;
      await sleep(45000);
      continue;
    }

    const equity = parseFloat(accountRes.equity || accountRes.net_liquidation_value || '100000');
    const cash = parseFloat(accountRes.cash || '100000');

    if (state.startEquity == null) {
      state.startEquity = equity;
    }
    state.lastEquity = equity;

    const posRes = await venueRequest('/v1/positions', 'GET', null, apiKey, apiUrl);
    const rawPositions = Array.isArray(posRes) ? posRes : (posRes.positions || posRes.items || []);
    const positionsMap = {};
    for (const p of rawPositions) {
      const sym = p.symbol || p.ticker;
      if (sym) {
        const q = parseFloat(p.qty || p.quantity || '0');
        const avg = parseFloat(p.avg_entry_price || p.average_price || p.cost_basis || '0');
        positionsMap[sym] = { qty: q, avgEntry: avg };
      }
    }

    const feedData = {};
    for (const sym of UNIVERSE) {
      const data = await fetchYahooData(sym);
      if (data) {
        feedData[sym] = data;
      }
    }

    const inMarketSession = isRaceDay && totalMins >= marketOpenMins && totalMins <= marketCloseMins;
    let totalExposure = 0;

    if (inMarketSession) {
      for (const [sym, pos] of Object.entries(positionsMap)) {
        const feed = feedData[sym];
        const price = feed ? feed.regularMarketPrice : pos.avgEntry;
        const mVal = Math.abs(pos.qty * price);
        totalExposure += mVal;

        if (!state.phases[sym]) state.phases[sym] = {};
        const symState = state.phases[sym];
        if (symState.entryPrice == null && pos.avgEntry > 0) {
          symState.entryPrice = pos.avgEntry;
        }

        if (symState.entryPrice && price > 0 && !symState.stopped && pos.qty > 0) {
          const drop = (symState.entryPrice - price) / symState.entryPrice;
          if (drop >= 0.018) {
            log(`[Risk] STOP-LOSS triggered for ${sym}: entry ${symState.entryPrice}, current ${price} (${(drop*100).toFixed(2)}% drop). Selling fully.`);
            state.seq++;
            const clientOrderId = `mf1.${commit8}.${state.seq}`;
            const sellBody = {
              symbol: sym,
              asset_class: 'stock',
              side: 'sell',
              type: 'market',
              qty: String(pos.qty.toFixed(6)),
              time_in_force: 'day',
              client_order_id: clientOrderId,
            };
            log(`[Order] Executing Stop-Loss SELL ${pos.qty} ${sym} | client_order_id: ${clientOrderId}`);
            if (!dryRun) {
              const res = await venueRequest('/v1/orders', 'POST', sellBody, apiKey, apiUrl);
              if (!res.error) {
                state.fills++;
                symState.stopped = true;
                log(`[Order] Stop-loss filled for ${sym}`);
              } else {
                log(`[Order] Stop-loss order failed: ${JSON.stringify(res)}`);
              }
            }
          }
        }
      }

      if (state.startEquity && equity <= state.startEquity * 0.994) {
        log(`[Risk] KILL SWITCH triggered! Equity ${equity} <= startEquity ${state.startEquity} * 0.994. Flattening all positions.`);
        for (const [sym, pos] of Object.entries(positionsMap)) {
          if (pos.qty > 0) {
            state.seq++;
            const clientOrderId = `mf1.${commit8}.${state.seq}`;
            const sellBody = {
              symbol: sym,
              asset_class: 'stock',
              side: 'sell',
              type: 'market',
              qty: String(pos.qty.toFixed(6)),
              time_in_force: 'day',
              client_order_id: clientOrderId,
            };
            log(`[KillSwitch] SELL ${pos.qty} ${sym} | client_order_id: ${clientOrderId}`);
            if (!dryRun) {
              await venueRequest('/v1/orders', 'POST', sellBody, apiKey, apiUrl);
              state.fills++;
            }
          }
        }
        state.done = true;
        saveState();
        log('[Bot] Kill switch completed. Exiting 0.');
        process.exit(0);
      }
    } else {
      for (const [sym, pos] of Object.entries(positionsMap)) {
        const feed = feedData[sym];
        const price = feed ? feed.regularMarketPrice : pos.avgEntry;
        totalExposure += Math.abs(pos.qty * price);
      }
    }

    if (!isRaceDay) {
      log(`[Clock] Today is not race day (2026-12-22). Current UTC: ${now.toISOString()}. Waiting...`);
      saveState();
      if (once) break;
      await sleep(90000);
      continue;
    }

    if (totalMins < marketOpenMins) {
      log(`[Clock] Pre-market waiting. Current time UTC: ${hours}:${minutes}. Market opens at 14:30 UTC.`);
      saveState();
      if (once) break;
      await sleep(90000);
      continue;
    }

    if (totalMins >= postCloseMins || (hours === 21 && minutes >= 5)) {
      log(`[Clock] Post-market close (${hours}:${minutes} UTC). Final account equity: ${equity}`);
      state.done = true;
      saveState();
      log('[Bot] Race session finished. Exiting 0.');
      process.exit(0);
    }

    log(`[Session] Time: ${hours}:${minutes} UTC | Equity: ${equity.toFixed(2)} | Cash: ${cash.toFixed(2)} | Exposure: ${totalExposure.toFixed(2)} | Fills: ${state.fills}`);

    async function placeBuy(sym, notionalAmt) {
      state.seq++;
      const clientOrderId = `mf1.${commit8}.${state.seq}`;
      const buyBody = {
        symbol: sym,
        asset_class: 'stock',
        side: 'buy',
        type: 'market',
        notional: String(notionalAmt.toFixed(2)),
        time_in_force: 'day',
        client_order_id: clientOrderId,
      };
      log(`[Order] BUY $${notionalAmt.toFixed(2)} ${sym} | client_order_id: ${clientOrderId}`);
      if (!dryRun) {
        const res = await venueRequest('/v1/orders', 'POST', buyBody, apiKey, apiUrl);
        if (!res.error) {
          state.fills++;
          log(`[Order] Buy filled for ${sym}`);
          return true;
        } else {
          log(`[Order] Buy failed for ${sym}: ${JSON.stringify(res)}`);
          return false;
        }
      } else {
        state.fills++;
        return true;
      }
    }

    async function placeSellQty(sym, qtyVal) {
      state.seq++;
      const clientOrderId = `mf1.${commit8}.${state.seq}`;
      const sellBody = {
        symbol: sym,
        asset_class: 'stock',
        side: 'sell',
        type: 'market',
        qty: String(qtyVal.toFixed(6)),
        time_in_force: 'day',
        client_order_id: clientOrderId,
      };
      log(`[Order] SELL QTY ${qtyVal.toFixed(6)} ${sym} | client_order_id: ${clientOrderId}`);
      if (!dryRun) {
        const res = await venueRequest('/v1/orders', 'POST', sellBody, apiKey, apiUrl);
        if (!res.error) {
          state.fills++;
          log(`[Order] Sell filled for ${sym}`);
          return true;
        } else {
          log(`[Order] Sell failed for ${sym}: ${JSON.stringify(res)}`);
          return false;
        }
      } else {
        state.fills++;
        return true;
      }
    }

    const tranche1StartMins = 14 * 60 + 40;
    const tranche2StartMins = 16 * 60;
    const trimStartMins = 18 * 60 + 5;
    const flattenStartMins = 20 * 60 + 35;

    if (totalMins >= tranche1StartMins) {
      for (const sym of UNIVERSE) {
        if (!state.phases[sym]) state.phases[sym] = {};
        const symState = state.phases[sym];
        if (symState.stopped || symState.tranche1Done) continue;

        const feed = feedData[sym];
        if (!feed) continue;

        const mom = feed.momOpen;
        const targetNotional = equity * 0.015;

        if (mom >= -0.0035) {
          const success = await placeBuy(sym, targetNotional);
          if (success) {
            symState.tranche1Done = true;
            symState.entryPrice = feed.regularMarketPrice;
          }
        } else if (totalMins >= 16 * 60 + 30) {
          if (mom >= -0.010) {
            const success = await placeBuy(sym, targetNotional * 0.5);
            if (success) {
              symState.tranche1Done = true;
              symState.entryPrice = feed.regularMarketPrice;
              log(`[Tranche1] Deferred entry for ${sym} at half size due to weak momentum ${(mom*100).toFixed(2)}%`);
            }
          } else {
            symState.tranche1Done = true;
            log(`[Tranche1] Skipped ${sym} due to severe negative momentum ${(mom*100).toFixed(2)}%`);
          }
        }
      }
    }

    const tranche2EndMins = 17 * 60 + 30; // 17:30 UTC

    if (totalMins >= tranche2StartMins) {
      if (totalMins <= tranche2EndMins) {
        const sortedByMom = [...UNIVERSE].map(sym => ({
          sym,
          mom: feedData[sym] ? feedData[sym].momOpen : -999,
        })).sort((a, b) => b.mom - a.mom);

        for (const sym of UNIVERSE) {
          if (!state.phases[sym]) state.phases[sym] = {};
          const symState = state.phases[sym];
          if (symState.stopped || symState.tranche2Done || !symState.tranche1Done) continue;

          const feed = feedData[sym];
          if (!feed) continue;

          if (totalExposure >= equity * TOTAL_EXPOSURE_CAP_PCT) {
            break;
          }

          const positiveMom = sortedByMom.filter(x => x.mom > 0);
          let eligible = false;
          if (positiveMom.length > 0) {
            if (feed.momOpen > 0) eligible = true;
          } else {
            const top3LeastNeg = sortedByMom.slice(0, 3).map(x => x.sym);
            if (top3LeastNeg.includes(sym)) eligible = true;
          }

          if (eligible) {
            const targetNotional = equity * 0.015;
            const success = await placeBuy(sym, targetNotional);
            if (success) {
              symState.tranche2Done = true;
              log(`[Tranche2] Added tranche 2 for ${sym}`);
            }
          }
        }
      } else {
        // After 17:30 UTC, close Tranche 2 window and mark unbought symbols as done
        for (const sym of UNIVERSE) {
          if (!state.phases[sym]) state.phases[sym] = {};
          const symState = state.phases[sym];
          if (!symState.tranche2Done) {
            symState.tranche2Done = true;
            log(`[Tranche2] Window closed at 17:30 UTC. Skipping tranche 2 for ${sym}.`);
          }
        }
      }
    }

    if (totalMins >= trimStartMins) {
      for (const [sym, pos] of Object.entries(positionsMap)) {
        if (!state.phases[sym]) state.phases[sym] = {};
        const symState = state.phases[sym];
        if (symState.trimmed || pos.qty <= 0) continue;

        const trimQty = pos.qty * 0.15;
        if (trimQty > 0.000001) {
          const success = await placeSellQty(sym, trimQty);
          if (success) {
            symState.trimmed = true;
            log(`[Trim] Locked 15% profit/variance reduction for ${sym} (${trimQty.toFixed(6)} shares)`);
          }
        }
      }
    }

    if (totalMins >= flattenStartMins) {
      if (!state.flattenDone) {
        if (equity >= state.startEquity * 0.998) {
          log(`[Flatten] Equity ${equity.toFixed(2)} >= startEquity * 0.998 (${(state.startEquity * 0.998).toFixed(2)}). Re-fetching fresh positions to flatten.`);
          const freshPosRes = await venueRequest('/v1/positions', 'GET', null, apiKey, apiUrl);
          const freshRawPositions = Array.isArray(freshPosRes) ? freshPosRes : (freshPosRes.positions || freshPosRes.items || []);
          const freshPositionsMap = {};
          for (const p of freshRawPositions) {
            const sym = p.symbol || p.ticker;
            if (sym) {
              freshPositionsMap[sym] = parseFloat(p.qty || p.quantity || '0');
            }
          }

          let allCleared = true;
          for (const [sym, qVal] of Object.entries(freshPositionsMap)) {
            if (qVal > 0.000001) {
              const success = await placeSellQty(sym, qVal);
              if (!success) allCleared = false;
            }
          }
          if (allCleared) {
            state.flattenDone = true;
            log('[Flatten] All positions flattened successfully using fresh venue positions.');
          }
        } else {
          log(`[Flatten] Equity ${equity.toFixed(2)} below startEquity * 0.998. Holding positions to avoid locking loss.`);
          state.flattenDone = true;
        }
      }
    }

    saveState();
    if (once) break;
    await sleep(45000);
  }
}

main();
