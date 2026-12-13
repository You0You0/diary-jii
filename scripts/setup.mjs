import { createInterface } from 'node:readline/promises';

async function register(address) {
  const url = URL.parse(address);
  if (!url || url.protocol !== 'https:' || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw new Error('请提供自己的 Worker HTTPS 根地址，例如 npm run setup -- https://example.com');
  }

  const input = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const key = (await input.question(`确认目标为 ${url.origin}，输入 CRON_SECRET（会回显）：`)).trim();
    if (!key) throw new Error('未输入 CRON_SECRET，已取消。');
    url.pathname = '/setup';
    url.searchParams.set('key', key);
    url.searchParams.set('url', `${url.origin}/webhook`);
  } finally {
    input.close();
  }

  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`注册失败：HTTP ${response.status}，请核对 Worker 地址和 CRON_SECRET。`);
  const data = await response.json().catch(() => null);
  const webhook = data?.webhook?.ok === true;
  const commands = data?.commands?.ok === true;
  console.log({ webhook, commands });
  if (!webhook || !commands) throw new Error('注册未全部成功，请检查 BOT_TOKEN 和 Worker 部署状态。');
}

register(process.argv[2]).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
