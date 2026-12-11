# Эксплуатация собственного сервера sloosh-api

## Инфраструктура
- **VPS:** AdminVPS, Финляндия (`92.242.164.252`), Ubuntu 24.04 LTS, 1 vCPU / 2 ГБ RAM / 15 ГБ NVMe.
- **Домен:** `api.slooshapp.ru` (HTTPS + HTTP/3 через Caddy / Let's Encrypt).
- **Стек в `/opt/sloosh/app/deploy/docker-compose.yml`:**
  - `caddy` — HTTPS/TLS, HTTP/3, сжатие zstd/gzip, заголовки безопасности.
  - `api` — `sloosh-api` (Node 22 + Hono), кэш картинок на NVMe (`/opt/sloosh/data/image-cache`, лимит 3.5 ГБ с авто-очисткой LRU).
  - `redis` — постоянный кэш ответов (SWR + stale-if-error, 256 МБ `allkeys-lru` + AOF) и точный rate limit.
- **Секреты:** лежат только в `/opt/sloosh/.env` (`chmod 600`, в git не попадают).
- **Резерв:** старые хосты `api.sloosh.workers.dev` и `api-sloosh.vercel.app` остаются в `fallbackUrls` внутри `endpoint.json`.

---

## Быстрые команды (SSH под пользователем `deploy`)

```bash
ssh -i ~/.ssh/sloosh_vps_ed25519 deploy@92.242.164.252
```

### Проверить статус и здоровье
```bash
cd /opt/sloosh/app/deploy
docker compose ps
curl -s https://api.slooshapp.ru/health | jq .
```

### Посмотреть логи в реальном времени
```bash
cd /opt/sloosh/app/deploy
docker compose logs -f --tail=100 api
docker compose logs -f --tail=50 caddy
```

### Пересобрать и перезапустить после обновления кода
```bash
cd /opt/sloosh/app/deploy
docker compose build api
docker compose up -d --no-deps --force-recreate api
```

### Откатить деплой на предыдущий образ
```bash
cd /opt/sloosh/app/deploy
docker tag sloosh-api:previous sloosh-api:latest
docker compose up -d --no-deps --force-recreate api
```

### Ротация ключей (`TMDB_TOKEN`, `ALLOHA_TOKEN`, `ADMIN_UIDS`)
```bash
nano /opt/sloosh/.env
cd /opt/sloosh/app/deploy
docker compose up -d --no-deps --force-recreate api
```

### Сбросить кэш Redis (если нужно срочно обновить все списки)
```bash
docker exec sloosh-redis redis-cli FLUSHDB
```

### Проверить место на диске (NVMe) и размер кэша картинок
```bash
df -h /
du -sh /opt/sloosh/data/image-cache /opt/sloosh/data/redis
```

---

## Автодеплой из GitHub Actions
В настройках приватного репозитория `sluvskii/sloosh-api` → **Settings → Secrets and variables → Actions** добавь 3 секрета:
- `VPS_HOST` = `92.242.164.252`
- `VPS_USER` = `deploy`
- `VPS_SSH_KEY` = содержимое приватного ключа `~/.ssh/sloosh_vps_ed25519`

После этого каждый `push` в `main` будет прогонять `typecheck` + все тесты и автоматически выкатывать свежий контейнер на сервер с проверкой `/health` и авто-откатом при ошибке.

---

## Если когда-нибудь понадобится входной узел в РФ
Если мобильный оператор начнёт тормозить финский IP:
1. Берём минимальный VPS в РФ (1 vCPU / 512–1024 МБ RAM).
2. Поднимаем WireGuard-туннель `РФ-VPS ↔ 92.242.164.252` и ставим на РФ-VPS Caddy с `reverse_proxy` в сторону финского сервера.
3. Меняем `A`-запись `api.slooshapp.ru` на IP российского VPS — клиенты переедут автоматически за 5 минут без обновления приложения.
