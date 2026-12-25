# Deploy to one Linux host (Oracle Cloud Always Free)

The whole gateway runs on one Ubuntu 24.04 host with Docker Compose. That includes the API, the worker, PostgreSQL, Redis and Caddy.

- **Cost:** $0 on Oracle Cloud's Always Free Ampere (ARM) shape.
- **Other hosts:** the same scripts work on any Ubuntu 24.04 VM, such as Hetzner or DigitalOcean.
- **Base layout:** [self-hosting](self-hosting.md). This page adds the data services and HTTPS on the same host.

## Why everything is on one host

- **Neon Free cannot run this gateway 24/7.** The plan includes 100 CU-hours per month and always scales to zero after 5 minutes idle. The worker polls the outbox every second, so the compute never idles. At the 0.25 CU minimum that is about 186 CU-hours per month, so the database would be suspended mid-month.
- **Upstash Free would also run out.** The idle worker uses about 2.2 million Redis commands per month (see [self-hosting](self-hosting.md#idle-redis-cost-wg-038)).
- **On one host, both cost nothing.** PostgreSQL and Redis run on a 200 GB disk.
- **The trade-off is one failure domain.** Off-host backups are WG-039.

## What the scripts set up

| Piece          | How it is protected                                                                                                                                                                                  |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Caddy          | Public HTTPS with an automatic Let's Encrypt certificate. It forwards only `/hooks/*` and `/v1/*`; everything else returns 404, including health. Plain HTTP redirects to HTTPS.                     |
| API and worker | Runtime images from `compose.runtime.yaml`: non-root, read-only root filesystem, memory limits. They trust the private CA through `NODE_EXTRA_CA_CERTS`.                                             |
| PostgreSQL 17  | Reachable only on the Compose network, and only over TLS (`hostssl` with SCRAM). The API and worker use the runtime roles `gateway_api` and `gateway_worker`, limited by `infra/runtime-grants.sql`. |
| Redis 7.4      | TLS only, with a password, AOF persistence and `noeviction`.                                                                                                                                         |
| Credentials    | Generated on the host into `/etc/gateway`, owned by root with mode 0600. Re-running setup keeps them and never prints them.                                                                          |

## First deployment

1. **Create the VM.** In Oracle Cloud, go to Compute, then Instances, then Create:
   - Ubuntu 24.04 image on shape `VM.Standard.A1.Flex`, with 2 OCPU and 12 GB.
   - A public IPv4 address.
   - The deploy public key, `~/.ssh/webhook_gateway_oracle.pub`.
2. **Open the ports in Oracle's network.** In the subnet's Security List, add ingress rules for TCP **80** and **443** from `0.0.0.0/0`. The host firewall is opened by the setup script.
3. **Deploy from a workstation, at a clean commit:**

   ```sh
   infra/deploy/deploy.sh <public-ip>
   ```

   - **Domain:** the default is `<ip-with-dashes>.sslip.io`, which needs no DNS setup. To use your own domain, set `GATEWAY_DOMAIN=hooks.example.com` after creating its A record.
   - **What the script does:**
     1. Ships `git archive HEAD`. The working tree, `.env` and `.local` are never sent.
     2. Runs `server-setup.sh`. It installs Docker, opens the firewall, and creates the CA, TLS certificates and credentials.
     3. Runs `deploy-on-server.sh`. It builds the image, starts PostgreSQL and Redis, and creates the runtime roles. Then it migrates, applies the grants, and starts the API, worker and Caddy.
     4. Checks HTTPS from outside.

   Re-run the same command to deploy a new commit. Data volumes and credentials are kept.

## Connect sources and apps

Database-owner tasks run on the host in the migration container. The operator scripts are in the image.

```sh
ssh -i ~/.ssh/webhook_gateway_oracle ubuntu@<ip>
cd ~/gateway
sudo infra/deploy/gw-compose.sh run --rm migrate packages/db/scripts/bootstrap.ts \
  --org "AI Robotix" --env production --app <app> --provider resend --account resend-prod \
  --secret-ref resend/prod/webhook --actor <you>
sudo infra/deploy/gw-compose.sh run --rm migrate packages/db/scripts/subscribe.ts \
  --org "AI Robotix" --env production --app <app> --source <src_…> --approved-host <host> \
  --url https://<host>/<path> --secret-ref subscriptions/production/<app>/main --types <types> --actor <you>
```

**Add the secret values on the host.** Never put them in a commit or a chat.

- Provider signing secrets go in `/etc/gateway/api.env`.
- Subscription signing secrets go in `/etc/gateway/worker.env`.
- Each line is `SECRET_<REF>=…`, where `<REF>` is the ref in uppercase with `/` and `-` replaced by `_`.

Then reload the services:

```sh
sudo infra/deploy/gw-compose.sh up -d --force-recreate --wait api worker
```

`server-setup.sh` keeps these extra `SECRET_` lines when it runs again.

## Operate

```sh
sudo infra/deploy/gw-compose.sh ps
sudo infra/deploy/gw-compose.sh logs -f --since 10m worker
curl -fsS http://127.0.0.1:3000/health/ready     # on the host only
```

- **Restarts:** containers use `restart: unless-stopped`, so they come back after a host reboot.
- **Rollback:** the previous checkout is kept in `~/gateway.prev`. Run `sudo bash ~/gateway.prev/infra/deploy/deploy-on-server.sh <old-version>` if the schema is still compatible. Otherwise follow [self-hosting](self-hosting.md#operate-and-roll-back).

## Rehearsal evidence (2026-12-25)

A full rehearsal ran on a local Ubuntu 24.04 arm64 VM in OrbStack, the same architecture as Oracle Ampere. Caddy served `localhost` with its internal CA.

- **First deployment from scratch:** all five services healthy. Readiness reported `database`, `payloadStore` and `redis` up.
- **End-to-end delivery:**
  - A Svix-signed `email.delivered` event sent over HTTPS through Caddy returned 200.
  - The duplicate returned 200 and was stored once; the unsigned request returned 401.
  - The worker delivered the event (`Delivered`) to a real HTTPS receiver, a Convex HTTP action, and the receiver stored it.
- **Durability:** an event accepted while the worker was stopped survived a host reboot. Every service came back on its own, and the event was delivered when the worker started.
- **Isolation:**
  - `/health/ready` through Caddy returned 404.
  - PostgreSQL rejected a connection without TLS (`no pg_hba.conf entry … no encryption`).
  - Redis rejected plaintext and unauthenticated TLS (`NOAUTH`).
  - `gateway_api` could not create tables or read `audit_log`.
  - Only ports 80 and 443 were published publicly.

## Known follow-ups

- **Dashboard in production.** The runtime grants do not cover the dashboard's read queries or "Connect project". The management port also stays inside the container. Until a dedicated management role and SSH-tunnel access exist, use the CLI commands above.
- **Off-host backups** of PostgreSQL and the payload volume (WG-039).
- **Sustained-load measurement** on the target host (moved from WG-037 to WG-038).
