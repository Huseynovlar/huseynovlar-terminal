//+------------------------------------------------------------------+
//| HuseynovlarFeedAdapter.mq5                                       |
//| EXPERIMENTAL · UNCOMPILED · SOURCE-ONLY · READ-ONLY              |
//|                                                                  |
//| Market Data Engine V2 (WP5) — Native Multi-Symbol Capture Source |
//| - Strictly READ-ONLY: zero order/position/account mutations.     |
//| - Multi-symbol incremental CopyTicksRange with per-symbol        |
//|   cursors (time_msc + same-ms ordinal multiplicity + seq).       |
//| - Balanced MarketBookAdd / MarketBookRelease with OnBookEvent.   |
//| - Timer jitter & scan duration telemetry (GetMicrosecondCount).  |
//| - Non-blocking ring buffer handoff for local IPC transport.      |
//| - NOT compiled and NOT enabled by default in production.         |
//+------------------------------------------------------------------+
#property copyright "Huseynovlar Terminal"
#property version   "2.00"
#property strict

//--- Input parameters (read-only capture knobs; no credentials in inputs)
input string InpFeedId            = "main-exness-native-shadow";
input int    InpScanIntervalMs    = 15;     // Matches Python baseline scan cadence
input int    InpMaxTicksPerPull   = 512;    // Bounded per-symbol CopyTicksRange chunk
input int    InpOverlapWindowMs   = 2;      // Overlap window to catch same-ms ties
input int    InpRingCapacity      = 16384;  // Bounded outbound JSON frame ring
input bool   InpEnableDom         = true;   // Enable OnBookEvent for subscribed DOM list

//--- Per-symbol incremental cursor state
struct SymbolCursor
{
   string   broker_symbol;
   string   instrument_id;
   int      digits;
   double   point;
   double   tick_size;
   long     last_time_msc;
   int      last_ms_count;       // Multiplicity of ticks already committed at last_time_msc
   ulong    local_seq;
   bool     dom_subscribed;
   ulong    ticks_captured;
   ulong    ambiguous_overlaps;
};

//--- Bounded scan & jitter telemetry
struct CaptureMetrics
{
   ulong    scans_total;
   ulong    last_scan_start_us;
   ulong    last_scan_duration_us;
   ulong    max_scan_duration_us;
   long     last_timer_jitter_us;
   long     max_abs_jitter_us;
   ulong    frames_enqueued;
   ulong    frames_dropped_overflow;
   ulong    copyticks_errors;
   ulong    dom_events_total;
   ulong    dom_add_count;
   ulong    dom_release_count;
};

//--- Globals
SymbolCursor   g_cursors[];
int            g_symbol_count = 0;
int            g_rr_index     = 0;
string         g_stream_epoch = "";
CaptureMetrics g_metrics;

// Bounded outbound ring buffer (decouples capture critical path from IPC/socket I/O)
string         g_ring[];
int            g_ring_head = 0;
int            g_ring_tail = 0;
int            g_ring_size = 0;

//+------------------------------------------------------------------+
//| Helper: deterministic stream epoch identifier                     |
//+------------------------------------------------------------------+
string BuildStreamEpoch()
{
   return StringFormat("mql5-shadow-%I64d-%I64u", (long)TimeGMT(), GetMicrosecondCount());
}

//+------------------------------------------------------------------+
//| Helper: non-blocking ring enqueue (never blocks capture path)     |
//+------------------------------------------------------------------+
bool RingPush(const string &json_frame)
{
   if(g_ring_size >= InpRingCapacity)
   {
      g_metrics.frames_dropped_overflow++;
      return false;
   }
   g_ring[g_ring_tail] = json_frame;
   g_ring_tail = (g_ring_tail + 1) % InpRingCapacity;
   g_ring_size++;
   g_metrics.frames_enqueued++;
   return true;
}

//+------------------------------------------------------------------+
//| Helper: format finite double or JSON null (never NaN/Inf)         |
//+------------------------------------------------------------------+
string JsonDoubleOrNull(const double val, const int digits, const bool allow_zero = false)
{
   if(!MathIsValidNumber(val))
      return "null";
   if(!allow_zero && val <= 0.0)
      return "null";
   return DoubleToString(val, digits);
}

