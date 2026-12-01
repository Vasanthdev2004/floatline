// The launch page. It asks the local server (scripts/launch.mjs) for each transaction, hands it to
// the connected wallet, and reports the hash back. The wallet signs; this file never sees a key.

const BSC = { chainId: '0x38', chainName: 'BNB Smart Chain', nativeCurrency: { name: 'BNB', symbol: 'BNB', decimals: 18 }, rpcUrls: ['https://bsc-dataseed.bnbchain.org'], blockExplorerUrls: ['https://bscscan.com'] };

let status = null;
let busy = '';
let wallet = null; // { info, provider } connected in this tab
let account = null;
const discovered = new Map();
const prepared = {}; // step -> the server's prepare answer, until it is sent
const maybePending = {}; // step -> the server's "may still be pending" message
let listeners = null; // the provider and handlers this tab listens to
const inputs = {};
let pollTimer = null;

const $ = (sel) => document.querySelector(sel);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '');
const scan = (kind, value) => `<a href="https://bscscan.com/${kind}/${esc(value)}" target="_blank" rel="noreferrer"><code>${esc(value)}</code></a>`;
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

async function api(method, path, body) {
  const headers = { 'x-floatline-launch': '1' };
  if (body) headers['content-type'] = 'application/json';
  const res = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(json.error || `The page server answered ${res.status}`), { serverCode: json.code ?? null });
  return json;
}

function showError(err) {
  const el = $('#error');
  if (!err) {
    el.classList.remove('show');
    el.textContent = '';
    return;
  }
  // 4001: the user rejected the request in the wallet.
  const msg = err?.code === 4001 ? 'Rejected in the wallet. Nothing was sent.' : err?.message || String(err);
  el.textContent = msg;
  el.classList.add('show');
  el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

// ── wallets (EIP-6963, with window.ethereum as the fallback) ───────────────

window.addEventListener('eip6963:announceProvider', (e) => {
  const d = e.detail;
  if (d?.info?.uuid && d.provider?.request) {
    discovered.set(d.info.uuid, d);
    render();
  }
});
window.dispatchEvent(new Event('eip6963:requestProvider'));
setTimeout(() => {
  if (!discovered.size && window.ethereum?.request) discovered.set('injected', { info: { uuid: 'injected', name: 'Browser wallet', icon: '' }, provider: window.ethereum });
  render();
}, 500);

async function ensureBsc(provider) {
  if (Number(await provider.request({ method: 'eth_chainId' })) === 56) return;
  try {
    await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: BSC.chainId }] });
  } catch (err) {
    const code = err?.code ?? err?.data?.originalError?.code;
    if (code !== 4902) throw err;
    await provider.request({ method: 'wallet_addEthereumChain', params: [BSC] });
  }
  if (Number(await provider.request({ method: 'eth_chainId' })) !== 56) throw new Error('The wallet is not on BNB Smart Chain (chain 56). Switch it there and try again.');
}

async function connect(uuid) {
  const d = discovered.get(uuid);
  if (!d) throw new Error('That wallet is gone. Reload the page.');
  const accounts = await d.provider.request({ method: 'eth_requestAccounts' });
  if (!accounts?.length) throw new Error('The wallet shared no account.');
  await ensureBsc(d.provider);
  if (listeners?.provider !== d.provider) {
    if (listeners) {
      listeners.provider.removeListener?.('accountsChanged', listeners.accounts);
      listeners.provider.removeListener?.('chainChanged', listeners.chain);
    }
    const accounts = (list) => {
      // Anything prepared for the previous account must not be sent from this one.
      for (const k of Object.keys(prepared)) delete prepared[k];
      account = list?.[0] ?? null;
      if (account) api('POST', '/api/wallet', { address: account }).then(setStatus, showError);
      else render();
    };
    const chain = () => render();
    d.provider.on?.('accountsChanged', accounts);
    d.provider.on?.('chainChanged', chain);
    listeners = { provider: d.provider, accounts, chain };
  }
  wallet = d;
  account = accounts[0];
  setStatus(await api('POST', '/api/wallet', { address: account }));
}

// ── actions ────────────────────────────────────────────────────────────────

async function prepare(step, nothingPending = false) {
  let answer;
  try {
    answer = await api('POST', '/api/prepare', { step, nothingPending });
  } catch (err) {
    if (err.serverCode === 'maybe-pending') {
      maybePending[step] = err.message;
      render();
      return;
    }
    throw err;
  }
  delete maybePending[step];
  if (answer.adopted) {
    setStatus(await api('GET', '/api/status'));
    return;
  }
  prepared[step] = answer;
  render();
}

