# Read-Only MT5 Market Data Feeder (`mt5_feeder/`)

Lightweight, strictly **Read-Only** MetaTrader 5 market data feeder streaming live `Bid/Ask` ticks, on-demand `M1–D1` OHLCV candles (`CopyRates`), tick history (`CopyTicks`), and honest `L2`/`L1` DOM (`MarketBookGet`) over a persistent WebSocket (`/ws/mt5-feed`).

- **Zero trading operations:** no `OrderSend`, no position/order mutations.
- **Zero 250ms artificial delay:** micro-loop (~15ms) with strict change detection pushes changed ticks immediately.
- **Auto symbol matching:** calls `SymbolSelect(sym, true)` on startup for `USTEC`, `US500`, `US30`, `DE40`/`DE30`, `UK100`, `DXY`, `USOIL`, `UKOIL`, `NGAS`/`XNGUSD`, `XAUUSD`, `XAGUSD`, and major/cross FX pairs with automatic `m`/`c` suffix stripping.

## Environment Variables (Feeder Container)

```env
MT5_FEEDER_WS_URL=ws://backend:8000/ws/mt5-feed
# Or external TLS through nginx:
# MT5_FEEDER_WS_URL=wss://terminal.huseynovlar.org/api/v1/ws/mt5-feed
MT5_FEEDER_API_KEY=<same-secret-as-backend-MT5_FEEDER_API_KEY>
MT5_FEEDER_STRIP_SUFFIXES=m,c
MT5_FEEDER_POLL_MS=15
MT5_FEEDER_EXTRA_SYMBOLS=
MT5_TERMINAL_PATH=
MT5_LOGIN=
MT5_PASSWORD=
MT5_SERVER=
```

## Run

```bash
python -m mt5_feeder.feeder
```