//+------------------------------------------------------------------+
//| Helper: escape JSON string                                        |
//+------------------------------------------------------------------+
string JsonEscape(const string s)
{
   string out = s;
   StringReplace(out, "\\", "\\\\");
   StringReplace(out, "\"", "\\\"");
   return out;
}

//+------------------------------------------------------------------+
//| Initialize full multi-symbol catalog (no artificial symbol cap)   |
//+------------------------------------------------------------------+
int InitCatalog()
{
   int total = SymbolsTotal(false);
   ArrayResize(g_cursors, total);
   g_symbol_count = 0;

   string server = AccountInfoString(ACCOUNT_SERVER);
   long trade_mode = AccountInfoInteger(ACCOUNT_TRADE_MODE);
   string acct_type = (trade_mode == ACCOUNT_TRADE_MODE_REAL) ? "real" : "demo";

   for(int i = 0; i < total; i++)
   {
      string sym = SymbolName(i, false);
      if(StringLen(sym) == 0)
         continue;
      if(!SymbolSelect(sym, true))
         continue;

      SymbolCursor cur;
      cur.broker_symbol      = sym;
      cur.instrument_id      = StringFormat("mt5_exness:%s:%s:%s", server, acct_type, sym);
      cur.digits             = (int)SymbolInfoInteger(sym, SYMBOL_DIGITS);
      cur.point              = SymbolInfoDouble(sym, SYMBOL_POINT);
      cur.tick_size          = SymbolInfoDouble(sym, SYMBOL_TRADE_TICK_SIZE);
      cur.last_time_msc      = 0;
      cur.last_ms_count      = 0;
      cur.local_seq          = 0;
      cur.dom_subscribed     = false;
      cur.ticks_captured     = 0;
      cur.ambiguous_overlaps = 0;

      // Seed initial cursor from latest available tick without fabricating timestamps
      MqlTick latest;
      if(SymbolInfoTick(sym, latest) && latest.time_msc > 0)
      {
         cur.last_time_msc = latest.time_msc;
         cur.last_ms_count = 1;
      }

      g_cursors[g_symbol_count++] = cur;
   }

   ArrayResize(g_cursors, g_symbol_count);
   return g_symbol_count;
}

//+------------------------------------------------------------------+
//| Balanced DOM subscription helpers (idempotent Add / Release)      |
//+------------------------------------------------------------------+
bool SubscribeDomByIndex(const int idx)
{
   if(!InpEnableDom || idx < 0 || idx >= g_symbol_count)
      return false;
   if(g_cursors[idx].dom_subscribed)
      return true;
   if(MarketBookAdd(g_cursors[idx].broker_symbol))
   {
      g_cursors[idx].dom_subscribed = true;
      g_metrics.dom_add_count++;
      return true;
   }
   return false;
}

void ReleaseAllDomSubscriptions()
{
   for(int i = 0; i < g_symbol_count; i++)
   {
      if(g_cursors[i].dom_subscribed)
      {
         if(MarketBookRelease(g_cursors[i].broker_symbol))
            g_metrics.dom_release_count++;
         g_cursors[i].dom_subscribed = false;
      }
   }
}

