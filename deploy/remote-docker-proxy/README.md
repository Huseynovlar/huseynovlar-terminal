# Remote Docker Socket Proxy (`huseynovlar-xau` / удалённые VPS по NetBird `wt0`)

Безопасный read-only прокси Docker API на удалённом VPS (`tecnativa/docker-socket-proxy`) для мульти-нодного мониторинга из **Huseynovlar Terminal** (`huseynovlar-main`, NetBird IP `100.104.116.58`).

- Docker API **никогда** не публикуется в публичный интернет (`0.0.0.0`) — порт `2375` слушает строго приватный NetBird IP `${NETBIRD_IP}` (`wt0`).
- По умолчанию включён режим только чтения (`POST=0`, опасные эндпоинты `EXEC`, `IMAGES`, `VOLUMES`, `NETWORKS`, `BUILD`, `COMMIT`, `SWARM` явно отключены).

---

## 1. Правило `/etc/nftables.conf` на удалённом VPS

Добавьте в цепочку `input` вашего `/etc/nftables.conf` точную строку, разрешающую TCP `2375` строго на интерфейсе `wt0` и строго с IP основного сервера `100.104.116.58`:

```nft
iifname "wt0" ip saddr 100.104.116.58 tcp dport 2375 accept comment "Huseynovlar Terminal main -> remote docker-socket-proxy"
```

Применить без обрыва SSH-сессии:

```bash
sudo nft -c -f /etc/nftables.conf && sudo systemctl reload nftables
```

---

## 2. Запуск `docker-socket-proxy` на удалённом VPS

Узнайте приватный IP интерфейса `wt0` на удалённом VPS (`ip -4 addr show wt0`), создайте `.env` рядом с `docker-compose.yml` и запустите контейнер:

```bash
cd deploy/remote-docker-proxy
echo "NETBIRD_IP=$(ip -4 -o addr show wt0 | awk '{print $4}' | cut -d/ -f1)" > .env
docker compose up -d
```

> Если требуется удалённый `start/stop/restart` контейнеров из интерфейса Huseynovlar Terminal, установите `POST: 1`, `ALLOW_START: 1`, `ALLOW_STOP: 1`, `ALLOW_RESTARTS: 1` в `docker-compose.yml` и пересоздайте контейнер (`docker compose up -d`).

---

## 3. Подключение ноды на основном сервере (`huseynovlar-main`)

Добавьте `DOCKER_NODES_JSON` в `/opt/huseynovlar-terminal/.env` (или `/etc/huseynovlar/config.env`) на `huseynovlar-main`, подставив фактический `wt0` IP удалённого VPS:

```dotenv
DOCKER_NODES_JSON='[{"id":"main","name":"huseynovlar-main","url":"local-socket","is_remote":false,"location":"Nuremberg"},{"id":"xau-vps","name":"huseynovlar-xau","url":"http://<REMOTE_WT0_IP>:2375","is_remote":true,"location":"Nuremberg"}]'
```
