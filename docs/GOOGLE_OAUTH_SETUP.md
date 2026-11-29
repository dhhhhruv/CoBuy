# Google OAuth setup

Everything on our side is already built. This is the checklist for the Google
Cloud Console, plus the two env vars the server needs.

Scopes used: `openid email profile` (`src/auth/oidcService.js`).

> **You do not need Google's app verification review.** That process only applies
> to *sensitive* or *restricted* scopes (Gmail, Drive, Calendar, and so on). Name
> and email are non-sensitive, so the consent screen works for any Google account
> as soon as it is configured. What you do need is a published (or in-testing)
> consent screen with a privacy policy URL — that page now exists in this app.

---

## 1. Project and consent screen

1. https://console.cloud.google.com → create (or pick) a project.
2. **APIs & Services → OAuth consent screen**
3. User type: **External**
4. Fill in:
   - **App name:** `CoBuy`
   - **User support email:** your email
   - **App logo:** optional, skip it (logos trigger a review)
   - **Application home page:** `https://your-domain`
   - **Application privacy policy link:** `https://your-domain/privacy`
   - **Application terms of service link:** `https://your-domain/terms`
   - **Authorized domains:** `your-domain` (the bare domain, no `https://`)
   - **Developer contact email:** your email
5. **Scopes:** add `openid`, `.../auth/userinfo.email`, `.../auth/userinfo.profile`.
   These are non-sensitive.
6. **Test users** (while the app is in *Testing*): add every Google account that
   should be able to sign in. In *Testing* mode only these accounts work.
7. When you are ready for anyone to sign in, click **Publish app**.

The privacy policy page is served at `/privacy` and the terms at `/terms`, both
without signing in. They are rendered by `src/client/js/pages/LegalPage.js`.

---

## 2. OAuth client

**APIs & Services → Credentials → Create credentials → OAuth client ID**

- Application type: **Web application**
- Name: `CoBuy Web`
- **Authorised JavaScript origins:**
  - `http://localhost:5055` (development)
  - `https://your-domain` (production)
- **Authorised redirect URIs:**
  - `http://localhost:5055/api/users/oauth/callback` (development)
  - `https://your-domain/api/users/oauth/callback` (production)

Copy the **Client ID** and **Client secret**.

---

## 3. Server env vars

Add to `.env` on the server (never commit it):

```
OAUTH_GOOGLE_CLIENT_ID=<client id>
OAUTH_GOOGLE_CLIENT_SECRET=<client secret>
OAUTH_GOOGLE_REDIRECT_URI=https://your-domain/api/users/oauth/callback
```

The third one matters: without it the server derives the callback from `PORT`
and would advertise `http://localhost:5055/...`, which Google rejects for a
deployed site. Then restart:

```bash
docker compose restart app
```

While `OAUTH_GOOGLE_CLIENT_ID` is empty or still a placeholder like `mock-client-id`,
the app returns `503 OAUTH_NOT_CONFIGURED` and the sign-in button explains it —
that is the intended behaviour, not a bug.

---

## 4. Verify a real sign-in

1. Open the site, choose **Cloud Kitchen** or **Supplier**, click **Continue with Google**.
2. Pick an account that is a test user (or any account, once published).
3. You should land back on the dashboard, signed in.
4. Check the server log for `GET /api/users/oauth/callback 302` and no error.

If Google says `redirect_uri_mismatch`, the URI in the console does not match
`OAUTH_GOOGLE_REDIRECT_URI` **character for character** — check the scheme, the
trailing slash, and `www.`.

---

## 5. Known behaviour worth knowing

- The authorization request sends `access_type=offline` and `prompt=consent`, so
  Google shows the consent screen on **every** sign-in and issues a refresh token
  the app never uses. Removing both would make repeat sign-ins silent. Not changed
  yet — it is a one-line edit in `getAuthorizationUrl` if you want it.
- Sign-in fails closed: an unverified Google email, a bad code, or missing
  credentials produce an error instead of a session.