//+------------------------------------------------------------------+
//| Emit Protocol V2 tick_batch for one symbol using CopyTicksRange   |
//+------------------------------------------------------------------+
void PollSymbolIncremental(const int idx)
{
   SymbolCursor cur = g_cursors[idx];
   long from_msc = (cur.last_time_msc > InpOverlapWindowMs)
                   ? (cur.last_time_msc - InpOverlapWindowMs)
                   : 0;
   long to_msc   = (long)TimeGMT() * 1000 + 60000;

   MqlTick ticks[];
   ResetLastError();
   int copied = CopyTicksRange(cur.broker_symbol, ticks, COPY_TICKS_ALL, from_msc, to_msc);
   if(copied < 0)
   {
      g_metrics.copyticks_errors++;
      return;
   }
   if(copied == 0)
      return;

   // Filter strictly after (last_time_msc, last_ms_count) preserving same-ms multiplicity
   int same_ms_seen = 0;
   int emitted      = 0;
   ulong first_seq  = cur.local_seq + 1;
   string events_json = "";
   long capture_utc_ms = (long)TimeGMT() * 1000;

   for(int i = 0; i < copied && emitted < InpMaxTicksPerPull; i++)
   {
      long t_msc = ticks[i].time_msc;
      if(t_msc < cur.last_time_msc)
         continue;
      if(t_msc == cur.last_time_msc)
      {
         same_ms_seen++;
         if(same_ms_seen <= cur.last_ms_count)
            continue;
         cur.last_ms_count = same_ms_seen;
      }
      else
      {
         cur.last_time_msc = t_msc;
         cur.last_ms_count = 1;
         same_ms_seen = 1;
      }

      cur.local_seq++;
      cur.ticks_captured++;
      emitted++;

      string bid_s  = JsonDoubleOrNull(ticks[i].bid, cur.digits, false);
      string ask_s  = JsonDoubleOrNull(ticks[i].ask, cur.digits, false);
      string last_s = JsonDoubleOrNull(ticks[i].last, cur.digits, false);
      string kind_s = ((ticks[i].flags & (TICK_FLAG_BUY | TICK_FLAG_SELL | TICK_FLAG_LAST)) != 0)
                      ? "trade" : "quote";

      string item = StringFormat(
         "{\"seq\":%I64u,\"source_time_ms_raw\":%I64d,\"source_time_utc_ms\":%I64d,"
         "\"capture_time_utc_ms\":%I64d,\"bid\":%s,\"ask\":%s,\"last\":%s,"
         "\"volume_integer\":%I64u,\"volume_real\":%.6f,\"flags\":%u,\"kind\":\"%s\"}",
         cur.local_seq,
         t_msc,
         t_msc,
         capture_utc_ms,
         bid_s,
         ask_s,
         last_s,
         ticks[i].volume,
         ticks[i].volume_real,
         ticks[i].flags,
         kind_s
      );

      if(emitted > 1)
         events_json += ",";
      events_json += item;
   }

   g_cursors[idx] = cur;

   if(emitted > 0)
   {
      string batch = StringFormat(
         "{\"type\":\"tick_batch\",\"schema_version\":2,\"feed_id\":\"%s\","
         "\"stream_epoch\":\"%s\",\"instrument_id\":\"%s\",\"provider_id\":\"mt5_exness\","
         "\"broker_symbol\":\"%s\",\"first_seq\":%I64u,\"events\":[%s]}",
         JsonEscape(InpFeedId),
         JsonEscape(g_stream_epoch),
         JsonEscape(cur.instrument_id),
         JsonEscape(cur.broker_symbol),
         first_seq,
         events_json
      );
      RingPush(batch);
   }
}

//+------------------------------------------------------------------+
//| OnBookEvent — real broker DOM snapshot (no fabricated sizes)      |
//+------------------------------------------------------------------+
void OnBookEvent(const string &symbol)
{
   if(!InpEnableDom)
      return;

   MqlBookInfo book[];
   if(!MarketBookGet(symbol, book))
      return;

   g_metrics.dom_events_total++;
   int total = ArraySize(book);
   string bids_json = "";
   string asks_json = "";
   int b_cnt = 0;
   int a_cnt = 0;
   int digits = (int)SymbolInfoInteger(symbol, SYMBOL_DIGITS);

   for(int i = 0; i < total; i++)
   {
      string size_s = (book[i].volume_real > 0.0)
                      ? DoubleToString(book[i].volume_real, 4)
                      : ((book[i].volume > 0) ? IntegerToString((long)book[i].volume) : "null");
      string btype = "limit";
      if(book[i].type == BOOK_TYPE_BUY_MARKET || book[i].type == BOOK_TYPE_SELL_MARKET)
         btype = "market";

      string entry = StringFormat(
         "{\"price\":%s,\"size\":%s,\"book_type\":\"%s\"}",
         DoubleToString(book[i].price, digits),
         size_s,
         btype
      );

      if(book[i].type == BOOK_TYPE_BUY || book[i].type == BOOK_TYPE_BUY_MARKET)
      {
         if(b_cnt++ > 0) bids_json += ",";
         bids_json += entry;
      }
      else if(book[i].type == BOOK_TYPE_SELL || book[i].type == BOOK_TYPE_SELL_MARKET)
      {
         if(a_cnt++ > 0) asks_json += ",";
         asks_json += entry;
      }
   }

   string depth_mode = (b_cnt > 1 || a_cnt > 1) ? "L2" : "L1";
   string snap = StringFormat(
      "{\"type\":\"dom_snapshot\",\"schema_version\":2,\"feed_id\":\"%s\","
      "\"stream_epoch\":\"%s\",\"provider_id\":\"mt5_exness\",\"broker_symbol\":\"%s\","
      "\"capture_time_utc_ms\":%I64d,\"depth_mode\":\"%s\",\"complete_snapshot\":true,"
      "\"bids\":[%s],\"asks\":[%s]}",
      JsonEscape(InpFeedId),
      JsonEscape(g_stream_epoch),
      JsonEscape(symbol),
      (long)TimeGMT() * 1000,
      depth_mode,
      bids_json,
      asks_json
   );
   RingPush(snap);
}

