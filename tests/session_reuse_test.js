// ============================================================================
// File: tests/session_reuse_test.js
// Owner: Dhruv (Database & Auth)
// Purpose: Verifies long-lived (sliding) sessions and refresh-token reuse
//          detection: replaying a rotated token ends its whole token family,
//          while a different sign-in is left untouched.
// Run with: node tests/session_reuse_test.js
// ============================================================================

// The 30 second grace window protects two tabs rotating at the same instant.
// Tests need the strict path, so the race window is disabled here.
process.env.REFRESH_REUSE_GRACE_SECONDS = '0';

const http = require('http');
const app = require('../src/app');
const prisma = require('../src/db/prisma');

let server;
let baseUrl;

function request(method, path, body = null, token = null) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;

    const req = http.request(url, { method, headers }, (res) => {
      let rawData = '';
      res.on('data', (chunk) => {
        rawData += chunk;
      });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(rawData) });
        } catch (e) {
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

async function signIn(email, password) {
  const res = await request('POST', '/api/users/login', { email, password });
  assert(res.status === 200, `Sign in succeeds for ${email}`);
  return res.body.data;
}

async function runSessionReuseTests() {
  console.log('🔐 [CoBuy Auth] Starting sliding session & refresh reuse tests...\n');

  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const timestamp = Date.now();
    const user = {
      username: `reuse_${timestamp}`,
      email: `reuse_${timestamp}@cobuy.test`,
      password: 'password123',
      roles: ['restaurant_owner']
    };

    const regRes = await request('POST', '/api/users/register', user);
    assert(regRes.status === 201, 'Test user registered');

    // ------------------------------------------------------------------------
    // 1. One sign-in, one token family
    // ------------------------------------------------------------------------
    console.log('\n--- 1. Token family ---');

    const first = await signIn(user.email, user.password);
    const userId = first.user.userId;
    let current = first.refreshToken;

    const rotated = await request('POST', '/api/users/refresh', { refreshToken: current });
    assert(rotated.status === 200, 'A live refresh token is exchanged for a new pair');
    assert(rotated.body.data.refreshToken !== current, 'Rotation replaces the refresh token');

    const previousToken = current;
    current = rotated.body.data.refreshToken;

    const rows = await prisma.refresh_tokens.findMany({ where: { user_id: userId } });
    assert(rows.length === 2, 'Rotation keeps both rows so a replay can be recognised');
    assert(
      rows.every((row) => row.family_id && row.family_id === rows[0].family_id),
      'Every rotation of one sign-in shares one family_id'
    );
    assert(
      rows.find((row) => row.revoked)?.revoked_at instanceof Date,
      'A rotated token records when it was revoked'
    );

    const sliding = rows.find((row) => row.revoked === false);
    assert(
      sliding.expires_at.getTime() > Date.now() + 100 * 24 * 60 * 60 * 1000,
      'The replacement token carries a long (sliding) session window'
    );

    // ------------------------------------------------------------------------
    // 2. Replaying a rotated token ends the whole family
    // ------------------------------------------------------------------------
    console.log('\n--- 2. Reuse detection ---');

    const replay = await request('POST', '/api/users/refresh', { refreshToken: previousToken });
    assert(replay.status === 401, 'Replaying a rotated refresh token is refused');
    assert(
      replay.body.error.code === 'REFRESH_TOKEN_REUSED',
      'Replay reports REFRESH_TOKEN_REUSED instead of a generic invalid token'
    );

    const afterReuse = await request('POST', '/api/users/refresh', { refreshToken: current });
    assert(afterReuse.status === 401, 'The replacement token of that chain is revoked too');
    assert(
      afterReuse.body.error.code === 'REFRESH_TOKEN_REUSED',
      'The whole family reports REFRESH_TOKEN_REUSED'
    );

    const familyRows = await prisma.refresh_tokens.findMany({ where: { user_id: userId } });
    assert(familyRows.every((row) => row.revoked), 'Every token in the replayed family is revoked');

    const meWithKilledAccessToken = await request(
      'GET',
      '/api/users/me',
      null,
      rotated.body.data.accessToken
    );
    assert(
      meWithKilledAccessToken.status === 200,
      'Access tokens are stateless and stay valid for their 15 minutes after the session is ended'
    );

    // ------------------------------------------------------------------------
    // 3. A different sign-in is a different family and survives
    // ------------------------------------------------------------------------
    console.log('\n--- 3. Sessions are independent ---');

    const second = await signIn(user.email, user.password);
    const secondRotated = await request('POST', '/api/users/refresh', {
      refreshToken: second.refreshToken
    });
    assert(secondRotated.status === 200, 'A second sign-in rotates normally');

    const replaySecond = await request('POST', '/api/users/refresh', {
      refreshToken: second.refreshToken
    });
    assert(replaySecond.status === 401, 'Replaying the second sign-in is refused');

    const third = await signIn(user.email, user.password);
    const thirdRefresh = await request('POST', '/api/users/refresh', {
      refreshToken: third.refreshToken
    });
    assert(
      thirdRefresh.status === 200,
      'Ending one token family does not sign the user out of another session'
    );

    const families = new Set(
      (await prisma.refresh_tokens.findMany({ where: { user_id: userId } })).map((r) => r.family_id)
    );
    assert(families.size === 3, 'Three separate sign-ins keep three separate token families');

    // ------------------------------------------------------------------------
    // 4. Logout still ends its own session
    // ------------------------------------------------------------------------
    console.log('\n--- 4. Logout ---');

    const logout = await request('POST', '/api/users/logout', {
      refreshToken: thirdRefresh.body.data.refreshToken
    });
    assert(logout.status === 200, 'Logout succeeds');

    const afterLogout = await request('POST', '/api/users/refresh', {
      refreshToken: thirdRefresh.body.data.refreshToken
    });
    assert(afterLogout.status === 401, 'A logged-out refresh token cannot be used');
    assert(
      afterLogout.body.error.code === 'INVALID_REFRESH_TOKEN',
      'Logout is not reported as reuse (the user ended it deliberately)'
    );

    // ------------------------------------------------------------------------
    // 5. Unknown tokens are still plain rejections
    // ------------------------------------------------------------------------
    console.log('\n--- 5. Unknown token ---');

    const garbage = await request('POST', '/api/users/refresh', {
      refreshToken: 'not-a-real-token-'.repeat(4)
    });
    assert(garbage.status === 401, 'Unknown refresh token is refused');
    assert(
      garbage.body.error.code === 'INVALID_REFRESH_TOKEN',
      'Unknown token is not confused with reuse detection'
    );

    console.log('\n🎉 ALL SLIDING SESSION & REUSE DETECTION TESTS PASSED 100%!\n');
  } finally {
    if (server) server.close();
    await prisma.$disconnect();
  }
}

runSessionReuseTests().catch(async (err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
