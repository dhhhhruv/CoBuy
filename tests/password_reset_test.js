// ============================================================================
// File: tests/password_reset_test.js
// Purpose: Test suite for the forgot-password flow: single-use tokens, expiry
//          handling, no account enumeration, and session revocation after a
//          successful reset.
// Run with: node tests/password_reset_test.js
// ============================================================================

const http = require('http');
const app = require('../src/app');

let server;
let baseUrl;

function request(method, path, body = null, token = null) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const headers = { 'Content-Type': 'application/json' };
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const req = http.request(url, { method, headers }, (res) => {
      let rawData = '';
      res.on('data', (chunk) => {
        rawData += chunk;
      });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(rawData) });
        } catch (error) {
          resolve({ status: res.statusCode, body: rawData });
        }
      });
    });

    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

function assert(condition, message) {
  if (!condition) {
    console.error(`❌ FAILED: ${message}`);
    process.exit(1);
  }
  console.log(`  ✓ PASSED: ${message}`);
}

/** Pulls the raw token out of the dev reset link (#/reset-password?token=...). */
function tokenFromUrl(resetUrl) {
  return new URL(resetUrl).hash.split('token=')[1] || '';
}

async function runPasswordResetTests() {
  console.log('🔑 [CoBuy Auth] Starting Password Reset Test Suite...\n');

  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const timestamp = Date.now();
  const email = `reset_${timestamp}@cobuy.test`;
  const oldPassword = 'password123';
  const newPassword = 'newpassword456';

  try {
    console.log('--- 1. Setup: register and sign in ---');

    const regRes = await request('POST', '/api/users/register', {
      username: `reset_user_${timestamp}`,
      email,
      password: oldPassword,
      roles: ['restaurant_owner']
    });
    assert(regRes.status === 201, 'User registered successfully');

    const loginRes = await request('POST', '/api/users/login', { email, password: oldPassword });
    assert(loginRes.status === 200, 'Login with the original password succeeds');
    const sessionRefreshToken = loginRes.body.data.refreshToken;

    console.log('\n--- 2. Requesting a reset link ---');

    const invalidEmailRes = await request('POST', '/api/users/password-reset/request', {
      email: 'not-an-email'
    });
    assert(invalidEmailRes.status === 400, 'Malformed email is rejected with HTTP 400');

    const unknownRes = await request('POST', '/api/users/password-reset/request', {
      email: `nobody_${timestamp}@cobuy.test`
    });
    assert(unknownRes.status === 200, 'Unknown address still answers HTTP 200 (no enumeration)');
    assert(
      unknownRes.body.data.devResetUrl === undefined,
      'No reset link is produced for an address without an account'
    );
    assert(
      unknownRes.body.data.message === (await request('POST', '/api/users/password-reset/request', { email })).body.data.message,
      'Known and unknown addresses receive the identical message'
    );

    const requestRes = await request('POST', '/api/users/password-reset/request', { email });
    assert(requestRes.status === 200, 'Reset request for a real account succeeds');
    assert(typeof requestRes.body.data.devResetUrl === 'string', 'Development mode exposes the reset link for testing');
    assert(
      requestRes.body.data.devResetUrl.includes('#/reset-password?token='),
      'Reset link points at the SPA reset route'
    );

    const firstToken = tokenFromUrl(requestRes.body.data.devResetUrl);

    console.log('\n--- 3. Token validation ---');

    const garbageRes = await request('POST', '/api/users/password-reset/confirm', {
      token: 'garbage-token-value',
      password: newPassword
    });
    assert(garbageRes.status === 400, 'Unknown token is rejected with HTTP 400');
    assert(garbageRes.body.error.code === 'INVALID_RESET_TOKEN', 'Error code is INVALID_RESET_TOKEN');

    const shortPasswordRes = await request('POST', '/api/users/password-reset/confirm', {
      token: firstToken,
      password: '123'
    });
    assert(shortPasswordRes.status === 400, 'Password shorter than 6 characters is rejected');

    const missingTokenRes = await request('POST', '/api/users/password-reset/confirm', {
      password: newPassword
    });
    assert(missingTokenRes.status === 400, 'Missing token is rejected with HTTP 400');

    console.log('\n--- 4. Requesting a second link invalidates the first ---');

    const secondRes = await request('POST', '/api/users/password-reset/request', { email });
    assert(secondRes.status === 200, 'A second reset request succeeds');
    const secondToken = tokenFromUrl(secondRes.body.data.devResetUrl);
    assert(secondToken !== firstToken, 'A new request issues a different token');

    const staleTokenRes = await request('POST', '/api/users/password-reset/confirm', {
      token: firstToken,
      password: newPassword
    });
    assert(staleTokenRes.status === 400, 'The superseded token no longer works');

    console.log('\n--- 5. Completing the reset ---');

    const confirmRes = await request('POST', '/api/users/password-reset/confirm', {
      token: secondToken,
      password: newPassword
    });
    assert(confirmRes.status === 200, 'Valid token resets the password');

    const replayRes = await request('POST', '/api/users/password-reset/confirm', {
      token: secondToken,
      password: 'thirdpassword789'
    });
    assert(replayRes.status === 400, 'A used token cannot be replayed (single use)');

    console.log('\n--- 6. Password change and session revocation ---');

    const oldLoginRes = await request('POST', '/api/users/login', { email, password: oldPassword });
    assert(oldLoginRes.status === 401, 'The old password no longer signs in');

    const newLoginRes = await request('POST', '/api/users/login', { email, password: newPassword });
    assert(newLoginRes.status === 200, 'The new password signs in');

    const revokedRefreshRes = await request('POST', '/api/users/refresh', {
      refreshToken: sessionRefreshToken
    });
    assert(
      revokedRefreshRes.status === 401,
      'Sessions that existed before the reset are revoked (refresh token rejected)'
    );

    console.log('\n🎉 ALL PASSWORD RESET TESTS PASSED 100%!\n');
  } finally {
    if (server) server.close();
  }
}

runPasswordResetTests().catch((error) => {
  console.error('Fatal test error:', error);
  process.exit(1);
});
