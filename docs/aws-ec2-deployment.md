# AWS EC2 Deployment

Recommended first production shape for QuestDataLens:

- One EC2 Ubuntu server
- Docker Compose
- Persistent `./data` directory on the EC2 disk or attached EBS volume
- Optional domain + Caddy/Nginx HTTPS reverse proxy

This app uses SQLite and Playwright browser scraping, so EC2 is simpler and safer
than Lambda or serverless hosting.

## 1. Prepare EC2

Use Ubuntu 24.04 LTS or 22.04 LTS. A small instance is enough for viewing data;
use at least 2 GB RAM if scheduled scraping will run on the server.

Install Docker:

```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl git
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo usermod -aG docker ubuntu
```

Log out and back in after adding the docker group.

## 2. Upload Code And Data

On your local machine, create a package from the project root:

```bash
tar \
  --exclude node_modules \
  --exclude dist \
  --exclude data/captures \
  --exclude data/screenshots \
  -czf quest-datalens-aws.tar.gz .
```

Upload it:

```bash
scp -i /path/to/key.pem quest-datalens-aws.tar.gz ubuntu@YOUR_EC2_IP:/home/ubuntu/
```

On EC2:

```bash
mkdir -p ~/quest-datalens
tar -xzf ~/quest-datalens-aws.tar.gz -C ~/quest-datalens
cd ~/quest-datalens
```

Make sure the DB exists:

```bash
ls -lh data/datalens.sqlite
```

If you uploaded a backup file instead, restore it:

```bash
cp data/backups/datalens-YYYYMMDD.sqlite data/datalens.sqlite
```

## 3. Configure Environment

Create `.env` on EC2:

```bash
cp .env.example .env
nano .env
```

For Docker Compose, these are the important values:

```env
NODE_ENV=production
PORT=4001
DB_PATH=/app/data/datalens.sqlite
COOKIES_PATH=/app/data/cookies.json
SCREENSHOTS_DIR=/app/data/screenshots
SCRAPER_CAPTURE_DIR=/app/data/captures
SCRAPER_HEADLESS=true

META_EMAIL=...
META_PASSWORD=...
```

Do not commit `.env`.

## 4. Start The App

```bash
docker compose up -d --build
docker compose logs -f quest-datalens
```

Health check:

```bash
curl http://localhost:4001/health
```

Open:

```text
http://YOUR_EC2_IP:4001/
```

For temporary team access, open TCP `4001` in the EC2 Security Group only to
trusted IPs. For wider access, use HTTPS and a domain.

## 5. HTTPS With A Domain

Point a domain record to the EC2 public IP, then run a reverse proxy such as
Caddy or Nginx. Example Caddyfile:

```caddyfile
datalens.example.com {
  reverse_proxy 127.0.0.1:4001
}
```

Then open ports `80` and `443` in the Security Group, and keep `4001` closed to
the public internet.

## 6. Operations

Restart:

```bash
docker compose restart
```

Upgrade code:

```bash
git pull
docker compose up -d --build
```

Backup SQLite:

```bash
cp data/datalens.sqlite data/backups/datalens-manual-$(date +%Y%m%d-%H%M%S).sqlite
```

Watch logs:

```bash
docker compose logs -f quest-datalens
```

## Notes

- Keep `data/` persistent. It contains the SQLite database, Meta cookies, raw CSV
  captures, backups, and scrape state.
- Do not expose the app publicly without strong admin passwords and HTTPS.
- If multiple people will only view charts, create viewer accounts for them.
- If scheduled scraping runs on AWS, make sure Meta login cookies work from that
  server. The first scrape may require re-authentication.