async function send(step) {
  const p = prepared[step];
  if (!p?.tx) throw new Error('Prepare the transaction first.');
  if (!wallet || !account) throw new Error('Connect the wallet in this tab first (step 1).');
  if (!same(account, p.wallet)) {
    delete prepared[step];
    render();
    throw new Error(`The wallet is on ${account}, but this was prepared for ${p.wallet}. Switch back to that account, or prepare it again.`);
  }
  await ensureBsc(wallet.provider);
  const params = { from: account, data: p.tx.data, value: '0x0' };
  if (p.tx.to) params.to = p.tx.to;
  busy = 'Waiting for your wallet…';
  render();
  // The server checks that this preparation is still the current one, for this account, and
  // remembers that it went to the wallet.
  await api('POST', '/api/handing', { step, rev: p.rev, account });
  let hash;
  try {
    hash = await wallet.provider.request({ method: 'eth_sendTransaction', params: [params] });
  } catch (err) {
    if (err?.code === 4001) await api('POST', '/api/rejected', { step, rev: p.rev }).catch(() => {});
    throw err;
  }
  delete prepared[step];
  setStatus(await api('POST', '/api/sent', { step, hash }));
}

function download(name, json) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(json, null, 2)], { type: 'application/json' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const actions = {
  connect: (el) => connect(el.dataset.uuid),
  'safe-use': async () => setStatus(await api('POST', '/api/safe/use', { address: (inputs['safe-address'] ?? '').trim() })),
  prepare: (el) => prepare(el.dataset.step),
  'prepare-anyway': (el) => prepare(el.dataset.step, true),
  send: (el) => send(el.dataset.step),
  cancel: (el) => {
    delete prepared[el.dataset.step];
    render();
  },
  hash: async (el) => {
    const step = el.dataset.step;
    setStatus(await api('POST', '/api/sent', { step, hash: (inputs[`hash-${step}`] ?? '').trim() }));
  },
  forget: async () => setStatus(await api('POST', '/api/forget', {})),
  record: async () => setStatus(await api('POST', '/api/record', { merchant: (inputs.merchant ?? '').trim() })),
  recheck: async (el) => setStatus(await api('POST', '/api/recheck', { step: el.dataset.step })),
  refresh: async () => setStatus(await api('GET', '/api/status')),
  'download-batch': (el) => {
    const p = prepared[el.dataset.step];
    download(p.fileName, p.file);
  },
  'verify-file': async () => setStatus(await api('POST', '/api/verify', { submit: false })),
  'verify-submit': async () => setStatus(await api('POST', '/api/verify', { submit: true })),
};

document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-action]');
  if (!el || el.disabled || busy) return;
  e.preventDefault();
  showError(null);
  busy = el.dataset.busy || 'Working…';
  render();
  try {
    await actions[el.dataset.action](el);
  } catch (err) {
    showError(err);
  } finally {
    busy = '';
    render();
  }
});
document.addEventListener('input', (e) => {
  if (e.target.id) inputs[e.target.id] = e.target.value;
});

function setStatus(next) {
  status = next;
  render();
  clearTimeout(pollTimer);
  // Poll while a transaction is waiting to confirm; otherwise refresh now and then.
  pollTimer = setTimeout(() => api('GET', '/api/status').then(setStatus, showError), status?.pending ? 3000 : 30000);
}

// ── rendering ──────────────────────────────────────────────────────────────

const CHIP = { done: 'Done', ready: 'To do', pending: 'Confirming', locked: 'Waiting', failed: 'Check failed' };

function card(n, step, title, body) {
  const state = status?.steps?.[step] ?? 'locked';
  return `<li class="step" data-step="${step}" data-state="${state}">
    <div class="head"><div class="num">${state === 'done' ? '✓' : n}</div><h2>${esc(title)}</h2><span class="chip ${state}">${CHIP[state]}</span></div>
    <div class="body">${body}</div></li>`;
}

