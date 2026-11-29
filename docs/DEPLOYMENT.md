# Deploying CoBuy to AWS Lightsail

A single small server runs two containers: the Node app and MySQL 8. Caddy is
optional and gives you free HTTPS.

---

## 1. Create the server

1. AWS console → **Lightsail** → **Create instance**
2. Region: **ap-south-1 (Mumbai)** — closest to your users
3. Platform **Linux/Unix**, blueprint **OS only → Ubuntu 22.04**
4. Plan: **$12/month (2 GB RAM)**. The $7 plan can run out of memory while
   `npm ci` and MySQL start together.
5. Create it, then **Networking → IPv4 Firewall** and allow only:
   - `22` (SSH) — ideally restricted to your IP
   - `80` (HTTP)
   - `443` (HTTPS)

Attach a **static IP** so the address never changes.

---

## 2. Install Docker on the server

SSH in (`ssh ubuntu@<static-ip>`) and run:

```bash
sudo apt update && sudo apt install -y docker.io docker-compose-v2 git
sudo usermod -aG docker ubuntu
newgrp docker
```

---

## 3. Get the code and configure it

```bash
git clone https://github.com/dhhhhruv/CoBuy.git
cd CoBuy
cp .env.example .env
nano .env
```

Set at minimum:

```
NODE_ENV=production
PORT=5055
JWT_SECRET=<64 random characters — openssl rand -hex 32>
DB_HOST=db
DB_PORT=3306
DB_USER=root
DB_PASSWORD=<existing MySQL admin password, or a new one for an empty volume>
APP_DB_PASSWORD=<separate value from openssl rand -hex 32>
PAYMENT_MODE=demo
DB_NAME=cobuy_db
TRUST_PROXY=1
DOMAIN=cobuy.example.com        # only needed for HTTPS
```

Keep your existing MySQL admin password and database name on upgrades. Use a different random `APP_DB_PASSWORD` for the application account. Leave `DATABASE_URL` alone — `docker-compose.yml` rebuilds it for the container
network. Keep `DB_PASSWORD` alphanumeric: it is embedded in a URL.

OAuth stays on `OAUTH_NOT_CONFIGURED` until you create Google credentials. The
app returns a clean 503 instead of failing at startup — that is expected.
See [GOOGLE_OAUTH_SETUP.md](./GOOGLE_OAUTH_SETUP.md): besides the client id and
secret, production needs `OAUTH_GOOGLE_REDIRECT_URI=https://your-domain/api/users/oauth/callback`,
otherwise the server advertises a localhost callback that Google rejects.

**Do not run `npm run db:seed` on the server.** It inserts demo accounts with
the password `Password123!`.

`DB_PASSWORD` is compulsory: every compose command (even `docker compose ps`)
refuses to run without it, so the database never starts with an empty root
password. When testing the stack on your own machine where `.env` leaves it
blank, prefix the command: `DB_PASSWORD=whatever docker compose up -d`.

---

## 4. Start it

```bash
docker compose up -d --build
docker compose ps
curl -s localhost:5055/health
```

`/health` should report `"status":"healthy"`. The first `up` starts MySQL, so
the app may answer `"degraded"` for about 30 seconds before it flips.

### Upgrade an existing deployment

Back up the database off the instance and verify a restore before rollout. Keep the existing Compose project name, volume, DB_NAME and DB_PASSWORD. Add APP_DB_PASSWORD as described above. Stop the old app during the rollout. Run `docker compose up -d --build` and inspect `docker compose logs migrate`. The one-shot migration runs before the application, preserves the existing rows, and creates the restricted SQL account. A failed migration can be retried. Leave the MySQL volume in place. If an application rollback is required, stop writes and roll back the application together with a reviewed recovery plan for orders created under the new rules. The old schema reset script must never run against this volume.

**Payment cutover.** New orders default to simulated payments. Existing payment records retain their original meaning. Reconcile any outstanding transfers before enabling `PAYMENT_MODE=live`. A trusted database operator can grant a designated account the existing `admin` application role by adding a row to `user_roles` for its verified user ID. Sign in to **Account details → Business verification**, verify the business by an independently sourced phone number, verify ownership of the supplier’s UPI payee separately, then record the review. Personal IDs, bank credentials and OTPs do not belong in review notes. Both businesses must be verified before a real transfer. A changed payee on an issued order requires reconciliation. Reports appear in the same reviewer screen. CoBuy records references and does not offer escrow or bank-confirmed delivery.

## 5. HTTPS with a domain

1. Point a DNS **A record** for your domain at the static IP
2. Open ports 80 and 443 in the Lightsail firewall
3. Run:

```bash
docker compose --profile https up -d
```

Caddy fetches and renews the Let's Encrypt certificate automatically. Test with
`https://your-domain/health`.

HTTPS is not optional long term: browser geolocation (the "Use my location"
button) and the future Android app both require it.

---

## Updating after a code change

```bash
git pull
docker compose up -d --build
```

That is it. **A code change is not live until you run this** — nothing watches
git for you. Consider adding a GitHub Actions workflow later that SSHes in and
runs those two lines on push to `main`.

The MySQL volume (`db_data`) survives rebuilds, so data is kept.

---

## Useful commands

```bash
docker compose logs -f app     # app logs
docker compose logs -f db      # MySQL logs
docker compose up -d app     # after an .env change
docker compose down            # stop (data kept)
docker compose down -v         # stop AND delete the database
```

---

## Cost and credits

- Lightsail instance: ~$12/month, billed hourly — credits cover it
- Static IP: free while attached to a running instance
- No NAT gateway, no load balancer, no RDS — nothing else to bill
- Credits **expire**: RDS-free setups still bill after that, so set a calendar
  reminder to check the Lightsail bill