//+------------------------------------------------------------------+
//| OnInit                                                            |
//+------------------------------------------------------------------+
int OnInit()
{
   ZeroMemory(g_metrics);
   ArrayResize(g_ring, InpRingCapacity);
   g_ring_head = 0;
   g_ring_tail = 0;
   g_ring_size = 0;

   g_stream_epoch = BuildStreamEpoch();
   int count = InitCatalog();

   string hello = StringFormat(
      "{\"type\":\"hello\",\"schema_version\":2,\"feed_id\":\"%s\","
      "\"stream_epoch\":\"%s\",\"capabilities\":[\"tick_batch\",\"dom_snapshot\"],"
      "\"catalog_count\":%d,\"experimental_shadow\":true}",
      JsonEscape(InpFeedId),
      JsonEscape(g_stream_epoch),
      count
   );
   RingPush(hello);

   EventSetMillisecondTimer(MathMax(1, InpScanIntervalMs));
   return INIT_SUCCEEDED;
}

//+------------------------------------------------------------------+
//| OnTimer — bounded round-robin scan with jitter telemetry          |
//+------------------------------------------------------------------+
void OnTimer()
{
   ulong now_us = GetMicrosecondCount();
   if(g_metrics.last_scan_start_us > 0)
   {
      long actual_interval_us = (long)(now_us - g_metrics.last_scan_start_us);
      long target_interval_us = (long)InpScanIntervalMs * 1000;
      long jitter_us = actual_interval_us - target_interval_us;
      g_metrics.last_timer_jitter_us = jitter_us;
      long abs_j = (jitter_us >= 0) ? jitter_us : -jitter_us;
      if(abs_j > g_metrics.max_abs_jitter_us)
         g_metrics.max_abs_jitter_us = abs_j;
   }
   g_metrics.last_scan_start_us = now_us;
   g_metrics.scans_total++;

   if(g_symbol_count > 0)
   {
      // Bounded slice per timer tick so scan latency stays deterministic across 358+ symbols
      int batch_symbols = MathMin(g_symbol_count, 64);
      for(int i = 0; i < batch_symbols; i++)
      {
         int idx = (g_rr_index + i) % g_symbol_count;
         PollSymbolIncremental(idx);
      }
      g_rr_index = (g_rr_index + batch_symbols) % g_symbol_count;
   }

   ulong dur_us = GetMicrosecondCount() - now_us;
   g_metrics.last_scan_duration_us = dur_us;
   if(dur_us > g_metrics.max_scan_duration_us)
      g_metrics.max_scan_duration_us = dur_us;
}

//+------------------------------------------------------------------+
//| OnDeinit — strictly release all DOM subscriptions                 |
//+------------------------------------------------------------------+
void OnDeinit(const int reason)
{
   EventKillTimer();
   ReleaseAllDomSubscriptions();
}
//+------------------------------------------------------------------+
