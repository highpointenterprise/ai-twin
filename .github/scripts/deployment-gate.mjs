import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

export async function deploymentGate({ mode, token, baseUrl = 'https://api.zynaptai.com', request = fetch,
  sleep = ms => delay(ms), now = Date.now, waitMs = mode === 'drain' ? 15 * 60_000 : 120_000, log = console.log }) {
  if (!['drain', 'resume'].includes(mode) || !token || token.length < 32) throw new Error('Invalid deployment gate configuration');
  if (new URL(baseUrl).protocol !== 'https:') throw new Error('Deployment control requires HTTPS');
  const control = async action => {
    const response = await request(`${baseUrl}/internal/deployment/${action}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000), redirect: 'error',
    });
    if (!response.ok) throw new Error(`Deployment control failed (HTTP ${response.status})`);
    const state = await response.json();
    if (!Number.isSafeInteger(state.activeCalls) || state.activeCalls < 0 || typeof state.draining !== 'boolean')
      throw new Error('Invalid deployment status response');
    return state;
  };
  const deadline = now() + waitMs;
  let emptyChecks = 0;
  do {
    if (mode === 'drain') {
      const state = await control('drain');
      if (!state.draining) throw new Error('Call queue did not pause');
      log(`Queue paused; ${state.activeCalls} active calls remaining`);
      emptyChecks = state.activeCalls === 0 ? emptyChecks + 1 : 0;
      if (emptyChecks >= 2) return;
    } else {
      let healthy = false;
      try {
        const response = await request(`${baseUrl}/health`, { signal: AbortSignal.timeout(10_000), redirect: 'error' });
        const health = response.ok ? await response.json() : undefined;
        healthy = health?.status === 'ok' && ['database', 'redis', 'workspaces', 'resources'].every(key => health?.checks?.[key] === true);
      } catch {}
      if (healthy) {
        const state = await control('resume');
        if (state.draining) throw new Error('Call queue did not resume');
        log('Healthy backend verified; call queue resumed');
        return;
      }
      log('Waiting for a healthy backend before resuming calls');
    }
    await sleep(5000);
  } while (now() < deadline);
  throw new Error(mode === 'drain' ? 'Active calls did not finish; deployment stopped' : 'Backend remains unhealthy; queue was not resumed');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await deploymentGate({ mode: process.argv[2], token: process.env.DEPLOYMENT_API_SECRET }); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
