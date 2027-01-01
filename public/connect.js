import { $ } from './ui.js';

const code = new URLSearchParams(location.search).get('code') ?? '';

async function start() {
  const response = await fetch(`/api/connect/look?code=${encodeURIComponent(code)}`);
  const answer = await response.json();
  $('code').textContent = /^[A-Z]{4}-[A-Z]{4}$/.test(code) ? code : '';
  if (response.status === 401) {
    $('text').textContent = 'Sign in with your work Google account to connect the laptop showing this code.';
    $('sign-in').href = `/auth/google?code=${encodeURIComponent(code)}`;
    $('sign-in').hidden = false;
  } else if (!response.ok) {
    $('text').textContent = answer.error;
  } else {
    $('text').textContent = `“${answer.machine}” wants to send its Claude Code usage as ${answer.email}. ` +
      'Go on only if you just ran the login command yourself and it shows this code.';
    $('approve').hidden = false;
  }
}

$('approve').addEventListener('click', async () => {
  $('approve').disabled = true;
  const response = await fetch('/api/connect/approve', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }),
  });
  $('text').textContent = response.ok ? 'Done. You can close this page and go back to the terminal.' : (await response.json()).error;
  $('approve').hidden = true;
});

start().catch(() => { $('text').textContent = 'Could not reach the server. Reload to try again.'; });
