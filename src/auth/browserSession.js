// Native API clients continue to use the JSON token contract. The same-origin
// web client uses an HttpOnly cookie for its rotating refresh credential.
module.exports = function browserSession(req, res, next) {
  if (req.get('X-CoBuy-Session') !== 'browser') return next();
  const options = {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    path: '/api/users'
  };
  if (req.path === '/refresh' || req.path === '/logout') {
    const pair = (req.get('cookie') || '')
      .split(';')
      .map((item) => item.trim())
      .find((item) => item.startsWith('cobuy_refresh='));
    if (pair) req.body.refreshToken = pair.slice('cobuy_refresh='.length);
  }
  const json = res.json.bind(res);
  res.json = (payload) => {
    const data = payload?.data;
    if (data?.refreshToken) {
      const days = Number(process.env.JWT_REFRESH_EXPIRES_IN_DAYS || 180);
      res.cookie('cobuy_refresh', data.refreshToken, { ...options, maxAge: days * 86400000 });
      delete data.refreshToken;
    }
    if (req.path === '/logout' && res.statusCode < 400) res.clearCookie('cobuy_refresh', options);
    res.set('Cache-Control', 'no-store');
    return json(payload);
  };
  next();
};
