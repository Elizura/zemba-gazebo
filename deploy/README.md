# Running Zemba on the VPS (next to TermQuest)

The VPS (77.216.233.134) already runs TermQuest in Docker; its Caddy container
(`termquest-proxy-1`) owns ports 80/443 and serves `termquest.duckdns.org`.
Zemba is added without changing TermQuest's containers, database or env:

- Zemba runs as its own compose project `zemba` (container `zemba-app`, volume `zemba-data`)
  from `~/zemba/src`, as user `tq`. No ports are published.
- `zemba-app` joins the `termquest_app` network so Caddy can reach it at `zemba-app:8787`.
- TermQuest's Caddyfile (`/opt/termquest/src/deploy/Caddyfile.selfhost`) gets one extra
  site block for the Zemba domain (below), applied with `caddy reload` (no restart; a bad
  config is rejected and the old one keeps running). Back up the file first.
- One container answers all Zemba hosts: the bare domain and `www.` get the public
  website, `staff.` the waiter tool, `admin.` the admin site.

## DNS

At the domain registrar, four A records, all to `77.216.233.134`: `@`, `www`, `staff`, `admin`.

## Caddy block (append to TermQuest's Caddyfile, replace the domain)

```
zemba.example.com, www.zemba.example.com, staff.zemba.example.com, admin.zemba.example.com {
	encode gzip
	request_body {
		max_size 10MB
	}
	reverse_proxy zemba-app:8787 {
		header_up CF-Connecting-IP {remote_host}
	}
}
```

Apply: `docker exec termquest-proxy-1 caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile`
(use the path the container mounts the Caddyfile at). A TermQuest update that resets its
checkout drops this block; re-append it after such an update.

## First install

```sh
# on the Mac: copy the code and the Cloudflare data
git archive origin/<branch> | ssh tq@77.216.233.134 'mkdir -p ~/zemba/src && tar -x -C ~/zemba/src'
(cd worker && npx wrangler d1 export zemba-revenue --remote --output=/tmp/zemba-d1.sql)
scp /tmp/zemba-d1.sql tq@77.216.233.134:zemba/d1-dump.sql

# on the server: secrets (typed by the owner), data import, start
~/zemba/src/deploy/set-secrets.sh
cd ~/zemba/src/deploy
docker compose build
docker compose run --rm -v ~/zemba/d1-dump.sql:/import.sql:ro app node server/server.js --import /import.sql --migrate-only
docker compose up -d
docker exec termquest-proxy-1 wget -qO- http://zemba-app:8787/api/health   # {"ok":true}
```

## Updates

```sh
git archive origin/main | ssh tq@77.216.233.134 'tar -x -C ~/zemba/src'
ssh tq@77.216.233.134 'cd ~/zemba/src/deploy && docker compose up -d --build'
```

Migrations run on start. The database lives in the `zemba-data` volume; a dated copy is
written to `/data/backups` inside it every day (30 kept).