const kv = (rows) => `<table class="kv">${rows.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${v}</td></tr>`).join('')}</table>`;
const kvText = (rows) => kv(rows.map(([k, v]) => [k, esc(v)]));
const btn = (action, label, { cls = '', step = '', disabled = false, extra = '' } = {}) =>
  `<button class="${cls}" data-action="${action}"${step ? ` data-step="${step}"` : ''}${disabled || busy ? ' disabled' : ''} ${extra}>${label}</button>`;
const input = (id, placeholder) => `<input id="${id}" placeholder="${esc(placeholder)}" value="${esc(inputs[id] ?? '')}" spellcheck="false" autocomplete="off">`;

function checks(result, title) {
  if (!result) return '';
  return `<details${result.ok ? '' : ' open'}><summary class="${result.ok ? 'okline' : 'badline'}">${esc(title)}: ${result.ok ? 'all PASS' : 'FAIL'}</summary><pre>${esc(result.output)}</pre></details>`;
}

function pendingBlock(step) {
  const p = status.pending;
  if (!p || p.step !== step) return '';
  return `<div class="panel"><h3>Waiting for the transaction to confirm</h3>${scan('tx', p.hash)}
    <p class="muted">This updates by itself. If the wallet dropped or replaced it, paste the new hash below, or forget it and prepare again.</p>
    <div class="row">${btn('forget', 'Forget this transaction', { cls: 'ghost' })}</div></div>`;
}

function txFlow(step, { label, ready }) {
  const p = prepared[step];
  const note = status.notes?.[step] ? `<div class="note">${esc(status.notes[step])}</div>` : '';
  if (status.pending?.step === step) return pendingBlock(step) + alreadySent(step) + note;
  if (p?.safeApp) {
    return `${note}<div class="panel"><h3>Sign this in the Safe app</h3>${kvText(p.summary)}
      <p>Your Safe needs ${esc(p.summary[1][1])}. Open the Transaction Builder, drop in this file, check the call, sign, and execute. Then come back and check.</p>
      <div class="row">${btn('download-batch', `Download ${esc(p.fileName)}`, { step })}<a class="button ghost" href="${esc(p.appUrl)}" target="_blank" rel="noreferrer">Open the Safe app</a>${btn('refresh', 'Check the chain again', { cls: 'ghost' })}</div></div>`;
  }
  if (p?.tx) {
    return `${note}<div class="panel"><h3>Your wallet will ask you to confirm this</h3>${kvText(p.summary)}
      <div class="row">${btn('send', 'Send to wallet', { cls: 'primary', step, extra: 'data-busy="Waiting for your wallet…"' })}${btn('cancel', 'Cancel', { cls: 'ghost', step })}</div></div>`;
  }
  if (maybePending[step]) {
    return `${note}<div class="note">${esc(maybePending[step])}</div>
      <div class="row">${btn('prepare-anyway', 'My wallet shows nothing pending: prepare it again', { cls: 'ghost', step })}</div>${alreadySent(step)}`;
  }
  return `${note}<div class="row">${btn('prepare', label, { cls: 'primary', step, disabled: !ready })}</div>${status.attempts?.[step] ? alreadySent(step) : ''}`;
}

function alreadySent(step) {
  return `<details><summary>I already sent it</summary><p class="muted">If the wallet sent this step but the page did not hear back, paste its transaction hash. Only the transaction this page prepared is accepted.</p>
    <div class="row">${input(`hash-${step}`, '0x… transaction hash')}${btn('hash', 'Use this hash', { cls: 'ghost', step })}</div></details>`;
}

function render() {
  if (!status) return;
  const s = status;
  if (s.network.local) document.body.dataset.local = '1';
  $('#net').innerHTML = `${s.network.local ? '<strong class="badline">LOCAL TEST NODE: never use a real wallet here</strong> · ' : ''}BSC mainnet · chain ${esc(s.network.chainId)} · block ${esc(s.network.head)} · reads through ${esc(s.network.rpc)}${busy ? ` · <strong>${esc(busy)}</strong>` : ''}`;
  const parts = [];

  // 1. wallet
  {
    let body = '';
    if (s.wallet) {
      body += kv([
        ['Wallet', scan('address', s.wallet.address)],
        ['Balance', `${esc(Number(s.wallet.balance).toFixed(5))} BNB${Number(s.wallet.balance) < 0.005 ? ' <span class="badline">(send it about 0.01 BNB for gas)</span>' : ''}`],
        ['In this tab', wallet && account && same(account, s.wallet.address) ? `<span class="okline">connected, ${esc(wallet.info.name)}</span>` : 'not connected: connect again to send'],
      ]);
    } else body += '<p>The wallet that pays the gas for every step. It gets no powers over the contract; the Safe does.</p>';
    if (!(wallet && account && same(account, s.wallet?.address))) {
      if (!discovered.size) body += '<p class="note">No browser wallet found. Open this page in the browser that has your wallet extension.</p>';
      body += `<div class="row">${[...discovered.values()]
        .map((d) => `<button class="primary" data-action="connect" data-uuid="${esc(d.info.uuid)}"${busy ? ' disabled' : ''}>${d.info.icon?.startsWith('data:image/') ? `<img src="${esc(d.info.icon)}" alt="">` : ''}Connect ${esc(d.info.name)}</button>`)
        .join('')}</div>`;
    }
    parts.push(card(1, 'wallet', 'Connect your wallet', body));
  }

  // 2. Safe
  {
    let body = '';
    if (s.safe?.ok) {
      body += kv([
        ['Safe', scan('address', s.safe.address)],
        ['Owners', s.safe.owners.map((o) => `<code>${esc(o)}</code>${same(o, s.wallet?.address) ? ' (this wallet)' : ''}`).join('<br>')],
        ['Signatures needed', `${esc(s.safe.threshold)} of ${esc(s.safe.owners.length)}`],
        ['Version', esc(s.safe.version ?? 'unknown')],
        ['Safe app', `<a href="https://app.safe.global/home?safe=bnb:${esc(s.safe.address)}" target="_blank" rel="noreferrer">open it in app.safe.global</a>`],
      ]);
      if (s.safe.threshold === 1 && s.safe.owners.length === 1) body += '<p class="muted">One owner: this wallet alone holds the admin powers. Say so in PERMISSIONS.md. You can add owners later in the Safe app, with no waiting period.</p>';
      if (!s.safe.direct) body += '<p class="muted">This wallet cannot sign for the Safe alone, so steps 5 and 6 go through the Safe app.</p>';
    } else {
      body += '<p>JobVault\'s admin must be a Safe. Create one owned by this wallet (the official Safe 1.4.1 contracts on BSC), or use an official Safe you already have.</p>';
      if (s.safe && !s.safe.ok) body += `<div class="note">The Safe ${esc(s.safe.address)} is not usable: ${esc(s.safe.reason)}</div>`;
      if (s.safeInfra && !s.safeInfra.ok) body += `<div class="note">The official Safe contracts do not match on this chain: ${esc(s.safeInfra.problems.join('; '))}</div>`;
      body += txFlow('safe', { label: 'Create a Safe owned by this wallet', ready: s.steps.safe === 'ready' });
      if (s.steps.safe !== 'pending' && !prepared.safe) {
        body += `<details><summary>Use a Safe I already have</summary><div class="row">${input('safe-address', '0x… Safe address on BSC')}${btn('safe-use', 'Use this Safe', { cls: 'ghost', disabled: !s.wallet })}</div></details>`;
      }
    }
    parts.push(card(2, 'safe', 'Set up the Safe', body));
  }

  // 3. deploy
  {
    let body = '';
    if (s.vault?.ok) {
      body += kv([
        ['JobVault', scan('address', s.vault.address)],
        ['Deploy transaction', scan('tx', s.vault.deployTx)],
        ['Admin', `<code>${esc(s.vault.admin)}</code>${same(s.vault.admin, s.safe?.address) ? ' (the Safe)' : ' <span class="badline">not the Safe</span>'}`],
        ['Paused', esc(s.vault.paused)],
        ['Job cap', `${esc(Number(BigInt(s.vault.maxJobPayment) / 10n ** 16n) / 100)} USDT`],
      ]);
      body += checks(s.results.deployed, 'Checks after the deploy');
      if (s.results.deployed && !s.results.deployed.ok) body += `<div class="row">${btn('recheck', 'Run the checks again', { cls: 'ghost', step: 'deploy' })}</div>`;
    } else {
      body += '<p>Creates JobVault, paused and with no job cap, with the Safe as admin. Nothing can be escrowed until steps 5 and 6.</p>';
      if (s.recorded) body += `<div class="note">${esc(s.recorded.where)} already records JobVault ${esc(s.recorded.address)}. Never deploy a second one.</div>`;
      if (s.build.error) body += `<div class="note">${esc(s.build.error)}</div>`;
      else body += `<p class="muted">Built from commit <code>${esc(s.build.commit?.slice(0, 7))}</code> with ${esc(s.build.compiler ?? 'solc')}.</p>`;
      body += txFlow('deploy', { label: 'Prepare the deploy', ready: s.steps.deploy === 'ready' });
    }
    parts.push(card(3, 'deploy', 'Deploy JobVault', body));
  }

  // 4. record
  {
    let body = '<p>Writes the address into <code>skills/floatline/config.json</code> and <code>deployments/bsc-mainnet.json</code>. No transaction.</p>';
    if (s.results.record) body += `<details${s.results.record.ok ? '' : ' open'}><summary class="${s.results.record.ok ? 'okline' : 'badline'}">${s.results.record.ok ? 'Recorded' : 'Not recorded'}</summary><pre>${esc(s.results.record.output)}</pre></details>`;
    if (s.steps.record !== 'locked') {
      body += `<p class="muted">Optional: the team wallet that receives dataset payments.</p><div class="row">${input('merchant', '0x… merchant wallet (optional)')}${btn('record', s.results.record?.ok ? 'Record again' : 'Record the deployment', { cls: s.results.record?.ok ? 'ghost' : 'primary' })}</div>`;
    }
    parts.push(card(4, 'record', 'Record the deployment', body));
  }

  // 5. cap
  {
    let body = '<p>Safe transaction 1: <code>setMaxJobPayment(5 USDT)</code>. JobVault stays paused.</p>';
    if (s.steps.cap !== 'done') body += txFlow('cap', { label: 'Prepare the job cap', ready: s.steps.cap === 'ready' });
    body += checks(s.results.capped, 'Checks after the job cap');
    if (s.results.capped && !s.results.capped.ok && s.steps.open !== 'done') body += `<div class="row">${btn('recheck', 'Run the checks again', { cls: 'ghost', step: 'cap' })}</div>`;
    parts.push(card(5, 'cap', 'Set the job cap', body));
  }

  // 6. open
  {
    let body = '<p>Safe transaction 2: <code>setPaused(false)</code>. From here JobVault takes jobs.</p>';
    if (s.steps.open !== 'done') body += txFlow('open', { label: 'Prepare the opening', ready: s.steps.open === 'ready' });
    body += checks(s.results.live, 'Checks after opening');
    if (s.results.live && !s.results.live.ok) body += `<div class="row">${btn('recheck', 'Run the checks again', { cls: 'ghost', step: 'open' })}</div>`;
    parts.push(card(6, 'open', 'Open JobVault', body));
  }

  // 7. verify
  {
    let body = '<p>Publishes the source on BscScan so anyone can read the contract. No transaction.</p>';
    if (s.results.verify) body += `<details${s.results.verify.ok ? '' : ' open'}><summary class="${s.results.verify.ok ? 'okline' : 'badline'}">${s.results.verify.ok ? 'Verified on BscScan' : 'Not verified yet'}</summary><pre>${esc(s.results.verify.output)}</pre></details>`;
    if (s.steps.verify !== 'locked' && !s.results.verify?.ok) {
      if (s.results.verifyFile?.ok) {
        body += kv([
          ['1. File', '<a href="/api/verify-file" download>JobVault.standard-input.json</a>'],
          ['2. Page', `<a href="https://bscscan.com/verifyContract?a=${esc(s.vault.address)}" target="_blank" rel="noreferrer">bscscan.com/verifyContract</a>`],
          ['3. Settings', 'Solidity (Standard-Json-Input), compiler v0.8.26+commit.8a97fa7a, licence MIT'],
          ['4. Constructor arguments', `<code>${esc(s.results.verifyFile.constructorArgs)}</code>`],
        ]);
      }
      body += `<div class="row">${btn('verify-file', s.results.verifyFile?.ok ? 'Make the file again' : 'Prepare the verification file', { cls: s.etherscanKey ? 'ghost' : 'primary' })}${s.etherscanKey ? btn('verify-submit', 'Verify now with the Etherscan key', { cls: 'primary', extra: 'data-busy="Verifying on BscScan…"' }) : ''}</div>`;
    }
    parts.push(card(7, 'verify', 'Verify the source on BscScan', body));
  }

  if (s.steps.open === 'done') {
    parts.push(`<li class="step" data-state="done"><div class="head"><div class="num">✓</div><h2>JobVault is live</h2></div><div class="body">
      <p>Next, with the assistant: the test job between two team wallets, the backend on its host, the website pointed at it, and the record committed.</p></div></li>`);
  }

  const focus = document.activeElement?.id;
  $('#steps').innerHTML = parts.join('');
  if (focus) document.getElementById(focus)?.focus();
}

api('GET', '/api/status').then(setStatus, showError);
