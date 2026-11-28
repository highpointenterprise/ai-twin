import { readFile, writeFile } from 'node:fs/promises';
const file = process.argv[2];
const task = JSON.parse(await readFile(file, 'utf8'));
const server = task.containerDefinitions.find(c => c.name === 'server');
if (!server) throw new Error('Backend container not found');
const settings = new Map((server.environment ?? []).map(e => [e.name, e.value]));
if (!settings.has('GLOBAL_CALL_LIMIT')) {
  for (const [key, value] of Object.entries({ GLOBAL_CALL_LIMIT: '4', MAX_CONCURRENT_CALLS: '4', CALLS_PER_MINUTE: '12',
    DIAL_PARALLELISM: '1', TTS_CONCURRENCY_LIMIT: '5', MAX_WORKSPACE_WORKERS: '4', MAX_QUEUED_CALLS: '100000', ARTIFACT_CONCURRENCY: '1' })) settings.set(key, value);
}
settings.set('GLOBAL_REDIS_PREFIX', settings.get('GLOBAL_REDIS_PREFIX') ?? settings.get('REDIS_PREFIX') ?? 'ai-twin');
settings.set('TASK_CPU_VCPU', String(Number(task.cpu) / 1024));
settings.set('TASK_MEMORY_MB', String(Number(task.memory)));
server.environment = [...settings].map(([name, value]) => ({ name, value }));
server.secrets = (server.secrets ?? []).filter(s => s.name !== 'DEPLOYMENT_API_SECRET');
server.secrets.push({ name: 'DEPLOYMENT_API_SECRET', valueFrom: 'arn:aws:secretsmanager:us-east-2:816122929057:secret:ai-twin/deployment-api-secret-XosLFi' });
server.stopTimeout = 120;
server.healthCheck = { command: ['CMD-SHELL', `node -e "Promise.all([8080,8081].map(p=>fetch('http://127.0.0.1:'+p+'/live',{signal:AbortSignal.timeout(1500)}).then(r=>{if(!r.ok)throw Error()}))).then(()=>process.exit(0),()=>process.exit(1))"`], interval: 30, timeout: 5, retries: 3, startPeriod: 60 };
await writeFile(file, JSON.stringify(task));
